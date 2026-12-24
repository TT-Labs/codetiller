// The registry proxy as an http server: which requests it takes, and what it asks the registries.
import http from 'node:http'
import https from 'node:https'
import { type Admin, fromLoopback, isObject, type Log, safely } from './common.ts'
import { adminCall } from './registry-admin.ts'
import { Exchange, Refusals } from './registry-exchange.ts'
import { Grants } from './registry-grants.ts'
import { Answer, Holding, MAX_REWRITE, type Pairs } from './registry-rewrite.ts'

// what a package manager needs to send to read a registry; everything else stays behind
// (authorization and cookies above all: an install must not act as anyone at the registry).
// Of the encodings only gzip is asked for, and only when the client takes it: package metadata
// has to be read here (see registry-rewrite.ts), and it is large enough that sending it plain is slow.
const FORWARDED = ['accept', 'user-agent', 'if-none-match', 'if-modified-since', 'range']
const NOT_PASSED_BACK = new Set([
  'set-cookie',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'trailer',
  'upgrade',
])

export const DEFAULT_REGISTRIES = {
  npm: 'https://registry.npmjs.org',
  go: 'https://proxy.golang.org',
  // the Python index names its files at a second host
  pypi: 'https://pypi.org',
  pythonhosted: 'https://files.pythonhosted.org',
}

/** The registries an operator set (`TILLER_REGISTRIES`, name → URL as JSON); throws on another shape. */
export function registriesFrom(text: string): Record<string, string> {
  const set: unknown = JSON.parse(text)
  if (!isObject(set)) throw new Error('TILLER_REGISTRIES is not a JSON object')
  const registries: Record<string, string> = {}
  for (const [name, url] of Object.entries(set)) {
    if (typeof url !== 'string') throw new Error(`TILLER_REGISTRIES: ${name} is not a URL`)
    registries[name] = url
  }
  return registries
}

// what a Host header may be: it is written into every file URL of a package document
const HOST = /^[A-Za-z0-9._:[\]-]{1,255}$/

/** The configured registries: name → upstream, each served at `/<name>/…`. */
class Upstreams {
  readonly #urls: Map<string, URL>

  constructor(registries: Record<string, string>) {
    this.#urls = new Map(Object.entries(registries).map(([name, url]) => [name, new URL(url)]))
  }

  names(): string[] {
    return [...this.#urls.keys()]
  }

  get(name: string): URL | undefined {
    return this.#urls.get(name)
  }

  /**
   * Registries name files by absolute URL (npm tarballs in package metadata, PyPI files at a
   * second host, redirects), and package managers fetch exactly that. The install cannot reach
   * those hosts: every URL of a configured registry is pointed back at this proxy.
   */
  backTo(host: string | undefined): Pairs {
    return [...this.#urls].map(([name, url]) => [
      `${url.origin}${url.pathname.replace(/\/$/, '')}/`,
      `http://${host}/${name}/`,
    ])
  }
}

const pointBack = (text: string, pairs: Pairs) =>
  // a function: in a string `$` would have a meaning
  pairs.reduce((out, [from, to]) => out.replaceAll(from, () => to), text)

/** What is read of a registry for one request, once it passed every check. */
interface Asked {
  target: URL
  /** below the registry's own path */
  path: string
}

interface ProxyOptions {
  registries?: Record<string, string>
  log?: Log
  admin?: Admin
  now?: () => number
  maxRewrite?: number
}

class RegistryProxy {
  readonly refusals: Refusals
  readonly #upstreams: Upstreams
  readonly #grants: Grants
  readonly #admin: Admin
  readonly #holding: Holding
  #forwarded = 0

  constructor({ registries, log: write, admin, now, maxRewrite }: Required<ProxyOptions>) {
    const log = safely(write)
    this.#upstreams = new Upstreams(registries)
    this.#grants = new Grants(now, log)
    this.refusals = new Refusals(log, this.#grants, now)
    this.#admin = admin
    this.#holding = new Holding(maxRewrite)
  }

  serve(ex: Exchange) {
    const { req, url } = ex
    if (url.startsWith('/admin/')) {
      if (this.#admin(req)) return adminCall(ex, this.#grants)
      req.resume()
      return ex.refuse(403, 'grants are not made from here')
    }
    req.resume()
    if (req.method === 'GET' && url === '/healthz')
      return ex.json(200, {
        ok: true,
        registries: this.#upstreams.names(),
        forwarded: this.#forwarded,
        refused: this.refusals.count,
        installs: this.#grants.size,
      })
    const asked = this.#check(ex)
    if (asked) this.#forward(ex, asked)
  }

  /** What the request asks of which registry; undefined when it was refused. */
  #check(ex: Exchange): Asked | undefined {
    const { req, url } = ex
    // reading only: a write to a registry is a way to publish what the install can see
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      ex.refuse(405, `${req.method} is not allowed: registries are read-only here`, {
        allow: 'GET, HEAD',
      })
      return
    }
    const [, name, rest] = /^\/([a-z0-9-]+)(\/.*)$/.exec(url) ?? []
    const target = name === undefined ? undefined : this.#upstreams.get(name)
    // origin-form paths under a configured registry only: no absolute URLs (proxy use), no traversal
    if (rest === undefined || !target || url.includes('..')) {
      const [path = ''] = url.split('?')
      ex.refuse(404, `${path.slice(0, 80)} is not a configured registry`)
      return
    }
    let path = rest
    if (name === 'go') {
      const go = this.#grants.goPath(rest)
      // 404: what a `go` command reads as "no such module", and prints the reason of
      if (go.refused) {
        ex.refuse(404, go.refused)
        return
      }
      path = go.path
    }
    const { host } = req.headers
    if (host !== undefined && !HOST.test(host)) {
      ex.refuse(400, 'not a host name')
      return
    }
    return { target, path }
  }

  #forward(ex: Exchange, { target, path }: Asked) {
    const { req, res } = ex
    const transport = target.protocol === 'http:' ? http : https
    const gzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))
    const headers = Object.fromEntries(
      FORWARDED.filter((h) => req.headers[h] !== undefined).map((h) => [h, req.headers[h]]),
    )
    const up = transport.request(
      {
        protocol: target.protocol,
        host: target.hostname,
        port: target.port || (target.protocol === 'http:' ? 80 : 443),
        method: req.method,
        path: target.pathname.replace(/\/$/, '') + path,
        headers: { ...headers, host: target.host, 'accept-encoding': gzip ? 'gzip' : 'identity' },
      },
      ex.guard((answer: http.IncomingMessage) => this.#answered(ex, answer, gzip)),
    )
    ex.up = up
    up.on(
      'error',
      ex.guard((e: NodeJS.ErrnoException) => {
        if (res.headersSent) res.destroy()
        else ex.refuse(502, `upstream error: ${e.code ?? e.message}`)
      }),
    )
    up.end()
  }

  #answered(ex: Exchange, answer: http.IncomingMessage, gzip: boolean) {
    ex.answer = answer
    this.#forwarded++
    // the registry's cookies stay behind, and so do headers about its connection to us,
    // which say nothing about ours to the client
    const headers = Object.fromEntries(
      Object.entries(answer.headers).filter(([name]) => !NOT_PASSED_BACK.has(name)),
    )
    const pairs = this.#upstreams.backTo(ex.req.headers.host)
    // a redirect within the registries stays within the proxy
    if (typeof headers.location === 'string') headers.location = pointBack(headers.location, pairs)
    new Answer(ex, answer, { headers, gzip, pairs }, this.#holding).pass()
  }
}

/**
 * The proxy as an http server (not listening yet). `registries`: name → upstream, served at
 * `/<name>/…`; the one named `go` is a Go module proxy and is served by grant only. `admin` says
 * which requests may make a grant.
 */
export function createRegistryProxy({
  registries = DEFAULT_REGISTRIES,
  log = console.log,
  admin = fromLoopback,
  now = Date.now,
  // the most that is held to be rewritten (tests make it small)
  maxRewrite = MAX_REWRITE,
}: ProxyOptions = {}): http.Server {
  const proxy = new RegistryProxy({ registries, log, admin, now, maxRewrite })
  const server = http.createServer((req, res) => {
    const ex = new Exchange(req, res, proxy.refusals)
    ex.guard(() => proxy.serve(ex))()
  })

  // CONNECT would make this a tunnel to anywhere
  server.on('connect', (_req, socket) => {
    // node hands over the bare socket: its errors (the client is gone) are ours to hear
    socket.on('error', () => socket.destroy())
    proxy.refusals.tunnel()
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
  })
  return server
}

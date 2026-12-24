// Registry proxy: the only thing a dependency-install container can reach.
// An install runs code the agent chose (install scripts, a lockfile it edited) and needs the
// package registry. Given the open network, that code could send the repository anywhere. Here
// it can only read from the configured registries: GET and HEAD, no credentials, no other host.
// The Go module proxy fetches a module it does not know from the module's own host, so a module
// path is a message to any host: Go is served only to an install the factory granted a list of
// modules, and only those modules (see `goRequest`).
// Runs in its own container, without the model key; no dependencies.
import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { createGunzip, createGzip } from 'node:zlib'

// what a package manager needs to send to read a registry; everything else stays behind
// (authorization and cookies above all: an install must not act as anyone at the registry).
// Of the encodings only gzip is asked for, and only when the client takes it: package metadata
// has to be read here (see below), and it is large enough that sending it plain is slow.
const FORWARDED = ['accept', 'user-agent', 'if-none-match', 'if-modified-since', 'range']
const NOT_PASSED_BACK = new Set([
  'set-cookie',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'trailer',
  'upgrade',
])
// Package metadata is small next to this; a larger JSON answer is passed on as it is. The same
// figure is the most an answer may be once decoded, and the most that is held for rewriting of
// all requests together: an install chooses which documents it asks for and how many at once,
// and must not be able to make the proxy hold more than its memory. What is held counts until it
// was sent, and is unpacked, rewritten and packed a piece at a time, never as a second copy.
export const MAX_REWRITE = 64 * 1024 * 1024

// a client that takes nothing of a held answer for this long is let go, and so is the answer
const SEND_IDLE_MS = 30_000

/** Pairs of what is replaced and what stands in its place. */
type Pairs = [from: string, to: string][]
type Needle = [from: Buffer, to: Buffer]

/** Pieces of bytes with every `[from, to]` replaced; a match may span pieces. */
export async function* replacing(
  pieces: AsyncIterable<Buffer> | Iterable<Buffer>,
  pairs: Pairs,
): AsyncGenerator<Buffer, void, undefined> {
  const needles = pairs.map(([from, to]): Needle => [Buffer.from(from), Buffer.from(to)])
  const longest = Math.max(1, ...needles.map(([from]) => from.length))
  let rest: Buffer = Buffer.alloc(0)
  function* replaced(last: boolean): Generator<Buffer, void, undefined> {
    const buf = rest
    // a match that begins later may not have come whole
    const end = last ? buf.length : Math.max(0, buf.length - longest + 1)
    const next = needles.map(([from]) => buf.indexOf(from))
    let at = 0
    for (;;) {
      let first = -1
      for (let i = 0; i < next.length; i++) {
        if (next[i] !== -1 && (next[i] as number) < at)
          next[i] = buf.indexOf((needles[i] as Needle)[0], at)
        // where two match, the one named first
        if (next[i] !== -1 && (first === -1 || (next[i] as number) < (next[first] as number)))
          first = i
      }
      if (first === -1 || (next[first] as number) >= end) break
      if ((next[first] as number) > at) yield buf.subarray(at, next[first])
      yield (needles[first] as Needle)[1]
      at = (next[first] as number) + (needles[first] as Needle)[0].length
    }
    if (end > at) yield buf.subarray(at, end)
    rest = buf.subarray(Math.max(at, end))
  }
  for await (const piece of pieces) {
    rest = Buffer.concat([rest, piece])
    yield* replaced(false)
  }
  yield* replaced(true)
}

export const DEFAULT_REGISTRIES = {
  npm: 'https://registry.npmjs.org',
  go: 'https://proxy.golang.org',
  // the Python index names its files at a second host
  pypi: 'https://pypi.org',
  pythonhosted: 'https://files.pythonhosted.org',
}

/** an object of a JSON text from outside: nothing is known of its fields until they are checked */
type JsonObject = Record<string, unknown>
const isObject = (v: unknown): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
/** `Array.isArray`, which makes `any[]` of an unknown */
const isList = (v: unknown): v is unknown[] => Array.isArray(v)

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

/** Says of a request whether it may make a grant. */
type Admin = (req: http.IncomingMessage) => boolean

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
/** Grants are made from inside the proxy's own container only (`docker exec`). */
export const fromLoopback: Admin = (req) => LOOPBACK.has(req.socket.remoteAddress ?? '')

export const ADMIN_HEADER = 'x-tiller-admin'
/** a secret shorter than this is not accepted as one */
export const ADMIN_TOKEN_MIN = 32
/**
 * Where the factory cannot enter the proxy's container (Kubernetes), it makes grants over the
 * network and proves itself with a secret only the two of them hold. An install has the same
 * address and no secret. With a secret, the secret is the only proof: a call from loopback
 * without it is refused like any other (in a pod loopback is also where a sidecar proxy hands on
 * what came over the network). Without one (a docker host) loopback is the proof; a secret
 * shorter than ADMIN_TOKEN_MIN is none.
 */
export function withAdminToken(token: unknown): Admin {
  const want = Buffer.from(String(token ?? ''))
  if (want.length < ADMIN_TOKEN_MIN) return fromLoopback
  return (req) => {
    const got = Buffer.from(String(req.headers[ADMIN_HEADER] ?? ''))
    return got.length === want.length && crypto.timingSafeEqual(got, want)
  }
}

/**
 * Who may make grants, from the proxy's environment. In a pod (`KUBERNETES_SERVICE_HOST`: the
 * kubelet sets it in every one) nobody can enter the container as the factory does on a docker
 * host, so without a usable secret nobody may: "loopback is the proof" would there be the word of
 * whatever else shares the pod's network (a service mesh sidecar hands on from loopback what came
 * over the network). The factory cannot make a grant without the secret either way.
 */
export function adminFrom(env: NodeJS.ProcessEnv): Admin {
  const token = env.TILLER_ADMIN_TOKEN
  const usable = String(token ?? '').length >= ADMIN_TOKEN_MIN
  if (!usable && env.KUBERNETES_SERVICE_HOST) return () => false
  return withAdminToken(token)
}

/** the name of a grant in an address: `/go/<grant>/…`. Random, made by the factory per install. */
const GRANT = /^tiller-install-[0-9a-f]{48}$/
// longer than any install runs (30 minutes); a grant is worth its own modules and nothing more
const GRANT_TTL_MS = 2 * 60 * 60 * 1000
const MAX_GRANTS = 1000
// refusals logged per minute, for each grant and for requests without one: an install that asks
// in a loop must not fill the disk
const REFUSALS_LOGGED = 60
const GRANT_IN_TEXT = /tiller-install-[0-9a-f]+/g
/** A grant's name is what makes a request the install's: never in a log or an answer. */
export const withoutGrant = (text: string): string =>
  text.replace(GRANT_IN_TEXT, 'tiller-install-…')

// what a Host header may be: it is written into every file URL of a package document
const HOST = /^[A-Za-z0-9._:[\]-]{1,255}$/

/** what can be asked of anything that was thrown: also null, a string, an object of no class */
const fieldsOf = (e: unknown): { stack?: unknown; code?: unknown; name?: unknown } =>
  typeof e === 'object' && e !== null ? e : {}

/** An exception as the log names it: its kind and where it was thrown, not its message. */
export function thrown(e: unknown): string {
  try {
    const { stack, code, name } = fieldsOf(e)
    const at = String(stack ?? '')
      .split('\n')
      .filter((line) => /^\s+at /.test(line))
      .slice(0, 3)
      .map((line) => line.trim())
    return withoutGrant([code ?? name ?? typeof e, ...at].join(' ')).slice(0, 400)
  } catch {
    return 'an exception that cannot be read'
  }
}

/** at most `max` calls pass per minute; the next one that passes is told how many did not */
function perMinute(max: number, now: () => number): () => number | undefined {
  let since = Number.NEGATIVE_INFINITY
  let passed = 0
  let dropped = 0
  return () => {
    const at = now()
    if (at - since >= 60_000) {
      since = at
      passed = 0
    }
    if (passed >= max) {
      dropped++
      return undefined
    }
    passed++
    const missed = dropped
    dropped = 0
    return missed
  }
}
const MAX_MODULES = 50_000

const GO_ELEMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/
/** A Go module path as go.mod writes it: elements of plain characters, none that is `.` or `..`. */
export const isGoModulePath = (path: unknown): path is string =>
  typeof path === 'string' &&
  path.length <= 500 &&
  path.split('/').every((e) => GO_ELEMENT.test(e) && !e.endsWith('.'))

/**
 * A path or version as the Go proxy protocol writes it (`!x` for `X`) back to its own spelling;
 * null when it is not such a spelling (an upper-case letter, a `!` before anything else).
 */
export function goUnescape(text: string): string | null {
  if (/[A-Z]/.test(text) || /!(?![a-z])/.test(text)) return null
  return text.replace(/!([a-z])/g, (_, c: string) => c.toUpperCase())
}

/**
 * What a list is compared by: the module without its major version. `example.com/m/v2` is at the
 * host of `example.com/m`, so an upgrade across a major version reaches no new host.
 */
export const goRoot = (module: string): string => module.replace(/\/v[0-9]+$/, '')

// Released versions only: a branch or a commit is a free text sent to the module's host. Of build
// metadata Go itself writes `+incompatible` and nothing else.
const GO_RELEASE = /^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+incompatible)?$/
// what looks like a pseudo-version (a timestamp, then a revision) is one, in Go's own shape:
// vX.0.0-yyyymmddhhmmss-<12 hex>, vX.Y.Z-pre.0.yyyymmddhhmmss-…, vX.Y.Z-0.yyyymmddhhmmss-…
const GO_TIMESTAMP = /(^|[.-])[0-9]{14}-/
const GO_PSEUDO =
  /^v[0-9]+\.[0-9]+\.[0-9]+-(?:(?:[0-9A-Za-z.-]+\.)?0\.)?[0-9]{14}-[0-9a-f]{12}(\+incompatible)?$/
const GO_VERSION_MAX = 128
/** A version (in its own spelling) the proxy passes on: short, released, a pseudo-version only as Go writes it. */
export const isGoVersion = (v: unknown): boolean =>
  typeof v === 'string' &&
  v.length <= GO_VERSION_MAX &&
  GO_RELEASE.test(v) &&
  (!GO_TIMESTAMP.test(v.slice(v.indexOf('-') + 1)) || GO_PSEUDO.test(v))
const GO_SUMDB = '/sumdb/sum.golang.org/'
// a tile of the checksum tree: numbers only, no module in it
const GO_TILE = /^tile\/[0-9]+\/(data|[0-9]+)\/(x[0-9]{3}\/)*[0-9]{3}(\.p\/[0-9]+)?$/
/** Why a request is refused, in words: never empty, so a check of `refused` tells the two apart. */
interface Refused {
  refused: `${string} ${string}`
}
/** What a request to the Go proxy names: a module, or none (null). */
interface Named {
  module: string | null
  refused?: undefined
}
const NOT_GO: Refused = {
  refused:
    'not a request of the Go module protocol for a module by its released version (list, latest, info, mod, zip)',
}

/**
 * Which module a request to the Go proxy names. `path` is what follows `/go/<grant>`.
 * `{ module }`: that one (null: none, the checksum tree's own files); `{ refused }`: not a request
 * a `go` command makes. Nothing is decoded or normalised on the way upstream, so only paths that
 * need neither pass: no `%`, no query, no `..`, no empty element.
 */
export function goRequest(path: string): Named | Refused {
  if (/[%?#\\]|\/\/|\/\.\.?(\/|$)/.test(path)) return NOT_GO
  const named = (module: string, version: string | undefined): Named | Refused => {
    const m = goUnescape(module)
    if (m === null || !isGoModulePath(m)) return NOT_GO
    // `@latest` and `@v/list` name no version
    if (version !== undefined && !isGoVersion(goUnescape(version))) return NOT_GO
    return { module: m }
  }
  if (path.startsWith(GO_SUMDB)) {
    const rest = path.slice(GO_SUMDB.length)
    if (rest === 'supported' || rest === 'latest' || GO_TILE.test(rest)) return { module: null }
    const lookup = /^lookup\/(.+)@([^@/]+)$/.exec(rest)
    return lookup ? named(lookup[1] as string, lookup[2]) : NOT_GO
  }
  const m = /^\/(.+)\/@(?:latest|v\/list|v\/([^/]+)\.(?:info|mod|zip))$/.exec(path)
  return m ? named(m[1] as string, m[2]) : NOT_GO
}

/** What one install may read of Go. */
interface Grant {
  /** the modules, by `goRoot` */
  go: Set<string>
  expires: number
  /** its own limit of logged refusals */
  logged: () => number | undefined
  label: string
}

/** The registry's side of one request, once there is one. */
interface Call {
  answer?: http.IncomingMessage
  up?: http.ClientRequest
}

/** A callback of one request, wrapped: what it throws ends that request and nothing else. */
type Guard = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A) => R | undefined

/** Where the pieces of an answer come from, and what they go through on the way to the client. */
type Source = () => Iterable<Buffer> | AsyncIterable<Buffer>
type Step = NodeJS.ReadWriteStream | ((pieces: AsyncIterable<Buffer>) => AsyncIterable<Buffer>)

interface ProxyOptions {
  registries?: Record<string, string>
  log?: (line: string) => void
  admin?: Admin
  now?: () => number
  maxRewrite?: number
}

/**
 * The proxy as an http server (not listening yet). `registries`: name → upstream, served at
 * `/<name>/…`; the one named `go` is a Go module proxy and is served by grant only. `admin` says
 * which requests may make a grant.
 */
export function createRegistryProxy({
  registries = DEFAULT_REGISTRIES,
  log: write = console.log,
  admin = fromLoopback,
  now = Date.now,
  // the most that is held to be rewritten (tests make it small)
  maxRewrite = MAX_REWRITE,
}: ProxyOptions = {}): http.Server {
  // a line that cannot be written must not undo what it is about
  const log = (line: string) => {
    try {
      write(line)
    } catch {
      // nowhere to say it
    }
  }
  const upstreams = new Map(Object.entries(registries).map(([name, url]) => [name, new URL(url)]))
  /** grant → the Go modules its install may read (by `goRoot`) and when it ends */
  const grants = new Map<string | undefined, Grant>()
  /**
   * Registries name files by absolute URL (npm tarballs in package metadata, PyPI files at a
   * second host, redirects), and package managers fetch exactly that. The install cannot reach
   * those hosts: every URL of a configured registry is pointed back at this proxy.
   */
  const backTo = (host: string | undefined): Pairs =>
    [...upstreams].map(([name, url]) => [
      `${url.origin}${url.pathname.replace(/\/$/, '')}/`,
      `http://${host}/${name}/`,
    ])
  const pointBack = (text: string, host: string | undefined) =>
    // a function: in a string `$` would have a meaning
    backTo(host).reduce((out, [from, to]) => out.replaceAll(from, () => to), text)
  let forwarded = 0
  let refused = 0
  /** bytes of answers held for rewriting, of all requests */
  let holding = 0
  const loggedOfNoGrant = perMinute(REFUSALS_LOGGED, now)
  const loggedFailures = perMinute(REFUSALS_LOGGED, now)
  const grantOf = (url: string) => {
    const g = grants.get(/^\/go\/(tiller-install-[0-9a-f]+)/.exec(url)?.[1])
    return g && g.expires > now() ? g : undefined
  }
  const refuse = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    reason: string,
    headers: http.OutgoingHttpHeaders = {},
  ) => {
    refused++
    // a path is echoed in some reasons: the grant's name in it stays out of logs and answers
    const why = withoutGrant(reason)
    const grant = grantOf(req.url ?? '')
    const missed = (grant ? grant.logged : loggedOfNoGrant)()
    if (missed !== undefined)
      log(
        `refused ${status}${grant ? ` [install ${grant.label}]` : ''}: ${why}${missed ? ` (${missed} refusals before it not logged)` : ''}`,
      )
    res.writeHead(status, { 'content-type': 'text/plain', ...headers })
    res.end(`registry proxy: ${why}\n`)
  }

  /**
   * `POST /admin/installs` `{ token, go: [module paths] }`: what one install may read of Go.
   * `DELETE /admin/installs/<token>`: that install is over.
   */
  const adminCall = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: string,
    guard: Guard,
  ) => {
    const json = (status: number, body: { ok: true } | { error: string }) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const ended = /^\/admin\/installs\/(tiller-install-[0-9a-f]+)$/.exec(url)?.[1]
    if (req.method === 'DELETE' && ended) {
      req.resume()
      // gone already (its time ran out, the proxy started again) is the same end
      if (grants.delete(ended)) log('install ended: its grant is revoked')
      return json(200, { ok: true })
    }
    if (req.method !== 'POST' || url !== '/admin/installs') {
      req.resume()
      return json(404, { error: 'no such call' })
    }
    const chunks: Buffer[] = []
    let size = 0
    req.on(
      'data',
      guard((c: Buffer) => {
        size += c.length
        if (size <= 8 * 1024 * 1024) chunks.push(c)
      }),
    )
    req.on('error', () => res.destroy())
    const grant = () => {
      try {
        if (size > 8 * 1024 * 1024) throw new Error('grant too large')
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!isObject(body)) throw new Error('not a JSON object')
        const { token, go } = body
        if (typeof token !== 'string' || !GRANT.test(token)) throw new Error('not a grant name')
        if (!isList(go) || go.length > MAX_MODULES) throw new Error('go: not a module list')
        // one bad entry refuses the grant: a list read wrongly must not pass as a shorter one
        const modules = go.map((m) => {
          if (isGoModulePath(m)) return m
          throw new Error(
            `go: not a module path: ${typeof m === 'string' ? m.slice(0, 80) : `a ${typeof m}`}`,
          )
        })
        const at = now()
        for (const [name, g] of grants) if (g.expires <= at) grants.delete(name)
        // a grant in its time is an install that may be running: none is dropped for a new one
        if (grants.size >= MAX_GRANTS && !grants.has(token)) {
          log(`grant refused: ${MAX_GRANTS} installs hold one`)
          return json(503, {
            error: `${MAX_GRANTS} installs hold a grant of Go modules, none of them ended or older than two hours: no more are made`,
          })
        }
        grants.set(token, {
          go: new Set(modules.map(goRoot)),
          expires: at + GRANT_TTL_MS,
          logged: perMinute(REFUSALS_LOGGED, now),
          // tells one install's lines from another's, and is no use in an address
          label: crypto.createHash('sha256').update(token).digest('hex').slice(0, 8),
        })
        log(`install granted: ${go.length} Go modules`)
        return json(200, { ok: true })
      } catch (e) {
        return json(400, { error: withoutGrant(e instanceof Error ? e.message : 'refused') })
      }
    }
    req.on('end', guard(grant))
  }

  /**
   * A request under `/go`: the rest of its path for the upstream, or why it is refused. Without a
   * grant in the address nothing of Go is served: an install of a repository without Go has none.
   */
  const goPath = (rest: string): { path: string; refused?: undefined } | Refused => {
    const m = /^\/(tiller-install-[0-9a-f]+)(\/.*)$/.exec(rest)
    const grant = m && grants.get(m[1])
    if (!grant || grant.expires <= now())
      return {
        refused:
          'Go modules are served only to an install of a repository whose sandbox profile has a Go toolchain (no grant in this address)',
      }
    const asked = goRequest(m[2] as string)
    if (asked.refused) return asked
    if (asked.module !== null && !grant.go.has(goRoot(asked.module)))
      return {
        refused: `Go module ${asked.module.slice(0, 120)} is not in a go.mod or go.sum of the base commit: an install reads only the modules the repository already names`,
      }
    return { path: m[2] as string }
  }

  /**
   * One request. `call.answer` is the registry's answer once there is one, for whoever has to end
   * the request; `guard` wraps every callback that runs after this function returned.
   */
  const serve = (req: http.IncomingMessage, res: http.ServerResponse, call: Call, guard: Guard) => {
    const url = req.url ?? ''
    if (url.startsWith('/admin/')) {
      if (admin(req)) return adminCall(req, res, url, guard)
      req.resume()
      return refuse(req, res, 403, 'grants are not made from here')
    }
    req.resume()
    if (req.method === 'GET' && url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(
        JSON.stringify({
          ok: true,
          registries: [...upstreams.keys()],
          forwarded,
          refused,
          installs: grants.size,
        }),
      )
    }
    // reading only: a write to a registry is a way to publish what the install can see
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return refuse(req, res, 405, `${req.method} is not allowed: registries are read-only here`, {
        allow: 'GET, HEAD',
      })
    const match = /^\/([a-z0-9-]+)(\/.*)$/.exec(url)
    const target = match && upstreams.get(match[1] as string)
    // origin-form paths under a configured registry only: no absolute URLs (proxy use), no traversal
    // biome-ignore-start lint/style/noNonNullAssertion: split gives at least one piece
    if (!match || !target || url.includes('..'))
      return refuse(
        req,
        res,
        404,
        `${url.split('?')[0]!.slice(0, 80)} is not a configured registry`,
      )
    // biome-ignore-end lint/style/noNonNullAssertion: split gives at least one piece
    let path = match[2] as string
    if (match[1] === 'go') {
      const go = goPath(path)
      // 404: what a `go` command reads as "no such module", and prints the reason of
      if (go.refused) return refuse(req, res, 404, go.refused)
      path = go.path
    }
    const { host } = req.headers
    if (host !== undefined && !HOST.test(host)) return refuse(req, res, 400, 'not a host name')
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
      guard((answer: http.IncomingMessage) => {
        call.answer = answer
        forwarded++
        // the registry's cookies stay behind, and so do headers about its connection to us,
        // which say nothing about ours to the client
        const rest = Object.fromEntries(
          Object.entries(answer.headers).filter(([name]) => !NOT_PASSED_BACK.has(name)),
        )
        // a redirect within the registries stays within the proxy
        if (typeof rest.location === 'string') rest.location = pointBack(rest.location, host)
        // package metadata (JSON) and index pages (HTML) carry the file URLs
        const json = /json|html/i.test(String(answer.headers['content-type'] ?? ''))
        const size = Number(answer.headers['content-length'] ?? 0)
        const encoding = String(answer.headers['content-encoding'] ?? 'identity')
        const readable = encoding === 'identity' || encoding === 'gzip'
        // Held whole to be rewritten, as long as it is small enough for that, counted as it
        // comes (an answer in chunks names no length). One that turns out larger, or that comes
        // while the proxy already holds as much as it may, is passed on as it is from there on.
        // undefined: that piece was taken
        const chunks: (Buffer | undefined)[] = []
        let held = 0
        let passing = false
        const letGo = () => {
          holding -= held
          held = 0
          chunks.length = 0
        }
        // cut off on the way: the client's answer ends there too, whichever way it is passed on
        answer.on('error', () => {
          letGo()
          res.destroy()
        })
        // a client that left: nothing is read or held for it any longer
        res.on('close', () => {
          letGo()
          answer.destroy()
        })
        if (!json || !readable || req.method === 'HEAD' || size > maxRewrite) {
          res.writeHead(answer.statusCode ?? 502, rest)
          return answer.pipe(res)
        }
        /** what is held, each piece let go once it was taken */
        const taking = function* () {
          for (let i = 0; i < chunks.length; i++) {
            const c = chunks[i] as Buffer
            chunks[i] = undefined
            yield c
            // nothing is held any more for a client that left meanwhile
            const size = Math.min(held, c.length)
            held -= size
            holding -= size
          }
        }
        /** at the client's pace: nothing piles up in the answer to it */
        const send = (...through: [Source, ...Step[]]) => {
          res.setTimeout(SEND_IDLE_MS, () => {
            if (held > 0) res.destroy()
          })
          // broken off, both ends are destroyed: there is nobody to be told
          // (node's types name each number of steps on its own: one stands for any here)
          pipeline(...(through as [Source, Step]), res).catch(() => res.destroy())
        }
        const data = (c: Buffer) => {
          if (passing) return
          if (held + c.length <= maxRewrite && holding + c.length <= maxRewrite) {
            chunks.push(c)
            held += c.length
            holding += c.length
            return
          }
          passing = true
          answer.off('data', onData)
          answer.pause()
          res.writeHead(answer.statusCode ?? 502, rest)
          send(async function* () {
            yield* taking()
            yield c
            yield* answer
          })
        }
        const onData = guard(data)
        answer.on('data', onData)
        /** why what is held cannot be unpacked, or undefined: all of it is tried, nothing kept */
        const unpackable = async () => {
          let size = 0
          try {
            await pipeline(
              function* () {
                yield* chunks
              },
              createGunzip(),
              async (plain) => {
                for await (const c of plain) {
                  size += c.length
                  // decoded it may be no larger than what is rewritten: a small answer that
                  // unpacks to gigabytes is not unpacked
                  if (size > maxRewrite) throw new Error('too large')
                }
              },
            )
          } catch {
            return size > maxRewrite
              ? "the registry's answer is too large to read here once unpacked"
              : 'unreadable answer from the registry'
          }
        }
        const rewritten = async () => {
          const {
            'content-length': _n,
            'content-encoding': _e,
            'transfer-encoding': _t,
            ...headers
          } = rest
          const why = encoding === 'gzip' ? await unpackable() : undefined
          if (res.destroyed) return
          if (why) {
            letGo()
            return refuse(req, res, 502, why)
          }
          if (gzip) headers['content-encoding'] = 'gzip'
          res.writeHead(answer.statusCode ?? 502, headers)
          send(
            taking,
            ...(encoding === 'gzip' ? [createGunzip()] : []),
            (pieces) => replacing(pieces, backTo(host)),
            ...(gzip ? [createGzip()] : []),
          )
        }
        const end = () => {
          if (passing) return
          rewritten().catch(
            guard((e: unknown) => {
              throw e
            }),
          )
        }
        answer.on('end', guard(end))
      }),
    )
    call.up = up
    up.on(
      'error',
      guard((e: NodeJS.ErrnoException) => {
        if (res.headersSent) res.destroy()
        else refuse(req, res, 502, `upstream error: ${e.code ?? e.message}`)
      }),
    )
    up.end()
  }

  const server = http.createServer((req, res) => {
    const call: Call = {}
    let over = false
    // An exception while a request was served ends that request, never the process: every install's
    // grant is in its memory. Answered 500, or cut off when its answer has begun.
    const failed = (e: unknown) => {
      over = true
      const missed = loggedFailures()
      if (missed !== undefined)
        log(`failed: ${thrown(e)}${missed ? ` (${missed} failures before it not logged)` : ''}`)
      try {
        call.answer?.destroy()
        call.up?.destroy()
        if (res.headersSent || res.destroyed) res.destroy()
        else refuse(req, res, 500, 'internal error')
      } catch {
        res.destroy()
      }
    }
    const guard: Guard =
      (fn) =>
      (...args) => {
        if (over) return
        try {
          return fn(...args)
        } catch (e) {
          failed(e)
        }
      }
    // an error event without a listener is an exception of the process
    res.on('error', () => res.destroy())
    guard(serve)(req, res, call, guard)
  })

  // CONNECT would make this a tunnel to anywhere
  server.on('connect', (_req, socket) => {
    // node hands over the bare socket: its errors (the client is gone) are ours to hear
    socket.on('error', () => socket.destroy())
    refused++
    log('refused 403: CONNECT')
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
  })
  return server
}

// The last line, for an exception no request's guard caught: said in the log, and the process goes
// on. Usually one that is unsure of its state had better start again. Here a restart loses more:
// every install's grant is in this memory, and a request left undone passes on nothing
// that was not checked.
// Set once it listens: what fails before that ends the process, as it should.
function keepServing(log: (line: string) => void = console.error) {
  const logged = perMinute(REFUSALS_LOGGED, Date.now)
  // a promise nobody caught arrives here too (node raises it as an exception)
  process.on('uncaughtException', (e) => {
    try {
      const missed = logged()
      if (missed !== undefined)
        log(
          `registry proxy: exception outside a request: ${thrown(e)}${missed ? ` (${missed} before it not logged)` : ''}`,
        )
    } catch {
      // nowhere to say it
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const registries = process.env.TILLER_REGISTRIES
    ? registriesFrom(process.env.TILLER_REGISTRIES)
    : DEFAULT_REGISTRIES
  const port = Number(process.env.PORT ?? 8081)
  const adminToken = process.env.TILLER_ADMIN_TOKEN
  const inPod = Boolean(process.env.KUBERNETES_SERVICE_HOST)
  if (String(adminToken ?? '').length < ADMIN_TOKEN_MIN && (adminToken || inPod))
    console.error(
      `registry proxy: TILLER_ADMIN_TOKEN is ${adminToken ? `shorter than ${ADMIN_TOKEN_MIN} characters and is not used` : 'not set'}: ${inPod ? 'no grant can be made, so no install is served Go modules (the key TILLER_REGISTRY_ADMIN_TOKEN of the Secret tiller-secrets)' : 'grants can be made from inside this container only'}`,
    )
  const server = createRegistryProxy({
    registries,
    admin: adminFrom(process.env),
  })
  server.listen(port, '0.0.0.0', () => {
    keepServing()
    console.log(`registry proxy: :${port} → ${Object.keys(registries).join(', ')}`)
  })
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => server.close(() => process.exit(0)))
}

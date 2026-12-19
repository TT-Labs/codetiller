import { createHash, timingSafeEqual } from 'node:crypto'
import { identityOf, trustedPeer } from '@codetiller/core'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import type { ApiEnv, ServerContext } from './context.js'
import { benchmarkRoutes } from './routes/benchmarks.js'
import { compareRoutes } from './routes/compare.js'
import { runRoutes } from './routes/runs.js'
import { taskRoutes } from './routes/tasks.js'

/**
 * HTTP API, mounted at /api. Route modules are chained so `AppType` carries every route for the
 * typed web client (hono/client). New areas (live runs, reviews, datasets) = new route module here.
 */
export function createApi(ctx: ServerContext) {
  return (
    new Hono<ApiEnv>()
      .basePath('/api')
      .use(knownHost(ctx.hosts))
      .use(signIn(ctx))
      .use(sameOriginWrites)
      .get('/health', (c) => c.json({ ok: true }))
      // who the server takes this caller for: the page shows who is signed in
      .get('/session', (c) => c.json({ person: c.get('person') ?? null, via: c.get('via') }))
      .route('/tasks', taskRoutes(ctx))
      .route('/benchmarks', benchmarkRoutes(ctx))
      .route('/runs', runRoutes(ctx))
      .route('/compare', compareRoutes(ctx))
  )
}

/**
 * The API listens on localhost, so any web page the user visits could POST to it. Writes must be
 * JSON (a cross-site form can't send it without a CORS preflight, which we never answer) and,
 * when the browser sends an Origin, come from this host.
 */
const originHost = (origin: string) => {
  try {
    return new URL(origin).host
  } catch {
    return null // e.g. `Origin: null` from sandboxed frames
  }
}

export const TOKEN_HEADER = 'x-tiller-token'
const digest = (s: string) => createHash('sha256').update(s).digest()

/** the Node request behind the call, as @hono/node-server hands it over; undefined = none */
const incoming = (c: Context) =>
  (
    c.env as
      | { incoming?: { socket?: { remoteAddress?: string }; rawHeaders?: string[] } }
      | undefined
  )?.incoming

/** the peer of the connection; undefined = not a socket */
const peerAddress = (c: Context) => incoming(c)?.socket?.remoteAddress

/**
 * Every occurrence of a header as it arrived (latin1, as Node reads the bytes). Node and fetch
 * would join repeated ones with `, `; the identity must arrive once.
 */
function headerValues(c: Context, name: string): string[] {
  const raw = incoming(c)?.rawHeaders
  if (!raw) {
    const v = c.req.header(name)
    return v === undefined ? [] : [v]
  }
  const want = name.toLowerCase()
  const out: string[] = []
  for (let i = 0; i + 1 < raw.length; i += 2)
    if (raw[i]?.toLowerCase() === want) out.push(raw[i + 1] ?? '')
  return out
}

/**
 * Who is calling, reads included (transcripts and diffs are the repository's code). In order:
 * the person the authenticating proxy names in its header (`server.auth.proxy`), believed only
 * on a connection from a `trusted` address and ignored from anywhere else; then the shared
 * token, for the API and automation. Neither = refused. With neither configured (tests) the API
 * is open.
 */
export const signIn = (ctx: Pick<ServerContext, 'token' | 'proxy'>): MiddlewareHandler<ApiEnv> => {
  const want = ctx.token ? digest(ctx.token) : undefined
  const proxy = ctx.proxy
  const trusted = proxy ? trustedPeer(proxy.trusted) : () => false
  return async (c, next) => {
    if (proxy && trusted(peerAddress(c))) {
      const id = identityOf(headerValues(c, proxy.header))
      // a header the trusted proxy sent wrong signs nobody in, the token neither
      if (id && 'refused' in id)
        return c.json({ ok: false, error: `unauthorized: ${id.refused}` }, 401)
      if (id) {
        c.set('person', id.person)
        c.set('via', 'proxy')
        return next()
      }
    }
    if (want) {
      const got = c.req.header(TOKEN_HEADER)
      // compared as digests: equal length, constant time
      if (got && timingSafeEqual(digest(got), want)) {
        c.set('via', 'token')
        return next()
      }
    } else if (!proxy) {
      c.set('via', 'open')
      return next()
    }
    const error = proxy
      ? 'unauthorized: sign in through the proxy in front of the factory (or send the API token)'
      : 'unauthorized: open the link `tiller ui` printed'
    return c.json({ ok: false, error }, 401)
  }
}

/**
 * Answer only to the names this server is reached by. A page on another site can point a
 * hostname of its own at 127.0.0.1 (DNS rebinding) and would then be same-origin with the API.
 */
export const knownHost = (hosts: string[] | undefined): MiddlewareHandler => {
  if (!hosts) return (_c, next) => next()
  const known = new Set(hosts)
  return async (c, next) => {
    if (!known.has(c.req.header('host') ?? ''))
      return c.json({ ok: false, error: 'unknown host' }, 403)
    return next()
  }
}

const sameOriginWrites: MiddlewareHandler = async (c, next) => {
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return next()
  const json = c.req.header('content-type')?.startsWith('application/json')
  const origin = c.req.header('origin')
  const host = c.req.header('host')
  if (!json || (origin !== undefined && originHost(origin) !== host))
    return c.json({ ok: false, error: 'cross-origin or non-JSON write rejected' }, 403)
  return next()
}

export type AppType = ReturnType<typeof createApi>

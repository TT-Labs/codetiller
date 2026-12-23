import { createHash, timingSafeEqual } from 'node:crypto'
import {
  identityOf,
  MCP_HEADER,
  MCP_MARK,
  McpWrites,
  mcpSettings,
  mcpWriteAllowed,
  trustedPeer,
} from '@codetiller/core'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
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
      .use(bodySize)
      .use(signIn(ctx))
      .use(sameOriginWrites)
      .use(mcpGate(ctx))
      .get('/health', (c) => c.json({ ok: true }))
      // who the server takes this caller for: the page shows who is signed in. An MCP client
      // (the call is marked and the gate let it in) also learns what it may do
      .get('/session', (c) => {
        const session = { person: c.get('person') ?? null, via: c.get('via') }
        if (!c.get('mcp')) return c.json(session)
        const { tools, write_calls_per_day, create_task } = ctx.mcp ?? mcpSettings(undefined)
        return c.json({ ...session, mcp: { tools, write_calls_per_day, create_task } })
      })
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

/**
 * The largest body the API reads. Every write is a small JSON object; the longest text in one (a
 * task's body, a message to the agent) has 20 000 characters, which escaped is well under this.
 */
export const BODY_MAX = 256 * 1024

/** before sign-in and the MCP gate, which reads the body: nobody makes the server hold more */
const bodySize = bodyLimit({
  maxSize: BODY_MAX,
  onError: (c) =>
    c.json({ ok: false, error: `the request body is over ${BODY_MAX / 1024} KiB` }, 413),
})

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
 * What the body of a write through MCP may carry, by route; a key not listed, known or not, is
 * refused. A caller that may have read injected text must not choose the model, the config or
 * the branch of a task, nor skip its preflight, the overlap wait or the preflight's questions.
 */
const MCP_BODY_KEYS: { path: RegExp; what: string; keys: ReadonlySet<string> }[] = [
  { path: /^\/api\/tasks$/, what: 'a new task', keys: new Set(['title', 'body', 'repo']) },
  { path: /\/enqueue$/, what: 'an enqueue', keys: new Set(['message']) },
]

/**
 * Calls of an MCP client, marked `x-tiller-via: mcp` (tiller.yaml `server.mcp`). Without the
 * marker a call passes as before. With it: refused when MCP is off, when signed in through the
 * proxy rather than with the token, for a read without `read` (`GET /api/session` excepted: it
 * tells the client what it may do) or a write without `write` in
 * `tools`, for a write other than the few an MCP client may make (`mcpWriteAllowed`) or one
 * whose body carries a key not in `MCP_BODY_KEYS`, for a new task with `create_task: off`, and
 * once the token's writes of the UTC day
 * reach `write_calls_per_day`. Every write let through counts, whatever the factory then answers.
 * The routes learn from `mcp` that the call came this way.
 */
export const mcpGate = (ctx: Pick<ServerContext, 'store' | 'mcp'>): MiddlewareHandler<ApiEnv> => {
  const settings = ctx.mcp ?? mcpSettings(undefined)
  const writes = new McpWrites(ctx.store.sql)
  return async (c, next) => {
    const marks = headerValues(c, MCP_HEADER)
    if (marks.length === 0) {
      c.set('mcp', false)
      return next()
    }
    if (marks.length > 1 || marks[0]?.trim().toLowerCase() !== MCP_MARK)
      return c.json({ ok: false, error: `${MCP_HEADER} must be ${MCP_MARK}, once` }, 400)
    const refuse = (why: string, status: 403 | 429 = 403) =>
      c.json({ ok: false, error: `refused for MCP: ${why}` }, status)
    if (!settings.enabled)
      return refuse('MCP clients are off on this factory (tiller.yaml server.mcp.enabled)')
    if (c.get('via') === 'proxy')
      return refuse('an MCP client signs in with the API token, not through the proxy')
    const read = c.req.method === 'GET' || c.req.method === 'HEAD'
    if (read) {
      // the session is how a client learns what it may do: answered whatever `tools` says
      if (!settings.tools.includes('read') && c.req.path !== '/api/session')
        return refuse('reads are not among the MCP tools (tiller.yaml server.mcp.tools)')
    } else {
      if (!settings.tools.includes('write'))
        return refuse('writes are not among the MCP tools (tiller.yaml server.mcp.tools)')
      if (!mcpWriteAllowed(c.req.method, c.req.path))
        return refuse(
          `${c.req.method} ${c.req.path} is a human's: an MCP client may create, enqueue and cancel tasks, import issues and sync pull requests`,
        )
      if (c.req.path === '/api/tasks' && settings.create_task === 'off')
        return refuse(
          'creating tasks is off for MCP clients (tiller.yaml server.mcp.create_task: off); a person creates them, or turns it on with issue or local',
        )
      // the body is read once and kept for the route
      const allowed = MCP_BODY_KEYS.find((b) => b.path.test(c.req.path))
      if (allowed) {
        const list = [...allowed.keys].join(', ')
        const body: unknown = await c.req.json().catch(() => ({}))
        if (typeof body !== 'object' || body === null || Array.isArray(body))
          return refuse(`the body of ${allowed.what} is a JSON object with ${list} only`)
        const other = Object.keys(body).filter((k) => !allowed.keys.has(k))
        if (other.length)
          return refuse(
            `${allowed.what} takes ${list} only; ${other.map((k) => JSON.stringify(k)).join(', ')} is a human's to send`,
          )
      }
      // counted per token: a digest, so the table never holds the token
      const token = digest(c.req.header(TOKEN_HEADER) ?? '').toString('hex')
      if (!writes.take(token, settings.write_calls_per_day))
        return refuse(
          `the ${settings.write_calls_per_day} writes a day of this token (tiller.yaml server.mcp.write_calls_per_day) are used up; more after 00:00 UTC`,
          429,
        )
    }
    c.set('mcp', true)
    return next()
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

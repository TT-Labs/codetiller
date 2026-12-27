// The gateway as an http server: which requests are served, and in what order they are checked.
import { isUtf8 } from 'node:buffer'
import http from 'node:http'
import type { Duplex } from 'node:stream'
import { type Admin, fromLoopback, isObject, type Log, safely } from './common.ts'
import { BodyRefused, BodyRoom, readBody } from './gateway-body.ts'
import { type Guard, type Upstream, UpstreamCall } from './gateway-call.ts'
import { Charge, type Quote } from './gateway-charge.ts'
import { tooDeep } from './gateway-checks.ts'
import { credential } from './gateway-headers.ts'
import { IN_FLIGHT_FACTOR, LIMITS, MAX_VALUES } from './gateway-limits.ts'
import { mayThink, mostOutput, worstCase, worstInput } from './gateway-prices.ts'
import {
  type Endpoint,
  OPENAI_UPSTREAM,
  PROVIDERS,
  type Provider,
  providerOf,
} from './gateway-providers.ts'
import { Replies } from './gateway-replies.ts'
import { adminCall, type Run, Runs, runFrom } from './gateway-runs.ts'
import { said, thrown } from './gateway-text.ts'
import type { Api } from './gateway-usage.ts'

interface GatewayOptions {
  upstream: string
  /** the Anthropic key; without one /v1 answers 503 and no run on an Anthropic model opens */
  key?: string
  local?: string
  openai?: { key?: string; upstream?: string }
  log?: Log
  admin?: Admin
  maxBody?: number
  bodyDeadlineMs?: number
  startWaitMs?: number
  endWaitMs?: number
  cutNoticedMs?: number
  maxAnswer?: number
  closeGraceMs?: number
  closedKeptMs?: number
  /** the directory where the runs are written down, for the gateway after a restart */
  stateDir?: string
}

/** a request being served: what an exception does to it */
interface Call {
  failed: (e: unknown) => void
}

/** the base URL of a local model server: http(s), no credentials, no query; throws otherwise */
export function localUpstream(raw: string) {
  const url = new URL(raw)
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`local upstream must be http or https, not ${url.protocol}`)
  if (url.username || url.password) throw new Error('local upstream must carry no credentials')
  if (url.search || url.hash) throw new Error('local upstream must be a base URL only')
  return url
}

/** where the calls of each API go; an API that is missing here is not configured */
function upstreamsOf({
  upstream,
  key,
  local,
  openai,
}: GatewayOptions): Partial<Record<Api, Upstream>> {
  const localUrl = local ? localUpstream(local) : undefined
  const openaiKey = openai?.key
  return {
    anthropic: key
      ? {
          url: new URL(upstream),
          base: '',
          credential: (headers) => credential(key, headers['anthropic-beta']),
        }
      : undefined,
    // a local server gets no key: the gateway has none for it, and the agent's is stripped
    local: localUrl && { url: localUrl, base: localUrl.pathname.replace(/\/+$/, '') },
    openai: openaiKey
      ? {
          url: new URL(openai?.upstream ?? OPENAI_UPSTREAM),
          base: '',
          credential: () => ({ authorization: `Bearer ${openaiKey}` }),
        }
      : undefined,
  }
}

/** what a request that may be sent again in a moment is told */
const again = (seconds: number) => ({ 'x-should-retry': 'true', 'retry-after': String(seconds) })

/** Serves the requests of agents, and of the factory under /admin/. */
class Gateway {
  private readonly upstreams: Partial<Record<Api, Upstream>>
  private readonly admin: Admin
  private readonly limits: typeof LIMITS
  private readonly replies: Replies
  private readonly runs: Runs
  /** a run of a grant, by what this gateway serves */
  private readonly runOf = (grant: unknown, at: number) =>
    runFrom(grant, at, {
      anthropic: !!this.upstreams.anthropic,
      local: !!this.upstreams.local,
      openai: !!this.upstreams.openai,
    })
  private readonly room: BodyRoom

  constructor(options: GatewayOptions) {
    this.upstreams = upstreamsOf(options)
    this.admin = options.admin ?? fromLoopback
    // the limits, for an installation (maxBody: TILLER_MAX_BODY_MB) and for tests
    this.limits = {
      maxBody: options.maxBody ?? LIMITS.maxBody,
      bodyDeadlineMs: options.bodyDeadlineMs ?? LIMITS.bodyDeadlineMs,
      startWaitMs: options.startWaitMs ?? LIMITS.startWaitMs,
      endWaitMs: options.endWaitMs ?? LIMITS.endWaitMs,
      cutNoticedMs: options.cutNoticedMs ?? LIMITS.cutNoticedMs,
      maxAnswer: options.maxAnswer ?? LIMITS.maxAnswer,
      closeGraceMs: options.closeGraceMs ?? LIMITS.closeGraceMs,
      closedKeptMs: options.closedKeptMs ?? LIMITS.closedKeptMs,
    }
    this.replies = new Replies(safely(options.log ?? console.log))
    this.runs = new Runs(this.limits, this.replies.log, this.runOf, options.stateDir)
    this.room = new BodyRoom(this.limits.maxBody)
  }

  /** one request, and what is thrown while it is served */
  request(req: http.IncomingMessage, res: http.ServerResponse) {
    let over = false
    const call: Call = { failed: (e) => this.replies.crashed(res, e) }
    // once: what the callbacks of a failed request still say is not listened to
    const failed = (e: unknown) => {
      if (over) return
      over = true
      try {
        call.failed(e)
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
    this.serve(req, res, call, guard).catch(failed)
  }

  /** refuse a connection node hands over as a bare socket */
  refuseSocket(socket: Duplex, what: string, answer: string) {
    // its errors (the client is gone) are ours to hear
    socket.on('error', () => socket.destroy())
    this.replies.note(undefined, `refused 403: ${what}`)
    socket.end(answer)
  }

  /**
   * One request. `call.failed(e)` is what an exception does to it; it is replaced as there is more
   * to undo. `guard` wraps every callback that runs outside this function's own promise.
   */
  private async serve(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    call: Call,
    guard: Guard,
  ) {
    const url = req.url ?? ''
    if (req.method === 'GET' && url === '/healthz') {
      // Anyone who reaches the port may ask, an agent too: it says that the gateway is up and
      // nothing else. Where its upstreams are (a local model server's address), and how many runs
      // it serves, is in its log and in the factory's listing of runs.
      res.writeHead(200, { 'content-type': 'application/json' })
      return void res.end(JSON.stringify({ ok: true }))
    }
    if (url.startsWith('/admin/') && this.admin(req))
      return adminCall(this.runs, this.runOf, this.replies.log, req, res)
    const to = this.route(req, res)
    if (!to) return void req.resume()
    const { run, provider, endpoint, upstream } = to
    call.failed = (e) => this.replies.crashed(res, e, run)
    const room = this.room.forRequest(run)
    const received = await this.body(req, res, run, room, guard)
    if (!received) return
    const method = req.method ?? ''
    // a GET is passed on as it came
    const checked = method === 'POST' ? this.check(res, to, received) : { body: received }
    if (!checked) return
    const sending = { run, provider, endpoint, method, headers: req.headers, ...checked }
    const forward = new UpstreamCall(sending, res, guard, this.limits, this.replies)
    call.failed = (e) => forward.failed(e)
    forward.start(upstream, room.release)
  }

  /** Where a request may go, and for which run; undefined: it was refused, before any of its body. */
  private route(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = req.url ?? ''
    const refuse = (...args: [status: number, why: string, run?: Run]) =>
      void this.replies.refuse(res, ...args)
    if (url.startsWith('/admin/'))
      return refuse(403, 'run administration is not reachable from here')
    // a websocket would be a channel the gateway cannot read: no protocol switch, on any route
    if (req.headers.upgrade !== undefined)
      return refuse(403, 'protocol upgrades (websockets) are not served')
    // origin-form paths of the allowed endpoints only: no absolute URLs (proxy use), no traversal
    const provider = providerOf(url)
    const endpoint = provider.endpoint(req.method ?? '', url)
    if (!endpoint || url.includes('..')) {
      const path = url.split('?', 1).join('').slice(0, 80)
      return refuse(403, `${req.method} ${path} is not an allowed model API call`)
    }
    const upstream = this.upstreams[provider.api]
    if (!upstream) return refuse(503, provider.notConfigured ?? 'not configured')
    const run = this.runs.of(req)
    if (!run) return refuse(401, 'no open run for this key')
    // a run on a model of one of these goes there only, and no other run goes there
    for (const { api, apart } of PROVIDERS) {
      const its = api === 'local' ? run.local : api === 'openai' && run.openai
      if (apart && its !== (provider.api === api))
        return refuse(403, its ? apart.only : apart.notFor, run)
    }
    return { run, provider, endpoint, upstream }
  }

  /** The body of a request, whole and held within the limits; undefined: it was refused. */
  private async body(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    run: Run,
    room: ReturnType<BodyRoom['forRequest']>,
    guard: Guard,
  ): Promise<Buffer | undefined> {
    const refuse = (...args: [status: number, why: string, headers?: http.OutgoingHttpHeaders]) =>
      void this.replies.refuse(res, args[0], args[1], run, args[2])
    const { maxBody, bodyDeadlineMs } = this.limits
    // Before any of the body is read: a run has so many requests in flight, and the bodies held
    // in memory have a size, of one run and of all.
    const most = run.max_parallel * IN_FLIGHT_FACTOR
    if (run.in_flight >= most || Number(req.headers['content-length'] ?? 0) > maxBody) {
      req.resume()
      return run.in_flight >= most
        ? refuse(429, `more than ${most} requests in flight`, again(1))
        : refuse(413, 'body too large')
    }
    run.in_flight++
    res.on('close', () => {
      run.in_flight--
      room.release()
    })
    let body: Buffer
    try {
      const { hold } = room
      body = await readBody(req, {
        limit: maxBody,
        values: MAX_VALUES,
        hold,
        deadline_ms: bodyDeadlineMs,
      })
    } catch (e) {
      room.release()
      const { status, message } =
        e instanceof BodyRefused ? e : new BodyRefused(400, 'the body could not be read')
      if (status === 503)
        return room.ofRun
          ? refuse(429, 'too much of this run in flight: its request bodies', again(1))
          : refuse(503, 'the gateway is busy: request bodies of all runs', again(1))
      if (status !== 408) return refuse(status, message)
      // the rest of a body that is late is not waited for: the connection ends with the answer
      res.on(
        'finish',
        guard(() => req.destroy()),
      )
      return refuse(status, message, { connection: 'close' })
    }
    // decoded as it is, an invalid byte becomes a character of three: the body would grow on its
    // way upstream, past what was held room for
    if (req.method === 'POST' && !isUtf8(body)) return refuse(400, 'body is not UTF-8')
    // the run may have been closed, or run out, while the body came: its report is made, and
    // nothing more goes upstream in its name
    if (this.runs.of(req) !== run)
      return void this.replies.refuse(res, 401, 'no open run for this key')
    return body
  }

  /**
   * A POST's body checked: as it goes on, and what a model call that costs is charged by;
   * undefined: it was refused.
   */
  private check(
    res: http.ServerResponse,
    { run, provider, endpoint }: { run: Run; provider: Provider; endpoint: Endpoint },
    received: Buffer,
  ): { body: Buffer; charge?: Charge } | undefined {
    const refuse = (status: number, why: string) => void this.replies.refuse(res, status, why, run)
    let parsed: unknown
    try {
      parsed = JSON.parse(received.toString('utf8'))
    } catch {
      return refuse(403, 'body is not JSON')
    }
    if (!isObject(parsed)) return refuse(403, 'body is not a JSON object')
    const { why, images } = provider.check(parsed)
    if (why) return refuse(403, why)
    if (!provider.checksDepth && tooDeep(parsed)) return refuse(400, 'body nested too deep')
    // What goes upstream is what was checked, never the bytes as received: with a key given
    // twice JSON.parse keeps the last, the model API might read the first.
    let body: Buffer
    try {
      body = Buffer.from(JSON.stringify(provider.outgoing(parsed, run, endpoint.billed)))
    } catch {
      // a backstop: every route caps the depth before this
      return refuse(400, 'body cannot be serialized (nested too deep)')
    }
    const { model } = parsed
    // never made a string of: an object from the body may have a `toString` that is no function
    if (model !== undefined && typeof model !== 'string')
      return refuse(400, 'model is not a string')
    const price = provider.price(run, model)
    if (model === undefined || !price)
      return refuse(403, `model ${said(model)} is not allowed for this run`)
    if (!endpoint.billed) return { body }
    const asked = parsed[provider.mostTokens]
    const { bytes, fields } = provider.input(received.length, body)
    const charge = this.reserve(res, run, {
      model,
      price,
      cutOff: provider.cutOff,
      reserve: worstCase(bytes, asked, price, images, fields),
      input_reserve: worstInput(bytes, price, images, fields),
      most_output: mostOutput(asked),
      streamed: parsed.stream === true,
      may_think: mayThink(model, parsed.thinking),
      sent: body.length,
    })
    return charge && { body, charge }
  }

  /** Hold back what a model call can cost; undefined: the run may not make it now. */
  private reserve(res: http.ServerResponse, run: Run, quote: Quote): Charge | undefined {
    const refuse = (...args: [status: number, why: string, headers?: http.OutgoingHttpHeaders]) =>
      void this.replies.refuse(res, args[0], args[1], run, args[2])
    if (run.spent_usd >= run.budget_usd) {
      run.budget_hit = true
      const digits = run.budget_usd < 0.1 ? 4 : 2
      const spent = `$${run.spent_usd.toFixed(digits)} of $${run.budget_usd.toFixed(digits)}`
      return refuse(402, `the budget of this run is spent (${spent})`)
    }
    if (run.active >= run.max_parallel)
      return refuse(429, `more than ${run.max_parallel} requests at once`, again(1))
    // One request alone may take a run over its budget, by its own cost at most. Requests
    // beside it may not: they wait until what is in flight has been counted.
    if (run.active > 0 && run.spent_usd + run.reserved_usd + quote.reserve > run.budget_usd)
      return refuse(429, 'close to the budget: one request at a time', again(2))
    const { runs, replies, limits } = this
    try {
      return new Charge(runs, run, quote, limits.cutNoticedMs, (line) => replies.note(run, line))
    } catch (e) {
      // what is not written down would be free after a restart
      replies.note(run, `failed to write down a reservation: ${thrown(e)}`)
      return refuse(503, 'the gateway cannot write down what the call may cost', again(5))
    }
  }
}

/**
 * The gateway as an http server (not listening yet). `upstream` is where calls go, `key` what
 * they carry. `local`: base URL of an OpenAI-compatible model server served at /local/v1 without
 * a key; absent = that route answers 503. `openai`: `{ key, upstream }` of the OpenAI API served at
 * /openai/v1; without a key that route answers 503. `admin` says which requests may open and
 * close runs.
 */
export function createGateway(options: GatewayOptions) {
  const gateway = new Gateway(options)
  const server = http.createServer((req, res) => gateway.request(req, res))
  // CONNECT would make this a tunnel to anywhere
  server.on('connect', (_req, socket) =>
    gateway.refuseSocket(socket, 'CONNECT', 'HTTP/1.1 403 Forbidden\r\n\r\n'),
  )
  // nor a websocket: a channel the gateway would pass without reading
  server.on('upgrade', (_req, socket) =>
    gateway.refuseSocket(
      socket,
      'protocol upgrade',
      'HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n',
    ),
  )
  // a request whose headers or body do not come is not waited for (node's own: 60 s and 300 s)
  server.headersTimeout = 10_000
  server.requestTimeout = (options.bodyDeadlineMs ?? LIMITS.bodyDeadlineMs) + 10_000
  return server
}

// One request on its way upstream, and its answer on the way back.
import http from 'node:http'
import https from 'node:https'
import type { Readable, Transform } from 'node:stream'
import { isObject } from './common.ts'
import type { Came, Charge, EndedBy } from './gateway-charge.ts'
import { answerHeaders, bodyDecoder, requestHeaders } from './gateway-headers.ts'
import type { Endpoint, Provider } from './gateway-providers.ts'
import type { Replies } from './gateway-replies.ts'
import type { Run } from './gateway-runs.ts'
import { usageTap } from './gateway-usage.ts'

/**
 * Seconds a `retry-after` header asks to wait: a number of seconds or an HTTP date; undefined
 * when there is none or it does not read.
 */
export function retryAfterSeconds(value: string | string[] | undefined, now = Date.now()) {
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  if (/^\d+(\.\d+)?$/.test(raw.trim())) return Math.ceil(Number(raw.trim()))
  const at = Date.parse(raw)
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000))
}

/**
 * A 429 answer of the model API that is its rate limit, a wait that passes: it says how long
 * (`retry-after`) or carries the API's rate-limit headers. A 429 that says the account is out of
 * credit (`insufficient_quota`, OpenAI) is no wait: no retry would pass it.
 */
export function isRateLimit(headers: http.IncomingHttpHeaders, body: string) {
  if (/insufficient_quota/.test(body ?? '')) {
    try {
      const said: unknown = JSON.parse(body)
      const error = isObject(said) ? said.error : undefined
      if (isObject(error) && [error.type, error.code].includes('insufficient_quota')) return false
    } catch {
      // not JSON: the headers decide
    }
  }
  return Object.keys(headers).some((name) => {
    const lower = name.toLowerCase()
    return (
      lower === 'retry-after' ||
      lower.startsWith('x-ratelimit-') ||
      lower.startsWith('anthropic-ratelimit-')
    )
  })
}

/** the most of a 429's body that is read to tell its kind */
const LIMIT_BODY_MAX = 64 * 1024

/**
 * The model API's own rate limit (a 429 from upstream, not one of the gateway's): counted per
 * run, with the `retry-after` of the last one, and whether the run's last model call ended on
 * one. The factory reads that as "the run was cut off by the rate limit", which is more reliable
 * than the agent's final text. A 429's body is read (alongside its way to the agent, decoded:
 * `plainBody`) to tell a rate limit from an account out of credit; it is counted once it has been
 * read. `guard` wraps the callbacks: what they throw ends the call, not the process.
 */
export function noteRateLimit(
  run: Run,
  answer: http.IncomingMessage,
  billed: boolean,
  plainBody: Readable,
  guard: Guard,
) {
  const status = answer.statusCode ?? 502
  if (status !== 429) {
    if (billed) run.rate_limited_last = false
    // a later answer that succeeds: the limit has passed, its wait with it
    if (status < 300) run.retry_after_s = undefined
    return
  }
  const chunks: Buffer[] = []
  let size = 0
  plainBody.on(
    'data',
    guard((c: Buffer) => {
      if (size >= LIMIT_BODY_MAX) return
      chunks.push(c)
      size += c.length
    }),
  )
  plainBody.on(
    'end',
    guard(() => {
      const limited = isRateLimit(answer.headers, Buffer.concat(chunks).toString('utf8'))
      if (billed) run.rate_limited_last = limited
      if (!limited) return
      run.rate_limited++
      run.retry_after_s = retryAfterSeconds(answer.headers['retry-after'])
    }),
  )
}

/**
 * The upstream API turned the gateway's key away (401, never one of the gateway's own): counted
 * per run, and whether its last model call ended on one. Such a call is billed nothing and is no
 * answered request, so without this a run on a dead key would read as one that asked nothing.
 */
function noteRefusedKey(run: Run, status: number | undefined, billed: boolean) {
  if (status === 401) run.key_refused++
  if (billed) run.key_refused_last = status === 401
}

/** wraps a callback: what it throws ends the call it belongs to, not the process */
export type Guard = <A extends unknown[]>(fn: (...args: A) => unknown) => (...args: A) => void

/** Where the calls of one API go, and what they carry there. */
export interface Upstream {
  url: URL
  /** the path every call's own is put after */
  base: string
  /** the headers with the gateway's key; none for a server that gets no key */
  credential?: (headers: http.IncomingHttpHeaders) => Record<string, string>
}

export interface CallLimits {
  startWaitMs: number
  endWaitMs: number
  maxAnswer: number
}

/** a checked request, ready to go upstream */
export interface Checked {
  run: Run
  provider: Provider
  endpoint: Endpoint
  method: string
  headers: http.IncomingHttpHeaders
  /** as checked, for a POST */
  body: Buffer
  /** for a model call that costs */
  charge?: Charge
}

/**
 * One request on its way upstream and its answer on the way back. A model call that costs
 * (`charge`) is counted once, whatever ends it.
 */
export class UpstreamCall {
  private readonly to: Checked
  private readonly res: http.ServerResponse
  private readonly guard: Guard
  private readonly limits: CallLimits
  private readonly replies: Replies
  /** the request to the upstream, and whether it was handed over whole */
  private up: http.ClientRequest | undefined
  private sentUp = false
  /** the answer once it began, and its body as it is read (decoded) */
  private answer: http.IncomingMessage | undefined
  private decoder: Transform | null | undefined
  private source: Readable | undefined
  /** what is counted of the answer; until `tap` is set nothing of its usage is read */
  private ok = false
  private came: Came | undefined
  /** the agent hung up; what the gateway still reads the answer for, and until when */
  private gone = false
  private reading: 'start' | 'end' | undefined
  private wait: NodeJS.Timeout | undefined

  constructor(
    to: Checked,
    res: http.ServerResponse,
    guard: Guard,
    limits: CallLimits,
    replies: Replies,
  ) {
    this.to = to
    this.res = res
    this.guard = guard
    this.limits = limits
    this.replies = replies
    to.charge?.endWith(
      guard(() => {
        this.end('closed')
        res.destroy()
      }),
    )
  }

  /** send it; `sent` is called when the body is no longer held */
  start(upstream: Upstream, sent: () => void) {
    const { res, guard } = this
    const { charge, provider, endpoint, method, body } = this.to
    // before the request goes upstream: an agent that leaves before the answer begins is seen too
    res.on(
      'close',
      guard(() => {
        // a body that waited for the agent to read is read on
        this.source?.resume()
        if (!charge?.open || this.gone) return
        this.gone = true
        this.readOn()
      }),
    )
    const { url, base, credential } = upstream
    const headers = requestHeaders(this.to.headers, provider.takesHeader)
    const up = (url.protocol === 'http:' ? http : https).request(
      {
        protocol: url.protocol,
        host: url.hostname,
        port: url.port || (url.protocol === 'http:' ? 80 : 443),
        method,
        path: `${base}${endpoint.path}`,
        // the body was read whole: send it with its length
        headers: {
          ...headers,
          host: url.host,
          ...credential?.(headers),
          'content-length': body.length,
          'accept-encoding': 'identity',
        },
      },
      guard((answer: http.IncomingMessage) => this.answered(answer, Boolean(credential))),
    )
    this.up = up
    up.on('finish', sent)
    up.on(
      'error',
      guard((e: NodeJS.ErrnoException) => this.broken(e)),
    )
    if (charge) charge.began = Date.now()
    up.end(body)
    this.sentUp = true
  }

  /**
   * What an exception does to the call. Nothing is owed for a request that did not go out, or that
   * the model API refused. Any other is charged as an answer cut off; where even that cannot be
   * worked out, its reservation.
   */
  failed(e: unknown) {
    const { charge, run } = this.to
    const owed = this.sentUp && (!this.answer || this.ok)
    try {
      if (owed) this.count('failed')
    } catch {
      // settled below
    }
    clearTimeout(this.wait)
    if (owed) charge?.settleReserved()
    else charge?.settle()
    this.decoder?.destroy()
    this.answer?.destroy()
    this.up?.destroy()
    this.replies.crashed(this.res, e, run)
  }

  private count(by: EndedBy) {
    clearTimeout(this.wait)
    this.to.charge?.count(by, this.came)
  }

  /** end the call now and count it: the run is closed, or the gateway reads on no longer */
  private end(by: EndedBy) {
    this.count(by)
    ;(this.answer ?? this.up)?.destroy()
  }

  /** the connection to the upstream failed */
  private broken(e: NodeJS.ErrnoException) {
    const { res } = this
    // after its answer began (one that is no HTTP further on), that is counted as cut off
    if (this.answer) this.count('upstream')
    else this.to.charge?.settle()
    // ended by the gateway itself, or nobody is there to be told
    if (res.destroyed) return
    if (res.headersSent) res.destroy()
    else
      this.replies.refuse(res, 502, `upstream error: ${e.code ?? e.message}`, this.to.run, {
        'x-should-retry': 'true',
      })
  }

  /**
   * After the agent hung up: read on for what tells the cost, or end the call. A stream is read
   * to its first usage (what it took in) and cut there: nobody reads what it would write. A
   * JSON answer is read to its end (where its usage is). Called when the agent leaves and with
   * every chunk after.
   */
  private readOn() {
    const { charge } = this.to
    if (!charge?.open) return
    const tap = this.came?.tap
    if (charge.quote.cutOff !== 'estimate') return tap ? this.end('agent') : undefined
    // nothing more to learn: an answer that failed, or one that said its last usage
    if (tap && (!this.ok || tap.finished())) return this.end('agent')
    const stream = tap ? tap.stream : charge.quote.streamed
    const want = !stream ? 'end' : !tap?.seen() ? 'start' : undefined
    if (!want) return this.end('agent')
    if (want === this.reading) return
    this.reading = want
    clearTimeout(this.wait)
    this.wait = setTimeout(
      this.guard(() => this.end('agent')),
      want === 'start' ? this.limits.startWaitMs : this.limits.endWaitMs,
    )
  }

  private answered(answer: http.IncomingMessage, keyed: boolean) {
    const { res, guard } = this
    const { charge, run } = this.to
    this.ok = (answer.statusCode ?? 502) < 300
    this.answer = answer
    if (keyed) noteRefusedKey(run, answer.statusCode, Boolean(charge))
    // the body as plain bytes: what the usage is counted from and what the agent gets
    const decoder = bodyDecoder(answer.headers['content-encoding'])
    this.decoder = decoder
    if (decoder === undefined) {
      // An answer that cannot be read is not passed on: its usage could not be counted, and
      // the agent would get a body its headers no longer describe. A billed call that was
      // answered is charged the most it can have cost.
      answer.destroy()
      if (this.ok) charge?.settleReserved()
      else charge?.settle()
      if (res.destroyed) return
      const why = 'the answer came in an encoding the gateway does not read'
      return this.replies.refuse(res, 502, why, run)
    }
    // from the start: a decoder's error without a listener is an exception of the process
    decoder?.on('error', () => {})
    const body = decoder ? answer.pipe(decoder) : answer
    noteRateLimit(run, answer, Boolean(charge), body, guard)
    if (!res.destroyed) res.writeHead(answer.statusCode ?? 502, answerHeaders(answer.headers))
    // cut off on the way, or a body that does not decode
    const onBroken = (fn: () => void) => {
      answer.on('error', guard(fn))
      decoder?.on('error', guard(fn))
    }
    if (charge) this.follow(answer, body, onBroken)
    else this.pass(answer, body, onBroken)
  }

  /**
   * decoded, an answer has a size the model API's own bytes do not tell: past `maxAnswer` it is
   * cut, for the agent and upstream
   */
  private sizeCheck() {
    let size = 0
    return (c: Buffer) => {
      size += c.length
      return size > this.limits.maxAnswer
    }
  }

  /** an answer that costs nothing: passed on as it is */
  private pass(answer: http.IncomingMessage, body: Readable, onBroken: (fn: () => void) => void) {
    const tooLarge = this.sizeCheck()
    // the agent's answer ends where this one does
    const cut = () => {
      answer.destroy()
      this.res.destroy()
    }
    onBroken(cut)
    body.on(
      'data',
      this.guard((c: Buffer) => {
        if (tooLarge(c)) cut()
      }),
    )
    body.pipe(this.res)
  }

  /** an answer that is charged: passed on at the agent's pace, its usage read on the way */
  private follow(answer: http.IncomingMessage, body: Readable, onBroken: (fn: () => void) => void) {
    const { res, guard } = this
    const tooLarge = this.sizeCheck()
    const tap = usageTap(answer.headers['content-type'], this.to.provider.api)
    const came: Came = { ok: this.ok, tap, got: 0 }
    this.source = body
    this.came = came
    if (this.gone) this.readOn()
    body.on(
      'data',
      guard((c: Buffer) => {
        if (tooLarge(c)) {
          this.end('limit')
          return res.destroy()
        }
        tap.write(c)
        if (this.gone) return this.readOn()
        came.got += c.length
        // an agent that reads slowly slows the model API down: nothing piles up here
        if (!res.write(c)) {
          body.pause()
          res.once(
            'drain',
            guard(() => body.resume()),
          )
        }
      }),
    )
    body.on(
      'end',
      guard(() => {
        this.count('end')
        res.end()
      }),
    )
    // what was seen until then is what gets counted
    onBroken(() => {
      this.count('upstream')
      res.destroy()
    })
  }
}

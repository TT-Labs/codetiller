// One request to the registry proxy and its answer: how it is refused, and how it ends when
// something throws.
import type http from 'node:http'
import { type Log, type Logged, perMinute, REFUSALS_LOGGED, thrownAs } from './common.ts'
import { type Grant, type Grants, withoutGrant } from './registry-grants.ts'

/** An exception as the log names it: its kind and where it was thrown, not its message. */
export const thrown = (e: unknown): string =>
  thrownAs(e, (line) => withoutGrant(line).slice(0, 400))

/** The refusals and failures of all requests: counted, and logged so many a minute. */
export class Refusals {
  count = 0
  readonly #log: Log
  readonly #grants: Grants
  readonly #loggedOfNoGrant: Logged
  readonly #loggedFailures: Logged

  constructor(log: Log, grants: Grants, now: () => number) {
    this.#log = log
    this.#grants = grants
    this.#loggedOfNoGrant = perMinute(REFUSALS_LOGGED, now)
    this.#loggedFailures = perMinute(REFUSALS_LOGGED, now)
  }

  /** `why` is without a grant's name */
  refused(url: string, status: number, why: string) {
    this.count++
    this.#say(this.#grants.of(url), status, why)
  }

  /** a CONNECT: it names no path, so no grant */
  tunnel() {
    this.count++
    this.#say(undefined, 403, 'CONNECT')
  }

  #say(grant: Grant | undefined, status: number, why: string) {
    const missed = (grant ? grant.logged : this.#loggedOfNoGrant)()
    if (missed !== undefined)
      this.#log(
        `refused ${status}${grant ? ` [install ${grant.label}]` : ''}: ${why}${missed ? ` (${missed} refusals before it not logged)` : ''}`,
      )
  }

  failed(e: unknown) {
    const missed = this.#loggedFailures()
    if (missed !== undefined)
      this.#log(`failed: ${thrown(e)}${missed ? ` (${missed} failures before it not logged)` : ''}`)
  }
}

export class Exchange {
  readonly req: http.IncomingMessage
  readonly res: http.ServerResponse
  readonly url: string
  /** the registry's side, once there is one, for whoever has to end the request */
  up?: http.ClientRequest
  answer?: http.IncomingMessage
  readonly #refusals: Refusals
  #over = false

  constructor(req: http.IncomingMessage, res: http.ServerResponse, refusals: Refusals) {
    this.req = req
    this.res = res
    this.url = req.url ?? ''
    this.#refusals = refusals
    // an error event without a listener is an exception of the process
    res.on('error', () => res.destroy())
  }

  /**
   * A callback of this request, wrapped: what it throws ends this request and nothing else. Every
   * callback that runs after the request's handler returned goes through it.
   */
  guard<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R | undefined {
    return (...args) => {
      if (this.#over) return
      try {
        return fn(...args)
      } catch (e) {
        this.#failed(e)
      }
    }
  }

  refuse(status: number, reason: string, headers: http.OutgoingHttpHeaders = {}) {
    // a path is echoed in some reasons: the grant's name in it stays out of logs and answers
    const why = withoutGrant(reason)
    this.#refusals.refused(this.url, status, why)
    this.res.writeHead(status, { 'content-type': 'text/plain', ...headers })
    this.res.end(`registry proxy: ${why}\n`)
  }

  json(status: number, body: object) {
    this.res.writeHead(status, { 'content-type': 'application/json' })
    this.res.end(JSON.stringify(body))
  }

  // An exception while a request was served ends that request, never the process: every install's
  // grant is in its memory. Answered 500, or cut off when its answer has begun.
  #failed(e: unknown) {
    this.#over = true
    this.#refusals.failed(e)
    try {
      this.answer?.destroy()
      this.up?.destroy()
      if (this.res.headersSent || this.res.destroyed) this.res.destroy()
      else this.refuse(500, 'internal error')
    } catch {
      this.res.destroy()
    }
  }
}

// What the gateway answers by itself.
import type http from 'node:http'
import { type Log, perMinute, REFUSALS_LOGGED } from './common.ts'
import { OTHER_REASONS, REASON_MAX, REASONS_MAX } from './gateway-limits.ts'
import type { Run } from './gateway-runs.ts'
import { plain, thrown } from './gateway-text.ts'

const ERROR_TYPE: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'billing_error',
  403: 'permission_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
}

/** What the gateway itself says: to an agent, and in its log about what an agent did. */
export class Replies {
  readonly log: Log
  private readonly loggedOfNoRun = perMinute(REFUSALS_LOGGED)
  private readonly loggedFailures = perMinute(REFUSALS_LOGGED)
  constructor(log: Log) {
    this.log = log
  }

  /** log a line about what an agent did, unless its run (or the calls of no run) logged enough */
  note(run: Run | undefined, line: string) {
    const missed = (run ? run.logged : this.loggedOfNoRun)()
    if (missed !== undefined)
      this.log(missed ? `${line} (${missed} lines before it not logged)` : line)
  }

  refuse(
    res: http.ServerResponse,
    status: number,
    why_: string,
    run?: Run,
    headers: http.OutgoingHttpHeaders = {},
  ) {
    // a backstop: whatever a reason quotes, it stays one line of a bounded length
    const why = plain(why_, REASON_MAX)
    if (run) {
      run.refused++
      const reason = why.replace(/\$[\d.]+/g, '$…')
      // a run's report keeps so many reasons apart; the rest are counted together
      const apart =
        Object.hasOwn(run.reasons, reason) || Object.keys(run.reasons).length < REASONS_MAX
      const kept = apart ? reason : OTHER_REASONS
      run.reasons[kept] = (run.reasons[kept] ?? 0) + 1
    }
    // the reason only: never a body, never a header
    this.note(run, `refused ${status}${run ? ` [${run.label}]` : ''}: ${why}`)
    // shaped like the model API's own errors so a client shows the reason; never retried unless said so
    res.writeHead(status, {
      'content-type': 'application/json',
      'x-should-retry': 'false',
      ...headers,
    })
    const error = { type: ERROR_TYPE[status] ?? 'api_error', message: `gateway: ${why}` }
    res.end(`${JSON.stringify({ type: 'error', error })}\n`)
  }

  /**
   * An exception while a request was served ends that request, never the process: every run's key
   * and count is in its memory. It is answered 500, or cut off when its answer has begun.
   */
  crashed(res: http.ServerResponse, e: unknown, run?: Run) {
    // a limit of its own: an agent that is refused often must not keep a failure out of the log
    const missed = this.loggedFailures()
    if (missed !== undefined)
      this.log(
        `failed${run ? ` [${run.label}]` : ''}: ${thrown(e)}${missed ? ` (${missed} failures before it not logged)` : ''}`,
      )
    try {
      if (res.headersSent || res.destroyed) res.destroy()
      else this.refuse(res, 500, 'internal error', run)
    } catch {
      res.destroy()
    }
  }
}

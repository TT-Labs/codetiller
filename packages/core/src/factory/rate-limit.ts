import type { AgentResult } from '../agents/agent.js'
import type { GatewayUsage } from '../sandbox/gateway.js'
import type { WorkItems } from './items.js'
import { RATE_LIMITED, type Said, type WorkEvent } from './model.js'

/**
 * A write run cut off by the model API's rate limit (HTTP 429) is not a task failure: the task
 * goes back to QUEUED, and no run on that model starts before a back-off. Everything here is read
 * from the timeline, so a restarted worker keeps it: each cut-off run has one `state` entry
 * (run id set) of cause `rate_limited`, whose detail is the model and when runs on it may start
 * again. It says:
 *
 * - `model API rate limit on <model>; retrying at <ISO time> (retry <n> of <max>)`, or
 * - `model API rate limit on <model>; held until <ISO time>; <n> runs in a row cut off; enqueue
 *   again to retry` when the retries are used up (FAILED, as any other failed run), or
 * - `model API rate limit on <model>; held until <ISO time>; enqueue again to retry` when the task
 *   was moved elsewhere during the run (a restarted worker failed it): no retry follows.
 */

/** retries of a task after the rate limit cut off its run, in a row, before it is FAILED */
export const RATE_LIMIT_RETRIES = 5
/** the first back-off; doubles with each cut-off run in a row */
export const RATE_LIMIT_BACKOFF_S = 300
/** the longest back-off of the doubling (a `retry-after` of the model API may ask for longer) */
export const RATE_LIMIT_BACKOFF_MAX_S = 3600

/**
 * Claude Code's own error message when the model API refused it for the rate limit: what its
 * result event's text begins with
 */
const LIMIT_TEXTS = [
  // `API Error: Request rejected (429) · This request would exceed your account's rate limit…`
  /^API Error\b.*(\b429\b|rate.?limit)/i,
  // a subscription's usage limit: `Claude AI usage limit reached|1766224800`
  /^(Claude AI )?usage limit reached/i,
]

/**
 * Did the model API's rate limit end this run? Undefined when not; else how long it asked to
 * wait, if it said. The gateway's count decides when it has one (it saw the 429 answers
 * themselves). Without it (no gateway, or one older than the count), Claude Code's own error
 * message: only a result event with `is_error`, whose text is Claude Code's and not the agent's
 * (another harness's final text is the agent's prose, never read for this). Only a run that
 * ended in an error counts: one that ran into a limit of its own (turns, time, budget) ended on
 * that.
 */
export function rateLimited(
  agent: Pick<AgentResult, 'exit' | 'limit' | 'finalText' | 'result_is_error'>,
  usage: GatewayUsage | undefined,
  now = Date.now(),
): { retryAfterS?: number } | undefined {
  if (agent.exit !== 'error' || agent.limit) return undefined
  if (usage?.rate_limited_last !== undefined)
    return usage.rate_limited_last
      ? usage.retry_after_s !== undefined
        ? { retryAfterS: usage.retry_after_s }
        : {}
      : undefined
  if (!agent.result_is_error) return undefined
  const text = (agent.finalText ?? '').trimStart()
  if (!LIMIT_TEXTS.some((re) => re.test(text))) return undefined
  // the usage limit names when it resets (epoch seconds)
  const reset = /^(?:Claude AI )?usage limit reached\|(\d{9,11})/i.exec(text)?.[1]
  if (reset) return { retryAfterS: Math.max(0, Math.ceil(Number(reset) - now / 1000)) }
  return {}
}

/** The back-off after the `n`-th cut-off run in a row: doubling, at most an hour, at least what the API asked for. */
export function backoffSeconds(n: number, retryAfterS?: number): number {
  const doubling = Math.min(
    RATE_LIMIT_BACKOFF_S * 2 ** Math.max(0, n - 1),
    RATE_LIMIT_BACKOFF_MAX_S,
  )
  return Math.max(doubling, retryAfterS ?? 0)
}

/** the timeline entry of a cut-off run that will be retried */
export const retryEvent = (model: string, until: Date, n: number) =>
  rateLimitedEvent(
    model,
    until,
    `retrying at ${until.toISOString()} (retry ${n} of ${RATE_LIMIT_RETRIES})`,
  )

/** the timeline entry of a cut-off run whose task left the run meanwhile: nothing retries it */
export const notRetriedEvent = (model: string, until: Date) =>
  rateLimitedEvent(model, until, `held until ${until.toISOString()}; enqueue again to retry`)

/** the timeline entry of a cut-off run after which the retries are used up */
export const exhaustedEvent = (model: string, until: Date, n: number) =>
  rateLimitedEvent(
    model,
    until,
    `held until ${until.toISOString()}; ${n} runs in a row cut off; enqueue again to retry`,
  )

const rateLimitedEvent = (model: string, until: Date, what: string): Said<'rate_limited'> => ({
  text: `${RATE_LIMITED} on ${model}; ${what}`,
  cause: 'rate_limited',
  detail: { model, until: until.toISOString() },
})

/**
 * How many runs of the task in a row, up to now, the rate limit cut off: counted back from the
 * end of the timeline to the last run that was not cut off, or to the last time the task was
 * enqueued (a human asking again starts the count anew).
 */
export function cutOffStreak(events: WorkEvent[], cutOff: Set<string>): number {
  let n = 0
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as WorkEvent
    if (e.kind === 'enqueued') break
    if (e.kind !== 'run_started' || !e.run_id) continue
    if (!cutOff.has(e.run_id)) break
    n++
  }
  return n
}

/**
 * How many assessments (preflights) of the task in a row, the one just cut off included, the rate
 * limit cut off: their marks since the task was last enqueued. An assessment has no `run_started`
 * entry, and it only runs before the first write run.
 */
export function preflightCutOffStreak(events: WorkEvent[]): number {
  let n = 1
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as WorkEvent
    if (e.kind === 'enqueued' || e.kind === 'run_started') break
    if (e.cause === 'rate_limited' && e.run_id) n++
  }
  return n
}

/**
 * Which models are held back, until when, read from the timeline; a cache on top, kept by the
 * worker that writes the marks. Also which queued tasks the worker found held (so it does not
 * try them again before their time).
 */
export class RateLimits {
  private models: Map<string, number> | undefined
  private readonly tasks = new Map<string, { model: string; until: number }>()

  constructor(
    private readonly items: WorkItems,
    public now: () => number = Date.now,
  ) {}

  private holds(): Map<string, number> {
    if (this.models) return this.models
    const models = new Map<string, number>()
    for (const { detail } of this.items.rateLimitMarks()) {
      const { model } = detail
      const until = Date.parse(detail.until)
      if (Number.isNaN(until)) continue
      models.set(model, Math.max(models.get(model) ?? 0, until))
    }
    this.models = models
    return models
  }

  /** when runs on `model` may start again; undefined = now */
  until(model: string): number | undefined {
    const until = this.holds().get(model)
    return until !== undefined && until > this.now() ? until : undefined
  }

  /** runs on `model` wait until `until` (ms); the timeline mark is written by the caller */
  hold(model: string, until: number) {
    const holds = this.holds()
    holds.set(model, Math.max(holds.get(model) ?? 0, until))
  }

  /** the queued task `id` waits until `until` (ms) for `model`, the model of its next run */
  holdTask(id: string, model: string, until: number) {
    this.tasks.set(id, { model, until })
  }

  /** the hold of task `id` whose time has not come, whatever its model is now */
  heldUntil(id: string): { model: string; until: number } | undefined {
    const hold = this.tasks.get(id)
    if (!hold) return undefined
    if (hold.until > this.now()) return hold
    this.tasks.delete(id)
    return undefined
  }

  /**
   * The worker should not try task `id` yet: its hold has not run out and its next run is still
   * on the model it was held for (`modelOf`). A task moved to another model is let go.
   */
  async taskHeld(id: string, modelOf: (id: string) => Promise<string>): Promise<boolean> {
    const hold = this.heldUntil(id)
    if (!hold) return false
    let model: string | undefined
    try {
      model = await modelOf(id)
    } catch {
      // a config that does not load: the run says so when it starts
    }
    // still the same hold (not replaced meanwhile), on the same model
    if (model === hold.model) return true
    if (this.tasks.get(id) === hold) this.tasks.delete(id)
    return false
  }

  /** queued tasks the worker holds back: a foreground worker waits for them */
  heldTasks(): string[] {
    return [...this.tasks.keys()]
  }

  /** the task is no longer held (it ran, or left the queue) */
  release(id: string) {
    this.tasks.delete(id)
  }
}

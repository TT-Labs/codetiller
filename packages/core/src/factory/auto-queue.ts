import type { WorkItems } from './items.js'
import type { SecuritySettings } from './security.js'

/**
 * `security.queue: auto` (#84): which tasks the factory queues without a human, and the daily
 * limits that bound it per repository. A day is the UTC calendar day.
 */

/**
 * Sources whose tasks may be queued without a human: structured ones, whose text the factory
 * builds from fields it checked. Never `github` (issues): an issue's text is untrusted input.
 */
export const AUTO_QUEUE_SOURCES: readonly string[] = ['dependabot', 'code-scanning']

/** how the timeline marks a task the factory queued on its own (and how they are counted) */
export const AUTO_QUEUED = 'queued automatically'
/** how the timeline marks a task the factory did not queue on its own, and why */
export const NOT_AUTO_QUEUED = 'not queued automatically'

/** the daily limits of `security`, as the timeline names them */
export type DailyLimit = 'max_per_day' | 'max_cost_usd_per_day'

/**
 * How a "not queued" note on the timeline over a daily limit begins: the timeline has one such
 * note per task, limit and UTC day (the day of the note), whatever amount it names.
 */
export const limitNote = (repo: string, setting: DailyLimit) =>
  `${NOT_AUTO_QUEUED}: ${securitySetting(repo, setting)} `

/** the UTC calendar day of an ISO timestamp, `YYYY-MM-DD` */
export const utcDay = (iso: string) => iso.slice(0, 10)

/** the tiller.yaml path of one security setting of a repository, as the timeline names it */
export const securitySetting = (repo: string, key: keyof SecuritySettings) =>
  `tiller.yaml factory.repos.${repo}.security.${key}`

const usd = (n: number) => `$${n.toFixed(2)}`

/**
 * The least a capped run starts with, as a share of the budget it would get with the whole day
 * left (its config's budget, or the daily limit when that is smaller).
 */
export const DAILY_FLOOR = 0.5

/** What one repository's security tasks did on one UTC day. */
export class SecurityDay {
  /**
   * The budgets of the capped runs in flight, by task: money of the day that is given out and
   * not yet recorded as spent. In memory: one worker runs a working dir's queue, and after a
   * restart nothing is in flight.
   */
  private readonly reserved = new Map<string, { repo: string; usd: number }>()
  /**
   * repositories a run found too short of money to start today, and that day: nothing more is
   * queued for them that day (`limitReached`), or it would only come back
   */
  private readonly short = new Map<string, string>()
  /** queued tasks that found the rest of the day reserved, and the UTC day they found it so */
  private readonly waiting = new Map<string, string>()

  constructor(
    private readonly items: WorkItems,
    /** a reservation ended or shrank: the tasks that waited for it may start */
    private readonly freed: () => void = () => {},
  ) {}

  private get db() {
    return this.items.store.sql
  }

  /** today, by the store's clock */
  today() {
    return utcDay(this.db.now())
  }

  /** tasks of the repository the factory queued on its own on `day` */
  queued(repo: string, day: string): number {
    return (
      this.db.one<{ n: number }>(
        `SELECT COUNT(DISTINCT e.item_id) AS n FROM work_events e
           JOIN work_items i ON i.id = e.item_id
         WHERE i.repo = ? AND e.actor = 'factory' AND e.kind = 'enqueued'
           AND e.text LIKE ? AND substr(e.at, 1, 10) = ?`,
        repo,
        `${AUTO_QUEUED}%`,
        day,
      )?.n ?? 0
    )
  }

  /**
   * What the repository's security tasks (those of `AUTO_QUEUE_SOURCES`, queued by whoever) spent
   * on `day`: their runs, preflights, approaches and second readers, each counted on the UTC day its cost was
   * recorded (a run when it finished, `finished_at`; a run still going counts once it ends).
   */
  spent(repo: string, day: string): number {
    const sources = AUTO_QUEUE_SOURCES.map(() => '?').join(', ')
    const part = (table: string, at: string) =>
      `SELECT x.cost_usd AS c FROM ${table} x JOIN work_items i ON i.id = x.item_id
       WHERE i.repo = ? AND i.source IN (${sources}) AND substr(x.${at}, 1, 10) = ?`
    const args = [repo, ...AUTO_QUEUE_SOURCES, day]
    return (
      this.db.one<{ spent: number | null }>(
        `SELECT SUM(c) AS spent FROM (
           ${part('work_runs', 'finished_at')}
           UNION ALL ${part('work_preflights', 'created_at')}
           UNION ALL ${part('work_approaches', 'written_at')}
           UNION ALL ${part('work_reviews', 'created_at')})`,
        ...args,
        ...args,
        ...args,
        ...args,
      )?.spent ?? 0
    )
  }

  /**
   * Which limit keeps the repository from queueing one more task on its own today, and a
   * sentence for the timeline that names it; undefined = it may.
   */
  limitReached(
    repo: string,
    s: SecuritySettings,
    day = this.today(),
  ): { setting: DailyLimit; text: string } | undefined {
    if (s.max_per_day !== undefined) {
      const n = this.queued(repo, day)
      if (n >= s.max_per_day)
        return {
          setting: 'max_per_day',
          text: `${securitySetting(repo, 'max_per_day')} (${s.max_per_day}) reached: ${n} task(s) queued automatically on ${day} (UTC)`,
        }
    }
    if (s.max_cost_usd_per_day !== undefined) {
      const spent = this.spent(repo, day)
      if (spent >= s.max_cost_usd_per_day || this.short.get(repo) === day)
        return {
          setting: 'max_cost_usd_per_day',
          text: `${securitySetting(repo, 'max_cost_usd_per_day')} (${usd(s.max_cost_usd_per_day)}) spent: ${usd(spent)} on ${day} (UTC)`,
        }
    }
    return undefined
  }

  /**
   * What is not yet spent today of the repository's `max_cost_usd_per_day` (may be zero or
   * less), whatever of it runs in flight hold; undefined = the repository has no such limit.
   */
  unspent(repo: string, s: SecuritySettings): number | undefined {
    if (s.max_cost_usd_per_day === undefined) return undefined
    return s.max_cost_usd_per_day - this.spent(repo, this.today())
  }

  /**
   * What a run of task `id` may be given today of the repository's `max_cost_usd_per_day` (may
   * be zero or less): what is not spent, less the budgets of the other capped runs in flight.
   * Those count whatever day they started: a run's cost is recorded on the day it ends.
   * Undefined = the repository has no such limit.
   */
  left(repo: string, s: SecuritySettings, id?: string): number | undefined {
    const unspent = this.unspent(repo, s)
    if (unspent === undefined) return undefined
    let held = 0
    for (const [task, r] of this.reserved) if (task !== id && r.repo === repo) held += r.usd
    return unspent - held
  }

  /**
   * What a capped run of task `id` whose config allows `budget` is given now (no await between
   * this and `reserve`). A run given a sliver of its budget only spends it and fails, so it
   * starts with at least `DAILY_FLOOR` of what it would get on a fresh day, or not at all:
   * `spent` when what is not spent today is less than that (whatever is held: waiting would
   * never end), `held` when only what runs in flight hold keeps it below.
   */
  share(repo: string, s: SecuritySettings, id: string, budget: number): number | 'spent' | 'held' {
    const cap = s.max_cost_usd_per_day
    if (cap === undefined) return budget
    const floor = Math.min(budget, cap) * DAILY_FLOOR
    const unspent = cap - this.spent(repo, this.today())
    if (unspent <= 0 || unspent < floor) {
      this.short.set(repo, this.today())
      return 'spent'
    }
    const left = this.left(repo, s, id) ?? 0
    if (left <= 0 || left < floor) return 'held'
    return Math.min(left, budget)
  }

  /** Task `id` no longer waits for the day (a human queued it, or it was cancelled). */
  forget(id: string) {
    this.waiting.delete(id)
  }

  /**
   * Whether the worker leaves queued task `item` alone for now: it found the rest of the day
   * held (`wait`), and its next run is still one the factory started. A run a human has asked
   * for since is not capped, so it does not wait.
   */
  holdsBack(item: { id: string; source: string }): boolean {
    if (!this.waits(item.id)) return false
    if (this.startedByFactory(item)) return true
    this.waiting.delete(item.id)
    return false
  }

  /**
   * Task `id` has a run in flight with a budget of `usd` out of the repository's day (in place
   * of what it held before). Call it in the same tick as the `left` it was taken from.
   */
  reserve(id: string, repo: string, usd: number) {
    const before = this.reserved.get(id)
    this.reserved.set(id, { repo, usd })
    if (before && (before.repo !== repo || before.usd > usd)) this.wake()
  }

  /** The run of task `id` ended, or its cost is recorded: it holds nothing of the day any more. */
  release(id: string) {
    if (this.reserved.delete(id)) this.wake()
  }

  /** what the capped runs in flight hold, by task (for tests and the log) */
  reservations(): ReadonlyMap<string, { repo: string; usd: number }> {
    return this.reserved
  }

  /** Queued task `id` found the rest of the day reserved: it is not tried again before {@link wake} or the next day. */
  wait(id: string) {
    this.waiting.set(id, this.today())
  }

  /** whether queued task `id` still waits for a reservation to end (never across a day's end) */
  waits(id: string): boolean {
    const day = this.waiting.get(id)
    if (day === undefined) return false
    if (day === this.today()) return true
    this.waiting.delete(id)
    return false
  }

  private wake() {
    this.waiting.clear()
    this.freed()
  }

  /**
   * Whether the run about to start from the queue belongs to a chain the factory started on its
   * own: the task is a security task, it was queued automatically, and no human has queued it or
   * spoken to it since. The rounds the factory adds to a chain (a second-reader fix round, a CI
   * fix with `ci.fix: auto`) belong to whoever started it: after an automatic queueing they are
   * capped, after a run a human started (`enqueue`, a `/tiller` comment, a CI fix or update a
   * human asked for) they get the whole budget, like that run. Asked once, when the run leaves
   * the queue; a reading a human starts (`tiller task review`) never asks.
   */
  startedByFactory(item: { id: string; source: string }): boolean {
    if (!AUTO_QUEUE_SOURCES.includes(item.source)) return false
    const events = this.items.events(item.id)
    // the chain begins where the task was last queued automatically; a human who queues a run
    // or speaks to it since (`enqueue`, a `/tiller` comment, a CI fix or update they asked for)
    // makes the chain theirs, with every round the factory adds after it
    const start = events.findLastIndex(isAutoQueued)
    if (start < 0) return false
    return !events
      .slice(start + 1)
      .some((e) => e.actor === 'human' && (e.kind === 'message' || e.kind === 'enqueued'))
  }
}

const isAutoQueued = (e: { actor: string; kind: string; text: string | null }) =>
  e.actor === 'factory' && e.kind === 'enqueued' && Boolean(e.text?.startsWith(AUTO_QUEUED))

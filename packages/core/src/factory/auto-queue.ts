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
export const AUTO_QUEUE_SOURCES: readonly string[] = ['dependabot']

/** how the timeline marks a task the factory queued on its own (and how they are counted) */
export const AUTO_QUEUED = 'queued automatically'
/** how the timeline marks a task the factory did not queue on its own, and why */
export const NOT_AUTO_QUEUED = 'not queued automatically'

/** the UTC calendar day of an ISO timestamp, `YYYY-MM-DD` */
export const utcDay = (iso: string) => iso.slice(0, 10)

/** the tiller.yaml path of one security setting of a repository, as the timeline names it */
export const securitySetting = (repo: string, key: keyof SecuritySettings) =>
  `tiller.yaml factory.repos.${repo}.security.${key}`

const usd = (n: number) => `$${n.toFixed(2)}`

/** What one repository's security tasks did on one UTC day. */
export class SecurityDay {
  constructor(private readonly items: WorkItems) {}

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
   * on `day`: their runs, preflights and second readers, each counted on the day it was recorded.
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
           ${part('work_runs', 'started_at')}
           UNION ALL ${part('work_preflights', 'created_at')}
           UNION ALL ${part('work_reviews', 'created_at')})`,
        ...args,
        ...args,
        ...args,
      )?.spent ?? 0
    )
  }

  /**
   * Why the repository may not queue one more task on its own today; undefined = it may.
   * A sentence that names the setting, for the timeline.
   */
  limitReached(repo: string, s: SecuritySettings, day = this.today()): string | undefined {
    if (s.max_per_day !== undefined) {
      const n = this.queued(repo, day)
      if (n >= s.max_per_day)
        return `${securitySetting(repo, 'max_per_day')} (${s.max_per_day}) reached: ${n} task(s) queued automatically on ${day} (UTC)`
    }
    if (s.max_cost_usd_per_day !== undefined) {
      const spent = this.spent(repo, day)
      if (spent >= s.max_cost_usd_per_day)
        return `${securitySetting(repo, 'max_cost_usd_per_day')} (${usd(s.max_cost_usd_per_day)}) spent: ${usd(spent)} on ${day} (UTC)`
    }
    return undefined
  }

  /**
   * What is left today of the repository's `max_cost_usd_per_day` (may be zero or less);
   * undefined = the repository has no such limit.
   */
  left(repo: string, s: SecuritySettings): number | undefined {
    if (s.max_cost_usd_per_day === undefined) return undefined
    return s.max_cost_usd_per_day - this.spent(repo, this.today())
  }

  /**
   * Whether the run about to start from the queue is one the factory started on its own: the
   * task is a security task the factory queued, and what queued this run is the factory's (the
   * automatic queueing, or a second-reader round or CI fix that followed it), with no word of a
   * human since (a `/tiller` comment that joins a queued run makes it the human's). Asked once,
   * when the run leaves the queue: only such a run is held to the daily cost limit. A run or
   * reading a human starts (`enqueue`, a `/tiller` comment, `tiller task review`) never asks.
   */
  startedByFactory(item: { id: string; source: string }): boolean {
    if (!AUTO_QUEUE_SOURCES.includes(item.source)) return false
    const events = this.items.events(item.id)
    if (!events.some((e) => isAutoQueued(e))) return false
    const at = events.findLastIndex((e) => e.kind === 'enqueued')
    const queued = events[at]
    if (queued?.actor !== 'factory') return false
    return !events
      .slice(at + 1)
      .some((e) => e.actor === 'human' && (e.kind === 'message' || e.kind === 'enqueued'))
  }
}

const isAutoQueued = (e: { actor: string; kind: string; text: string | null }) =>
  e.actor === 'factory' && e.kind === 'enqueued' && Boolean(e.text?.startsWith(AUTO_QUEUED))

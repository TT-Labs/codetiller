import type { Db } from '../store/db.js'

/**
 * Model spend of the factory that belongs to no task (`factory_costs`): `tiller task review
 * --reread` (kind `reread`) reads recorded readings again and `tiller task followups --replay`
 * (kind `followups`) replays recorded follow-up rounds; both record nothing on the tasks, so what
 * they spend is kept here, one row per batch. `tiller analyze` reports it apart from the tasks' spend. No budget
 * reads this table: not the review loop's, not the auto-queue's `max_cost_usd_per_day`, not
 * `review.after_pr_budget_usd`.
 */

export const FACTORY_COST_KINDS = ['reread', 'followups'] as const
export type FactoryCostKind = (typeof FACTORY_COST_KINDS)[number]

/** What a batch has spent so far; recorded again after each reading (each round). */
export interface FactoryCostSpend {
  cost_usd: number
  /** readings done; of a `followups` batch, rounds replayed */
  readings: number
  /** set once the batch finished (also when it stopped at a cap); absent = still going */
  finished?: boolean
}

export interface FactoryCost {
  id: number
  kind: FactoryCostKind
  cost_usd: number
  readings: number
  started_at: string
  /** null = the batch never finished (interrupted): `cost_usd` is what it had spent by then */
  finished_at: string | null
  /** the batch's artifact (`reread.json`, `followups.json`); written when it finishes */
  artifact: string | null
}

export class FactoryCosts {
  constructor(private readonly db: Db) {}

  /** a batch that starts now, nothing spent yet; its id for {@link update} */
  start(kind: FactoryCostKind, artifact: string | null, startedAt = this.db.now()): number {
    const row = this.db.one<{ id: number }>(
      `INSERT INTO factory_costs (kind, cost_usd, readings, started_at, artifact)
       VALUES (?, 0, 0, ?, ?) RETURNING id`,
      kind,
      startedAt,
      artifact,
    )
    return (row as { id: number }).id
  }

  /** what the batch has spent so far; `finished` closes it */
  update(id: number, spend: FactoryCostSpend) {
    this.db.run(
      `UPDATE factory_costs SET cost_usd = ?, readings = ?,
         finished_at = CASE WHEN ? THEN ? ELSE finished_at END
       WHERE id = ?`,
      spend.cost_usd,
      spend.readings,
      spend.finished ? 1 : 0,
      this.db.now(),
      id,
    )
  }

  /** the batches started on or after `since` (ISO), oldest first */
  list(filter: { since?: string } = {}): FactoryCost[] {
    const all = this.db.all<FactoryCost>('SELECT * FROM factory_costs ORDER BY started_at, id')
    if (filter.since === undefined) return all
    const since = Date.parse(filter.since)
    return all.filter((c) => Date.parse(c.started_at) >= since)
  }
}

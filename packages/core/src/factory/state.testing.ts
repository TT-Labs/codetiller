import type { WorkItems } from './items.js'
import type { WorkState } from './model.js'

/**
 * For tests: the task stands in `to`, whether or not production has such a move (`transitions.ts`),
 * and with nothing on the timeline. False when it was in none of `from`.
 */
export function seedState(
  items: WorkItems,
  id: string,
  from: readonly WorkState[],
  to: WorkState,
): boolean {
  const { sql } = items.store
  return (
    sql.run(
      `UPDATE work_items SET state = ?, updated_at = ?
       WHERE id = ? AND state IN (${from.map(() => '?').join(', ')})`,
      to,
      sql.now(),
      id,
      ...from,
    ) === 1
  )
}

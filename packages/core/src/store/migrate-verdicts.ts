import type Database from 'better-sqlite3'

/*
 * Migration 2 → 3, frozen: the factory used to keep its verdict on a commit only as the text of
 * the timeline entry and read it back from there. This gives `work_events` a `verdict` column
 * and fills it for the entries that exist, by the reading of the text that build used. Nothing
 * here is shared with the code that writes verdicts today: a migration does what it did when it
 * was released, whatever the rest becomes.
 */

const HEADINGS = new Map([
  ['No longer run (passed before this change):', 'removed'],
  ['No longer run, not counted as a failure (replaced in the same file, or accepted):', 'gone'],
  ['This change modifies how it is checked:', 'sensitive'],
  ['Added tests that also pass without this change (no evidence for it):', 'unproven'],
  ['Fails with the checks as they were before this change:', 'baseChecks'],
  ['Failed checks (they passed before this change):', 'checks'],
])

const STATUS: [prefix: string, status: string][] = [
  ['verification passed', 'pass'],
  ['verification failed', 'fail'],
  ['verification error', 'error'],
]

/** The verdict a timeline text of that time stood for; null = it was not one (skipped). */
export function verdictOfText(text: string | null): Record<string, unknown> | null {
  const status = STATUS.find(([prefix]) => text?.startsWith(prefix))?.[1]
  if (!status) return null
  const lists: Record<string, string[]> = {
    failing: [],
    removed: [],
    gone: [],
    sensitive: [],
    unproven: [],
    baseChecks: [],
    checks: [],
  }
  let into: string[] | undefined = lists.failing
  for (const line of (text ?? '').split('\n').slice(1)) {
    const list = HEADINGS.get(line)
    if (list) into = lists[list]
    // what a check printed is not a list, whatever its lines start with
    else if (line.startsWith('Output of ')) into = undefined
    else if (line.startsWith('- ')) into?.push(line.slice(2))
  }
  return { status, ...lists }
}

export function verdictColumn(db: Database.Database) {
  const columns = db.prepare('PRAGMA table_info(work_events)').all() as { name: string }[]
  // `schema.sql` creates the table with the column when the table was not there at all
  if (!columns.some((c) => c.name === 'verdict'))
    db.exec('ALTER TABLE work_events ADD COLUMN verdict TEXT')
  const rows = db
    .prepare(
      `SELECT id, text FROM work_events
       WHERE kind = 'verification' AND actor = 'factory' AND verdict IS NULL`,
    )
    .all() as { id: number; text: string | null }[]
  const set = db.prepare('UPDATE work_events SET verdict = ? WHERE id = ?')
  for (const row of rows) {
    const verdict = verdictOfText(row.text)
    if (verdict) set.run(JSON.stringify(verdict), row.id)
  }
}

import type Database from 'better-sqlite3'

/*
 * Migration 12 → 13, frozen: the factory used to tell a review round, and findings a person sent
 * by hand, by the text of their `enqueued` timeline entry, and counted rounds by those entries;
 * `work_review_rounds` came later, so a task that was in the middle of its loop at that upgrade
 * has round entries with no round row. This gives `work_events` a `cause` and
 * `work_review_rounds` an `event_id`, sets the cause of the entries that exist by the reading of
 * the text that build used, and makes the round rows that are missing from those entries: the
 * rows count and number the rounds from now on. Nothing here is shared with the code that
 * writes rounds today: a migration does what it did when it was released.
 */

const ROUND = 'second reader'
const BY_HAND = 'findings of the second reader sent to the agent by hand'
const DEEP_BY_HAND = 'findings of the deep reader sent to the agent by hand'

const columnsOf = (db: Database.Database, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)

interface RoundEvent {
  id: number
  item_id: string
  at: string
  run_id: string | null
}

export function roundRows(db: Database.Database) {
  if (!columnsOf(db, 'work_events').includes('cause'))
    db.exec('ALTER TABLE work_events ADD COLUMN cause TEXT')
  if (!columnsOf(db, 'work_review_rounds').includes('event_id'))
    db.exec('ALTER TABLE work_review_rounds ADD COLUMN event_id INTEGER')
  // the causes, by the prefix that build wrote and read them by
  const cause = db.prepare(
    `UPDATE work_events SET cause = ? WHERE kind = 'enqueued' AND actor = ? AND cause IS NULL
       AND substr(text, 1, length(?)) = ?`,
  )
  cause.run('review_round', 'factory', ROUND, ROUND)
  cause.run('findings_by_hand', 'human', BY_HAND, BY_HAND)
  cause.run('deep_findings_by_hand', 'human', DEEP_BY_HAND, DEEP_BY_HAND)
  // round n of a task is its n-th round entry: that build numbered each round after the entries
  // before it, and wrote the row (when it did) just before the entry
  const events = db
    .prepare(
      `SELECT id, item_id, at, run_id FROM work_events
       WHERE kind = 'enqueued' AND cause = 'review_round' ORDER BY item_id, id`,
    )
    .all() as RoundEvent[]
  const row = db.prepare('SELECT event_id FROM work_review_rounds WHERE item_id = ? AND n = ?')
  const link = db.prepare(
    'UPDATE work_review_rounds SET event_id = ? WHERE item_id = ? AND n = ? AND event_id IS NULL',
  )
  // the head read whose findings went: the latest reading by then, else what the run delivered
  const headOf = db.prepare(
    `SELECT COALESCE(
       (SELECT head FROM work_reviews WHERE item_id = @item AND created_at <= @at
        ORDER BY created_at DESC LIMIT 1),
       (SELECT commit_sha FROM work_runs WHERE id = @run),
       '') AS head`,
  )
  // the write run that answered: the first run of the round (started after its entry, before the
  // next round's) that delivered a commit. Runs before it (a question, a failure, one cut off)
  // are the round's too: they fall within its cost up to this one. None delivered = not answered:
  // `sent` while it is the task's last round, `superseded` once a later round was sent (it is
  // never answered then, and is not the round a later run answers).
  const answerOf = db.prepare(
    `SELECT e.run_id AS run_id, w.commit_sha AS head FROM work_events e
       JOIN work_runs w ON w.id = e.run_id
     WHERE e.item_id = @item AND e.kind = 'run_started' AND e.id > @from
       AND (@until IS NULL OR e.id < @until) AND w.commit_sha IS NOT NULL
     ORDER BY e.id LIMIT 1`,
  )
  const insert = db.prepare(
    `INSERT INTO work_review_rounds (item_id, n, head, state, run_id, answer_head, created_at, updated_at, event_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const seen = new Map<string, number>()
  for (const [i, e] of events.entries()) {
    const next = events[i + 1]
    const until = next?.item_id === e.item_id ? next.id : null
    const n = (seen.get(e.item_id) ?? 0) + 1
    seen.set(e.item_id, n)
    if (row.get(e.item_id, n)) {
      link.run(e.id, e.item_id, n)
      continue
    }
    const { head } = headOf.get({ item: e.item_id, at: e.at, run: e.run_id }) as { head: string }
    const answer = answerOf.get({ item: e.item_id, from: e.id, until }) as
      | { run_id: string; head: string }
      | undefined
    insert.run(
      e.item_id,
      n,
      head,
      answer ? 'answered' : until === null ? 'sent' : 'superseded',
      answer?.run_id ?? null,
      answer?.head ?? null,
      e.at,
      e.at,
      e.id,
    )
  }
}

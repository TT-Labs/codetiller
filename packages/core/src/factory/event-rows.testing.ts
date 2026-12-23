import { afterEach, expect } from 'vitest'
import { classified } from './event-cause.js'
import { WorkItems } from './items.js'
import { type Actor, detailSchema, type EventCause, type WorkEventKind } from './model.js'

/*
 * For tests: the timeline rows as they are stored. The fallback that reads an old entry's text
 * (`event-cause.ts`) would hide a write site that forgot the cause, so the scenarios check that no
 * row of this build needs it.
 */

interface Row {
  id: number
  actor: Actor
  kind: WorkEventKind
  text: string | null
  cause: EventCause | null
  detail: string | null
}

/** rows a test wrote as a build before causes did ({@link oldRow}) */
const old = new WeakMap<WorkItems, Set<number>>()

/**
 * the stored rows only their text tells the meaning of: written without a cause (or a detail), or
 * with a detail that does not fit the cause
 */
export function rowsReadByText(items: WorkItems): string[] {
  return items.store.sql
    .all<Row>('SELECT id, actor, kind, text, cause, detail FROM work_events ORDER BY id')
    .filter((row) => {
      if (old.get(items)?.has(row.id)) return false
      const detail = row.detail === null ? null : JSON.parse(row.detail)
      const said = classified({ ...row, detail })
      if (said.cause !== row.cause || said.detail !== detail) return true
      const schema = row.cause && detailSchema(row.cause, row.kind)
      return schema ? !schema.safeParse(detail).success : false
    })
    .map((row) => `${row.actor} ${row.kind}: ${row.text}`)
}

/** After each test of this file: no row it wrote is one only its text tells the meaning of. */
export function checkEventRows() {
  const written = new Set<WorkItems>()
  const event = WorkItems.prototype.event
  WorkItems.prototype.event = function (this: WorkItems, ...args) {
    written.add(this)
    return event.apply(this, args)
  }
  afterEach(() => {
    const found = [...written].filter((i) => i.store.db.open).flatMap(rowsReadByText)
    written.clear()
    expect(found).toEqual([])
  })
}

/** An entry as a build before its cause was kept wrote it: its text and nothing else (or `cause`). */
export function oldRow(
  items: WorkItems,
  itemId: string,
  kind: WorkEventKind,
  text: string,
  o: { actor?: Actor; run_id?: string; cause?: EventCause } = {},
): number {
  const { sql } = items.store
  sql.run(
    'INSERT INTO work_events (item_id, at, actor, kind, text, run_id, cause) VALUES (?, ?, ?, ?, ?, ?, ?)',
    itemId,
    sql.now(),
    o.actor ?? 'factory',
    kind,
    text,
    o.run_id ?? null,
    o.cause ?? null,
  )
  const id = sql.one<{ id: number }>('SELECT last_insert_rowid() AS id')?.id ?? 0
  old.set(items, (old.get(items) ?? new Set()).add(id))
  return id
}

/** Other words for every entry stored so far that has a cause or a detail: nothing may change. */
export const reword = (items: WorkItems) =>
  items.store.sql.run(
    "UPDATE work_events SET text = 'reworded ' || id WHERE cause IS NOT NULL OR detail IS NOT NULL",
  )

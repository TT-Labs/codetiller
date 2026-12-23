import type Database from 'better-sqlite3'
import { verdictOfText } from './migrate-verdicts.js'

/*
 * Migration 20 → 21, frozen: the rows older builds wrote in shapes the readers used to accept are
 * rewritten once, to the shape release 0.4.0 reads. Nothing here is shared with the code that
 * reads or writes these rows today: a migration does what it did when it was released, whatever
 * the rest becomes.
 */

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** `o` with each key of `missing` it lacks; what it has stays, in its order */
const filled = (o: Json, missing: Json): Json => ({
  ...o,
  ...Object.fromEntries(Object.entries(missing).filter(([k]) => !Object.hasOwn(o, k))),
})

const SOURCES: unknown[] = ['repository', 'project', 'model', 'default']

/**
 * The limits with `model`, `accept_recommendations` and every key of `from`. `source` is the only
 * origin the oldest records kept, so it stands for each limit whose own origin is missing; the
 * setting `accept_recommendations` came later than they did: it was off, by default. Limits that
 * no build could read stay as they are.
 */
function wholeLimits(limits: unknown): unknown {
  if (!isObject(limits) || !SOURCES.includes(limits.source)) return limits
  const from = limits.from === undefined ? {} : limits.from
  if (!isObject(from)) return limits
  const { source } = limits
  return {
    ...filled(limits, { accept_recommendations: false, model: null }),
    from: filled(from, {
      enabled: source,
      max_files: source,
      max_concepts: source,
      tolerance: source,
      accept_recommendations: 'default',
    }),
  }
}

/** The record as `{ report, limits }` and nothing else: one with neither key is a bare report. */
function wholeRecord(record: Json): Json {
  if (!('report' in record) && !('limits' in record)) return { report: record, limits: null }
  return { report: record.report ?? null, limits: wholeLimits(record.limits ?? null) }
}

function preflightRecords(db: Database.Database) {
  const rows = db
    .prepare('SELECT item_id, report FROM work_preflights WHERE report IS NOT NULL')
    .all() as { item_id: string; report: string }[]
  const set = db.prepare('UPDATE work_preflights SET report = ? WHERE item_id = ?')
  for (const row of rows) {
    let old: unknown
    try {
      old = JSON.parse(row.report)
    } catch {
      continue
    }
    if (!isObject(old)) continue
    const whole = wholeRecord(old)
    const text = JSON.stringify(whole)
    if (text !== JSON.stringify(old)) set.run(text, row.item_id)
  }
}

/** Verdicts of the factory's verification entries that a build before stored verdicts wrote. */
function missingVerdicts(db: Database.Database) {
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

export function oldShapes(db: Database.Database) {
  missingVerdicts(db)
  preflightRecords(db)
}

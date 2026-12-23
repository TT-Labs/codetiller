import { copyFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { schemaVersion } from './migrate.js'
import { Store } from './store.js'

it('creates schema in memory', () => {
  const s = new Store(':memory:', '/tmp/unused')
  const tables = s.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((r) => (r as { name: string }).name)
  expect(tables).toEqual([
    'benchmarks',
    'checks',
    'configs',
    'factory_costs',
    'factory_marks',
    'failure_labels',
    'mcp_writes',
    'repo_unstable_clean',
    'repo_unstable_tests',
    'repos',
    'reviews',
    'runs',
    'setting_changes',
    'settings',
    'tasks',
    'work_alerts',
    'work_approaches',
    'work_attempts',
    'work_ci',
    'work_events',
    'work_experiments',
    'work_feedback',
    'work_findings',
    'work_items',
    'work_models',
    'work_order',
    'work_out_of_order',
    'work_parked',
    'work_pr_activity',
    'work_pr_state',
    'work_preflights',
    'work_proof_checks',
    'work_proofs',
    'work_prs',
    'work_pushes',
    'work_reading_skips',
    'work_registry_facts',
    'work_review_findings',
    'work_review_loops',
    'work_review_rounds',
    'work_reviews',
    'work_runs',
  ])
  s.close()
})

it('schema.ts matches schema.sql', async () => {
  const { readFile } = await import('node:fs/promises')
  const { SCHEMA } = await import('./schema.js')
  expect(SCHEMA).toBe(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
})

it('read-only, a database of an older schema is refused with how to upgrade a copy, a newer one with upgrade tiller; neither is changed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tiller-store-'))
  const dbPath = join(dir, 'tiller.db')
  const created = new Store(dbPath, dir)
  const latest = schemaVersion(created.db)
  created.close()
  const at = (v: number) => {
    const db = new Database(dbPath)
    db.pragma(`user_version = ${v}`)
    db.close()
  }
  at(latest - 1)
  expect(() => new Store(dbPath, dir, { readOnly: true })).toThrow(
    `${dbPath} has schema version ${latest - 1}, this tiller reads ${latest}: to leave it as it is, upgrade a copy: copy tiller.db with its tiller.db-wal and tiller.db-shm files (where there are) into a new directory, run \`tiller task list\` in that directory (it upgrades the copy), then run \`tiller analyze --db <that directory>/tiller.db\``,
  )
  const version = () => {
    const db = new Database(dbPath, { readonly: true })
    const v = schemaVersion(db)
    db.close()
    return v
  }
  expect(version()).toBe(latest - 1)
  // a copy of another name is named tiller.db where `tiller task list` opens it
  copyFileSync(dbPath, join(dir, 'live.db'))
  expect(() => new Store(join(dir, 'live.db'), dir, { readOnly: true })).toThrow(
    /copy live\.db with its live\.db-wal and live\.db-shm files \(where there are\) into a new directory, named tiller\.db there, run `tiller task list`/,
  )
  at(latest + 1)
  expect(() => new Store(dbPath, dir, { readOnly: true })).toThrow(
    `${dbPath} has schema version ${latest + 1}, this tiller reads ${latest}: upgrade tiller`,
  )
  expect(version()).toBe(latest + 1)
})

const INDEXED = [
  ['SELECT * FROM work_events WHERE item_id = ? ORDER BY id', 'work_events_item'],
  ['SELECT * FROM work_runs WHERE item_id = ? ORDER BY seq', 'work_runs_item'],
  ['SELECT SUM(cost_usd) FROM work_reviews WHERE item_id = ?', 'work_reviews_item'],
  ['SELECT * FROM work_proofs WHERE item_id = ?', 'work_proofs_item'],
  ['SELECT * FROM work_proof_checks WHERE item_id = ?', 'work_proof_checks_item'],
  ['SELECT * FROM work_alerts WHERE item_id = ?', 'work_alerts_item'],
  ['SELECT * FROM work_items WHERE external_url = ?', 'work_items_external_url'],
  ['SELECT item_id FROM work_order WHERE after_id = ?', 'work_order_after'],
  ['SELECT * FROM runs WHERE benchmark_id = ?', 'runs_benchmark'],
] as const

const plan = (db: Database.Database, sql: string) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('x') as { detail: string }[])
    .map((r) => r.detail)
    .join('; ')

it('what is read per task or per benchmark is found by an index, not by reading the whole table', () => {
  const s = new Store(':memory:', '/tmp/unused')
  for (const [sql, index] of INDEXED) expect(plan(s.db, sql)).toContain(`INDEX ${index}`)
  s.close()
})

it('a database from before the indexes gets them when it is opened, at the same schema version', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'tiller-index-')), 'tiller.db')
  const first = new Store(path, '/tmp/unused')
  const version = schemaVersion(first.db)
  for (const [, index] of INDEXED) first.db.exec(`DROP INDEX ${index}`)
  expect(plan(first.db, INDEXED[0][0])).toContain('SCAN work_events')
  first.close()
  const again = new Store(path, '/tmp/unused')
  for (const [sql, index] of INDEXED) expect(plan(again.db, sql)).toContain(`INDEX ${index}`)
  expect(schemaVersion(again.db)).toBe(version)
  again.close()
})

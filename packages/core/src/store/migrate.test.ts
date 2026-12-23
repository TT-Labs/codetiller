import { copyFileSync, existsSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect, it, onTestFinished } from 'vitest'
import { WorkItems } from '../factory/items.js'
import { Pulls } from '../factory/pulls.js'
import { ReviewLoops } from '../factory/review-loop.js'
import { UserError } from '../util/errors.js'
import { Db } from './db.js'
import { BASE_VERSION, MIGRATIONS, type Migration, migrate, schemaVersion } from './migrate.js'
import { Store } from './store.js'

const STEPS: Migration[] = [
  { name: 'note on a repository', up: 'ALTER TABLE repos ADD COLUMN note TEXT' },
  { name: 'broken', up: 'ALTER TABLE no_such_table ADD COLUMN x TEXT' },
]

const columns = (db: Database.Database, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)

/** the tables of findings as builds before schema 14 had them: a finding named by its place */
function findingsByPlace(db: Database.Database) {
  db.exec('DROP TABLE work_findings')
  for (const table of ['work_proofs', 'work_proof_checks', 'work_review_findings'])
    if (columns(db, table).includes('finding_id'))
      db.exec(`ALTER TABLE ${table} RENAME COLUMN finding_id TO finding`)
}

it('a new database starts at the latest version and runs no migration', () => {
  const db = new Database(':memory:')
  // the broken step would throw if it ran
  expect(migrate(db, ':memory:', STEPS)).toEqual({ from: 3, to: 3 })
  expect(schemaVersion(db)).toBe(3)
})

it('a database from before versions began is at the base; changes are applied once, after a copy', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'tiller-migrate-')), 'tiller.db')
  const db = new Database(path)
  expect(migrate(db, path, [])).toEqual({ from: BASE_VERSION, to: BASE_VERSION })
  // as an old build left it: tables, no version
  db.pragma('user_version = 0')
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('k', 'v', 't')").run()

  const one = STEPS.slice(0, 1)
  const done = migrate(db, path, one)
  expect(done).toEqual({ from: 1, to: 2, backup: `${path}.before-v2` })
  expect(columns(db, 'repos')).toContain('note')
  expect(schemaVersion(db)).toBe(2)
  // the copy is the database as it was
  const copy = new Database(`${path}.before-v2`, { readonly: true })
  expect(columns(copy, 'repos')).not.toContain('note')
  expect(copy.prepare('SELECT value FROM settings').pluck().get()).toBe('v')
  // opening again changes nothing
  expect(migrate(db, path, one)).toEqual({ from: 2, to: 2 })
})

it('a failed migration leaves the version where it was and says where the copy is', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'tiller-migrate-')), 'tiller.db')
  const db = new Database(path)
  migrate(db, path, [])
  expect(() => migrate(db, path, STEPS)).toThrow(
    /migration 2 → 3 \(broken\) failed, the database is unchanged at version 2, a copy from before the upgrade is at .*before-v3/,
  )
  // the longer wait for another upgrading process does not outlive the upgrade
  expect(db.pragma('busy_timeout', { simple: true })).toBe(5000)
  // the first step held, the second did not
  expect(schemaVersion(db)).toBe(2)
  expect(existsSync(`${path}.before-v3`)).toBe(true)
})

it('the copy is the database as the build before left it: no table or index of this build', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'tiller-migrate-')), 'tiller.db')
  const db = new Database(path)
  migrate(db, path, [])
  // as a build from before this table and this index wrote it
  db.exec('DROP TABLE mcp_writes; DROP INDEX work_events_item')
  migrate(db, path, STEPS.slice(0, 1))
  const names = (d: Database.Database) =>
    d.prepare('SELECT name FROM sqlite_master').pluck().all() as string[]
  expect(names(db)).toEqual(expect.arrayContaining(['mcp_writes', 'work_events_item']))
  const copy = new Database(`${path}.before-v2`, { readonly: true })
  expect(names(copy)).not.toContain('mcp_writes')
  expect(names(copy)).not.toContain('work_events_item')
  expect(schemaVersion(copy)).toBe(1)
})

it('an upgrade taken back and made again copies the database as it is then, not as it was the first time', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'tiller-migrate-')), 'tiller.db')
  const one = STEPS.slice(0, 1)
  const set = (d: Database.Database, value: string) =>
    d
      .prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES ('k', ?, 't') ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .run(value)
  const first = new Database(path)
  migrate(first, path, [])
  set(first, 'before the first upgrade')
  migrate(first, path, one)
  first.close()
  // the way back: the copy over the database, and the older build writes on
  copyFileSync(`${path}.before-v2`, path)
  const back = new Database(path)
  expect(schemaVersion(back)).toBe(1)
  set(back, 'written after going back')
  migrate(back, path, one)
  const copy = new Database(`${path}.before-v2`, { readonly: true })
  expect(copy.prepare('SELECT value FROM settings').pluck().get()).toBe('written after going back')
})

it('a second attempt after a step failed keeps the copy from before the first', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'tiller-migrate-')), 'tiller.db')
  const db = new Database(path)
  migrate(db, path, [])
  expect(() => migrate(db, path, STEPS)).toThrow(/migration 2 → 3/)
  // the first step held: the database is at 2, the copy at 1
  expect(() => migrate(db, path, STEPS)).toThrow(/a copy from before the upgrade is at .*before-v3/)
  const copy = new Database(`${path}.before-v3`, { readonly: true })
  expect(schemaVersion(copy)).toBe(1)
  expect(columns(copy, 'repos')).not.toContain('note')
})

it('a second attempt after the very first step failed keeps the copy from before the first', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'tiller-migrate-')), 'tiller.db')
  const db = new Database(path)
  migrate(db, path, [])
  // as a build from before this table and this index wrote it
  db.exec('DROP TABLE mcp_writes; DROP INDEX work_events_item')
  const broken = STEPS.slice(1)
  const names = (d: Database.Database) =>
    d.prepare('SELECT name FROM sqlite_master').pluck().all() as string[]
  for (const attempt of [1, 2]) {
    expect(() => migrate(db, path, broken), `attempt ${attempt}`).toThrow(/migration 1 → 2/)
    expect(schemaVersion(db)).toBe(1)
    // the database has this build's table by now; the copy is still the one from before
    expect(names(db)).toContain('mcp_writes')
    const copy = new Database(`${path}.before-v2`, { readonly: true })
    expect(names(copy), `attempt ${attempt}`).not.toContain('mcp_writes')
    expect(names(copy)).not.toContain('work_events_item')
    copy.close()
  }
})

it('the same for a database from before versions began', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'tiller-migrate-')), 'tiller.db')
  const db = new Database(path)
  migrate(db, path, [])
  db.exec('DROP TABLE mcp_writes')
  db.pragma('user_version = 0')
  for (const _ of [1, 2]) expect(() => migrate(db, path, STEPS.slice(1))).toThrow(/migration 1 → 2/)
  const copy = new Database(`${path}.before-v2`, { readonly: true })
  expect(copy.prepare('SELECT name FROM sqlite_master').pluck().all()).not.toContain('mcp_writes')
  expect(schemaVersion(copy)).toBe(0)
})

it('a database of a newer tiller is refused', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  db.pragma('user_version = 7')
  expect(() => migrate(db, 'tiller.db', [])).toThrow(
    'tiller.db has schema version 7, this tiller knows 1',
  )
  // the operator's to put right: said in one line, without a stack
  expect(() => migrate(db, 'tiller.db', [])).toThrow(UserError)
})

it('the released migrations run on a database from before versions began', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  db.pragma('user_version = 0')
  db.prepare(
    "INSERT INTO repos (repo, config, added_at) VALUES ('a/b', 'c0-vanilla', 't'), ('a/c', 'c0-opus', 't'), ('a/d', 'mine', 't')",
  ).run()
  expect(migrate(db, ':memory:').to).toBe(BASE_VERSION + MIGRATIONS.length)
  expect(db.prepare('SELECT config FROM repos ORDER BY repo').pluck().all()).toEqual([
    'default',
    'opus',
    'mine',
  ])
})

it('timeline entries from before verdicts were stored get theirs from the text', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'tiller-migrate-')), 'tiller.db')
  const db = new Database(path)
  migrate(db, path, [])
  // as the build before this migration left it: no column, the verdict in the text
  db.exec('ALTER TABLE work_events DROP COLUMN verdict')
  db.pragma('user_version = 2')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'REVIEW', 'manual', 't', 't')",
  ).run()
  const add = db.prepare(
    "INSERT INTO work_events (item_id, at, actor, kind, text) VALUES ('T-1', 't', ?, ?, ?)",
  )
  const failed = [
    'verification failed: 1 of 3 tests newly failing, 1 check failed',
    '- a.test.ts > adds',
    '- … 4 more',
    '',
    'No longer run (passed before this change):',
    '- b.test.ts > gone',
    '',
    'Failed checks (they passed before this change):',
    '- typecheck',
    '',
    'This change modifies how it is checked:',
    '- vitest.config.ts',
    '',
    'Output of typecheck (the end):',
    '```',
    '- not a list entry',
    '```',
  ].join('\n')
  add.run('factory', 'verification', failed)
  add.run('factory', 'verification', 'verification passed: 3 tests')
  add.run('factory', 'verification', 'verification error: no report')
  add.run('factory', 'verification', 'skipped: no changes on the branch')
  add.run(
    'human',
    'verification',
    'accepted: 1 test(s) that no longer run may go\n- b.test.ts > gone',
  )
  add.run('factory', 'state', 'verification failed: not an entry of that kind')

  expect(migrate(db, path)).toMatchObject({ from: 2, to: 22, backup: `${path}.before-v22` })
  const verdicts = (
    db.prepare('SELECT verdict FROM work_events ORDER BY id').pluck().all() as (string | null)[]
  ).map((v) => (v === null ? null : JSON.parse(v)))
  const none = {
    removed: [],
    gone: [],
    sensitive: [],
    unproven: [],
    baseChecks: [],
    checks: [],
    more: {},
  }
  expect(verdicts).toEqual([
    {
      ...none,
      status: 'fail',
      failing: ['a.test.ts > adds'],
      removed: ['b.test.ts > gone'],
      checks: ['typecheck'],
      sensitive: ['vitest.config.ts'],
      // the text named the first few and counted the rest: a count, not a name
      more: { failing: 4 },
    },
    { ...none, status: 'pass', failing: [] },
    { ...none, status: 'error', failing: [] },
    null,
    null,
    null,
  ])
  // the copy from before the upgrade still has no column
  const copy = new Database(`${path}.before-v22`, { readonly: true })
  expect(columns(copy, 'work_events')).not.toContain('verdict')
  // a second open changes nothing
  expect(migrate(db, path)).toEqual({ from: 22, to: 22 })
})

it('alerts from before ranges were kept get the columns, with nothing in them', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('ALTER TABLE work_alerts DROP COLUMN vulnerable_range')
  db.exec('ALTER TABLE work_alerts DROP COLUMN first_patched')
  db.pragma('user_version = 3')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'IMPORTED', 'dependabot', 't', 't')",
  ).run()
  db.prepare(
    "INSERT INTO work_alerts (repo, source, number, item_id, ecosystem, package, manifest, at) VALUES ('o/r', 'dependabot', 1, 'T-1', 'npm', 'lodash', 'package.json', 't')",
  ).run()
  expect(migrate(db, ':memory:')).toEqual({ from: 3, to: 22 })
  expect(columns(db, 'work_alerts')).toEqual(
    expect.arrayContaining(['vulnerable_range', 'first_patched']),
  )
  expect(db.prepare('SELECT vulnerable_range, first_patched FROM work_alerts').get()).toEqual({
    vulnerable_range: null,
    first_patched: null,
  })
})

it('a migration may be a function; it fails like SQL does', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'tiller-migrate-')), 'tiller.db')
  const db = new Database(path)
  migrate(db, path, [])
  const steps: Migration[] = [
    { name: 'a setting', up: (d) => d.exec("INSERT INTO settings VALUES ('k', 'v', 't')") },
    {
      name: 'half done',
      up: (d) => {
        d.exec("INSERT INTO settings VALUES ('half', 'v', 't')")
        throw new Error('no')
      },
    },
  ]
  expect(() => migrate(db, path, steps)).toThrow(/migration 2 → 3 \(half done\) failed.*: no/)
  expect(schemaVersion(db)).toBe(2)
  // the step that failed left nothing behind
  expect(db.prepare('SELECT key FROM settings').pluck().all()).toEqual(['k'])
})

it('the copy before an upgrade is whole or not there: an interrupted one is not taken for it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tiller-migrate-'))
  const path = join(dir, 'tiller.db')
  const db = new Database(path)
  migrate(db, path, [])
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('k', 'v', 't')").run()
  // what a killed upgrade leaves: a part of a copy, under the name a copy is written with
  writeFileSync(`${path}.before-v2.999-deadbeef.part`, 'half a database')
  // and one left long ago, which the next upgrade clears away
  writeFileSync(`${path}.before-v2.111-0badcafe.part`, 'older half')
  const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
  utimesSync(`${path}.before-v2.111-0badcafe.part`, longAgo, longAgo)
  const one = STEPS.slice(0, 1)
  expect(migrate(db, path, one)).toMatchObject({ to: 2, backup: `${path}.before-v2` })
  const copy = new Database(`${path}.before-v2`, { readonly: true })
  expect(copy.prepare('SELECT value FROM settings').pluck().get()).toBe('v')
  // nothing of this upgrade's own writing is left next to it
  expect(readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([
    'tiller.db.before-v2.999-deadbeef.part',
  ])
})

it('without room for the copy nothing is changed, and the error says so', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tiller-migrate-'))
  const path = join(dir, 'tiller.db')
  const db = new Database(path)
  migrate(db, path, [])
  // a database path in a directory that is not there: the copy has nowhere to go
  const blocked = join(dir, 'gone', 'tiller.db')
  expect(() => migrate(db, blocked, STEPS.slice(0, 1))).toThrow(
    /no copy of the database could be made before the upgrade \(.*before-v2\), nothing was changed/,
  )
  expect(schemaVersion(db)).toBe(1)
  expect(columns(db, 'repos')).not.toContain('note')
})

it('timeline entries from before people were named get the column, naming nobody', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('ALTER TABLE work_events DROP COLUMN person')
  db.pragma('user_version = 4')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'IMPORTED', 'manual', 't', 't')",
  ).run()
  db.prepare(
    "INSERT INTO work_events (item_id, at, actor, kind, text) VALUES ('T-1', 't', 'human', 'message', 'hi')",
  ).run()
  expect(migrate(db, ':memory:')).toEqual({ from: 4, to: 22 })
  expect(columns(db, 'work_events')).toContain('person')
  expect(db.prepare('SELECT person FROM work_events').pluck().get()).toBeNull()
})

it('pull requests from before their target was kept get the column, NULL = the default branch', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('ALTER TABLE work_prs DROP COLUMN target')
  db.pragma('user_version = 5')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'PR_OPEN', 'manual', 't', 't')",
  ).run()
  db.prepare(
    "INSERT INTO work_prs (item_id, number, url, created_at) VALUES ('T-1', 7, 'u', 't')",
  ).run()
  expect(migrate(db, ':memory:')).toEqual({ from: 5, to: 22 })
  expect(columns(db, 'work_prs')).toContain('target')
  expect(db.prepare('SELECT target FROM work_prs').pluck().get()).toBeNull()
})

it("readings from before readers were named get the column, as the second reader's", () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('ALTER TABLE work_reviews DROP COLUMN sent')
  db.exec('ALTER TABLE work_reviews DROP COLUMN scope')
  db.exec('ALTER TABLE work_reviews DROP COLUMN reader')
  db.pragma('user_version = 6')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'PR_OPEN', 'manual', 't', 't')",
  ).run()
  db.prepare(
    "INSERT INTO work_reviews (run_id, item_id, head, verdict, created_at) VALUES ('r1', 'T-1', 'h', 'ok', 't')",
  ).run()
  expect(migrate(db, ':memory:')).toEqual({ from: 6, to: 22 })
  expect(db.prepare('SELECT reader FROM work_reviews').pluck().get()).toBe('second')
})

it('readings from before their scope was kept get the columns: full, nothing sent', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('ALTER TABLE work_reviews DROP COLUMN scope')
  db.exec('ALTER TABLE work_reviews DROP COLUMN sent')
  db.pragma('user_version = 7')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'PR_OPEN', 'manual', 't', 't')",
  ).run()
  db.prepare(
    "INSERT INTO work_reviews (run_id, item_id, head, verdict, created_at) VALUES ('rv-1', 'T-1', 'h', 'ok', 't')",
  ).run()
  expect(migrate(db, ':memory:')).toEqual({ from: 7, to: 22 })
  expect(db.prepare('SELECT reader, scope, sent FROM work_reviews').get()).toEqual({
    reader: 'second',
    scope: 'full',
    sent: null,
  })
})

it('a database from before proofs were kept gets the table, empty, and the version that says so', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('DROP TABLE work_proofs')
  db.pragma('user_version = 8')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'PR_OPEN', 'manual', 't', 't')",
  ).run()
  expect(migrate(db, ':memory:')).toEqual({ from: 8, to: 22 })
  expect(columns(db, 'work_proofs')).toEqual(
    expect.arrayContaining(['run_id', 'item_id', 'finding_id', 'state', 'result_after_fix']),
  )
  expect(db.prepare('SELECT count(*) FROM work_proofs').pluck().get()).toBe(0)
  expect(db.prepare('SELECT title FROM work_items').pluck().get()).toBe('t')
  // a tiller from before proofs refuses the database instead of leaving them unread
  expect(() => migrate(db, 'tiller.db', MIGRATIONS.slice(0, -14))).toThrow(
    'tiller.db has schema version 22, this tiller knows 8',
  )
})

it('proofs from before a fix was checked get the columns and the table, never run after a fix nor refused', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('ALTER TABLE work_proofs DROP COLUMN after_fix_head')
  db.exec('ALTER TABLE work_proofs DROP COLUMN refusal')
  db.exec('DROP TABLE work_proof_checks')
  findingsByPlace(db)
  db.pragma('user_version = 9')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'PR_OPEN', 'manual', 't', 't')",
  ).run()
  db.prepare(
    "INSERT INTO work_proofs (run_id, item_id, finding, state, test_path, result_on_branch, created_at, updated_at) VALUES ('r1', 'T-1', 0, 'proven', 'a.test.ts', 'failed', 't', 't')",
  ).run()
  expect(migrate(db, ':memory:')).toEqual({ from: 9, to: 22 })
  expect(
    db.prepare('SELECT after_fix_head, refusal, result_after_fix FROM work_proofs').get(),
  ).toEqual({ after_fix_head: null, refusal: null, result_after_fix: null })
  expect(columns(db, 'work_proof_checks')).toEqual(
    expect.arrayContaining(['run_id', 'finding_id', 'head', 'outcome']),
  )
  expect(db.prepare('SELECT count(*) FROM work_proof_checks').pluck().get()).toBe(0)
})

it('a database from before the review loop gets its tables, empty, and the version that says so', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  for (const t of ['work_review_rounds', 'work_review_findings', 'work_review_loops'])
    db.exec(`DROP TABLE ${t}`)
  db.pragma('user_version = 10')
  expect(migrate(db, ':memory:')).toEqual({ from: 10, to: 22 })
  expect(columns(db, 'work_review_rounds')).toEqual(
    expect.arrayContaining(['item_id', 'n', 'head', 'state', 'run_id', 'answer_head']),
  )
  expect(columns(db, 'work_review_findings')).toEqual(
    expect.arrayContaining(['key', 'outcome', 'counts', 'round', 'test', 'reason']),
  )
  expect(db.prepare('SELECT count(*) FROM work_review_loops').pluck().get()).toBe(0)
  // a tiller from before the loop refuses the database instead of running rounds it does not record
  expect(() => migrate(db, 'tiller.db', MIGRATIONS.slice(0, -12))).toThrow(
    'tiller.db has schema version 22, this tiller knows 10',
  )
})

it('proofs from before the refusals said on the pull request were kept get the column: none counts as said', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('ALTER TABLE work_proofs DROP COLUMN refusal_said')
  findingsByPlace(db)
  db.pragma('user_version = 11')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'PR_OPEN', 'manual', 't', 't')",
  ).run()
  db.prepare(
    "INSERT INTO work_proofs (run_id, item_id, finding, state, test_path, result_on_branch, refusal, created_at, updated_at) VALUES ('r1', 'T-1', 0, 'proven', 'a.test.ts', 'failed', 'not asked for', 't', 't')",
  ).run()
  expect(migrate(db, ':memory:')).toEqual({ from: 11, to: 22 })
  // a refusal from before may never have reached the pull request: a repeat says it once more
  expect(db.prepare('SELECT refusal, refusal_said FROM work_proofs').get()).toEqual({
    refusal: 'not asked for',
    refusal_said: null,
  })
  expect(() => migrate(db, 'tiller.db', MIGRATIONS.slice(0, -11))).toThrow(
    'tiller.db has schema version 22, this tiller knows 11',
  )
})

it('round entries from before the rounds were kept as data get their cause and the round rows they lack: a task in the middle of its loop keeps its numbers', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('ALTER TABLE work_events DROP COLUMN cause')
  db.exec('ALTER TABLE work_review_rounds DROP COLUMN event_id')
  db.pragma('user_version = 12')
  const item = (id: string) =>
    db
      .prepare(
        "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES (?, 't', '', 'o/r', '', 'default', 'abc', 'b', 'QUEUED', 'manual', 't', 't')",
      )
      .run(id)
  const event = (
    itemId: string,
    at: string,
    actor: string,
    kind: string,
    text: string | null,
    run?: string,
  ) =>
    db
      .prepare(
        'INSERT INTO work_events (item_id, at, actor, kind, text, run_id) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(itemId, at, actor, kind, text, run ?? null).lastInsertRowid as number
  const workRun = (id: string, itemId: string, seq: number, commit: string | null) =>
    db
      .prepare(
        "INSERT INTO work_runs (id, item_id, seq, config_id, started_at, commit_sha) VALUES (?, ?, ?, 'c', 't', ?)",
      )
      .run(id, itemId, seq, commit)
  db.prepare(
    "INSERT INTO configs (id, harness, model, skills, prompt_template_hash, limits, created_at) VALUES ('c', 'h', 'm', '[]', 'x', '{}', 't')",
  ).run()
  // T-1: two rounds before work_review_rounds, no row for either; the second one not answered yet
  item('T-1')
  workRun('r1', 'T-1', 1, 'h1')
  workRun('r2', 'T-1', 2, 'h2')
  db.prepare(
    "INSERT INTO work_reviews (run_id, item_id, head, verdict, created_at) VALUES ('rv1', 'T-1', 'h1', 'concerns', '2026-01-01T00:02:00Z'), ('rv2', 'T-1', 'h2', 'concerns', '2026-01-01T00:12:00Z')",
  ).run()
  event('T-1', '2026-01-01T00:00:00Z', 'factory', 'run_started', 'run 1', 'r1')
  const first = event(
    'T-1',
    '2026-01-01T00:03:00Z',
    'factory',
    'enqueued',
    'second reader: 1 concern ([quality] x) sent to the agent (round 1 of 3)',
    'r1',
  )
  event('T-1', '2026-01-01T00:04:00Z', 'factory', 'run_started', 'run 2', 'r2')
  const second = event(
    'T-1',
    '2026-01-01T00:13:00Z',
    'factory',
    'enqueued',
    'second reader: 1 concern ([quality] y) sent to the agent (round 2 of 3)',
    'r2',
  )
  // T-2: mid-loop at the earlier upgrade: round 1 an entry only, round 2 has its row
  item('T-2')
  const t2first = event(
    'T-2',
    '2026-01-01T00:03:00Z',
    'factory',
    'enqueued',
    'second reader: 1 concern ([quality] x) sent to the agent (round 1 of 3)',
  )
  db.prepare(
    "INSERT INTO work_review_rounds (item_id, n, head, state, created_at, updated_at) VALUES ('T-2', 2, 'g2', 'sent', 't', 't')",
  ).run()
  const t2second = event(
    'T-2',
    '2026-01-01T00:13:00Z',
    'factory',
    'enqueued',
    'second reader: 1 concern ([quality] y) sent to the agent (round 2 of 3)',
  )
  // findings sent by hand, and entries that are none of these
  const hand = event(
    'T-2',
    '2026-01-01T00:20:00Z',
    'human',
    'enqueued',
    'findings of the second reader sent to the agent by hand: 1 note ([note] z)',
  )
  const deep = event(
    'T-2',
    '2026-01-01T00:21:00Z',
    'human',
    'enqueued',
    'findings of the deep reader sent to the agent by hand: 1 concern ([quality] w)',
  )
  const other = event(
    'T-2',
    '2026-01-01T00:22:00Z',
    'human',
    'enqueued',
    'second reader is wrong, try again',
  )
  const message = event('T-2', '2026-01-01T00:23:00Z', 'factory', 'message', 'second reader: hi')

  expect(migrate(db, ':memory:')).toEqual({ from: 12, to: 22 })
  const causes = Object.fromEntries(
    (
      db.prepare('SELECT id, cause FROM work_events').all() as {
        id: number
        cause: string | null
      }[]
    ).map((e) => [e.id, e.cause]),
  )
  expect([first, second, t2first, t2second].map((id) => causes[id])).toEqual(
    Array(4).fill('review_round'),
  )
  expect(causes[hand]).toBe('findings_by_hand')
  expect(causes[deep]).toBe('deep_findings_by_hand')
  expect(causes[other]).toBeNull()
  expect(causes[message]).toBeNull()
  const rounds = (id: string) =>
    db
      .prepare(
        'SELECT n, head, state, run_id, answer_head, event_id, created_at FROM work_review_rounds WHERE item_id = ? ORDER BY n',
      )
      .all(id)
  expect(rounds('T-1')).toEqual([
    {
      n: 1,
      head: 'h1',
      state: 'answered',
      run_id: 'r2',
      answer_head: 'h2',
      event_id: first,
      created_at: '2026-01-01T00:03:00Z',
    },
    {
      n: 2,
      head: 'h2',
      state: 'sent',
      run_id: null,
      answer_head: null,
      event_id: second,
      created_at: '2026-01-01T00:13:00Z',
    },
  ])
  // the row the loop wrote keeps what it says, and gets its entry; the missing round 1 is made
  expect(rounds('T-2')).toEqual([
    {
      n: 1,
      head: '',
      state: 'superseded',
      run_id: null,
      answer_head: null,
      event_id: t2first,
      created_at: '2026-01-01T00:03:00Z',
    },
    {
      n: 2,
      head: 'g2',
      state: 'sent',
      run_id: null,
      answer_head: null,
      event_id: t2second,
      created_at: 't',
    },
  ])
  expect(() => migrate(db, 'tiller.db', MIGRATIONS.slice(0, -10))).toThrow(
    'tiller.db has schema version 22, this tiller knows 12',
  )
})

it('a backfilled round is answered by its first run that delivered a commit; with none it stays sent', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  db.exec('ALTER TABLE work_events DROP COLUMN cause')
  db.exec('ALTER TABLE work_review_rounds DROP COLUMN event_id')
  db.pragma('user_version = 12')
  db.prepare(
    "INSERT INTO configs (id, harness, model, skills, prompt_template_hash, limits, created_at) VALUES ('c', 'h', 'm', '[]', 'x', '{}', 't')",
  ).run()
  for (const id of ['T-32', 'T-33'])
    db.prepare(
      "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES (?, 't', '', 'o/r', '', 'default', 'abc', 'b', 'QUEUED', 'manual', 't', 't')",
    ).run(id)
  const workRun = (
    id: string,
    itemId: string,
    seq: number,
    at: string,
    commit: string | null,
    cost: number,
  ) => {
    db.prepare(
      "INSERT INTO work_runs (id, item_id, seq, config_id, started_at, commit_sha, cost_usd) VALUES (?, ?, ?, 'c', ?, ?, ?)",
    ).run(id, itemId, seq, at, commit, cost)
    return event(itemId, at, 'factory', 'run_started', `run ${seq}`, id)
  }
  const event = (
    itemId: string,
    at: string,
    actor: string,
    kind: string,
    text: string,
    run?: string,
  ) =>
    db
      .prepare(
        'INSERT INTO work_events (item_id, at, actor, kind, text, run_id) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(itemId, at, actor, kind, text, run ?? null).lastInsertRowid as number
  const ROUND = 'second reader: 1 concern ([quality] x) sent to the agent (round 1 of 2)'
  // T-32: run 2 asked a question (needs_human, no commit), run 3 delivered f34bc51, run 4 after it
  workRun('r1', 'T-32', 1, '2026-01-01T00:00:00Z', 'a1', 1)
  event('T-32', '2026-01-01T00:03:00Z', 'factory', 'enqueued', ROUND, 'r1')
  workRun('r2', 'T-32', 2, '2026-01-01T00:04:00Z', null, 0.5)
  event('T-32', '2026-01-01T00:05:00Z', 'human', 'enqueued', 'answered the question')
  workRun('r3', 'T-32', 3, '2026-01-01T00:06:00Z', 'f34bc51', 0.25)
  workRun('r4', 'T-32', 4, '2026-01-01T00:09:00Z', 'b2', 2)
  // T-33: round 1's only run delivered nothing; round 2 followed, its run delivered c3: that run is
  // round 2's, not round 1's answer
  workRun('s1', 'T-33', 1, '2026-01-01T00:00:00Z', 'c1', 1)
  event('T-33', '2026-01-01T00:03:00Z', 'factory', 'enqueued', ROUND, 's1')
  workRun('s2', 'T-33', 2, '2026-01-01T00:04:00Z', null, 0.5)
  event(
    'T-33',
    '2026-01-01T00:05:00Z',
    'factory',
    'enqueued',
    ROUND.replace('round 1', 'round 2'),
    's2',
  )
  workRun('s3', 'T-33', 3, '2026-01-01T00:06:00Z', 'c3', 0.25)

  expect(migrate(db, ':memory:')).toEqual({ from: 12, to: 22 })
  const rounds = (id: string) =>
    db
      .prepare(
        'SELECT n, state, run_id, answer_head FROM work_review_rounds WHERE item_id = ? ORDER BY n',
      )
      .all(id)
  expect(rounds('T-32')).toEqual([
    { n: 1, state: 'answered', run_id: 'r3', answer_head: 'f34bc51' },
  ])
  expect(rounds('T-33')).toEqual([
    { n: 1, state: 'superseded', run_id: null, answer_head: null },
    { n: 2, state: 'answered', run_id: 's3', answer_head: 'c3' },
  ])
  // the round's cost: its runs up to the answer (the question and the answer), not the one after
  const loops = new ReviewLoops(new Db(db))
  expect(loops.roundCosts('T-32')).toMatchObject([{ n: 1, run_cost_usd: 0.75 }])
  // round 1 sent and never answered, round 2 answered: round 1's runs end where round 2 starts,
  // so round 2's answer is counted once, in round 2; the round the next run answers is none of them
  expect(loops.roundCosts('T-33')).toMatchObject([
    { n: 1, run_cost_usd: 0.5 },
    { n: 2, run_cost_usd: 0.25 },
  ])
  expect(loops.spent('T-33')).toBe(0.75)
  expect(loops.open('T-33')).toBeUndefined()
})

it('findings named by their place get one id across readings: a round report that reordered them keeps proofs, checks, the sent list and the loop on the right finding', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  findingsByPlace(db)
  db.pragma('user_version = 13')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'RUNNING', 'manual', 't', 't')",
  ).run()
  const note = {
    kind: 'quality',
    weight: 'note',
    file: 'a.ts',
    line: 5,
    title: 'Naming',
    detail: '',
  }
  const concern = {
    kind: 'quality',
    weight: 'change',
    file: 'auth.ts',
    line: 10,
    title: 'Expired token passes',
    detail: 'exp is not checked',
  }
  const leak = { ...concern, file: 'log.ts', line: 3, title: 'Token logged' }
  const reading = db.prepare(
    "INSERT INTO work_reviews (run_id, item_id, head, verdict, report, created_at, reader, scope, sent) VALUES (?, 'T-1', ?, 'concerns', ?, ?, 'second', ?, ?)",
  )
  // the full reading as the reader wrote it: the note first; the concern (number 1, concerns
  // first) went to the agent
  reading.run(
    'rv-1',
    'h1',
    JSON.stringify({ summary: '', findings: [note, concern] }),
    't1',
    'full',
    '[1]',
  )
  // the round reading: the concern still open, listed first now, then the note, then a new one
  reading.run(
    'rv-2',
    'h2',
    JSON.stringify({
      summary: '',
      findings: [
        { ...concern, detail: 'exp is not checked (still open after the round: no)' },
        note,
        leak,
      ],
      round: { from: 'h1', resolved: [] },
    }),
    't2',
    'round',
    null,
  )
  // the concern's proof (place 1 of rv-1) and its check after the fix
  db.prepare(
    "INSERT INTO work_proofs (run_id, item_id, finding, state, test_path, result_on_branch, created_at, updated_at) VALUES ('rv-1', 'T-1', 1, 'proven', 'auth.test.ts', 'failed', 't', 't')",
  ).run()
  db.prepare(
    "INSERT INTO work_proof_checks (run_id, finding, item_id, head, outcome, at) VALUES ('rv-1', 1, 'T-1', 'h2', 'failed', 't')",
  ).run()
  // the loop's row of the concern, last seen at place 0 of rv-2
  db.prepare(
    "INSERT INTO work_review_findings (item_id, key, reader, tag, title, file, line, detail, counts, outcome, round, number, reading, finding, created_at, updated_at) VALUES ('T-1', 'k', 'second', 'quality', 'Expired token passes', 'auth.ts', 10, '', 1, 'open', 1, 1, 'rv-2', 0, 't', 't')",
  ).run()

  expect(migrate(db, ':memory:')).toEqual({ from: 13, to: 22 })
  const report = (run: string) =>
    JSON.parse(
      db.prepare('SELECT report FROM work_reviews WHERE run_id = ?').pluck().get(run) as string,
    ) as { findings: { id: number; title: string }[] }
  const [n1, c1] = report('rv-1').findings
  const [c2, n2, l2] = report('rv-2').findings
  // the same finding has the same id in both readings, wherever the round report put it
  expect(c1?.title).toBe('Expired token passes')
  expect(c2?.id).toBe(c1?.id)
  expect(n2?.id).toBe(n1?.id)
  expect(new Set([c1?.id, n1?.id, l2?.id]).size).toBe(3)
  expect(
    JSON.parse(
      db.prepare("SELECT sent FROM work_reviews WHERE run_id = 'rv-1'").pluck().get() as string,
    ),
  ).toEqual([c1?.id])
  expect(db.prepare('SELECT finding_id FROM work_proofs').pluck().get()).toBe(c1?.id)
  expect(db.prepare('SELECT finding_id FROM work_proof_checks').pluck().get()).toBe(c1?.id)
  expect(db.prepare('SELECT finding_id FROM work_review_findings').pluck().get()).toBe(c1?.id)
  expect(db.prepare('SELECT reading, line FROM work_findings WHERE id = ?').get(c1?.id)).toEqual({
    reading: 'rv-2',
    line: 10,
  })
  // a tiller from before ids refuses the database instead of reading ids as places
  expect(() => migrate(db, 'tiller.db', MIGRATIONS.slice(0, -9))).toThrow(
    'tiller.db has schema version 22, this tiller knows 13',
  )
})

it("the upgrade gives a round's new finding its own id, never the id of one the round resolved", () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  findingsByPlace(db)
  db.pragma('user_version = 13')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'RUNNING', 'manual', 't', 't')",
  ).run()
  const c1 = (line: number) => ({
    kind: 'quality',
    weight: 'change',
    file: 'a.ts',
    line,
    title: 'Off by one',
    detail: '',
  })
  const reading = db.prepare(
    "INSERT INTO work_reviews (run_id, item_id, head, verdict, report, created_at, reader, scope) VALUES (?, 'T-1', ?, 'concerns', ?, ?, 'second', ?)",
  )
  reading.run('rv-1', 'h1', JSON.stringify({ summary: '', findings: [c1(10)] }), 't1', 'full')
  reading.run(
    'rv-2',
    'h2',
    JSON.stringify({ summary: '', findings: [c1(12)], round: { from: 'h1', resolved: [c1(10)] } }),
    't2',
    'round',
  )
  migrate(db, ':memory:')
  const report = (run: string) =>
    JSON.parse(
      db.prepare('SELECT report FROM work_reviews WHERE run_id = ?').pluck().get(run) as string,
    ) as { findings: { id: number }[]; round?: { resolved: { id: number }[] } }
  const old = report('rv-1').findings[0]?.id
  expect(report('rv-2').round?.resolved[0]?.id).toBe(old)
  expect(report('rv-2').findings[0]?.id).toEqual(expect.any(Number))
  expect(report('rv-2').findings[0]?.id).not.toBe(old)
})

it('readings from before their base was kept get the column, with nothing in it', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('ALTER TABLE work_reviews DROP COLUMN base')
  db.pragma('user_version = 14')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'PR_OPEN', 'manual', 't', 't')",
  ).run()
  db.prepare(
    "INSERT INTO work_reviews (run_id, item_id, head, verdict, created_at) VALUES ('rv-1', 'T-1', 'h', 'ok', 't')",
  ).run()
  expect(migrate(db, ':memory:')).toEqual({ from: 14, to: 22 })
  expect(db.prepare('SELECT base FROM work_reviews').pluck().get()).toBeNull()
  // a tiller from before refuses the database instead of reading readings without their base
  expect(() => migrate(db, 'tiller.db', MIGRATIONS.slice(0, -8))).toThrow(
    'tiller.db has schema version 22, this tiller knows 14',
  )
})

it('a database from before factory spend was kept gets the table, empty, and the version that says so', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('DROP TABLE factory_costs')
  db.pragma('user_version = 15')
  expect(migrate(db, ':memory:')).toEqual({ from: 15, to: 22 })
  expect(columns(db, 'factory_costs')).toEqual([
    'id',
    'kind',
    'cost_usd',
    'readings',
    'started_at',
    'finished_at',
    'artifact',
  ])
  expect(db.prepare('SELECT count(*) FROM factory_costs').pluck().get()).toBe(0)
  // a tiller from before refuses the database instead of leaving its --reread spend unreported
  expect(() => migrate(db, 'tiller.db', MIGRATIONS.slice(0, -7))).toThrow(
    'tiller.db has schema version 22, this tiller knows 15',
  )
})

it('the step that keeps factory spend fails on a table without its columns', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  db.exec('DROP TABLE factory_costs')
  db.exec('CREATE TABLE factory_costs (id INTEGER PRIMARY KEY, kind TEXT)')
  db.pragma('user_version = 15')
  expect(() => migrate(db, ':memory:')).toThrow(/factory_costs has no column cost_usd/)
  expect(schemaVersion(db)).toBe(15)
})

it('review.after_pr_budget_usd counts readings from the upgrade on; a new database counts every reading since the pull request opened', () => {
  const task = (db: Database.Database) => {
    db.prepare(
      "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'PR_OPEN', 'manual', 't', 't')",
    ).run()
    db.prepare(
      "INSERT INTO work_prs (item_id, number, url, created_at) VALUES ('T-1', 1, 'u', '2026-01-01T00:00:00.000Z')",
    ).run()
  }
  const reading = (db: Database.Database, id: string, at: string) =>
    db
      .prepare(
        "INSERT INTO work_reviews (run_id, item_id, head, verdict, cost_usd, created_at) VALUES (?, 'T-1', 'h', 'ok', 5, ?)",
      )
      .run(id, at)

  // a database from the build before the cap: $5 of readings after the pull request opened
  const old = new Database(':memory:')
  migrate(old, ':memory:', [])
  old.pragma('user_version = 16')
  task(old)
  reading(old, 'rv-1', '2026-01-02T00:00:00.000Z')
  const before = new Date().toISOString()
  expect(migrate(old, ':memory:')).toEqual({ from: 16, to: 22 })
  const mark = old
    .prepare("SELECT at FROM factory_marks WHERE key = 'after_pr_budget_usd'")
    .pluck()
    .get() as string
  expect(mark >= before).toBe(true)
  const pulls = new Pulls(new Db(old))
  expect(pulls.readingCostSincePr('T-1')).toBe(0)
  // a reading after the upgrade counts
  reading(old, 'rv-2', new Date(Date.parse(mark) + 1000).toISOString())
  expect(pulls.readingCostSincePr('T-1')).toBe(5)
  // opening again does not move the mark
  expect(migrate(old, ':memory:')).toEqual({ from: 22, to: 22 })
  expect(old.prepare('SELECT at FROM factory_marks').pluck().all()).toEqual([mark])

  // a new database has no mark: every reading since the pull request opened counts
  const fresh = new Database(':memory:')
  migrate(fresh, ':memory:')
  task(fresh)
  reading(fresh, 'rv-1', '2026-01-02T00:00:00.000Z')
  expect(fresh.prepare('SELECT count(*) FROM factory_marks').pluck().get()).toBe(0)
  expect(new Pulls(new Db(fresh)).readingCostSincePr('T-1')).toBe(5)
  // a reading from before the pull request opened never counts
  reading(fresh, 'rv-0', '2025-12-31T00:00:00.000Z')
  expect(new Pulls(new Db(fresh)).readingCostSincePr('T-1')).toBe(5)
})

it('timeline entries from before MCP clients get the column, none of them through one', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('ALTER TABLE work_events DROP COLUMN via')
  db.exec('DROP TABLE mcp_writes')
  db.pragma('user_version = 17')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'IMPORTED', 'manual', 't', 't')",
  ).run()
  db.prepare(
    "INSERT INTO work_events (item_id, at, actor, kind, text) VALUES ('T-1', 't', 'human', 'enqueued', NULL)",
  ).run()
  expect(migrate(db, ':memory:')).toEqual({ from: 17, to: 22 })
  expect(columns(db, 'work_events')).toContain('via')
  expect(db.prepare('SELECT via FROM work_events').pluck().get()).toBeNull()
  expect(columns(db, 'mcp_writes')).toEqual(['token', 'day', 'count'])
  // opening again changes nothing
  expect(migrate(db, ':memory:')).toEqual({ from: 22, to: 22 })
})

it('a database from before approaches gets the table, empty, and the version that says so', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('DROP TABLE work_approaches')
  db.pragma('user_version = 18')
  expect(migrate(db, ':memory:')).toEqual({ from: 18, to: 22 })
  expect(columns(db, 'work_approaches')).toEqual([
    'item_id',
    'requested',
    'agent_text',
    'approved_text',
    'approved_by',
    'approved_at',
    'corrected',
    'run_id',
    'cost_usd',
    'turns',
    'duration_s',
    'written_at',
    'created_at',
  ])
  expect(db.prepare('SELECT count(*) FROM work_approaches').pluck().get()).toBe(0)
  // opening again changes nothing
  expect(migrate(db, ':memory:')).toEqual({ from: 22, to: 22 })
})

it('the step that keeps approaches fails on a table without its columns', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  db.exec('DROP TABLE work_approaches')
  db.exec('CREATE TABLE work_approaches (item_id TEXT PRIMARY KEY, requested INTEGER)')
  db.pragma('user_version = 18')
  expect(() => migrate(db, ':memory:')).toThrow(/work_approaches has no column agent_text/)
})

it('timeline entries from before details were kept get the column, and are kept as they are', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('ALTER TABLE work_events DROP COLUMN detail')
  db.pragma('user_version = 19')
  db.prepare(
    "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES ('T-1', 't', '', 'o/r', '', 'default', 'abc', 'tiller/t-1', 'IMPORTED', 'manual', 't', 't')",
  ).run()
  const insert = db.prepare(
    "INSERT INTO work_events (item_id, at, actor, kind, text, cause) VALUES ('T-1', 't', 'factory', ?, ?, ?)",
  )
  insert.run('enqueued', 'queued automatically: x', null)
  insert.run('review', 'second reader skipped: x', 'reading_skipped')
  const rows = () => db.prepare('SELECT * FROM work_events ORDER BY id').all()
  const before = rows() as object[]
  expect(migrate(db, ':memory:')).toEqual({ from: 19, to: 22 })
  // nothing is filled in: an entry without a cause is read from its text (`event-cause.ts`)
  expect(rows()).toEqual(before.map((r) => ({ ...r, detail: null })))
  // opening again changes nothing
  expect(migrate(db, ':memory:')).toEqual({ from: 22, to: 22 })
  // a tiller from before refuses the database
  expect(() => migrate(db, 'tiller.db', MIGRATIONS.slice(0, -3))).toThrow(
    'tiller.db has schema version 22, this tiller knows 19',
  )
})

it('parked tasks and what people last wrote on a pull request get their tables; a tiller from before refuses the database', () => {
  const db = new Database(':memory:')
  migrate(db, ':memory:', [])
  // as the build before this migration left it
  db.exec('DROP TABLE work_parked')
  db.exec('DROP TABLE work_pr_activity')
  db.pragma('user_version = 20')
  expect(migrate(db, ':memory:')).toEqual({ from: 20, to: 22 })
  expect(columns(db, 'work_parked')).toEqual(['item_id', 'at', 'person', 'how'])
  expect(columns(db, 'work_pr_activity')).toEqual(['item_id', 'at'])
  expect(() => migrate(db, 'tiller.db', MIGRATIONS.slice(0, -2))).toThrow(
    'tiller.db has schema version 22, this tiller knows 20',
  )
})

it.each([20, 21])(
  'from version %i: verdicts older builds left in the text and preflight records of their shapes are rewritten once; the rest stays as it is',
  async (found) => {
    const dir = await mkdtemp(join(tmpdir(), 'tiller-migrate-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'tiller.db')
    const db = new Database(path)
    // the tables of version 21 are those of 22: only rows change; 20 had none for parked tasks
    const parking = ['work_parked', 'work_pr_activity']
    migrate(db, path, MIGRATIONS.slice(0, 20))
    if (found === 20) for (const table of parking) db.exec(`DROP TABLE ${table}`)
    db.pragma(`user_version = ${found}`)
    const report = {
      summary: 's',
      files: ['a.ts'],
      concepts: ['c'],
      dependencies: [],
      risks: [],
      questions: [],
      subtasks: [],
    }
    const sizes = { enabled: true, max_files: 10, max_concepts: 3, tolerance: 0.2 }
    const from = (source: string, accepts: string) => ({
      enabled: source,
      max_files: source,
      max_concepts: source,
      tolerance: source,
      accept_recommendations: accepts,
    })
    const current = {
      report,
      limits: {
        source: 'model',
        model: 'm',
        // another order of keys than this build writes: not a reason to write the row again
        from: { ...from('default', 'project'), max_files: 'model' },
        ...sizes,
        accept_recommendations: true,
      },
    }
    const { accept_recommendations: _, ...perModel } = {
      ...from('default', 'default'),
      max_files: 'model',
    }
    // task → its record as stored, and as it is after the migration; one entry = left as it is
    const records: Record<string, [before: string | null, after?: unknown]> = {
      'T-bare': [JSON.stringify(report), { report, limits: null }],
      'T-source': [
        JSON.stringify({ report, limits: { ...sizes, source: 'project' } }),
        {
          report,
          limits: {
            ...sizes,
            source: 'project',
            accept_recommendations: false,
            model: null,
            from: from('project', 'default'),
          },
        },
      ],
      'T-from': [
        JSON.stringify({
          report: null,
          limits: { ...sizes, source: 'model', model: 'm', from: perModel },
        }),
        {
          report: null,
          limits: {
            ...sizes,
            source: 'model',
            model: 'm',
            from: { ...perModel, accept_recommendations: 'default' },
            accept_recommendations: false,
          },
        },
      ],
      'T-half': [JSON.stringify({ report }), { report, limits: null }],
      // a key no reader knows would make the whole record unreadable
      'T-extra': [
        JSON.stringify({ ...current, note: 'x' }),
        { report: current.report, limits: current.limits },
      ],
      'T-current': [JSON.stringify(current, null, 1)],
      'T-no-limits': [JSON.stringify({ report, limits: null })],
      'T-null': [null],
      'T-broken': ['{oops'],
      'T-list': ['[1]'],
      'T-unknown-source': [JSON.stringify({ report, limits: { ...sizes, source: 'elsewhere' } })],
      'T-bad-from': [JSON.stringify({ report, limits: { ...sizes, source: 'project', from: 1 } })],
    }
    const item = db.prepare(
      "INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state, source, created_at, updated_at) VALUES (?, 't', '', 'o/r', '', 'default', 'abc', 'b', 'COMPLETED', 'manual', 't', 't')",
    )
    const preflight = db.prepare(
      "INSERT INTO work_preflights (item_id, run_id, verdict, report, cost_usd, created_at) VALUES (?, 'r', 'pass', ?, 0.1, 't')",
    )
    for (const [id, [before]] of Object.entries(records)) {
      item.run(id)
      preflight.run(id, before)
    }
    const event = db.prepare(
      "INSERT INTO work_events (item_id, at, actor, kind, text, verdict) VALUES ('T-bare', 't', ?, ?, ?, ?)",
    )
    const failed = 'verification failed: 1 of 3 tests newly failing\n- a > b'
    event.run('factory', 'verification', failed, null)
    event.run('factory', 'verification', 'verification passed: 3 tests', '{"status":"error"}')
    event.run('factory', 'verification', 'verification passed: 3 tests', '{oops')
    event.run('factory', 'verification', 'skipped: no changes on the branch', null)
    event.run('human', 'verification', failed, null)
    event.run('factory', 'state', failed, null)

    const parked = { item_id: 'T-bare', at: 't', person: null, how: 'cli' }
    if (found === 21)
      db.prepare('INSERT INTO work_parked VALUES (@item_id, @at, @person, @how)').run(parked)

    const rows = (table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
    const before = {
      preflights: rows('work_preflights') as { item_id: string; report: string | null }[],
      events: rows('work_events') as { verdict: string | null }[],
    }
    expect(migrate(db, path)).toEqual({ from: found, to: 22, backup: `${path}.before-v22` })
    expect(rows('work_parked')).toEqual(found === 21 ? [parked] : [])
    expect(columns(db, 'work_pr_activity')).toEqual(['item_id', 'at'])

    // every other column of the rows, and every row that is current or cannot be read, is unchanged
    const migrated = rows('work_preflights') as typeof before.preflights
    expect(migrated).toEqual(
      before.preflights.map((row) => {
        const after = records[row.item_id]?.[1]
        return after === undefined ? row : { ...row, report: expect.any(String) }
      }),
    )
    for (const row of migrated) {
      const after = records[row.item_id]?.[1]
      if (after !== undefined) expect(JSON.parse(row.report as string)).toEqual(after)
    }
    const verdict = {
      status: 'fail',
      failing: ['a > b'],
      removed: [],
      gone: [],
      sensitive: [],
      unproven: [],
      baseChecks: [],
      checks: [],
      more: {},
    }
    const events = rows('work_events') as typeof before.events
    expect(events).toEqual([
      { ...before.events[0], verdict: expect.any(String) },
      ...before.events.slice(1),
    ])
    expect(JSON.parse(events[0]?.verdict as string)).toEqual(verdict)

    // the copy is the database from before
    const copy = new Database(`${path}.before-v22`, { readonly: true })
    expect(schemaVersion(copy)).toBe(found)
    for (const table of parking) expect(columns(copy, table).length > 0).toBe(found === 21)
    expect(copy.prepare('SELECT * FROM work_preflights ORDER BY rowid').all()).toEqual(
      before.preflights,
    )
    copy.close()
    // a second open changes nothing
    expect(migrate(db, path)).toEqual({ from: 22, to: 22 })
    expect(rows('work_preflights')).toEqual(migrated)
    expect(rows('work_events')).toEqual(events)
    // the builds before refuse the database, and leave it as it is
    for (const knows of [20, 21])
      expect(() => migrate(db, path, MIGRATIONS.slice(0, knows - BASE_VERSION))).toThrow(
        `${path} has schema version 22, this tiller knows ${knows}: it was written by a newer tiller; upgrade tiller or restore the copy made before the upgrade`,
      )
    expect(schemaVersion(db)).toBe(22)
    db.close()

    // and this build reads what the migration wrote
    const items = new WorkItems(new Store(path, dir))
    expect(items.preflight('T-bare')).toMatchObject({ report, limits: null })
    expect(items.preflight('T-source')).toMatchObject(records['T-source']?.[1] as object)
    expect(items.preflight('T-from')).toMatchObject(records['T-from']?.[1] as object)
    expect(items.preflight('T-extra')).toMatchObject(current)
    expect(items.preflight('T-current')).toMatchObject(current)
    expect(items.preflight('T-null')).toMatchObject({ verdict: 'pass', report: null, limits: null })
    expect(items.preflight('T-unknown-source')).toMatchObject({ report, limits: null })
    expect(items.events('T-bare').map((e) => e.verdict?.status ?? null)).toEqual([
      'fail',
      'error',
      null,
      null,
      null,
      null,
    ])
    expect(items.events('T-bare')[0]?.verdict).toMatchObject(verdict)
    items.store.db.close()
  },
)

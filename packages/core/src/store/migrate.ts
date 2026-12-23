import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import { UserError } from '../util/errors.js'
import { oldShapes } from './migrate-compat.js'
import { findingIds } from './migrate-findings.js'
import { roundRows } from './migrate-rounds.js'
import { verdictColumn } from './migrate-verdicts.js'
import { SCHEMA } from './schema.js'

/**
 * One change of tables that already exist (a new column, a changed constraint, moved data).
 * New tables need none: `schema.sql` creates what is missing on every open.
 */
export interface Migration {
  /** what it does, for the log and for whoever reads a failed upgrade */
  name: string
  /**
   * SQL, or a function for what SQL cannot say (a column that may already be there, rows rewritten
   * by code). Run in one transaction together with the version bump.
   */
  up: string | ((db: Database.Database) => void)
}

/**
 * In order, never edited or removed once released: entry `i` takes a database from schema
 * version `i + 1` to `i + 2`. `schema.sql` always describes the result of all of them, so a new
 * database is created at the latest version and runs none.
 */
export const MIGRATIONS: Migration[] = [
  {
    name: 'agent configs renamed: c0-vanilla is default, c0-opus is opus',
    up: `
      UPDATE work_items SET config = 'default' WHERE config = 'c0-vanilla';
      UPDATE work_items SET config = 'opus' WHERE config = 'c0-opus';
      UPDATE repos SET config = 'default' WHERE config = 'c0-vanilla';
      UPDATE repos SET config = 'opus' WHERE config = 'c0-opus';
    `,
  },
  {
    name: 'verification entries of the timeline carry their verdict (work_events.verdict)',
    up: verdictColumn,
  },
  {
    name: 'Dependabot alerts of a task keep their vulnerable range and first patched version (work_alerts)',
    // rows from before keep NULL: the factory asks GitHub for the alert again when it needs them
    up: (db) => {
      const columns = (
        db.prepare('PRAGMA table_info(work_alerts)').all() as { name: string }[]
      ).map((c) => c.name)
      // `schema.sql` creates the table with the columns when the table was not there at all
      for (const column of ['vulnerable_range', 'first_patched'])
        if (!columns.includes(column)) db.exec(`ALTER TABLE work_alerts ADD COLUMN ${column} TEXT`)
    },
  },
  {
    name: 'timeline entries name the person the proxy signed in (work_events.person)',
    // entries from before keep NULL: who it was is not known
    up: (db) => {
      const columns = (
        db.prepare('PRAGMA table_info(work_events)').all() as { name: string }[]
      ).map((c) => c.name)
      if (!columns.includes('person')) db.exec('ALTER TABLE work_events ADD COLUMN person TEXT')
    },
  },
  {
    name: 'a pull request keeps the branch it targets (work_prs.target)',
    // pull requests from before keep NULL: they target the default branch, as they were opened
    up: (db) => {
      const columns = (db.prepare('PRAGMA table_info(work_prs)').all() as { name: string }[]).map(
        (c) => c.name,
      )
      if (!columns.includes('target')) db.exec('ALTER TABLE work_prs ADD COLUMN target TEXT')
    },
  },
  {
    name: 'a reading names its reader, the second or the deep one (work_reviews.reader)',
    // readings from before were all the second reader's
    up: (db) => {
      const columns = (
        db.prepare('PRAGMA table_info(work_reviews)').all() as { name: string }[]
      ).map((c) => c.name)
      if (!columns.includes('reader'))
        db.exec("ALTER TABLE work_reviews ADD COLUMN reader TEXT NOT NULL DEFAULT 'second'")
    },
  },
  {
    name: 'a reading of the second reader keeps its scope and the findings sent from it (work_reviews.scope, .sent)',
    // readings from before were all full ones; which of their findings went out is not known
    up: (db) => {
      const columns = (
        db.prepare('PRAGMA table_info(work_reviews)').all() as { name: string }[]
      ).map((c) => c.name)
      if (!columns.includes('scope'))
        db.exec("ALTER TABLE work_reviews ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'")
      if (!columns.includes('sent')) db.exec('ALTER TABLE work_reviews ADD COLUMN sent TEXT')
    },
  },
  {
    name: "a reader's test for a finding and what it proved are kept (work_proofs)",
    // schema.sql creates the table on every open, before this step; the step is the version a
    // database with proofs carries, so a tiller from before them refuses it instead of opening it
    // and leaving its proofs unread. It checks that the table is there as this build reads it
    // (the finding as `finding_id` since schema 14: schema.sql makes the table that way).
    up: (db) => {
      const columns = (
        db.prepare('PRAGMA table_info(work_proofs)').all() as { name: string }[]
      ).map((c) => c.name)
      for (const column of ['run_id', 'item_id', 'finding_id', 'state', 'result_on_branch'])
        if (!columns.includes(column)) throw new Error(`work_proofs has no column ${column}`)
    },
  },
  {
    name: "a proven test run again after the fix keeps its result per head, and the agent's refusal (work_proof_checks; work_proofs.after_fix_head, .refusal)",
    // proofs from before were never run after a fix nor refused. schema.sql creates
    // work_proof_checks on every open, before this step: the step checks it is there (the finding
    // as `finding_id` since schema 14, as schema.sql makes it).
    up: (db) => {
      const columns = (
        db.prepare('PRAGMA table_info(work_proofs)').all() as { name: string }[]
      ).map((c) => c.name)
      for (const column of ['after_fix_head', 'refusal'])
        if (!columns.includes(column)) db.exec(`ALTER TABLE work_proofs ADD COLUMN ${column} TEXT`)
      const checks = (
        db.prepare('PRAGMA table_info(work_proof_checks)').all() as { name: string }[]
      ).map((c) => c.name)
      for (const column of ['run_id', 'finding_id', 'head', 'outcome'])
        if (!checks.includes(column)) throw new Error(`work_proof_checks has no column ${column}`)
    },
  },
  {
    name: 'the review loop keeps its rounds, findings and why it stopped (work_review_rounds, work_review_findings, work_review_loops)',
    // schema.sql creates the tables on every open, before this step; the step is the version a
    // database with a review loop carries, so a tiller from before it refuses the database instead
    // of running rounds it does not record. It checks that the tables are there as this build reads them.
    up: (db) => {
      const tables = {
        work_review_rounds: ['item_id', 'n', 'head', 'state', 'run_id', 'answer_head'],
        work_review_findings: ['id', 'item_id', 'key', 'line', 'outcome', 'counts', 'round'],
        work_review_loops: ['item_id', 'stop', 'head'],
      }
      for (const [table, wanted] of Object.entries(tables)) {
        const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
          (c) => c.name,
        )
        for (const column of wanted)
          if (!columns.includes(column)) throw new Error(`${table} has no column ${column}`)
      }
    },
  },
  {
    name: 'the refusal of a proven test the pull request was given is kept (work_proofs.refusal_said)',
    // refusals from before count as not said: a run that repeats one says it once more, rather
    // than leave one the pull request never got (one recorded before it opened, its test passing)
    up: (db) => {
      const columns = (
        db.prepare('PRAGMA table_info(work_proofs)').all() as { name: string }[]
      ).map((c) => c.name)
      if (!columns.includes('refusal_said'))
        db.exec('ALTER TABLE work_proofs ADD COLUMN refusal_said TEXT')
    },
  },
  {
    name: 'review rounds and findings sent by hand are told by data, not by their text (work_events.cause, work_review_rounds.event_id); the round rows a task in the middle of its loop lacks are made',
    // a task whose loop began before work_review_rounds gets the rows of its earlier rounds, so
    // its rounds keep the numbers they had
    up: roundRows,
  },
  {
    name: 'one id per finding across readings: proofs, the findings sent and the review loop name a finding by it, not by its place in a report (work_findings; work_proofs.finding_id, work_proof_checks.finding_id, work_review_findings.finding_id, work_reviews.sent)',
    // the places and numbers of before become the ids of the findings they named
    up: findingIds,
  },
  {
    name: 'a reading keeps the commit it diffed against (work_reviews.base)',
    // readings from before keep NULL: `--reread` takes where their head left the base branch
    up: (db) => {
      const columns = (
        db.prepare('PRAGMA table_info(work_reviews)').all() as { name: string }[]
      ).map((c) => c.name)
      if (!columns.includes('base')) db.exec('ALTER TABLE work_reviews ADD COLUMN base TEXT')
    },
  },
  {
    name: 'model spend of the factory outside any task is kept: `tiller task review --reread` batches (factory_costs)',
    // schema.sql creates the table on every open, before this step; the step is the version a
    // database with such spend carries, so a tiller from before it refuses the database instead
    // of leaving that spend unreported. It checks that the table is there as this build reads it.
    up: (db) => {
      const columns = (
        db.prepare('PRAGMA table_info(factory_costs)').all() as { name: string }[]
      ).map((c) => c.name)
      for (const column of [
        'id',
        'kind',
        'cost_usd',
        'readings',
        'started_at',
        'finished_at',
        'artifact',
      ])
        if (!columns.includes(column)) throw new Error(`factory_costs has no column ${column}`)
    },
  },
  {
    name: 'review.after_pr_budget_usd counts readings from this upgrade on (factory_marks after_pr_budget_usd)',
    // readings recorded before the upgrade were made without the cap: counting them would leave
    // the next head of a pull request that already spent more unread, and hold its merge, at once.
    // schema.sql creates the table on every open, before this step; a new database gets no mark
    // and counts every reading since its pull requests opened.
    up: (db) => {
      db.prepare(
        "INSERT OR IGNORE INTO factory_marks (key, at) VALUES ('after_pr_budget_usd', ?)",
      ).run(new Date().toISOString())
    },
  },
  {
    name: 'timeline entries say when they came through an MCP client (work_events.via; mcp_writes)',
    // entries from before keep NULL: there were no MCP clients. schema.sql creates mcp_writes on
    // every open; a tiller from before ignores the table, so only the column needs this step.
    up: (db) => {
      const columns = (
        db.prepare('PRAGMA table_info(work_events)').all() as { name: string }[]
      ).map((c) => c.name)
      if (!columns.includes('via')) db.exec('ALTER TABLE work_events ADD COLUMN via TEXT')
    },
  },
  {
    name: 'a task may wait for an approved approach before its first run (work_approaches)',
    // schema.sql creates the table on every open, before this step; the step is the version a
    // database with approaches carries, so a tiller from before it refuses the database instead
    // of starting a run whose approach no one approved. It checks that the table is there as
    // this build reads it.
    up: (db) => {
      const columns = (
        db.prepare('PRAGMA table_info(work_approaches)').all() as { name: string }[]
      ).map((c) => c.name)
      for (const column of APPROACH_COLUMNS)
        if (!columns.includes(column)) throw new Error(`work_approaches has no column ${column}`)
    },
  },
  {
    name: 'timeline entries keep the values their text names, with their cause (work_events.detail)',
    // entries from before keep NULL: they are read from their text (`factory/event-cause.ts`),
    // as are those a factory of the build before writes while it still runs
    up: (db) => {
      const columns = (
        db.prepare('PRAGMA table_info(work_events)').all() as { name: string }[]
      ).map((c) => c.name)
      if (!columns.includes('detail')) db.exec('ALTER TABLE work_events ADD COLUMN detail TEXT')
    },
  },
  {
    name: 'a person may park a task (work_parked); when a person last wrote on a pull request is kept (work_pr_activity)',
    // schema.sql creates the tables on every open, before this step; the step is the version a
    // database with parked tasks carries, so a tiller from before it refuses the database instead
    // of holding others behind a parked task and turning its auto-merge on. It checks that the
    // tables are there as this build reads them.
    up: (db) => {
      const tables = {
        work_parked: ['item_id', 'at', 'person', 'how'],
        work_pr_activity: ['item_id', 'at'],
      }
      for (const [table, wanted] of Object.entries(tables)) {
        const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
          (c) => c.name,
        )
        for (const column of wanted)
          if (!columns.includes(column)) throw new Error(`${table} has no column ${column}`)
      }
    },
  },
  {
    name: 'verification entries without a stored verdict get it from their text, and preflight records of older builds the shape of today (work_events.verdict, work_preflights.report)',
    // what cannot be read stays as it is
    up: oldShapes,
  },
]

/** the columns of `work_approaches` this build reads */
const APPROACH_COLUMNS = [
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
]

/** Version 1 is the schema as it was when versions began; every database before that is at it. */
export const BASE_VERSION = 1

export interface Migrated {
  from: number
  to: number
  /** copy of the database made before the first change; absent when nothing was changed */
  backup?: string
}

const version = (db: Database.Database) => db.pragma('user_version', { simple: true }) as number

/**
 * Bring a database to the schema this build writes. A database of a newer build is refused: an
 * older build would write rows the newer one no longer reads the same way. Before an existing
 * database is changed, a copy of it is put next to it (`<db>.before-v<N>`).
 */
export function migrate(
  db: Database.Database,
  dbPath: string,
  migrations: Migration[] = MIGRATIONS,
): Migrated {
  const latest = BASE_VERSION + migrations.length
  const found = version(db)
  if (found > latest)
    throw new UserError(
      `${dbPath} has schema version ${found}, this tiller knows ${latest}: it was written by a newer tiller; upgrade tiller or restore the copy made before the upgrade`,
    )
  const fresh =
    found === 0 &&
    (
      db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as {
        n: number
      }
    ).n === 0
  // a new database is at the latest schema already; one from before versions began is at the base
  const from = fresh ? latest : Math.max(found, BASE_VERSION)
  let backup: string | undefined
  // before the first change: the copy is the database as the build before left it, with no table
  // or index of this one
  if (from !== latest && dbPath !== ':memory:' && dbPath !== '') {
    backup = `${dbPath}.before-v${latest}`
    // no copy kept and none there: another process upgraded the database first
    if (!fromFailedAttempt(db, backup, from) && !copyTo(db, backup, found) && !existsSync(backup))
      backup = undefined
  }
  db.exec(SCHEMA)
  if (found !== from) db.pragma(`user_version = ${from}`)
  if (from === latest) return { from, to: latest }
  // another process may be upgrading the same database: wait for it instead of failing
  db.pragma('busy_timeout = 60000')
  try {
    for (let v = from; v < latest; v++) {
      const m = migrations[v - BASE_VERSION] as Migration
      try {
        db.transaction(() => {
          // read under the write lock: a process that got here first has done this step
          if (version(db) !== v) return
          if (typeof m.up === 'string') db.exec(m.up)
          else m.up(db)
          db.pragma(`user_version = ${v + 1}`)
        }).immediate()
      } catch (e) {
        throw new Error(
          `migration ${v} → ${v + 1} (${m.name}) failed, the database is unchanged at version ${v}${backup ? `, a copy from before the upgrade is at ${backup}` : ''}: ${(e as Error).message}`,
        )
      }
    }
  } finally {
    db.pragma('busy_timeout = 5000')
  }
  // tables a migration expects from schema.sql exist by now; anything it dropped stays dropped
  return { from, to: latest, backup }
}

const objects = (db: Database.Database) =>
  db.prepare('SELECT name FROM sqlite_master').pluck().all() as string[]

/**
 * Is the copy at `path` from an attempt at this upgrade that failed? Then the copy, the older one,
 * is the one to keep. Such an attempt left its mark on the database: steps that held moved it past
 * the copy's version, and where the very first step failed, the database still has the tables and
 * indexes this build created before it, which the copy lacks. A copy with neither difference is
 * from an upgrade that was taken back since (the copy restored, the older build run again): the
 * database has changed after it, so it is replaced.
 */
function fromFailedAttempt(db: Database.Database, path: string, from: number): boolean {
  if (!existsSync(path)) return false
  try {
    const copy = new Database(path, { readonly: true, fileMustExist: true })
    try {
      if (Math.max(version(copy), BASE_VERSION) < from) return true
      const had = new Set(objects(copy))
      return objects(db).some((name) => !had.has(name))
    } finally {
      copy.close()
    }
  } catch {
    // not a database: nothing to keep
    return false
  }
}

/**
 * A copy of the database as it is, at `path`; false when the database is no longer at the schema
 * version `found`, and no copy was kept. Written under another name and renamed when it is
 * whole: a file at `path` is a complete copy, whatever interrupted an earlier attempt, and two
 * processes upgrading at once do not write into each other's.
 */
const STALE_PART_MS = 60 * 60 * 1000

function copyTo(db: Database.Database, path: string, found: number): boolean {
  const part = `${path}.${process.pid}-${randomBytes(4).toString('hex')}.part`
  try {
    // what an upgrade killed long ago left of its copy; one that is being written now is younger
    for (const name of readdirSync(dirname(path))) {
      const file = join(dirname(path), name)
      if (!name.startsWith(`${basename(path)}.`) || !/\.part(-journal)?$/.test(name)) continue
      const age = Date.now() - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
      if (age > STALE_PART_MS) rmSync(file, { force: true })
    }
    db.prepare('VACUUM INTO ?').run(part)
    // another process upgrading at the same moment got there first: what was copied is its result,
    // not the database from before, and must not take the place of the copy it made
    const copy = new Database(part, { readonly: true })
    const same = version(copy) === found
    copy.close()
    if (same) renameSync(part, path)
    else rmSync(part, { force: true })
    return same
  } catch (e) {
    rmSync(part, { force: true })
    rmSync(`${part}-journal`, { force: true })
    throw new Error(
      `no copy of the database could be made before the upgrade (${path}), nothing was changed: ${(e as Error).message}`,
    )
  }
}

export const schemaVersion = version

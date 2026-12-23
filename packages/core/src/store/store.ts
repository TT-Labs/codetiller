import { mkdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import Database from 'better-sqlite3'
import { z } from 'zod'
import type { Config } from '../config/config.js'
import type { CheckResult } from '../score/score.js'
import { UserError } from '../util/errors.js'
import { sha256 } from '../util/hash.js'
import { Db, fromJson } from './db.js'
import { BASE_VERSION, MIGRATIONS, type Migrated, migrate, schemaVersion } from './migrate.js'

/** What the store keeps of a benchmark task; the task file holds the rest. */
export interface TaskRow {
  id: string
  repo: string
  base_commit: string
  tags: string[]
  difficulty?: string | null
  spec_hash: string
}

export interface BenchmarkRecord {
  id: string
  name: string | null
  dataset: string
  split: string | null
  repeats: number
  started_at: string | null
  finished_at: string | null
  config_id: string
  config_name: string | null
  harness: string
  model: string
  skills: string[]
  runs: number
  successes: number
  cost_usd: number
}

export interface RunRecord {
  id: string
  task_id: string
  config_id: string
  benchmark_id: string | null
  repeat: number
  started_at: string
  duration_s: number | null
  cost_usd: number | null
  cost_source: string | null
  input_tokens: number | null
  output_tokens: number | null
  turns: number | null
  agent_exit: string | null
  diff_files: number | null
  diff_lines: number | null
  outcome: string | null
  score: number | null
}

export interface CheckRecord {
  run_id: string
  name: string
  passed: boolean
  total: number | null
  failed: number | null
  duration_s: number | null
}

export interface ConfigRecord {
  id: string
  name: string | null
  harness: string
  harness_version: string | null
  model: string
  skills: string[]
  prompt_template_hash: string
  limits: Record<string, number>
  created_at: string
}

const Names = z.array(z.string())
const Limits = z.record(z.string(), z.number())

/**
 * How to read a database of an older schema without touching it: the CLI opens (and migrates)
 * `tiller.db` of the directory it runs in, so a copy in a directory of its own is upgraded there
 * and read with `tiller analyze --db`. A directory without tiller.yaml is enough for that.
 */
const upgradeCopyHint = (dbPath: string) => {
  const name = basename(dbPath)
  return `to leave it as it is, upgrade a copy: copy ${name} with its ${name}-wal and ${name}-shm files (where there are) into a new directory${name === 'tiller.db' ? '' : ', named tiller.db there'}, run \`tiller task list\` in that directory (it upgrades the copy), then run \`tiller analyze --db <that directory>/tiller.db\``
}

export class Store {
  readonly db: Database.Database
  /** typed queries on `db` */
  readonly sql: Db
  /** schema version found and reached when this store was opened */
  readonly migrated: Migrated

  /**
   * `readOnly`: the file is opened read-only and never changed, not even migrated (`tiller
   * analyze`, possibly on a copy); a database at another schema version than this build's is
   * refused.
   */
  constructor(
    dbPath: string,
    readonly artifactsDir: string,
    opts: { readOnly?: boolean } = {},
  ) {
    if (opts.readOnly) {
      try {
        this.db = new Database(dbPath, { readonly: true, fileMustExist: true })
      } catch (e) {
        throw new UserError(`cannot open ${dbPath}: ${(e as Error).message}`)
      }
      this.db.pragma('query_only = ON')
      const found = schemaVersion(this.db)
      const latest = BASE_VERSION + MIGRATIONS.length
      if (found !== latest) {
        this.db.close()
        throw new UserError(
          `${dbPath} has schema version ${found}, this tiller reads ${latest}: ${found > latest ? 'upgrade tiller' : upgradeCopyHint(dbPath)}`,
        )
      }
      this.migrated = { from: found, to: found }
    } else {
      this.db = new Database(dbPath)
      this.db.pragma('journal_mode = WAL')
      this.db.pragma('foreign_keys = ON')
      this.migrated = migrate(this.db, dbPath)
    }
    this.sql = new Db(this.db)
  }

  async runDir(runId: string): Promise<string> {
    const dir = join(this.artifactsDir, runId)
    await mkdir(join(dir, 'checks'), { recursive: true })
    return dir
  }

  upsertTask(task: TaskRow, dataset: string) {
    this.sql.run(
      `INSERT INTO tasks (id, dataset, repo, base_commit, tags, difficulty, spec_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET base_commit=excluded.base_commit, tags=excluded.tags,
         difficulty=excluded.difficulty, spec_hash=excluded.spec_hash`,
      task.id,
      dataset,
      task.repo,
      task.base_commit,
      JSON.stringify(task.tags),
      task.difficulty ?? null,
      task.spec_hash,
    )
  }

  upsertConfig(id: string, config: Config, promptTemplate: string) {
    this.sql.run(
      `INSERT OR IGNORE INTO configs (id, name, harness, model, skills, prompt_template_hash, limits, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      config.name,
      config.harness,
      config.model,
      JSON.stringify(config.skills),
      sha256(promptTemplate),
      JSON.stringify(config.limits),
      this.sql.now(),
    )
  }

  insertRun(run: Record<string, unknown> & { id: string }, checks: CheckResult[]) {
    const cols = Object.keys(run)
    const tx = this.db.transaction(() => {
      this.sql.run(
        `INSERT INTO runs (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map((c) => `@${c}`).join(',')})`,
        run,
      )
      for (const c of checks)
        this.sql.run(
          'INSERT INTO checks (run_id, name, passed, total, failed, duration_s) VALUES (?, ?, ?, ?, ?, ?)',
          run.id,
          c.name,
          c.passed ? 1 : 0,
          c.total ?? null,
          c.failed ?? null,
          c.duration_s ?? null,
        )
    })
    tx()
  }

  createBenchmark(b: {
    id: string
    name: string
    dataset: string
    config_id: string
    split: string
    repeats: number
  }) {
    this.sql.run(
      'INSERT INTO benchmarks (id, name, dataset, config_id, split, repeats, started_at) VALUES (@id, @name, @dataset, @config_id, @split, @repeats, @started_at)',
      { ...b, started_at: this.sql.now() },
    )
  }

  finishBenchmark(id: string) {
    this.sql.run('UPDATE benchmarks SET finished_at = ? WHERE id = ?', this.sql.now(), id)
  }

  /** by id, else latest benchmark with that name */
  findBenchmark(nameOrId: string): { id: string; name: string } | undefined {
    return this.sql.one(
      'SELECT id, name FROM benchmarks WHERE id = ? OR name = ? ORDER BY started_at DESC LIMIT 1',
      nameOrId,
      nameOrId,
    )
  }

  benchmarkRuns(benchmarkId: string) {
    return this.sql.all<{
      task_id: string
      outcome: string
      cost_usd: number | null
      duration_s: number | null
    }>(
      'SELECT task_id, outcome, cost_usd, duration_s FROM runs WHERE benchmark_id = ?',
      benchmarkId,
    )
  }

  benchmarkSkills(benchmarkId: string): string[] {
    const r = this.sql.one<{ skills: string }>(
      'SELECT c.skills FROM benchmarks b JOIN configs c ON c.id = b.config_id WHERE b.id = ?',
      benchmarkId,
    )
    return fromJson(r?.skills ?? null, Names, 'config skills') ?? []
  }

  failedRuns(benchmarkId: string) {
    return this.sql.all<{ id: string; task_id: string }>(
      "SELECT id, task_id FROM runs WHERE benchmark_id = ? AND outcome != 'success' ORDER BY task_id",
      benchmarkId,
    )
  }

  // --- read side (dashboard / API) ---

  /** benchmarks with config and aggregates, newest first */
  listBenchmarks(): BenchmarkRecord[] {
    return this.sql
      .all<Omit<BenchmarkRecord, 'skills'> & { skills: string }>(
        `SELECT b.id, b.name, b.dataset, b.split, b.repeats, b.started_at, b.finished_at,
                c.id AS config_id, c.name AS config_name, c.harness, c.model, c.skills,
                COUNT(r.id) AS runs,
                COALESCE(SUM(r.outcome = 'success'), 0) AS successes,
                COALESCE(SUM(r.cost_usd), 0) AS cost_usd
         FROM benchmarks b JOIN configs c ON c.id = b.config_id
         LEFT JOIN runs r ON r.benchmark_id = b.id
         GROUP BY b.id ORDER BY b.started_at DESC`,
      )
      .map((b) => ({ ...b, skills: fromJson(b.skills, Names, 'config skills') ?? [] }))
  }

  getBenchmark(id: string): BenchmarkRecord | undefined {
    return this.listBenchmarks().find((b) => b.id === id)
  }

  runsOf(benchmarkId: string): RunRecord[] {
    return this.sql.all<RunRecord>(
      'SELECT * FROM runs WHERE benchmark_id = ? ORDER BY task_id, repeat',
      benchmarkId,
    )
  }

  getRun(id: string): RunRecord | undefined {
    return this.sql.one<RunRecord>('SELECT * FROM runs WHERE id = ?', id)
  }

  runChecks(runId: string): CheckRecord[] {
    return this.sql
      .all<Omit<CheckRecord, 'passed'> & { passed: number }>(
        'SELECT * FROM checks WHERE run_id = ? ORDER BY name',
        runId,
      )
      .map((c) => ({ ...c, passed: c.passed === 1 }))
  }

  /** every run of a dataset's tasks with model and fail_to_pass check (curation evidence) */
  datasetRuns(dataset: string) {
    return this.sql.all<{
      id: string
      task_id: string
      outcome: string | null
      model: string
      f2p_total: number | null
      f2p_failed: number | null
    }>(
      `SELECT r.id, r.task_id, r.outcome, c.model, k.total AS f2p_total, k.failed AS f2p_failed
       FROM runs r JOIN tasks t ON t.id = r.task_id JOIN configs c ON c.id = r.config_id
       LEFT JOIN checks k ON k.run_id = r.id AND k.name = 'fail_to_pass'
       WHERE t.dataset = ? ORDER BY r.task_id, r.started_at`,
      dataset,
    )
  }

  /** benchmarks of a dataset that have runs, oldest first */
  datasetBenchmarks(dataset: string): BenchmarkRecord[] {
    return this.listBenchmarks()
      .filter((b) => b.dataset === dataset && b.runs > 0)
      .reverse()
  }

  taskDataset(taskId: string): string | undefined {
    return this.sql.one<{ dataset: string }>('SELECT dataset FROM tasks WHERE id = ?', taskId)
      ?.dataset
  }

  /** `id` null = none is recorded (a preflight's run, an approach's): undefined, as for an unknown one */
  getConfig(id: string | null): ConfigRecord | undefined {
    if (id === null) return undefined
    const c = this.sql.one<
      Omit<ConfigRecord, 'skills' | 'limits'> & { skills: string; limits: string }
    >('SELECT * FROM configs WHERE id = ?', id)
    return (
      c && {
        ...c,
        skills: fromJson(c.skills, Names, 'config skills') ?? [],
        limits: fromJson(c.limits, Limits, 'config limits') ?? {},
      }
    )
  }

  close() {
    this.db.close()
  }
}

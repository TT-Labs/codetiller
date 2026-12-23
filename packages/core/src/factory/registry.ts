import { z } from 'zod'
import { type RepoProfile, RepoProfileSchema } from '../profile/profile.js'
import { type Db, fromJson, toJson } from '../store/db.js'
import type { Store } from '../store/store.js'
import { isCut } from './onboard.js'

export interface RepoEntry {
  /** GitHub owner/name */
  repo: string
  /** profile proposed at onboarding; null = the repository carries its own */
  profile: RepoProfile | null
  /** configs/<config>.yaml for its tasks */
  config: string
  /** issues with this label are imported; null = no intake */
  label: string | null
  /** the last baseline check: did the profile install and report */
  checked: { at: string; head: string; ok: boolean; summary: string } | null
  added_at: string
}

const CheckedSchema = z.object({
  at: z.string(),
  head: z.string(),
  ok: z.boolean(),
  summary: z.string(),
})

/** what one run saw of a test: passed, or failed (or errored) */
export type TestOutcome = 'pass' | 'fail'

/** A test of a repository whose outcome differed between runs at the same commit. */
export interface UnstableTest {
  repo: string
  /** the suite's name; `main` = the toolchain's own test command */
  suite: string
  test_id: string
  /** what the runs saw, in order */
  outcomes: TestOutcome[]
  /** when it was last seen differ */
  seen_at: string
  /** runs since then in which it did not */
  clean_runs: number
}

const OutcomesSchema = z.array(z.enum(['pass', 'fail']))

type RepoRow = Omit<RepoEntry, 'profile' | 'checked'> & {
  profile: string | null
  checked: string | null
}

/** Repositories added by onboarding (`tiller repo add`). */
export class Repos {
  constructor(private readonly db: Db) {}

  private entry(row: RepoRow): RepoEntry {
    return {
      ...row,
      profile: fromJson(
        row.profile,
        RepoProfileSchema,
        `sandbox profile (of ${row.repo}: run tiller repo add again)`,
      ),
      checked: fromJson(row.checked, CheckedSchema, 'baseline check of a repository'),
    }
  }

  /** undefined = not added (it may still be in tiller.yaml) */
  get(repo: string): RepoEntry | undefined {
    const row = this.db.one<RepoRow>('SELECT * FROM repos WHERE repo = ?', repo)
    return row && this.entry(row)
  }

  list(): RepoEntry[] {
    return this.db.all<RepoRow>('SELECT * FROM repos ORDER BY repo').map((r) => this.entry(r))
  }

  set(r: Omit<RepoEntry, 'added_at'>) {
    this.db.run(
      `INSERT INTO repos (repo, profile, config, label, checked, added_at)
       VALUES (@repo, @profile, @config, @label, @checked, @at)
       ON CONFLICT(repo) DO UPDATE SET profile = @profile, config = @config, label = @label, checked = @checked`,
      {
        repo: r.repo,
        profile: toJson(r.profile),
        config: r.config,
        label: r.label,
        checked: toJson(r.checked),
        at: this.db.now(),
      },
    )
  }

  remove(repo: string) {
    this.db.raw.transaction(() => {
      this.db.run('DELETE FROM repo_unstable_clean WHERE repo = ?', repo)
      this.db.run('DELETE FROM repo_unstable_tests WHERE repo = ?', repo)
      this.db.run('DELETE FROM repos WHERE repo = ?', repo)
    })()
  }

  /** the tests of `repo` known to be unstable, by suite and id */
  unstable(repo: string): UnstableTest[] {
    return this.db
      .all<Omit<UnstableTest, 'outcomes'> & { outcomes: string }>(
        'SELECT * FROM repo_unstable_tests WHERE repo = ? ORDER BY suite, test_id',
        repo,
      )
      .map((r) => ({
        ...r,
        outcomes:
          fromJson(r.outcomes, OutcomesSchema, `outcomes of unstable test ${r.test_id}`) ?? [],
      }))
  }

  /**
   * What the baseline of an onboarding found, per suite: the tests seen differ are recorded with
   * what the runs saw, their count of clean runs starts again. A known test that neither run
   * reported (renamed, deleted) is forgotten; one that was reported stays as it was. `reported`
   * null = the runs cannot tell (no report, timed out): the suite's rows stay as they are. `cut` =
   * files, packages and modules a run did not get through (`cutShort`): their rows stay too.
   */
  recordBaseline(
    repo: string,
    suites: {
      suite: string
      reported: ReadonlySet<string> | null
      cut?: ReadonlySet<string>
      unstable: { id: string; outcomes: TestOutcome[] }[]
    }[],
  ) {
    const at = this.db.now()
    this.db.raw.transaction(() => {
      for (const s of suites) {
        if (s.reported)
          for (const { test_id: id } of this.db.all<{ test_id: string }>(
            'SELECT test_id FROM repo_unstable_tests WHERE repo = ? AND suite = ?',
            repo,
            s.suite,
          ))
            if (!s.reported.has(id) && !isCut(id, s.cut)) this.forget(repo, s.suite, id)
        for (const t of s.unstable) {
          this.startOver(repo, s.suite, t.id)
          this.db.run(
            `INSERT INTO repo_unstable_tests (repo, suite, test_id, outcomes, seen_at, clean_runs)
             VALUES (@repo, @suite, @test_id, @outcomes, @at, 0)
             ON CONFLICT(repo, suite, test_id) DO UPDATE SET outcomes = @outcomes, seen_at = @at, clean_runs = 0`,
            { repo, suite: s.suite, test_id: t.id, outcomes: JSON.stringify(t.outcomes), at },
          )
        }
      }
    })()
  }

  /** an unstable test taken off the list, with the clean runs it counted */
  private forget(repo: string, suite: string, id: string) {
    this.startOver(repo, suite, id)
    this.db.run(
      'DELETE FROM repo_unstable_tests WHERE repo = ? AND suite = ? AND test_id = ?',
      repo,
      suite,
      id,
    )
  }

  /** the clean runs a test counted, forgotten: it was seen differ */
  private startOver(repo: string, suite: string, id: string) {
    this.db.run(
      'DELETE FROM repo_unstable_clean WHERE repo = ? AND suite = ? AND test_id = ?',
      repo,
      suite,
      id,
    )
  }

  /**
   * What the verification of task `of.task` at base commit `of.base` saw of the repository's
   * unstable tests. A `clean` test (passed at the base commit and with the change) counts a clean
   * run, once per task and base commit however often it is verified; at `clearAfter` it is taken
   * off the list. A test seen `differ` (failed, then passed when run once more) starts its count
   * again, with what the runs saw. Returns the tests taken off.
   */
  recordCleanRuns(
    repo: string,
    of: { task: string; base: string },
    seen: { clean: { suite: string; id: string }[]; differ: { suite: string; id: string }[] },
    clearAfter: number,
  ): { suite: string; id: string }[] {
    const at = this.db.now()
    const cleared: { suite: string; id: string }[] = []
    this.db.raw.transaction(() => {
      for (const t of seen.clean) {
        const listed = this.db.one(
          'SELECT 1 FROM repo_unstable_tests WHERE repo = ? AND suite = ? AND test_id = ?',
          repo,
          t.suite,
          t.id,
        )
        if (!listed) continue
        this.db.run(
          `INSERT OR IGNORE INTO repo_unstable_clean (repo, suite, test_id, item_id, base_commit, at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          repo,
          t.suite,
          t.id,
          of.task,
          of.base,
          at,
        )
        const row = this.db.one<{ clean_runs: number }>(
          `UPDATE repo_unstable_tests SET clean_runs = (
             SELECT count(*) FROM repo_unstable_clean c
             WHERE c.repo = @repo AND c.suite = @suite AND c.test_id = @id)
           WHERE repo = @repo AND suite = @suite AND test_id = @id RETURNING clean_runs`,
          { repo, suite: t.suite, id: t.id },
        )
        if (row && row.clean_runs >= clearAfter) {
          this.forget(repo, t.suite, t.id)
          cleared.push(t)
        }
      }
      for (const t of seen.differ) {
        const changed = this.db.run(
          `UPDATE repo_unstable_tests SET outcomes = ?, seen_at = ?, clean_runs = 0
           WHERE repo = ? AND suite = ? AND test_id = ?`,
          JSON.stringify(['fail', 'pass']),
          at,
          repo,
          t.suite,
          t.id,
        )
        if (changed) this.startOver(repo, t.suite, t.id)
      }
    })()
    return cleared
  }
}

/** The repositories onboarded in `store`, by name, without a factory (`tiller doctor`). */
export const onboardedRepos = (store: Store): string[] =>
  new Repos(store.sql).list().map((r) => r.repo)

/** Factory settings a human changes from the UI. */
export class Settings {
  constructor(private readonly db: Db) {}

  /** undefined = never set */
  get(key: string): string | undefined {
    return this.db.one<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)?.value
  }

  /**
   * null clears the setting. Every change is kept in `setting_changes`, with `person` when the
   * authenticating proxy named who made it.
   */
  set(key: string, value: string | null, person?: string) {
    const at = this.db.now()
    this.db.raw.transaction(() => {
      if (value === null) this.db.run('DELETE FROM settings WHERE key = ?', key)
      else
        this.db.run(
          'INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)',
          key,
          value,
          at,
        )
      this.db.run(
        'INSERT INTO setting_changes (key, value, at, person) VALUES (?, ?, ?, ?)',
        key,
        value,
        at,
        person ?? null,
      )
    })()
  }

  /** the changes of a setting, oldest first */
  changes(key: string): { value: string | null; at: string; person: string | null }[] {
    return this.db.all(
      'SELECT value, at, person FROM setting_changes WHERE key = ? ORDER BY id',
      key,
    )
  }
}

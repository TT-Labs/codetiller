import { z } from 'zod'
import { type RepoProfile, RepoProfileSchema } from '../profile/profile.js'
import { type Db, fromJson, toJson } from '../store/db.js'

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

/** what one run saw of a test: passed, failed (or errored), or not in its report at all */
export type TestOutcome = 'pass' | 'fail' | 'absent'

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

const OutcomesSchema = z.array(z.enum(['pass', 'fail', 'absent']))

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
   * Tests seen differ now: recorded with what the runs saw, their count of clean runs starts
   * again. A test known before and not among them stays as it was.
   */
  markUnstable(repo: string, tests: { suite: string; test_id: string; outcomes: TestOutcome[] }[]) {
    const at = this.db.now()
    this.db.raw.transaction(() => {
      for (const t of tests)
        this.db.run(
          `INSERT INTO repo_unstable_tests (repo, suite, test_id, outcomes, seen_at, clean_runs)
           VALUES (@repo, @suite, @test_id, @outcomes, @at, 0)
           ON CONFLICT(repo, suite, test_id) DO UPDATE SET outcomes = @outcomes, seen_at = @at, clean_runs = 0`,
          { repo, suite: t.suite, test_id: t.test_id, outcomes: JSON.stringify(t.outcomes), at },
        )
    })()
  }
}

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

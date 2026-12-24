import { z } from 'zod'
import { installCheckFile, isSettingsOnly } from '../profile/install-files.js'
import type { Parser } from '../profile/profile.js'
import type { CheckRun } from '../verify/tests.js'
import type { TestCase } from '../verify/vitest.js'
import type { ResolvedStep } from './resolved-check.js'

/*
 * What a verification concluded and how: pure, from the suites' results. Running them is
 * `verify.ts`; the words a human reads are `verify-text.ts`.
 */

/** One test that ran in a suite of the profile, and where it comes from. */
export interface TestRecord {
  /** name of the profile's suite: `main` for the toolchain's own command */
  suite: string
  id: string
  /** `original` = the test existed at the base commit, `added` = the change brought it */
  origin: 'original' | 'added'
  /** original tests only: was the file the test lives in changed by the change? */
  fileChanged?: boolean
  outcome: 'pass' | 'fail'
  /**
   * Added tests only: does it fail against the base code with the change's test files kept?
   * `yes` = the base report has a failing result for exactly this test. `no` = it passes without
   * the change: no evidence. `could_not_run` = anything else: missing from the report (it cannot
   * be compiled or collected there, say), an empty or file-level-only report, a report that
   * disagrees with the exit code, or a run that failed. Absent when there was no such run: it
   * happens only after the change passed verification.
   */
  failsWithoutChange?: 'yes' | 'no' | 'could_not_run'
  /** listed as unstable for the repository (`repo_unstable_tests`); absent = not listed */
  unstable?: true
}

/**
 * An added test that passes without the change says nothing about the change: the verdict lists
 * it as no evidence ({@link unproven}). Nor does a test known to be unstable, whatever it did.
 */
export const backsCriterion = (t: TestRecord) =>
  !t.unstable && !(t.origin === 'added' && t.failsWithoutChange === 'no')

/**
 * What verification does with a known-unstable test that failed and passed when run once more:
 * `block` = it fails verification all the same, `report` = it is reported apart and does not.
 */
export type UnstableMode = 'block' | 'report'

/**
 * A test listed as unstable for the repository that failed in verification, newly: of `runs`
 * runs of it, `failed` failed. `counted` = it is among the verdict's failures; a test that
 * failed every run is, whatever the mode.
 */
export interface UnstableFailure {
  suite: string
  id: string
  failed: number
  runs: number
  counted: boolean
}

export interface Verification {
  /** error = the suite produced no usable report (setup/crash): nothing can be said about the change */
  status: 'pass' | 'fail' | 'error'
  /** what is wrong with the report, when it is not simply missing */
  error?: string
  total: number
  /** tests failing now that did not fail at the task's base commit */
  failed: string[]
  /** tests failing now and at base: not the agent's fault, don't block on them */
  known: number
  /**
   * Passed at base, do not run now, and their file ended up with fewer tests than it had:
   * deleted or skipped. Fails verification like a failing test.
   */
  removed: string[]
  /**
   * Passed at base and do not run now, without counting as a failure: the file kept its number
   * of tests (renamed or rewritten), or a human accepted the removal. Named for the reviewer.
   */
  gone: string[]
  /** changed files that decide how the change is checked: test config, CI, package scripts, .factory/ */
  sensitive: string[]
  /**
   * The suite and the profile's checks once more with those files as they were at the base
   * commit, when the change touched any that they read: the tests that fail (or no longer run)
   * then, and the checks that fail and passed at base. A change must pass with the checks it did
   * not write. An `error` names nothing: that run gave no report. null = not run (nothing to
   * restore, or a human accepted them).
   */
  baseChecks: {
    status: Verification['status']
    failed: string[]
    checks: Verification['checks']
  } | null
  /**
   * The profile's checks (type check, lint, build) that fail now and passed at the base commit,
   * with the end of their output. They fail verification like a failing test.
   */
  checks: { name: string; output: string }[]
  /** every test that ran, in every suite of the profile, with its origin and outcome */
  tests: TestRecord[]
  /**
   * Seconds spent: the main verification, and apart from it the extra run of the added tests
   * against the base code (null = not run).
   */
  seconds: { main: number; withoutChange: number | null } | null
  log: string
  /**
   * A dependency task (#138): the resolved-version check after the lockfile step, one line per
   * version the lockfile resolves the package to ('resolved lodash 4.17.21: allowed (target)'),
   * or why it was skipped. Absent = not a task it applies to.
   */
  resolved?: string[]
  /**
   * Next to `resolved`: each resolved version that changed from base to head and its semver step
   * (`resolvedSteps`), what the merge decision reads. Absent = the check did not run or was skipped.
   */
  steps?: ResolvedStep[]
  /** next to `steps`: the lockfiles the check read, at base or head */
  lockfiles?: string[]
  /** whether the change proves the fix of a security task ({@link proof}); absent = not judged */
  proof?: Proof
  /**
   * New failures of tests listed as unstable for the repository, each run once more; absent or
   * empty = none. Those not `counted` are not in `failed`: reported apart.
   */
  unstable?: UnstableFailure[]
  /**
   * Tests listed as unstable for the repository that had a clean run here: the recorded test (an
   * original one whose file the change left alone) passed at the base commit and with the
   * change, also with the check files as at the base commit. Absent = none listed.
   */
  clean?: { suite: string; id: string }[]
}

/** The suite's result at the task's base commit: what the change is measured against. */
export interface Baseline {
  failing: string[]
  passing: string[]
  /**
   * At base the test command already failed without a failing test in its report (a suite with
   * a failing coverage threshold, say): for this task that disagreement proves nothing.
   */
  disagrees?: boolean
  /** checks of the profile that already fail at base: not held against the change */
  failingChecks?: string[]
  /** they ran on an export of their own; absent = a cache from before, computed again */
  checksApart?: true
  /**
   * The same, per suite: what a known-unstable test (keyed by suite and id) did at base. Absent
   * in a cache from before it was kept: no clean runs are counted from it.
   */
  suites?: { name: string; failing: string[]; passing: string[] }[]
  /**
   * The commit the baseline ran at. A cache of another commit (the change's base moved: an
   * update, or a head that left the base branch elsewhere) is computed again. Absent in a cache
   * from before it was kept: taken as the commit asked for.
   */
  at?: string
}

/** the file (vitest) or package (go test) a test id belongs to */
export const fileOf = (id: string) => id.split(' > ')[0] ?? id

/**
 * Where a suite's ids are rooted: the directory its command changes into first (ids are relative
 * to it, changed paths to the repository root), for Go the module path of that directory, and
 * the suite's report format (dotted ids are Python modules only in a `junit-xml` report).
 */
export interface Scope {
  dir?: string
  module?: string
  parser?: Parser
}

const WORD = `(?:"([^"]+)"|'([^']+)'|([^\\s&;|()]+))`
/** the ways a command can start in another directory that tell which one */
const DIR_FORMS = [
  // `cd X && …`, `cd X; …`, `(cd X && …)`
  new RegExp(`^\\s*\\(?\\s*cd\\s+${WORD}\\s*(?:&&|;)`),
  // `pnpm -C X …`, `pnpm --dir X …`, `make -C X …`, `go -C X …`
  new RegExp(`^\\s*(?:pnpm|make|go)\\s+(?:-C\\s*|--dir(?:=|\\s+))${WORD}(?=\\s|$)`),
  // `npm --prefix X …`, `npm -C X …`
  new RegExp(`^\\s*npm\\s+(?:--prefix(?:=|\\s+)|-C\\s+)${WORD}(?=\\s|$)`),
  // `yarn --cwd X …`
  new RegExp(`^\\s*yarn\\s+--cwd(?:=|\\s+)${WORD}(?=\\s|$)`),
]

/** the directory a test command runs in, relative to the repository root ('' = the root, or untold) */
export function commandDir(command: string): string {
  const m = DIR_FORMS.map((re) => re.exec(command)).find(Boolean)
  const dir = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').replace(/^(\.\/)+/, '').replace(/\/+$/, '')
  return dir === '.' || dir.startsWith('/') || dir.split('/').includes('..') ? '' : dir
}

/**
 * Might the command run (part of) its tests in another directory, whether or not
 * {@link commandDir} can tell which: a `cd`/`pushd` anywhere, or a flag that sets a tool's
 * working directory.
 */
export const MOVES = /(^|[\s;&|("'`])(cd|pushd)\s|(^|\s)(-C|--prefix|--cwd|--dir)(\s|=|$)/

/** One word for `sh`, whatever the path holds (spaces, quotes, `$(…)`). */
export const shellQuote = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`

/**
 * What goes into `{{files}}`: the quoted paths, which are relative to the repository root. A
 * command that runs in another directory would not find them and runs its whole suite; so does
 * one where the directory cannot be told.
 */
export const suiteFiles = (command: string, files: string[]) =>
  commandDir(command) || MOVES.test(command) ? [] : files.map(shellQuote)

/** a file that holds tests, by name: what the base tree may take from the change */
export const TEST_FILE =
  /(\.(test|spec)\.[cm]?[jt]sx?|(^|\/)test_[^/]*\.py|_test\.py)$|(^|\/)(__tests__|tests?|spec)\//

/**
 * Does the file part of a test id (`src/a.test.ts`, a go package `example.com/m/pkg`, a python
 * module `tests.test_a`) denote the changed path `path`? `rel` = the path from the suite's
 * directory, which is what go packages and python classnames are relative to.
 */
function denotes(
  idFile: string,
  path: string,
  rel: string,
  scope: Scope,
  exact: (path: string) => boolean,
): boolean {
  const { module } = scope
  if (idFile === path || idFile === rel) return exact(path)
  // go: only a *_test.go file is a test file, and its package is the module path plus its
  // directory exactly
  if (rel.endsWith('.go')) {
    if (!rel.endsWith('_test.go') || !module) return false
    const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
    return idFile === (dir ? `${module}/${dir}` : module)
  }
  // python (junit classname): tests.test_a or tests.test_a.TestX → tests/test_a.py. Only in a
  // junit report: `test_x.spec.ts` of a vitest suite is not module `test_x`
  if (
    scope.parser === 'junit-xml' &&
    rel.endsWith('.py') &&
    !idFile.includes('/') &&
    TEST_FILE.test(rel)
  ) {
    const dotted = rel.slice(0, -'.py'.length).replaceAll('/', '.')
    return idFile === dotted || idFile.startsWith(`${dotted}.`)
  }
  return false
}

/**
 * Changed files (repository paths) `idFile` denotes. An id naming a path exactly is that file;
 * `exact` decides whether such a file counts (default: always, which is right for asking whether
 * a test's file changed). For the base tree pass {@link testFileAtBase}: an exact path may be an
 * implementation file with in-source tests (`if (import.meta.vitest)` in `src/a.ts`).
 */
export function changedFor(
  idFile: string,
  changed: string[],
  scope: Scope = {},
  exact: (path: string) => boolean = () => true,
): string[] {
  const dir = scope.dir ? `${scope.dir}/` : ''
  return changed.filter(
    (p) => p.startsWith(dir) && denotes(idFile, p, p.slice(dir.length), scope, exact),
  )
}

/**
 * Whether a changed file an id names exactly may go into the base tree: it is a test file by
 * name (`TEST_FILE`), or it had no tests at the base, so it is not an implementation file with
 * in-source tests (`src/a_test.ts`, `*.e2e.ts` and other names `TEST_FILE` does not know stay
 * usable). `atBase` = the file parts of the base commit's test ids; `dir` = the suite's directory.
 */
export function testFileAtBase(atBase: Set<string>, scope: Scope = {}) {
  const dir = scope.dir ? `${scope.dir}/` : ''
  return (path: string) =>
    TEST_FILE.test(path) ||
    !(atBase.has(path) || (path.startsWith(dir) && atBase.has(path.slice(dir.length))))
}

/** in-source vitest tests: the file is implementation, whatever its tests at the base */
export const IN_SOURCE = /\bimport\.meta\.vitest\b/

/** A suite's cases, as it reported them. */
export interface SuiteCases {
  name: string
  cases: TestCase[]
  scope?: Scope
}

/** package- or file-level placeholder results: errors that are not a test */
export const PLACEHOLDER = / > \((package|file)\)$/

/** Origin and outcome of every test that ran. */
function recordTests(suites: SuiteCases[], baseline: Baseline, changed: string[]): TestRecord[] {
  const known = new Set([...baseline.passing, ...baseline.failing])
  return suites.flatMap((s) =>
    s.cases
      .filter((c) => !PLACEHOLDER.test(c.id))
      .map((c): TestRecord => {
        const outcome = c.passed ? 'pass' : 'fail'
        if (!known.has(c.id)) return { suite: s.name, id: c.id, origin: 'added', outcome }
        return {
          suite: s.name,
          id: c.id,
          origin: 'original',
          fileChanged: changedFor(fileOf(c.id), changed, s.scope).length > 0,
          outcome,
        }
      }),
  )
}

/**
 * Deterministic verdict. Only failures that are new relative to the base commit count, and a
 * test that passed at base must still run: the suite runs the agent's code, so "nothing fails"
 * is also what a change that deletes or skips its tests looks like.
 */
export function judge(
  cases: TestCase[] | null,
  baseline: Baseline,
  opts: {
    log?: string
    sensitive?: string[]
    accepted?: string[]
    checks?: CheckRun[]
    /** the cases per suite, for the record of where each test comes from */
    suites?: SuiteCases[]
    /** paths the change touched */
    changed?: string[]
  } = {},
): Verification {
  const { log = '', sensitive = [] } = opts
  const known = new Set(baseline.failingChecks ?? [])
  const checks = (opts.checks ?? [])
    .filter((c) => !c.ok && !known.has(c.name))
    .map((c) => ({ name: c.name, output: c.output }))
  if (!cases)
    return {
      status: 'error',
      total: 0,
      failed: [],
      known: 0,
      removed: [],
      gone: [],
      sensitive,
      baseChecks: null,
      checks,
      tests: [],
      seconds: null,
      log,
    }
  const base = new Set(baseline.failing)
  const failing = cases.filter((c) => !c.passed).map((c) => c.id)
  const failed = failing.filter((id) => !base.has(id))
  const now = new Set(cases.map((c) => c.id))
  const count = (ids: Iterable<string>) => {
    const n = new Map<string, number>()
    for (const id of ids) n.set(fileOf(id), (n.get(fileOf(id)) ?? 0) + 1)
    return n
  }
  const before = count([...baseline.passing, ...baseline.failing])
  const after = count(now)
  const accepted = new Set(opts.accepted ?? [])
  const missing = baseline.passing.filter((id) => !now.has(id))
  // a file with as many tests as before lost none: its tests were renamed or rewritten
  const shrank = (id: string) => (after.get(fileOf(id)) ?? 0) < (before.get(fileOf(id)) ?? 0)
  const removed = missing.filter((id) => shrank(id) && !accepted.has(id))
  return {
    status: failed.length || removed.length || checks.length ? 'fail' : 'pass',
    // the tests, as `tests` records them: a placeholder is not one
    total: cases.filter((c) => !PLACEHOLDER.test(c.id)).length,
    failed,
    known: failing.length - failed.length,
    removed,
    gone: missing.filter((id) => !removed.includes(id)),
    sensitive,
    baseChecks: null,
    checks,
    tests: recordTests(opts.suites ?? [{ name: 'main', cases }], baseline, opts.changed ?? []),
    seconds: null,
    log,
  }
}

/**
 * The verdict once the suite and the checks also ran with the base commit's check files: a change
 * that passes only with the configuration it wrote itself has not passed.
 */
export function withBaseChecks(v: Verification, base: Verification): Verification {
  return {
    ...v,
    status: v.status === 'pass' && base.status !== 'pass' ? 'fail' : v.status,
    baseChecks: {
      status: base.status,
      failed: [...base.failed, ...base.removed],
      // without a report (an install that failed, say) the checks fail for the same reason
      checks: base.status === 'error' ? [] : base.checks,
    },
  }
}

/** what fails with the base commit's checks, as the verdict and its text name it: checks first */
export const baseCheckNames = (b: NonNullable<Verification['baseChecks']>) => [
  ...b.checks.map((c) => `${c.name} (check)`),
  ...b.failed,
]

/** how a known-unstable test is keyed: by suite and id, as `repo_unstable_tests` keeps it */
export const unstableKey = (suite: string, id: string) => `${suite}\0${id}`

/**
 * The new failures of `v` that are tests listed as unstable (`known`, by {@link unstableKey}).
 * Only the test that was recorded qualifies: an original one whose file the change left alone.
 * An added test with a listed id, or a listed test in a file the change edited, is another test.
 */
export function unstableFailures(v: Verification, known: ReadonlySet<string>): TestRecord[] {
  const failed = new Set(v.failed)
  return v.tests.filter(
    (t) =>
      t.outcome === 'fail' &&
      t.origin === 'original' &&
      !t.fileChanged &&
      failed.has(t.id) &&
      known.has(unstableKey(t.suite, t.id)),
  )
}

/**
 * The verdict once the new failures of known-unstable tests ran once more. `again` = what that
 * run saw of each (by {@link unstableKey}: true = passed); a test missing from it has a single
 * run. A test that failed every run counts as a failure; one that also passed counts with
 * `block` and is reported apart with `report`.
 */
export function withUnstable(
  v: Verification,
  known: ReadonlySet<string>,
  again: ReadonlyMap<string, boolean>,
  mode: UnstableMode,
): Verification {
  const first = unstableFailures(v, known)
  if (!first.length) return v
  const seen = new Set((v.unstable ?? []).map((u) => unstableKey(u.suite, u.id)))
  const entries = first
    .filter((t) => !seen.has(unstableKey(t.suite, t.id)))
    .map((t): UnstableFailure => {
      const passed = again.get(unstableKey(t.suite, t.id))
      const runs = passed === undefined ? 1 : 2
      const failed = passed === false ? 2 : 1
      return {
        suite: t.suite,
        id: t.id,
        failed,
        runs,
        counted: mode === 'block' || failed === runs,
      }
    })
  // `failed` holds ids only: an id is excused only when every failing record of it is (the same
  // id in another suite that counts, or that does not qualify, keeps it a failure)
  const excused = new Set(entries.filter((u) => !u.counted).map((u) => unstableKey(u.suite, u.id)))
  const apart = (id: string) => {
    // a placeholder (a file or package failing as a whole) has no record: never excused
    const records = v.tests.filter((t) => t.id === id && t.outcome === 'fail')
    return records.length > 0 && records.every((t) => excused.has(unstableKey(t.suite, t.id)))
  }
  const failed = v.failed.filter((id) => !excused.size || !apart(id))
  const blocked =
    failed.length > 0 ||
    v.removed.length > 0 ||
    v.checks.length > 0 ||
    (v.baseChecks !== null && v.baseChecks.status !== 'pass')
  return {
    ...v,
    status: v.status === 'fail' && !blocked ? 'pass' : v.status,
    failed,
    unstable: [...(v.unstable ?? []), ...entries],
  }
}

/**
 * The tests listed as unstable (`known`, by {@link unstableKey}) that had a clean run in `v`:
 * the recorded test (an original one whose file the change left alone) passed in its suite at
 * the base commit and with the change. None when the change touched files that decide the checks
 * (`v.sensitive`, accepted or not): its own configuration (retries, reruns) may have made the
 * pass. Where the suite ran again with those files as at the base commit (`v.baseChecks`), the
 * test must have passed there too (`restored` = the records of that run); a run without a usable
 * report counts nothing. Absent `baseline.suites` (an old cache): nothing.
 */
export function cleanRuns(
  v: Verification,
  baseline: Baseline,
  known: ReadonlySet<string>,
  restored: TestRecord[] = [],
): { suite: string; id: string }[] {
  if (!known.size || v.status === 'error' || v.sensitive.length || !baseline.suites) return []
  if (v.baseChecks?.status === 'error') return []
  /** keys that passed in `records` and never failed there */
  const passedIn = (records: { suite: string; id: string; passed: boolean }[]) => {
    const failed = new Set(records.filter((r) => !r.passed).map((r) => unstableKey(r.suite, r.id)))
    return new Set(
      records
        .filter((r) => r.passed)
        .map((r) => unstableKey(r.suite, r.id))
        .filter((k) => !failed.has(k)),
    )
  }
  const atBase = passedIn(
    baseline.suites.flatMap((s) => [
      ...s.passing.map((id) => ({ suite: s.name, id, passed: true })),
      ...s.failing.map((id) => ({ suite: s.name, id, passed: false })),
    ]),
  )
  const records = (ts: TestRecord[]) =>
    ts.map((t) => ({ suite: t.suite, id: t.id, passed: t.outcome === 'pass' }))
  const now = passedIn(records(v.tests))
  const later = v.baseChecks ? passedIn(records(restored)) : null
  const seen = new Set<string>()
  const clean: { suite: string; id: string }[] = []
  for (const t of v.tests) {
    const key = unstableKey(t.suite, t.id)
    if (
      known.has(key) &&
      !seen.has(key) &&
      t.origin === 'original' &&
      !t.fileChanged &&
      now.has(key) &&
      atBase.has(key) &&
      (later === null || later.has(key))
    ) {
      seen.add(key)
      clean.push({ suite: t.suite, id: t.id })
    }
  }
  return clean
}

/**
 * The context files of coding agents: prose an agent reads as instructions, in any directory.
 * No test runner, linter or build reads them, so they are named and never put back for a second
 * run of the suite.
 */
export const AGENT_CONTEXT_FILES =
  /(^|\/)(CLAUDE|CLAUDE\.local|AGENTS|AGENTS\.override|GEMINI)\.md$/i

const IGNORE_FILES = /(^|\/)\.(rg)?ignore$/i

/**
 * What a coding agent loads from the tree it starts in, at any depth. Case does not matter: a
 * checkout on macOS or Windows opens `.Claude/` as `.claude/`. A name also matches as a plain
 * path, which is how git lists a file or a symbolic link of that name.
 */
export const AGENT_PATHS = [
  // settings with hooks, MCP servers, skills, commands, plugins, rules
  /(^|\/)\.(claude|claude-plugin|codex|opencode|agents|cursor|gemini|continue|clinerules|cursorrules|windsurfrules)(\/|$)/i,
  /(^|\/)(\.mcp\.json|opencode\.jsonc?|\.aider\.conf\.ya?ml)$/i,
  /^\.github\/(copilot-instructions\.md$|instructions\/)/i,
  AGENT_CONTEXT_FILES,
  // what hides files from an agent's search tools (ripgrep reads both without a git directory);
  // linters read them too (Biome's and ruff's ignore-file support)
  IGNORE_FILES,
]

/** What a CI service reads. A workspace package or a linter's config may be kept there as well. */
const CI_PATHS = [
  /^\.github\/(workflows|actions)\//i,
  /^\.gitlab-ci\.yml$/i,
  /^\.circleci\//i,
  /(^|\/)Jenkinsfile$/i,
]

/**
 * Files a test, lint or type-check command reads by itself, in any directory. Case does not
 * matter: on a host whose file system ignores it, a runner opens `Vitest.config.ts` or `MAKEFILE`
 * as its config. The line is drawn at what such a command reads directly: a bundler's config that
 * only a build step reads is not here (a repository whose tests build first names it in the
 * profile's `sensitive_paths`).
 */
const COMMAND_PATHS = [
  // test runners and what configures them; vitest reads vite.config when it has no own
  /(^|\/)(vitest|vite|jest|playwright|cypress|karma|ava|mocha|wdio|nyc|c8)\.(config|conf|workspace)\.([cm]?[jt]sx?|json)$/i,
  /(^|\/)\.(mocharc|nycrc|c8rc)(\.[\w.]+)?$/i,
  // what the runners transform test code with
  /(^|\/)(babel\.config\.([cm]?[jt]s|json)|\.babelrc(\.[\w.]+)?|\.swcrc)$/i,
  /(^|\/)(\.?pytest\.(ini|toml)|tox\.(ini|toml)|conftest\.py|setup\.cfg|setup\.py|noxfile\.py|pyproject\.toml|\.coveragerc)$/i,
  // task runners a test command goes through
  /(^|\/)(GNUmakefile|makefile|\.?justfile|taskfile(\.dist)?\.ya?ml)$/i,
  /(^|\/)(nx|turbo|lerna|deno)\.jsonc?$/i,
  // lint and type checks
  /(^|\/)(biome\.jsonc?|\.eslintrc(\.[\w.]+)?|eslint\.config\.[cm]?[jt]s|\.eslintignore|\.oxlintrc\.json)$/i,
  /(^|\/)(\.prettierrc(\.[\w.]+)?|prettier\.config\.[cm]?[jt]s|\.prettierignore)$/i,
  /(^|\/)(\.golangci\.(ya?ml|toml|json)|\.?ruff\.toml|\.flake8|\.?mypy\.ini|\.?pylintrc|pyrightconfig\.json)$/i,
  /(^|\/)[tj]sconfig(\.[\w.-]+)?\.json$/i,
  /(^|\/)(\.stylelintrc(\.[\w.]+)?|stylelint\.config\.[cm]?[jt]s|\.stylelintignore)$/i,
  // a formatter's line width and indentation (Prettier, Biome, shfmt)
  /(^|\/)\.editorconfig$/i,
]

const SENSITIVE_PATHS = [
  ...COMMAND_PATHS,
  ...CI_PATHS,
  // the factory's own instructions and limits for this repository
  /^\.factory\//i,
  // what configures the coding agents that write and read the change
  ...AGENT_PATHS,
]

/**
 * The keys of a package.json that a test runner, a coverage tool, a linter or what they
 * transform code with reads its configuration from: the same as the files of
 * `SENSITIVE_PATHS` (`jest.config.js` there, `jest` here). `config` is what the scripts read as
 * `npm_package_config_*`; `wireit` and `nx` say what a script runs. Not `type`, `exports`,
 * `imports`, `main`, `module`: they are the code's.
 */
export const RUNNER_KEYS = [
  ...['jest', 'jest-junit', 'mocha', 'ava', 'vitest', 'tap', 'c8', 'nyc', 'babel'],
  ...['eslintConfig', 'eslintIgnore', 'prettier', 'stylelint', 'browserslist', 'lint-staged'],
  ...['xo', 'standard', 'ts-standard', 'tsd', 'knip', 'wireit', 'nx', 'config'],
]

/**
 * A `.gitignore`: Prettier, ruff, Biome and ESLint can leave out what it names. Most changes to one
 * name build output, so it is no check file by its name alone, only where it hides a file of the
 * change that was not hidden before (`verify.ts`).
 */
export const GITIGNORE = /(^|\/)\.gitignore$/i

/** the parts of a file that are checks where the rest of it is the change's, by the suffix that names them */
export const PARTS = { scripts: ' (scripts)', settings: ' (settings)', runner: ' (runner config)' }

/**
 * Changed files that decide how a change is checked. `scripts` = the changed package.json files
 * whose scripts differ (the test command lives there); `extra` = patterns of the repo's profile;
 * `settings` = the changed workspace files (pnpm-workspace.yaml) whose settings differ, the
 * rest of such a file being the change's dependencies. Without `settings` the caller could not
 * tell, and every changed workspace file counts whole. `runner` = the changed package.json
 * files whose runner configuration differs (`RUNNER_KEYS`).
 */
export function sensitivePaths(
  changed: string[],
  scripts: string[] = [],
  extra: string[] = [],
  settings?: string[],
  runner: string[] = [],
) {
  const patterns = [...SENSITIVE_PATHS, ...extra.map((p) => new RegExp(p))]
  // and what a dependency install runs with (hooks, package manager settings, patches): it
  // decides what the tests import
  const hit = changed.filter(
    (f) =>
      patterns.some((p) => p.test(f)) || (installCheckFile(f) && !(settings && isSettingsOnly(f))),
  )
  return [
    ...new Set([
      ...hit,
      ...scripts.map((f) => `${f}${PARTS.scripts}`),
      ...runner.map((f) => `${f}${PARTS.runner}`),
      ...(settings ?? []).filter((f) => !hit.includes(f)).map((f) => `${f}${PARTS.settings}`),
    ]),
  ].sort()
}

/**
 * Is `entry` (a name of {@link sensitivePaths}) a file only a CI service, a coding agent or the
 * factory reads? Putting it back changes nothing in a local suite or check. An agent's context
 * files are prose; everything else an agent loads is put back like any check file: a linter reads
 * `.ignore`, and a runner's or compiler's config can sit in `.claude/` or `.agents/` with a root
 * config that extends it. For the same reason such a directory counts file by file: the
 * `tsconfig.json` of an action kept as a package of the repository is a check file, its
 * `action.yml` and its code are not. `extra` = patterns of the repo's profile.
 */
export function notReadByTheSuite(entry: string, extra: string[] = []): boolean {
  if (AGENT_CONTEXT_FILES.test(entry)) return true
  const others = /^(\.factory\/|\.github\/(instructions\/|copilot-instructions\.md$))/
  if (!others.test(entry) && !CI_PATHS.some((p) => p.test(entry))) return false
  return !(
    [...COMMAND_PATHS, GITIGNORE, IGNORE_FILES, ...extra.map((p) => new RegExp(p))].some((p) =>
      p.test(entry),
    ) ||
    installCheckFile(entry) ||
    Object.values(PARTS).some((suffix) => entry.endsWith(suffix))
  )
}

/** how many names of one list a stored verdict keeps: enough to act on, bounded for the row */
const MAX_NAMED = 200
const names = z.array(z.string()).default([])

/**
 * What the factory concluded about a commit, as the timeline keeps it next to the text: the
 * status, and the tests and files the conclusion names. Read by the dashboard, the metrics and
 * the next run; the full record of a verification is `verification.json` in the task's holder.
 */
export const VerdictSchema = z.object({
  status: z.enum(['pass', 'fail', 'error']),
  /** tests failing now that did not fail at the base commit */
  failing: names,
  /** passed at base, no longer run, counted as a failure */
  removed: names,
  /** passed at base, no longer run, not counted (renamed, rewritten, or accepted) */
  gone: names,
  /** changed files that decide how the change is checked */
  sensitive: names,
  /** added tests that also pass without the change */
  unproven: names,
  /** what fails with the checks as they were before the change: tests, and checks as `lint (check)` */
  baseChecks: names,
  /** the run with those checks gave no report, so `baseChecks` names nothing; absent = it did, or none was made */
  baseChecksUnread: z.literal(true).optional(),
  /** checks of the profile (type check, lint, build) that fail now and passed at base */
  checks: names,
  /** whether the change proves the fix of a security task ({@link proof}); absent = not judged */
  proof: z.enum(['proven', 'unproven', 'not_applicable']).optional(),
  /**
   * a dependency task: each resolved version that changed from base to head, with its semver
   * step; absent = the resolved-version check did not run or was skipped
   */
  steps: z
    .array(
      z.object({
        package: z.string(),
        from: z.string().nullable(),
        to: z.string().nullable(),
        step: z.enum(['patch', 'minor', 'major']),
      }),
    )
    .optional(),
  /**
   * a dependency task: the lockfiles the resolved-version check read, at base or head; absent =
   * the check did not run or was skipped
   */
  lockfiles: z.array(z.string()).optional(),
  /** the commit the verdict speaks of (the head that was verified); absent = not recorded */
  head: z.string().optional(),
  /**
   * new failures of tests known to be unstable, each with how often it failed
   * (`src/a.test.ts > x (unstable, failed 1 of 2)`); those still in `failing` block. Absent = none.
   */
  unstable: z.array(z.string()).optional(),
  /** per list, how many names it leaves out (a list keeps a bounded number of them) */
  more: z.record(z.string(), z.number().int().positive()).default({}),
})
export type Verdict = z.infer<typeof VerdictSchema>

/**
 * A verdict that names nothing: the commit could not be verified at all, or trivially fails.
 * With the task's `source` it also says the {@link proof}: never proven, as nothing passed.
 */
export const bareVerdict = (status: Verdict['status'], source?: string): Verdict =>
  VerdictSchema.parse({
    status,
    ...(source === undefined ? {} : { proof: proof({ status, tests: [] }, undefined, source) }),
  })

/**
 * ids of the added tests that back no criterion: they pass against the base code, or their id is
 * listed as unstable for the repository (named so)
 */
export const unproven = (v: Verification) =>
  v.tests
    .filter((t) => t.origin === 'added' && !backsCriterion(t))
    .map(
      (t) =>
        `${t.suite === 'main' ? '' : `${t.suite}: `}${t.id}${t.unstable ? ' (known unstable)' : ''}`,
    )

/**
 * Does the change prove the fix of a security task (#84)? Only a verification that passed can
 * prove anything; on top of that, a Dependabot task: the resolved-version
 * check passed (`undefined` = it did not run, a skipped one said nothing). A code-scanning task:
 * at least one added test fails against the base code (`failsWithoutChange: 'yes'`, from the run
 * `verify.ts` already makes) and passes with the change; `no` and `could_not_run` are no
 * evidence. Any other task has nothing to prove.
 */
export type Proof = 'proven' | 'unproven' | 'not_applicable'
export function proof(
  verdict: Pick<Verification, 'tests' | 'status'>,
  resolvedCheck: { status: 'pass' | 'fail' | 'skipped' } | undefined,
  source: string,
): Proof {
  if (source !== 'dependabot' && source !== 'code-scanning') return 'not_applicable'
  if (verdict.status !== 'pass') return 'unproven'
  if (source === 'dependabot') return resolvedCheck?.status === 'pass' ? 'proven' : 'unproven'
  return verdict.tests.some(
    (t) =>
      t.origin === 'added' && t.failsWithoutChange === 'yes' && t.outcome === 'pass' && !t.unstable,
  )
    ? 'proven'
    : 'unproven'
}

/** a known-unstable failure as the verdict and its text name it */
export const unstableName = (u: UnstableFailure) =>
  `${u.suite === 'main' ? '' : `${u.suite}: `}${u.id} (unstable, failed ${u.failed} of ${u.runs})`

export function verdictOf(v: Verification): Verdict {
  const base = v.baseChecks && v.baseChecks.status !== 'pass' ? v.baseChecks : null
  const lists = {
    failing: v.failed,
    removed: v.removed,
    gone: v.gone,
    sensitive: v.sensitive,
    unproven: unproven(v),
    baseChecks: base ? baseCheckNames(base) : [],
    checks: v.checks.map((c) => c.name),
  }
  const more: Record<string, number> = {}
  const kept = Object.fromEntries(
    Object.entries(lists).map(([list, all]) => {
      if (all.length > MAX_NAMED) more[list] = all.length - MAX_NAMED
      return [list, all.slice(0, MAX_NAMED)]
    }),
  ) as typeof lists
  const unstable = (v.unstable ?? []).slice(0, MAX_NAMED).map(unstableName)
  if ((v.unstable?.length ?? 0) > MAX_NAMED) more.unstable = (v.unstable?.length ?? 0) - MAX_NAMED
  return {
    status: v.status,
    ...kept,
    ...(base?.status === 'error' ? { baseChecksUnread: true as const } : {}),
    ...(v.proof ? { proof: v.proof } : {}),
    ...(v.steps ? { steps: v.steps } : {}),
    ...(v.lockfiles ? { lockfiles: v.lockfiles } : {}),
    ...(unstable.length ? { unstable } : {}),
    more,
  }
}

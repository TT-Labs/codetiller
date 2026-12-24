import { lstat, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { isSettingsOnly, withSettingsOf, workspaceSettings } from '../profile/install-files.js'
import type { Parser, RepoProfile } from '../profile/profile.js'
import { ensureDeps } from '../sandbox/deps.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { stableStringify } from '../util/hash.js'
import { readInside, readRegular } from '../util/read.js'
import { type CheckRun, runCheck, runTests, type TestRun } from '../verify/tests.js'
import { goBuildNotes } from './gobuild.js'
import type { TaskRepo } from './repo.js'
import {
  type Baseline,
  changedFor,
  cleanRuns,
  commandDir,
  fileOf,
  GITIGNORE,
  IN_SOURCE,
  judge,
  notReadByTheSuite,
  PARTS,
  PLACEHOLDER,
  RUNNER_KEYS,
  type Scope,
  type SuiteCases,
  sensitivePaths,
  suiteFiles,
  TEST_FILE,
  type TestRecord,
  testFileAtBase,
  type UnstableMode,
  unstableFailures,
  unstableKey,
  type Verification,
  withBaseChecks,
  withUnstable,
} from './verdict.js'

/** the largest go.mod that is read, as Go's own limit for one in a module (16 MB) */
const GO_MOD_MAX = 16 * 1024 * 1024

/**
 * The scope of the suite with `command` and report format `parser`, in the exported `tree` (its
 * go.mod names the module).
 */
export async function scopeOf(command: string, tree: string, parser?: Parser): Promise<Scope> {
  const dir = commandDir(command)
  // the tree is the change's, and its tests ran in it: a go.mod that leads out of it is not read
  const read = await readInside(tree, join(dir, 'go.mod'), GO_MOD_MAX)
  const mod = 'bytes' in read ? read.bytes.toString('utf8') : ''
  const module = /^module\s+("?)(\S+?)\1\s*$/m.exec(mod)?.[2]
  return { ...(dir ? { dir } : {}), ...(module ? { module } : {}), ...(parser ? { parser } : {}) }
}

export interface VerifyDeps {
  sandbox: Sandbox
  profile: RepoProfile
  repo: TaskRepo
  /** GitHub owner/name (deps volume key) */
  repoName: string
  log?: (m: string) => void
  /**
   * The repository's tests known to be unstable, and what a failure of one that passes when run
   * again does (`.factory/factory.yaml` `verify.unstable`). Absent = none known.
   */
  unstable?: { tests: { suite: string; id: string }[]; mode: UnstableMode }
}

/** Is `target` inside `root` once links are followed? A path of the change may run through a symlink. */
async function inside(root: string, target: string): Promise<boolean> {
  let dir = dirname(target)
  // the deepest directory that exists decides where a write would land
  while (!(await realpath(dir).catch(() => null))) dir = dirname(dir)
  const real = await realpath(dir)
  const base = await realpath(root)
  return real === base || real.startsWith(base + sep)
}

const PACKAGE_JSON = /(^|\/)package\.json$/

/**
 * The most bytes of a package.json or workspace file whose checks are put back. It is the
 * change's file, parsed and written again in this process: far above any real one, no more.
 */
const CHECK_FILE_MAX = 1024 * 1024
/** the deepest indentation kept: `JSON.stringify` repeats it for every level and element */
const INDENT_MAX = 8
/** the most indentation written into one file */
const LAID_OUT_MAX = 8 * 1024 * 1024

/**
 * A package.json with the content `pkg`: `before` (the base's) byte for byte where that says the
 * same, else laid out as `now` (indentation, line ends, last newline). A format check reads it.
 */
function asWritten(pkg: Record<string, unknown>, before: string | null, now: string): string {
  if (before && JSON.stringify(JSON.parse(before)) === JSON.stringify(pkg)) return before
  const indent = /^\s*\{\r?\n([ \t]+)/.exec(now)?.[1]?.slice(0, INDENT_MAX) ?? 2
  // (the end by hand: a pattern for it takes quadratic time on a file full of empty lines)
  const end = now.slice(now.trimEnd().length).includes('\n') ? '\n' : ''
  // how much the indentation adds is known before it is written: values nested deep in a small
  // file make hundreds of megabytes of it (nested too deep to walk throws, as `stringify` does)
  let left = LAID_OUT_MAX
  const width = typeof indent === 'number' ? indent : indent.length
  const walk = (v: unknown, depth: number) => {
    left -= width * depth
    if (left < 0) throw new Error('package.json is too large once laid out')
    if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, depth + 1)
  }
  walk(pkg, 0)
  const text = JSON.stringify(pkg, null, indent) + end
  return now.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text
}

/**
 * In an exported tree, put the files that decide the checks back to what they were at `base`:
 * a file the change added is removed, one it changed or deleted gets its base content, and a
 * package.json gets its base `scripts` and runner configuration only (its dependencies belong
 * to the change), a
 * pnpm-workspace.yaml its base settings only (its packages and catalogs do too).
 */
async function restoreChecks(deps: VerifyDeps, tree: string, base: string, sensitive: string[]) {
  /** `path` of the tree, never reached or written through a link the change planted */
  const targetOf = async (path: string) => {
    const target = join(tree, path)
    if (!(await inside(tree, target))) throw new Error(`${path} leads outside the tree`)
    return target
  }
  for (const entry of sensitive) {
    // (as git's output is read here: such a file is not found under this name, so not put back)
    if (entry.includes('\uFFFD')) throw new Error(`the name of ${entry} is not UTF-8`)
    // The entry as a file of its own: gone, then as git has it at the base, bytes and mode (a
    // hook script stays executable). A link at the base is not made again: the file is absent.
    await rm(await targetOf(entry), { recursive: true, force: true })
    await deps.repo.checkoutInto(base, tree, [entry])
    // And as a part of a file, where the name before the suffix is a file that has such a part
    // (a file may also be called `x (settings)`: then it was handled above, and is no part)
    const part = (Object.keys(PARTS) as (keyof typeof PARTS)[]).find((p) =>
      entry.endsWith(PARTS[p]),
    )
    if (!part) continue
    const path = entry.slice(0, -PARTS[part].length)
    if (part === 'settings' ? !isSettingsOnly(path) : !PACKAGE_JSON.test(path)) continue
    const target = await targetOf(path)
    // the file is read and written in place: a link here would be followed out of the tree
    if ((await lstat(target).catch(() => null))?.isSymbolicLink())
      throw new Error(`${path} is a link`)
    const atBase = await deps.repo.fileAt(base, path, CHECK_FILE_MAX)
    if (atBase && 'refused' in atBase) throw new Error(`${path} is ${atBase.refused} at the base`)
    const before = atBase?.text ?? null
    const read = await readRegular(target, CHECK_FILE_MAX)
    // one that is there and is not read must not pass for one that is not there: its checks would
    // stay the change's
    if ('refused' in read && read.refused !== 'missing')
      throw new Error(`${path} is ${read.refused}`)
    const now = 'refused' in read ? null : read.bytes.toString('utf8')
    if (part !== 'settings') {
      // a package.json: these keys as at the base (gone where the base has none), every other
      // key the change's. One that cannot be read throws: no run with the base checks, no pass.
      if (now === null) continue
      const pkg = JSON.parse(now) as Record<string, unknown>
      const old = (before ? JSON.parse(before) : {}) as Record<string, unknown>
      for (const key of part === 'scripts' ? ['scripts'] : RUNNER_KEYS) {
        if (Object.hasOwn(old, key)) pkg[key] = old[key]
        else delete pkg[key]
      }
      await writeFile(target, asWritten(pkg, before, now))
      continue
    }
    // a workspace file: the settings as at the base, the packages and versions of the change
    const text = withSettingsOf(before, now)
    await rm(target, { recursive: true, force: true })
    if (text !== null) await writeFile(target, text)
  }
}

/**
 * Full suite on a clean export of `commit`, offline, in a fresh container (never the workspace).
 * The profile's checks get an export of their own: the tests are the change's code and can write
 * to their tree, also a looser linter configuration, or a source file without its error.
 * `restore`: with the files that decide the checks put back to their content at that base.
 * `isBase`: `commit` is the task's base commit, whose install the trees of the change may share.
 */
async function suite(
  deps: VerifyDeps,
  commit: string,
  restore?: { base: string; sensitive: string[] },
  isBase = false,
) {
  const trees: string[] = []
  const fresh = async () => {
    const tree = await deps.repo.exportTree(commit)
    trees.push(tree)
    if (restore) await restoreChecks(deps, tree, restore.base, restore.sensitive)
    const nm = await ensureDeps(deps.sandbox, deps.profile, tree, deps.repoName, deps.log, {
      base: isBase && !restore,
      // the export of a commit is that commit; with the checks put back, that and which ones
      tree: restore
        ? `${commit} checks of ${restore.base}: ${restore.sensitive.join('\n')}`
        : commit,
    })
    return { tree, nm }
  }
  try {
    const { tree, nm } = await fresh()
    // main toolchain suite, then the profile's extra suites (polyglot repos); any suite without a
    // report makes the whole result unknown
    const runs: { name: string; command: string; parser: Parser; t: TestRun }[] = [
      {
        name: 'main',
        command: nm.toolchain.test,
        parser: deps.profile.parser,
        t: await runTests(deps.sandbox, deps.profile, tree, [], { deps: nm }),
      },
    ]
    for (const s of deps.profile.suites) {
      const t = await runTests(deps.sandbox, deps.profile, tree, [], { deps: nm, suite: s })
      runs.push({ name: s.name, command: s.test, parser: s.parser, t })
    }
    const missing = runs.filter((r) => !r.t.cases).map((r) => r.name)
    // The runner's exit code is decided by the runner; the report is a file the tests can
    // reach. A command that failed while its report shows no failing test: the two disagree.
    const disagree = runs
      .filter((r) => r.t.exec.exitCode !== 0 && r.t.cases?.every((c) => c.passed))
      .map((r) => `${r.name} (exit ${r.t.exec.exitCode})`)
    // The profile's checks: what the repository's CI would otherwise be the first to say. With
    // the check files put back too: a linter or a compiler reads its configuration from them.
    const checks: CheckRun[] = []
    if (deps.profile.checks.length) {
      const own = await fresh()
      for (const c of deps.profile.checks)
        checks.push(await runCheck(deps.sandbox, deps.profile, own.tree, c, { deps: own.nm }))
    }
    const log = [
      ...runs.map((r) => `=== suite ${r.name}\n${r.t.exec.stdout}\n${r.t.exec.stderr}`),
      ...checks.map((c) => `=== check ${c.name}: ${c.ok ? 'ok' : 'FAILED'}\n${c.output}`),
    ].join('\n')
    if (missing.length)
      return {
        cases: null,
        suites: [] as SuiteCases[],
        log: `no report from: ${missing.join(', ')}\n${log}`,
        disagree,
        checks,
      }
    return {
      cases: runs.flatMap((r) => r.t.cases ?? []),
      suites: await Promise.all(
        runs.map(
          async (r): Promise<SuiteCases> => ({
            name: r.name,
            cases: r.t.cases ?? [],
            scope: await scopeOf(r.command, tree, r.parser),
          }),
        ),
      ),
      log,
      disagree,
      checks,
    }
  } finally {
    // each of them, also when one cannot be removed (the container's user made a directory there)
    const gone = await Promise.allSettled(
      trees.map((tree) => rm(tree, { recursive: true, force: true })),
    )
    const kept = gone.find((r) => r.status === 'rejected')
    // biome-ignore lint/correctness/noUnsafeFinally: as a failed removal of one tree always did
    if (kept) throw kept.reason
  }
}

/**
 * The added tests once more against the base code: the base commit's tree with only the change's
 * test files (those of added tests and of original tests the change touched) put in, and only
 * those files run. Sets `failsWithoutChange` on every added test. Returns the seconds it took.
 * A Go package that does not build there gets its compiler errors told apart in the log: a symbol
 * the change adds, or anything else. Its tests are `could_not_run` either way.
 */
async function againstBase(
  deps: VerifyDeps,
  base: string,
  commit: string,
  changed: string[],
  tests: TestRecord[],
  suites: SuiteCases[],
  baseline: Baseline,
): Promise<{ seconds: number; log: string }> {
  const baselineDisagrees = !!baseline.disagrees
  const scopeOfSuite = (name: string) => suites.find((s) => s.name === name)?.scope
  const atBase = new Set([...baseline.passing, ...baseline.failing].map(fileOf))
  // the base tree takes no implementation file, also not one an id names exactly
  const filesFor = (t: TestRecord) => {
    const scope = scopeOfSuite(t.suite)
    return changedFor(fileOf(t.id), changed, scope, testFileAtBase(atBase, scope))
  }
  const started = Date.now()
  let log = ''
  const added = tests.filter((t) => t.origin === 'added')
  const mark = (t: TestRecord, r: NonNullable<TestRecord['failsWithoutChange']>) => {
    t.failsWithoutChange = r
  }
  const wanted = (t: TestRecord) => t.origin === 'added' || t.fileChanged
  const tree = await deps.repo.exportTree(base)
  try {
    // the change's version of its test files in the base tree, nothing else of it: as git has
    // them, bytes and mode (a fixture may be binary, a helper script executable)
    const take: string[] = []
    for (const f of new Set(tests.filter(wanted).flatMap(filesFor))) {
      if (!TEST_FILE.test(f)) {
        // a new file with in-source tests is the change's implementation all the same
        const text = await deps.repo.git(['show', `${commit}:${f}`]).catch(() => null)
        if (text === null || IN_SOURCE.test(text)) continue
      }
      const target = join(tree, f)
      if (!(await inside(tree, target))) throw new Error(`${f} leads outside the tree`)
      take.push(f)
    }
    const put = new Set(await deps.repo.checkoutInto(commit, tree, take))
    const filesOf = (t: TestRecord) => filesFor(t).filter((f) => put.has(f))
    const nm = await ensureDeps(deps.sandbox, deps.profile, tree, deps.repoName, deps.log, {
      tree: `${base} tests of ${commit}: ${[...put].sort().join('\n')}`,
    })
    for (const name of new Set(added.map((t) => t.suite))) {
      const mine = added.filter((t) => t.suite === name)
      // a test whose file cannot be told was not put in the base tree: it never ran there
      const runnable = mine.filter((t) => filesOf(t).length > 0)
      for (const t of mine) if (!runnable.includes(t)) mark(t, 'could_not_run')
      if (!runnable.length) continue
      // `main` is the toolchain's own command, whatever a suite of the profile is called
      const suite = name === 'main' ? undefined : deps.profile.suites.find((s) => s.name === name)
      const command = suite?.test ?? nm.toolchain.test
      const only = suiteFiles(command, [
        ...new Set([...tests.filter((t) => t.suite === name && wanted(t))].flatMap(filesOf)),
      ])
      const run = await runTests(deps.sandbox, deps.profile, tree, only, {
        deps: nm,
        ...(suite ? { suite } : {}),
      }).catch((e: Error) => {
        log += `=== suite ${name}\ncould not run: ${e.message}\n`
        return null
      })
      if (run) log += `=== suite ${name}\n${run.exec.stdout}\n${run.exec.stderr}\n`
      if (run && (suite?.parser ?? deps.profile.parser) === 'go-test-json') {
        const notes = await goNotes(deps, commit, changed, run)
        if (notes.length) log += `${notes.join('\n')}\n`
      }
      // The change's own tests run in this tree and can write the report: it is checked against
      // the runner's exit code both ways (failed with no failure reported, passed with one).
      const disagrees =
        !!run?.cases &&
        (run.exec.exitCode !== 0
          ? run.cases.every((c) => c.passed)
          : run.cases.some((c) => !c.passed))
      if (!run?.cases || (disagrees && !baselineDisagrees)) {
        for (const t of runnable) mark(t, 'could_not_run')
        continue
      }
      // an error (setup, fixture, collection) is no result: the test was not seen failing
      const at = new Map(run.cases.filter((c) => !c.errored).map((c) => [c.id, c.passed]))
      // `yes` only for a result for exactly this test that is a failure. Missing from the report
      // (an import that needs the change, a runner that found no file), or only a file-level
      // error: nothing was seen of the test, which is not the same as failing.
      for (const t of runnable) {
        const passed = at.get(t.id)
        mark(t, passed === undefined ? 'could_not_run' : passed ? 'no' : 'yes')
      }
    }
  } finally {
    await rm(tree, { recursive: true, force: true })
  }
  return { seconds: (Date.now() - started) / 1000, log }
}

/**
 * The failing known-unstable tests once more, on a fresh export of `commit`: per suite, only
 * their files when every id names a file of the tree, else the whole suite. Returns what the run
 * saw of each (by {@link unstableKey}, true = passed); a test the run did not report is missing.
 */
async function rerunUnstable(
  deps: VerifyDeps,
  commit: string,
  flaky: TestRecord[],
  baseline: Baseline,
): Promise<{ passed: Map<string, boolean>; log: string }> {
  const passed = new Map<string, boolean>()
  let log = ''
  const tree = await deps.repo.exportTree(commit)
  try {
    const nm = await ensureDeps(deps.sandbox, deps.profile, tree, deps.repoName, deps.log, {
      tree: commit,
    })
    for (const name of new Set(flaky.map((t) => t.suite))) {
      const mine = flaky.filter((t) => t.suite === name)
      const suite = name === 'main' ? undefined : deps.profile.suites.find((s) => s.name === name)
      const command = suite?.test ?? nm.toolchain.test
      const files = [...new Set(mine.map((t) => fileOf(t.id)))]
      const isFile = (f: string) =>
        !f.startsWith('/') && !f.split('/').includes('..')
          ? stat(join(tree, f)).then(
              (s) => s.isFile(),
              () => false,
            )
          : Promise.resolve(false)
      const all = (await Promise.all(files.map(isFile))).every(Boolean)
      const run = await runTests(
        deps.sandbox,
        deps.profile,
        tree,
        all ? suiteFiles(command, files) : [],
        {
          deps: nm,
          ...(suite ? { suite } : {}),
        },
      ).catch((e: Error) => {
        log += `=== suite ${name}\ncould not run: ${e.message}\n`
        return null
      })
      if (!run) continue
      log += `=== suite ${name}\n${run.exec.stdout}\n${run.exec.stderr}\n`
      if (!run.cases) continue
      // The change's tests run here and can write the report. It is checked against the
      // runner's exit code both ways (as the main run and the run against the base code are):
      // failed with no failure reported, passed with one. A pass of a test is taken only when
      // nothing else could have made the runner fail: exit 0, or at least one failing case and
      // every one of them already failed at the base commit. A failure is always taken. Where the
      // base run disagrees with its own report the main run's report is taken as it is, but a
      // non-zero exit with only passes reported still takes no pass here.
      const failing = run.cases.filter((c) => !c.passed)
      const exit = run.exec.exitCode
      if (exit === 0 ? failing.length > 0 : !failing.length && !baseline.disagrees) continue
      const known = new Set(baseline.failing)
      const passes = exit === 0 || (failing.length > 0 && failing.every((c) => known.has(c.id)))
      // an id the report names more than once passed only if it passed every time
      const at = new Map<string, boolean>()
      for (const c of run.cases) at.set(c.id, (at.get(c.id) ?? true) && c.passed)
      for (const t of mine) {
        const p = at.get(t.id)
        if (p === false || (p === true && passes)) passed.set(unstableKey(t.suite, t.id), p)
      }
    }
  } finally {
    await rm(tree, { recursive: true, force: true })
  }
  return { passed, log }
}

/**
 * What stopped Go packages from building against the base code (`go test` prints it to stderr
 * before 1.24, into the report's package result since): each error, and whether the symbol it
 * misses is one the change adds.
 */
async function goNotes(
  deps: VerifyDeps,
  commit: string,
  changed: string[],
  run: TestRun,
): Promise<string[]> {
  const broken = (run.cases ?? []).filter((c) => PLACEHOLDER.test(c.id) && !c.passed)
  const output = [run.exec.stdout, run.exec.stderr, ...broken.map((c) => c.message ?? '')].join(
    '\n',
  )
  if (!/\.go:\d+/.test(output)) return []
  const sources = changed.filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'))
  const added: string[] = []
  for (const f of sources) {
    const now = await deps.repo.git(['show', `${commit}:${f}`]).catch(() => null)
    if (now !== null) added.push(now)
  }
  return goBuildNotes(output, added)
}

/** `renames: false` lists a renamed file under both its paths, as the test-file mapping needs */
const changedFiles = async (deps: VerifyDeps, base: string, commit: string, renames = true) =>
  (
    await deps.repo.git([
      'diff',
      '--name-only',
      ...(renames ? [] : ['--no-renames']),
      '-z',
      base,
      commit,
    ])
  )
    .split('\0')
    .filter(Boolean)

/**
 * The `keys` of a package.json, to compare two versions by; null = no file. A file that cannot
 * be read, or is not what a parser makes of it (a key twice: one reader takes the first,
 * another the last), is its text: any change to it is a change worth a look.
 */
const keysOf = (json: string | null, keys: string[]) => {
  if (json === null) return '{}'
  try {
    const pkg = JSON.parse(json) as Record<string, unknown>
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return json
    if (json.replace(/("(?:[^"\\]|\\.)*")|\s+/g, '$1') !== JSON.stringify(pkg)) return json
    return stableStringify(
      Object.fromEntries(keys.filter((k) => Object.hasOwn(pkg, k)).map((k) => [k, pkg[k]])),
    )
  } catch {
    return json
  }
}

/** What the change touches of the things that check it (read from trusted git, never the workspace). */
async function sensitiveChanges(deps: VerifyDeps, base: string, commit: string) {
  // without rename detection: a check file renamed away is a check file removed
  const changed = await changedFiles(deps, base, commit, false)
  /** does `read` say something else of the file at the two commits? One too large to read does */
  const differs = async (path: string, read: ((text: string | null) => string)[]) => {
    const [before, after] = [
      await deps.repo.fileAt(base, path, CHECK_FILE_MAX),
      await deps.repo.fileAt(commit, path, CHECK_FILE_MAX),
    ]
    // a changed file git finds at neither: its name is not UTF-8, and was not kept as it is
    if (!before && !after) return read.map(() => true)
    if ((before && 'refused' in before) || (after && 'refused' in after))
      return read.map(() => true)
    return read.map((r) => r(before?.text ?? null) !== r(after?.text ?? null))
  }
  const scripts: string[] = []
  const runner: string[] = []
  for (const f of changed.filter((p) => PACKAGE_JSON.test(p))) {
    // and the configuration a runner or a linter reads from the manifest: `jest`, `mocha`, …
    const [scriptsDiffer, runnerDiffers] = await differs(f, [
      (text) => keysOf(text, ['scripts']),
      (text) => keysOf(text, RUNNER_KEYS),
    ])
    if (scriptsDiffer) scripts.push(f)
    if (runnerDiffers) runner.push(f)
  }
  const settings: string[] = []
  for (const f of changed.filter(isSettingsOnly))
    if ((await differs(f, [workspaceSettings]))[0]) settings.push(f)
  const ignores = changed.filter((f) => GITIGNORE.test(f))
  const hides = ignores.length > 0 && (await deps.repo.hidesMore(base, commit, ignores))
  const named = sensitivePaths(changed, scripts, deps.profile.sensitive_paths, settings, runner)
  return hides ? [...new Set([...named, ...ignores])].sort() : named
}

/** removals a human accepted for this task: they no longer fail its verification */
const ACCEPTED_FILE = 'accepted-removed.json'
/** changed check files a human accepted for this task: the suite is not run again without them */
const ACCEPTED_CHECKS_FILE = 'accepted-checks.json'
/** the last verdict in full (the timeline text is cut to ten names per list) */
const LAST_FILE = 'verification.json'

const readJson = <T>(path: string): Promise<T | null> =>
  readFile(path, 'utf8').then(
    (raw) => JSON.parse(raw) as T,
    () => null,
  )

/**
 * A human says the tests that no longer run may go: the ones the last verification named stop
 * counting as failures for this task. Returns them.
 */
export async function acceptRemoved(holder: string): Promise<string[]> {
  const last = await readJson<Verification>(join(holder, LAST_FILE))
  const removed = last?.removed ?? []
  if (!removed.length) return []
  const before = (await readJson<string[]>(join(holder, ACCEPTED_FILE))) ?? []
  await writeFile(
    join(holder, ACCEPTED_FILE),
    JSON.stringify([...new Set([...before, ...removed])]),
  )
  return removed
}

/**
 * A human says the changed check files are fine: the ones the last verification named are no
 * longer put back to their base content for a second run. They stay listed. Returns them.
 */
export async function acceptChecks(holder: string): Promise<string[]> {
  const last = await readJson<Verification>(join(holder, LAST_FILE))
  const sensitive = last?.sensitive ?? []
  if (!sensitive.length) return []
  const before = (await readJson<string[]>(join(holder, ACCEPTED_CHECKS_FILE))) ?? []
  await writeFile(
    join(holder, ACCEPTED_CHECKS_FILE),
    JSON.stringify([...new Set([...before, ...sensitive])]),
  )
  return sensitive
}

/**
 * Verification step: the agent's commit must not break tests that passed at the task's
 * base commit, and must not make them disappear. The base result is computed once per task and
 * cached next to the trusted git dir.
 */
export async function verifyCommit(
  deps: VerifyDeps,
  base: string,
  commit: string,
): Promise<Verification> {
  const started = Date.now()
  const cache = join(deps.repo.holder, 'baseline.json')
  const changed = await changedFiles(deps, base, commit, false)
  const sensitive = await sensitiveChanges(deps, base, commit)
  // a cache from before passing tests were kept (a plain list) is computed again
  let baseline = await readJson<Baseline>(cache)
  // (so is one from before the profile had checks: what fails at base has to be known)
  const stale =
    !baseline ||
    Array.isArray(baseline) ||
    // (and from before they ran apart from the tests: one may have passed on what those left)
    (deps.profile.checks.length > 0 && (!baseline.failingChecks || !baseline.checksApart)) ||
    // (and one of another base commit: the change's base moved)
    (baseline.at !== undefined && baseline.at !== base)
  if (!baseline || stale) {
    deps.log?.('verify: baseline suite at base commit (once per task)')
    const b = await suite(deps, base, undefined, true)
    if (!b.cases)
      return judge(
        null,
        { failing: [], passing: [] },
        {
          log: `baseline at ${base} produced no report\n${b.log}`,
          sensitive,
        },
      )
    baseline = {
      failing: b.cases.filter((c) => !c.passed).map((c) => c.id),
      passing: b.cases.filter((c) => c.passed).map((c) => c.id),
      ...(b.disagree.length ? { disagrees: true } : {}),
      failingChecks: b.checks.filter((c) => !c.ok).map((c) => c.name),
      checksApart: true,
      suites: b.suites.map((s) => ({
        name: s.name,
        failing: s.cases.filter((c) => !c.passed).map((c) => c.id),
        passing: s.cases.filter((c) => c.passed).map((c) => c.id),
      })),
      at: base,
    }
    await writeFile(cache, JSON.stringify(baseline))
  }
  const r = await suite(deps, commit)
  const accepted = (await readJson<string[]>(join(deps.repo.holder, ACCEPTED_FILE))) ?? []
  let v = judge(r.cases, baseline, {
    log: r.log,
    sensitive,
    accepted,
    checks: r.checks,
    suites: r.suites,
    changed,
  })
  if (r.cases && r.disagree.length && !baseline.disagrees)
    // a report that says more than the runner did is not a report to go by
    v = {
      ...judge(null, baseline, { log: r.log, sensitive }),
      error: `the test command failed but its report shows no failing test: ${r.disagree.join(', ')}`,
    }
  // A test known to be unstable says nothing about the change: one that failed runs once more,
  // and can back no criterion and no proof whatever it did.
  const unstable = deps.unstable
  const known = new Set((unstable?.tests ?? []).map((t) => unstableKey(t.suite, t.id)))
  for (const t of v.tests) if (known.has(unstableKey(t.suite, t.id))) t.unstable = true
  const flaky = v.status === 'fail' ? unstableFailures(v, known) : []
  if (unstable && flaky.length) {
    deps.log?.(`verify: ${flaky.length} failing known-unstable test(s) once more`)
    const again = await rerunUnstable(deps, commit, flaky, baseline).catch((e: Error) => ({
      passed: new Map<string, boolean>(),
      log: `could not run: ${e.message}`,
    }))
    v = withUnstable(v, known, again.passed, unstable.mode)
    v.log = `${v.log}\n\n=== known-unstable failing tests once more\n${again.log}`
  }
  // The suite and the checks just ran with the configuration the change itself wrote, which can
  // make any report. Where the change touched such files, both run once more with them as they
  // were at the base commit; the change has to pass that too, unless a human accepted the files.
  const fine = new Set(
    (await readJson<string[]>(join(deps.repo.holder, ACCEPTED_CHECKS_FILE))) ?? [],
  )
  const restore = sensitive.filter(
    (f) => !fine.has(f) && !notReadByTheSuite(f, deps.profile.sensitive_paths),
  )
  /** the tests of that run, when there was one */
  let restored: TestRecord[] = []
  if (restore.length && v.status !== 'error') {
    deps.log?.(`verify: again with ${restore.length} check file(s) as at the base commit`)
    const again = await suite(deps, commit, { base, sensitive: restore }).catch((e: Error) => ({
      cases: null,
      suites: [] as SuiteCases[],
      log: `could not restore the checks: ${e.message}`,
      disagree: [] as string[],
      checks: [] as CheckRun[],
    }))
    // the same disagreement in the second run means the same: no report to go by
    const usable = again.disagree.length && !baseline.disagrees ? null : again.cases
    // A known-unstable test that fails here is a failure, never excused: the change wrote the
    // configuration of the other run, so it could steer which of the two a test passes in.
    const asAtBase = judge(usable, baseline, {
      accepted,
      checks: again.checks,
      suites: again.suites,
    })
    restored = asAtBase.tests
    v = withBaseChecks(v, asAtBase)
    v.log = `${v.log}\n\n=== with the checks as at the base commit\n${again.log}`
  }
  // the listed tests that passed at base and here: a clean run each, counted for the repository
  if (unstable) v.clean = cleanRuns(v, baseline, known, restored)
  const main = (Date.now() - started) / 1000
  v.seconds = { main, withoutChange: null }
  // only a change that passed is worth the extra run: a failing one is sent back either way
  if (v.status === 'pass' && v.tests.some((t) => t.origin === 'added')) {
    deps.log?.('verify: added tests once more against the base code')
    const extra = Date.now()
    try {
      const again = await againstBase(deps, base, commit, changed, v.tests, r.suites, baseline)
      v.seconds.withoutChange = again.seconds
      v.log = `${v.log}\n\n=== added tests against the base code\n${again.log}`
    } catch (e) {
      // the time a failed run took is still time spent
      v.seconds.withoutChange = (Date.now() - extra) / 1000
      for (const t of v.tests) if (t.origin === 'added') t.failsWithoutChange = 'could_not_run'
      v.log = `${v.log}\n\n=== added tests against the base code\ncould not run: ${(e as Error).message}`
    }
  }
  await writeFile(join(deps.repo.holder, LAST_FILE), JSON.stringify({ ...v, log: '' }))
  return v
}

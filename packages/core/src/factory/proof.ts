import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, join, posix, relative } from 'node:path'
import { runInNewContext } from 'node:vm'
import type { RepoProfile, Suite } from '../profile/profile.js'
import { ensureDeps } from '../sandbox/deps.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { readRegular } from '../util/read.js'
import { runTests, type TestRun } from '../verify/tests.js'
import type { TestCase } from '../verify/vitest.js'
import type { TaskRepo } from './repo.js'
import type { ReviewFinding } from './review.js'
import {
  changedFor,
  commandDir,
  fileOf,
  MOVES,
  PLACEHOLDER,
  type Scope,
  sensitivePaths,
  shellQuote,
  TEST_FILE,
} from './verdict.js'
import { scopeOf } from './verify.js'

/**
 * Proof of a reader's finding: the reader wrote a test that should fail on the branch for the
 * reason the finding gives. The factory exports the head fresh, installs (or finds) its
 * dependencies on that pristine export, then adds only the reader's test files and runs only those
 * files, as verification runs the repository's tests: a fresh container, no network, no
 * credentials, the dependency volumes read-only. Nothing of it reaches the task's workspace or
 * branch. A finding is `proven` only when its named test ran, failed in the test itself (not at
 * collection or compile, not in a hook, not by timing out, not by a name, type or import error of
 * the test's own code), the runner's exit code agrees, and the failure message, without its stack,
 * says what the reader said it would. Everything else stays `claimed`, with the reason.
 */

/** A test file the reader wrote: repo-relative path and content. */
export interface ProofFile {
  path: string
  content: string
}

export type ProofState = 'proven' | 'claimed'

/**
 * Why a finding stays claimed:
 * `passed` = the named test passed on the branch;
 * `did_not_compile` = its file did not compile or was not collected (an error outside the test);
 * `no_report` = the runner gave no report that can be taken (crash, timeout of the whole run, a
 * report that disagrees with the runner's exit code);
 * `other_failure` = the test failed, but not with the named assertion, or in a way that proves
 * nothing (a hook, a timeout, a name, type or import error of the test's own code);
 * `bad_assertion` = the finding names no usable assertion (none, blank, too short, a regular
 * expression that does not compile or matches about anything);
 * `not_run` = the test was not run: no file or no name given, a file that may not be added, a
 * suite that cannot run only the reader's files, or a test the report does not name.
 */
export type ClaimReason =
  | 'passed'
  | 'did_not_compile'
  | 'no_report'
  | 'other_failure'
  | 'bad_assertion'
  | 'not_run'

/** what the named test did in one run: `errored` = outside the test's call (collection, compile) */
export type ProofOutcome = 'passed' | 'failed' | 'errored' | 'no_report' | 'not_run'

export interface ProofResult {
  /** the finding's id (`ReviewFinding.id`: on a recorded reading, `work_findings.id`) */
  finding_id: number
  /** the test file the finding names */
  test: string
  test_name: string | null
  assertion: string | null
  state: ProofState
  /** why it is not proven; absent when it is */
  reason?: ClaimReason
  /** what the run did with the named test on the branch */
  outcome: ProofOutcome
  /** for a human: what was seen (the failure message, the refusal, the runner's end) */
  detail: string
}

export interface ProofDeps {
  sandbox: Sandbox
  profile: RepoProfile
  repo: TaskRepo
  /** GitHub owner/name: the key of the dependency volumes, as for verification */
  repoName: string
  /** `review.prove_timeout_s`: the most one suite's run may take */
  timeout_s: number
  log?: (m: string) => void
}

const GO_TEST = /_test\.go$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI colour codes in runner output
const ANSI = /\x1b\[[0-9;]*m/g
const DETAIL_MAX = 1000
/** the fewest characters an assertion has: shorter ones are found in about any failure */
export const ASSERTION_MIN = 8
/** the most characters an assertion has */
export const ASSERTION_MAX = 1000
/** the most of a failure message an assertion is matched against */
export const MATCH_TEXT_MAX = 64 * 1024
/** the longest one match of a reader's regular expression may take */
export const MATCH_TIMEOUT_MS = 250

const clip = (s: string) => (s.length > DETAIL_MAX ? `${s.slice(0, DETAIL_MAX)}…` : s)

/**
 * Manifests, lockfiles and package-manager settings: a file of these names decides what is
 * installed or how a package resolves, whatever directory it is in.
 */
const MANIFEST =
  /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|\.npmrc|\.yarnrc(\.yml)?|go\.mod|go\.sum|go\.work(\.sum)?|pyproject\.toml|setup\.py|setup\.cfg|requirements[^/]*\.txt|Pipfile(\.lock)?|poetry\.lock|uv\.lock|Cargo\.(toml|lock))$/

/**
 * Why the name `path` may not be added; undefined = it may. Only a test file of the repository's
 * kinds, never a file that decides how tests run (a runner's config, conftest.py) or what is
 * installed (a manifest, a lockfile).
 */
function nameRefusal(profile: RepoProfile, path: string): string | undefined {
  if (!TEST_FILE.test(path) && !GO_TEST.test(path)) return 'not a test file by its name'
  if (sensitivePaths([path], [], profile.sensitive_paths).length)
    return 'a file that decides how tests run'
  const lockfiles = [
    ...profile.toolchains.map((t) => t.lockfile),
    ...profile.suites.flatMap((s) => (s.lockfile ? [s.lockfile] : [])),
  ].map((l) => basename(l))
  if (MANIFEST.test(path) || lockfiles.includes(basename(path)))
    return 'a manifest or lockfile: it decides what is installed'
  if (path.split('/').includes('node_modules')) return 'inside node_modules'
  return undefined
}

/**
 * Why `path` may not be added at `head`, by its name and by git: never a path that is there
 * already, never one through a directory that is a symbolic link (or a submodule) at the head.
 */
async function headRefusal(deps: ProofDeps, head: string, path: string, present = false) {
  if (!plainPath(path)) return 'not a plain repo-relative path'
  const byName = nameRefusal(deps.profile, path)
  if (byName) return byName
  const parts = path.split('/')
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join('/'))
  const listed = await deps.repo.git(['ls-tree', '-z', '--full-tree', head, '--', ...prefixes], {
    GIT_LITERAL_PATHSPECS: '1',
  })
  for (const entry of listed.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t')
    const [mode] = entry.slice(0, tab).split(' ')
    const at = entry.slice(tab + 1)
    if (at === path) {
      if (!present) return 'a file of that name is at the head already'
      // the reader's own test, adopted unchanged: run where it is, if it is a plain file
      if (mode !== '100644' && mode !== '100755') return 'the file at the head is not a plain file'
      continue
    }
    if (mode === '120000') return `it runs through ${at}, a symbolic link at the head`
    if (mode === '160000') return `it runs through ${at}, a submodule`
  }
  return undefined
}

/** the most bytes of a test the head has already that are compared with the reader's */
const ADOPTED_MAX = 1024 * 1024

/**
 * Why `path` may not be written into the exported tree: a component that is a link (by `lstat`,
 * one by one), anything already at the path, or a path that resolves elsewhere than it reads or
 * to a name {@link nameRefusal} refuses. `expected`: the path must already be there, a regular
 * file that is this test (up to trailing whitespace), and it is run where it is.
 */
async function treeRefusal(profile: RepoProfile, tree: string, path: string, expected?: string) {
  const parts = path.split('/')
  let dir = tree
  for (const [i, part] of parts.entries()) {
    dir = join(dir, part)
    const st = await lstat(dir).catch(() => null)
    if (!st) {
      if (expected !== undefined) return 'the file is not in the export of the head'
      break
    }
    if (st.isSymbolicLink()) return `it runs through ${parts.slice(0, i + 1).join('/')}, a link`
    if (i === parts.length - 1) {
      if (expected === undefined) return 'something is at that path in the head already'
      if (!st.isFile()) return 'the file at the head is not a regular file'
      // a reader's test is small; an install may have put anything in its place
      const there = await readRegular(dir, ADOPTED_MAX)
      if ('refused' in there) return `the file at the head is ${there.refused}`
      if (there.bytes.toString('utf8').trimEnd() !== expected.trimEnd())
        return 'the file at the head is not the test as the reader wrote it'
      break
    }
    if (!st.isDirectory()) return `${parts.slice(0, i + 1).join('/')} is not a directory`
  }
  // what the path resolves to, from its deepest directory that exists
  let existing = join(tree, ...parts.slice(0, -1))
  const rest: string[] = [parts.at(-1) as string]
  while (!(await lstat(existing).catch(() => null))) {
    rest.unshift(basename(existing))
    existing = join(existing, '..')
  }
  const resolved = relative(await realpath(tree), join(await realpath(existing), ...rest))
  if (resolved !== path) return `it resolves to ${resolved}`
  return nameRefusal(profile, resolved)
}

/** a repo-relative path as it is written, without `.`, `..`, `.git`, a backslash or a NUL */
function plainPath(path: string): boolean {
  return !(
    !path ||
    path !== posix.normalize(path) ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.split('/').some((p) => p === '..' || p === '.' || p === '.git')
  )
}

/** the most bytes of one test file a reader's export gives up */
export const PROOF_FILE_MAX = 64 * 1024
/** the most test files one reading names that are taken out of its export */
export const PROOF_FILES_MAX = 20

/**
 * The test files `findings` name, read out of `tree` (the reader's throwaway export) after its
 * run: a plain repo-relative path inside the tree, no component a symbolic link (each one by
 * `lstat`, the file itself opened with `O_NOFOLLOW`), a regular file (never a FIFO or device) of at most
 * {@link PROOF_FILE_MAX} bytes, at most {@link PROOF_FILES_MAX} files. Nothing else of the tree is
 * read. `refused` says, per path, why it was not taken; a finding naming it stays claimed.
 */
export async function takeProofFiles(
  tree: string,
  findings: ReviewFinding[],
): Promise<{ files: ProofFile[]; refused: Map<string, string> }> {
  const files: ProofFile[] = []
  const refused = new Map<string, string>()
  const root = await realpath(tree)
  for (const path of new Set(findings.flatMap((f) => (f.test ? [f.test] : [])))) {
    const why = await fileRefusal(root, path, files.length)
    if (typeof why === 'string') refused.set(path, why)
    else files.push({ path, content: why.content })
  }
  return { files, refused }
}

async function fileRefusal(
  root: string,
  path: string,
  taken: number,
): Promise<string | { content: string }> {
  if (!plainPath(path)) return 'not a plain repo-relative path'
  if (taken >= PROOF_FILES_MAX) return `more than ${PROOF_FILES_MAX} test files named`
  const parts = path.split('/')
  let at = root
  for (const [i, part] of parts.entries()) {
    at = join(at, part)
    const st = await lstat(at).catch(() => null)
    if (!st) return 'the reader wrote no file at that path'
    if (st.isSymbolicLink()) return `it runs through ${parts.slice(0, i + 1).join('/')}, a link`
    if (i < parts.length - 1 && !st.isDirectory())
      return `${parts.slice(0, i + 1).join('/')} is not a directory`
    // a FIFO or device would block or never end the read: only a regular file is opened
    if (i === parts.length - 1 && !st.isFile()) return 'not a regular file'
  }
  if (relative(root, await realpath(at)) !== path) return 'it resolves to another path'
  const fh = await open(at, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    () => null,
  )
  if (!fh) return 'it cannot be opened as a plain file'
  try {
    const st = await fh.stat()
    if (!st.isFile()) return 'not a regular file'
    if (st.size > PROOF_FILE_MAX) return `larger than ${PROOF_FILE_MAX} bytes`
    const buf = Buffer.alloc(PROOF_FILE_MAX + 1)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    if (bytesRead > PROOF_FILE_MAX) return `larger than ${PROOF_FILE_MAX} bytes`
    return { content: buf.subarray(0, bytesRead).toString('utf8') }
  } finally {
    await fh.close()
  }
}

/** the suite a test file belongs to: a profile suite whose command runs in a directory above it, else the main one */
function suiteOf(profile: RepoProfile, path: string): Suite | undefined {
  return profile.suites.find((s) => {
    const dir = commandDir(s.test)
    return dir !== '' && path.startsWith(`${dir}/`)
  })
}

/**
 * What goes into `{{files}}` so that the command runs the reader's files and nothing else: the
 * paths as they are, or relative to the directory the command changes into. Undefined = it cannot
 * be told (a command that changes directory in a way {@link commandDir} cannot read, a file outside
 * that directory): such a suite is not run for a proof, never as a whole.
 */
export function proofFiles(command: string, files: string[]): string[] | undefined {
  if (!command.includes('{{files}}')) return undefined
  const dir = commandDir(command)
  if (!dir) return MOVES.test(command) ? undefined : files.map(shellQuote)
  if (!files.every((f) => f.startsWith(`${dir}/`))) return undefined
  return files.map((f) => shellQuote(f.slice(dir.length + 1)))
}

/** a JavaScript stack frame, a Python traceback's start: the stack starts here */
const STACK = /^\s+at\s|^Traceback \(most recent call last\)/
/** `file.ext:12:` / `file.ext:12:3:` at a line's start: a location, not part of the message */
const LOCATION = /^\s*[\w./@-]+\.(go|py|[cm]?[jt]sx?|rb|rs|java|kt):\d+(:\d+)?:\s?/
/** lines that are only noise of a runner: go's RUN/FAIL lines, pytest's source pointer, a Python frame */
const NOISE = /^\s*(=== (RUN|PAUSE|CONT)|--- (FAIL|PASS)|FAIL\s*$|>\s|File ")/

/**
 * The failure message of a test as the assertion is matched against it: without colour codes,
 * without the stack (a JavaScript stack, a Python traceback), without locations, runner noise and
 * the test file's own path, so that an assertion cannot match on where the test is.
 */
export function failureText(message: string, path: string): string {
  const out: string[] = []
  for (const raw of message.replace(ANSI, '').split('\n')) {
    if (STACK.test(raw)) break
    if (NOISE.test(raw)) continue
    out.push(raw.replace(LOCATION, ''))
  }
  let text = out.join('\n').trim()
  for (const p of new Set([path, basename(path)])) text = text.replaceAll(p, '')
  return text
}

/** samples of failures any test may give: an assertion matching one of them says nothing */
const ANY_FAILURE = [
  '',
  ' ',
  'x',
  '0',
  '\n',
  'Error',
  'Error: failed',
  'AssertionError: expected true to be false',
  'AssertionError: expected 1 to be 2',
  'assert False',
  'TypeError: x is not a function',
]

const asRegex = (assertion: string) => /^\/(.+)\/([imsu]*)$/s.exec(assertion)

const SLOW = 'the assertion is a regular expression that takes too long to match'

/**
 * Test a reader's regular expression on `text`. The pattern comes from a model's report, and one
 * that backtracks without end would hold the factory's only thread: it runs in a context of its
 * own, which the engine interrupts after {@link MATCH_TIMEOUT_MS}. Throws when it does not compile.
 */
function regexTest(source: string, flags: string, text: string): boolean | 'timeout' {
  new RegExp(source, flags)
  try {
    return (
      runInNewContext(
        'new RegExp(source, flags).test(text)',
        { source, flags, text: text.slice(0, MATCH_TEXT_MAX) },
        { timeout: MATCH_TIMEOUT_MS },
      ) === true
    )
  } catch (e) {
    if ((e as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return 'timeout'
    throw e
  }
}

/** Why `assertion` cannot prove anything; undefined = it can. */
export function assertionProblem(assertion: string | null | undefined): string | undefined {
  if (assertion === null || assertion === undefined || !assertion.trim())
    return 'the finding names no assertion'
  if (assertion.trim().length > ASSERTION_MAX)
    return `the assertion has more than ${ASSERTION_MAX} characters`
  const re = asRegex(assertion.trim())
  if (re) {
    const [, source, flags] = re as unknown as [string, string, string]
    try {
      new RegExp(source, flags)
    } catch (e) {
      return `the assertion is not a regular expression that compiles: ${(e as Error).message}`
    }
    if (source.length < ASSERTION_MIN)
      return `the assertion has fewer than ${ASSERTION_MIN} characters`
    for (const s of ANY_FAILURE) {
      const hit = regexTest(source, flags, s)
      if (hit === 'timeout') return SLOW
      if (hit) return 'the assertion matches about any failure'
    }
    return undefined
  }
  if (assertion.trim().length < ASSERTION_MIN)
    return `the assertion has fewer than ${ASSERTION_MIN} characters`
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
  if (ANY_FAILURE.some((s) => squash(s).includes(squash(assertion))))
    return 'the assertion matches about any failure'
  return undefined
}

/** {@link assertionMatches}, of an assertion known to be without problem; `timeout` = no answer. */
function matchAssertion(text: string, assertion: string): boolean | 'timeout' {
  const re = asRegex(assertion.trim())
  if (re) return regexTest(re[1] as string, re[2] as string, text)
  const head = text.slice(0, MATCH_TEXT_MAX)
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
  return head.includes(assertion) || squash(head).includes(squash(assertion))
}

/**
 * Does `text` (a {@link failureText}) say what `assertion` says? A plain text is looked for in it
 * (also with runs of whitespace taken as one space); `/…/flags` is a regular expression. Only an
 * assertion without {@link assertionProblem} matches at all, only the first {@link MATCH_TEXT_MAX}
 * characters of the text are looked at, and a regular expression that takes longer than
 * {@link MATCH_TIMEOUT_MS} does not match.
 */
export function assertionMatches(text: string, assertion: string): boolean {
  if (assertionProblem(assertion)) return false
  return matchAssertion(text, assertion) === true
}

/** a failure in a hook, not in the test: what it says is about the setup */
const HOOK = /\b(before|after)(Each|All)\b|\bcallSuiteHook\b|\b(before|after) (each|all)\b/i
/** a timeout, of the test or of a promise in it */
const TIMEOUT = /\btimed? ?out\b|\btimeout of \d+\s*ms exceeded\b|\bexceeded timeout\b/i
/** a name, type or import error: the test's own code is wrong, which says nothing of the change */
const OWN_ERROR =
  /^(Uncaught )?(TypeError|ReferenceError|SyntaxError|ImportError|ModuleNotFoundError|NameError|AttributeError)\b|^(Error: )?Cannot find (module|package)\b|^Failed to (load|resolve)\b/

/** Why a failure proves nothing whatever it says; undefined = it may prove. */
function failureProblem(raw: string, text: string): string | undefined {
  if (HOOK.test(raw.replace(ANSI, ''))) return 'it failed in a hook, not in the test'
  if (TIMEOUT.test(text)) return 'it timed out'
  const first = text.split('\n').find((l) => l.trim()) ?? ''
  if (OWN_ERROR.test(first.trim()))
    return `it failed with an error of the test's own code (${first.trim().slice(0, 120)}); a proof asserts on the behaviour`
  return undefined
}

/** Does the test id `id` belong to the file `path`, as the suite's ids name files (`scope`)? */
const belongs = (id: string, path: string, scope: Scope) =>
  changedFor(fileOf(id), [path], scope).length > 0

/** The cases of a run that are the named test of `path`: by full id or by its last parts. */
function casesOf(cases: TestCase[], path: string, name: string, scope: Scope): TestCase[] {
  return cases.filter(
    (c) =>
      !PLACEHOLDER.test(c.id) &&
      (c.id === name || c.id.endsWith(` > ${name}`)) &&
      belongs(c.id, path, scope),
  )
}

/**
 * A case that says `path` did not compile or load: a failing file- or package-level case of it,
 * or one that errored outside a test's call (a pytest collection error is `tests.test_x`, errored).
 */
const brokenFile = (cases: TestCase[], path: string, scope: Scope) =>
  cases.find(
    (c) =>
      !c.passed &&
      (PLACEHOLDER.test(c.id) || c.errored || !c.id.includes(' > ')) &&
      belongs(c.id, path, scope),
  )

/** What one run says about one finding's test. `scope` = how the suite's ids name files. */
export function judgeProof(
  claim: { test: string; test_name: string; assertion: string | null },
  run: TestRun | null,
  scope: Scope = {},
  /**
   * `rerun`: the test runs again after a fix, and `passed` closes a finding. The report is a file
   * the code under test can reach, so a pass counts only when the runner's exit code agrees
   * (exit 0); otherwise it is `no_report`.
   */
  opts: { rerun?: boolean } = {},
): Pick<ProofResult, 'state' | 'reason' | 'outcome' | 'detail'> {
  const claimed = (reason: ClaimReason, outcome: ProofOutcome, detail: string) => ({
    state: 'claimed' as const,
    reason,
    outcome,
    detail: clip(detail),
  })
  if (!run) return claimed('no_report', 'no_report', 'the test run could not be started')
  if (run.exec.timedOut) return claimed('no_report', 'no_report', 'the test run timed out')
  if (!run.cases) {
    const end = `${run.exec.stdout}\n${run.exec.stderr}`.trim().split('\n').slice(-15).join('\n')
    return claimed('no_report', 'no_report', `no report from the test runner\n${end}`)
  }
  const mine = casesOf(run.cases, claim.test, claim.test_name, scope)
  if (!mine.length) {
    const broken = brokenFile(run.cases, claim.test, scope)
    if (broken)
      return claimed(
        'did_not_compile',
        'errored',
        `the test file did not compile or load${broken.message ? `: ${broken.message.replace(ANSI, '')}` : ''}`,
      )
    return claimed('not_run', 'not_run', `the report has no test named ${claim.test_name}`)
  }
  const errored = mine.filter((c) => c.errored)
  const failed = mine.filter((c) => !c.passed && !c.errored)
  if (!failed.length) {
    if (errored.length)
      return claimed(
        'did_not_compile',
        'errored',
        `the test errored outside its call (setup or collection)${errored[0]?.message ? `: ${errored[0].message.replace(ANSI, '')}` : ''}`,
      )
    if (opts.rerun && run.exec.exitCode !== 0)
      return claimed(
        'no_report',
        'no_report',
        `the report says the test passed, the runner exited ${run.exec.exitCode}: the two disagree`,
      )
    return claimed('passed', 'passed', 'the test passed on the branch')
  }
  // the report is a file the tests can reach: a failure the runner's exit code does not confirm
  // is not taken
  if (run.exec.exitCode === 0)
    return claimed(
      'no_report',
      'failed',
      'the report says the test failed, the runner exited 0: the two disagree',
    )
  const failures = failed.map((c) => ({
    raw: c.message ?? '',
    text: failureText(c.message ?? '', claim.test),
  }))
  const first = failures[0]?.text || '(no message)'
  const problem = assertionProblem(claim.assertion)
  if (problem) return claimed('bad_assertion', 'failed', `${problem}; the test failed: ${first}`)
  const why = failures.map((f) => failureProblem(f.raw, f.text))
  // one slow match ends the matching: every further failure could cost the same again
  let slow = false
  const hit = failures.findIndex((f, i) => {
    if (why[i] || slow) return false
    const m = matchAssertion(f.text, claim.assertion as string)
    if (m === 'timeout') slow = true
    return m === true
  })
  if (hit >= 0)
    return { state: 'proven', outcome: 'failed', detail: clip(failures[hit]?.text ?? '') }
  if (slow) return claimed('bad_assertion', 'failed', `${SLOW}; the test failed: ${first}`)
  const own = why.find(Boolean)
  if (own) return claimed('other_failure', 'failed', `the failure proves nothing: ${own}`)
  return claimed('other_failure', 'failed', `the test failed with another message: ${first}`)
}

/**
 * Run the tests the reader wrote for its findings at `head` and say, per finding that names a
 * test (`test`), whether it is proven. Each result names its finding by the finding's id
 * (`finding_id`), never by its place: a later report may list the same finding elsewhere.
 * Findings without a test, or without an id, are left out.
 */
export async function proveFindings(
  deps: ProofDeps,
  head: string,
  files: ProofFile[],
  findings: ReviewFinding[],
  /**
   * `rerun`: run again after a fix (see {@link judgeProof}). `present`: paths the head already
   * has with the reader's test as it is (adopted unchanged): run where they are, nothing added,
   * once the file in the export is checked to be that test.
   */
  opts: { rerun?: boolean; present?: Set<string> } = {},
): Promise<{ results: ProofResult[]; log: string }> {
  const claims = findings.flatMap((f) =>
    f.test && f.id !== undefined
      ? [
          {
            finding_id: f.id,
            test: f.test,
            test_name: f.test_name ?? null,
            assertion: f.assertion ?? null,
          },
        ]
      : [],
  )
  if (!claims.length) return { results: [], log: '' }
  const byPath = new Map(files.map((f) => [f.path, f]))
  const refused = new Map<string, string>()
  for (const path of new Set(claims.map((c) => c.test))) {
    if (!byPath.has(path)) refused.set(path, 'the reader gave no file of that path')
    else {
      const why = await headRefusal(deps, head, path, opts.present?.has(path))
      if (why) refused.set(path, `may not be added: ${why}`)
    }
  }
  const take = [...new Set(claims.map((c) => c.test))].filter((p) => !refused.has(p))
  const runs = new Map<string, { run: TestRun | null; scope: Scope }>()
  let log = ''
  if (take.length) {
    const tree = await deps.repo.exportTree(head)
    try {
      for (const path of take) {
        const why = await treeRefusal(
          deps.profile,
          tree,
          path,
          opts.present?.has(path) ? (byPath.get(path) as ProofFile).content : undefined,
        )
        if (why) refused.set(path, `may not be added: ${why}`)
      }
      const put = take.filter((p) => !refused.has(p))
      // dependencies first, on the pristine export: what is installed is the head's, never
      // anything the reader wrote; the test run mounts the volumes read-only
      const nm = put.length
        ? await ensureDeps(deps.sandbox, deps.profile, tree, deps.repoName, deps.log, {
            tree: head,
          })
        : undefined
      // The install ran code of the head with the tree writable: what was no link may be one now,
      // and the test the reader wrote another. Its container is gone: nothing changes after this.
      const add: string[] = []
      for (const path of put) {
        const there = opts.present?.has(path) ? (byPath.get(path) as ProofFile).content : undefined
        const why = await treeRefusal(deps.profile, tree, path, there)
        if (why) refused.set(path, `may not be added: after the install ${why}`)
        else add.push(path)
      }
      for (const path of add) {
        if (opts.present?.has(path)) continue
        await mkdir(join(tree, posix.dirname(path)), { recursive: true })
        // `wx`: a new file only, never through whatever might have appeared at the path
        await writeFile(join(tree, path), (byPath.get(path) as ProofFile).content, { flag: 'wx' })
      }
      const groups = new Map<string, { suite?: Suite; files: string[] }>()
      for (const path of add) {
        const suite = suiteOf(deps.profile, path)
        const key = suite?.name ?? 'main'
        const g = groups.get(key) ?? { ...(suite ? { suite } : {}), files: [] }
        g.files.push(path)
        groups.set(key, g)
      }
      for (const [name, g] of groups) {
        if (!nm) break
        const command = g.suite?.test ?? nm.toolchain.test
        const only = proofFiles(command, g.files)
        if (!only) {
          for (const f of g.files)
            refused.set(
              f,
              `not run: suite ${name} cannot be told to run only the reader's files (its command changes directory, or the file is outside it); a proof never runs a whole suite`,
            )
          continue
        }
        const scope = await scopeOf(command, tree, g.suite?.parser ?? deps.profile.parser)
        const run = await runTests(deps.sandbox, deps.profile, tree, only, {
          deps: nm,
          timeout_s: deps.timeout_s,
          ...(g.suite ? { suite: g.suite } : {}),
        }).catch((e: Error) => {
          log += `=== suite ${name}\ncould not run: ${e.message}\n`
          return null
        })
        if (run) log += `=== suite ${name}\n${run.exec.stdout}\n${run.exec.stderr}\n`
        for (const f of g.files) runs.set(f, { run, scope })
      }
    } finally {
      await rm(tree, { recursive: true, force: true })
    }
  }
  const results = claims.map((c): ProofResult => {
    const why = refused.get(c.test)
    if (why) return { ...c, state: 'claimed', reason: 'not_run', outcome: 'not_run', detail: why }
    if (!c.test_name)
      return {
        ...c,
        state: 'claimed',
        reason: 'not_run',
        outcome: 'not_run',
        detail: 'the finding names no test (test_name)',
      }
    const at = runs.get(c.test)
    return {
      ...c,
      ...judgeProof({ ...c, test_name: c.test_name }, at?.run ?? null, at?.scope, {
        rerun: opts.rerun,
      }),
    }
  })
  return { results, log }
}

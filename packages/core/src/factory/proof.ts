import { mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, posix } from 'node:path'
import type { RepoProfile, Suite } from '../profile/profile.js'
import { ensureDeps } from '../sandbox/deps.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { runTests, type TestRun } from '../verify/tests.js'
import type { TestCase } from '../verify/vitest.js'
import type { TaskRepo } from './repo.js'
import type { ReviewFinding } from './review.js'
import {
  commandDir,
  fileOf,
  PLACEHOLDER,
  sensitivePaths,
  suiteFiles,
  TEST_FILE,
} from './verdict.js'
import { inside } from './verify.js'

/**
 * Proof of a reader's finding: the reader wrote a test that should fail on the branch for the
 * reason the finding gives. The factory exports the head fresh, adds only the reader's test
 * files, and runs them as verification runs the repository's tests: a fresh container, no
 * network, no credentials, the same dependency volumes. Nothing of it reaches the task's
 * workspace or branch. A finding is `proven` only when its named test ran, failed in the test
 * (not at collection or compile), and the failure says what the reader said it would.
 * Everything else stays `claimed`, with the reason.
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
 * `no_report` = the runner gave no report that can be taken (crash, timeout, a report that
 * disagrees with the runner's exit code);
 * `other_failure` = the test failed, but not with the named assertion (or none was named);
 * `not_run` = the test was not run: no file or no name given, a file that may not be added, or a
 * test the report does not name.
 */
export type ClaimReason = 'passed' | 'did_not_compile' | 'no_report' | 'other_failure' | 'not_run'

/** what the named test did in one run: `errored` = outside the test's call (collection, compile) */
export type ProofOutcome = 'passed' | 'failed' | 'errored' | 'no_report' | 'not_run'

export interface ProofResult {
  /** the finding's place in the reading's report (`findings`, 0-based, as the reader wrote them) */
  finding: number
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

const clip = (s: string) => (s.length > DETAIL_MAX ? `${s.slice(0, DETAIL_MAX)}…` : s)

/**
 * Why `path` may not be added to the exported head; undefined = it may. Only a test file of the
 * repository's kinds, never a file that decides how tests run (a runner's config, conftest.py),
 * never one that is there at the head already: the reader adds tests, it changes nothing.
 */
async function refusal(deps: ProofDeps, head: string, path: string): Promise<string | undefined> {
  const norm = posix.normalize(path)
  if (
    !path ||
    path !== norm ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.split('/').some((p) => p === '..' || p === '.' || p === '.git')
  )
    return 'not a plain repo-relative path'
  if (!TEST_FILE.test(path) && !GO_TEST.test(path)) return 'not a test file by its name'
  if (sensitivePaths([path], [], deps.profile.sensitive_paths).length)
    return 'a file that decides how tests run'
  const there = await deps.repo
    .git(['cat-file', '-e', `${head}:${path}`])
    .then(() => true)
    .catch(() => false)
  if (there) return 'a file of that name is at the head already'
  return undefined
}

/** the suite a test file belongs to: a profile suite whose command runs in a directory above it, else the main one */
function suiteOf(profile: RepoProfile, path: string): Suite | undefined {
  return profile.suites.find((s) => {
    const dir = commandDir(s.test)
    return dir !== '' && path.startsWith(`${dir}/`)
  })
}

/**
 * Does `message` say what `assertion` says? A plain text is looked for in it (also with runs of
 * whitespace taken as one space); `/…/flags` is a regular expression (one that does not compile
 * is looked for as plain text).
 */
export function assertionMatches(message: string, assertion: string): boolean {
  const text = message.replace(ANSI, '')
  const re = /^\/(.+)\/([dgimsuy]*)$/s.exec(assertion)
  if (re) {
    try {
      return new RegExp(re[1] as string, re[2]).test(text)
    } catch {
      // read as text
    }
  }
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
  return text.includes(assertion) || squash(text).includes(squash(assertion))
}

/** The cases of a run that are the named test: by full id or by its last parts, in its file first. */
function casesOf(cases: TestCase[], path: string, name: string): TestCase[] {
  const named = cases.filter(
    (c) => !PLACEHOLDER.test(c.id) && (c.id === name || c.id.endsWith(` > ${name}`)),
  )
  const inFile = named.filter((c) => fileOf(c.id) === path)
  return inFile.length ? inFile : named
}

/** a failing file- or package-level case for `path`: it did not compile or load */
const brokenFile = (cases: TestCase[], path: string) =>
  cases.find(
    (c) =>
      !c.passed &&
      PLACEHOLDER.test(c.id) &&
      (fileOf(c.id) === path || (c.message ?? '').includes(basename(path))),
  ) ?? cases.find((c) => c.errored && fileOf(c.id) === path)

/** What one run says about one finding's test. */
export function judgeProof(
  claim: { test: string; test_name: string; assertion: string | null },
  run: TestRun | null,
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
  const mine = casesOf(run.cases, claim.test, claim.test_name)
  if (!mine.length) {
    const broken = brokenFile(run.cases, claim.test)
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
  const messages = failed.map((c) => (c.message ?? '').replace(ANSI, ''))
  if (!claim.assertion)
    return claimed(
      'other_failure',
      'failed',
      `the test failed, but the finding names no assertion: ${messages[0] ?? ''}`,
    )
  const hit = messages.find((m) => assertionMatches(m, claim.assertion as string))
  if (hit !== undefined) return { state: 'proven', outcome: 'failed', detail: clip(hit) }
  return claimed(
    'other_failure',
    'failed',
    `the test failed with another message: ${messages[0] || '(none)'}`,
  )
}

/**
 * Run the tests the reader wrote for its findings at `head` and say, per finding that names a
 * test (`test`), whether it is proven. `findings` = the reading's findings as the report has them;
 * the result's `finding` is the place there. Findings without a test are left out.
 */
export async function proveFindings(
  deps: ProofDeps,
  head: string,
  files: ProofFile[],
  findings: ReviewFinding[],
): Promise<{ results: ProofResult[]; log: string }> {
  const claims = findings.flatMap((f, finding) =>
    f.test
      ? [
          {
            finding,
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
      const why = await refusal(deps, head, path)
      if (why) refused.set(path, `may not be added: ${why}`)
    }
  }
  const take = [...new Set(claims.map((c) => c.test))].filter((p) => !refused.has(p))
  const runs = new Map<string, TestRun | null>()
  let log = ''
  if (take.length) {
    const tree = await deps.repo.exportTree(head)
    try {
      const put: string[] = []
      for (const path of take) {
        const target = join(tree, path)
        // never write through a link the head has
        if (!(await inside(tree, target))) {
          refused.set(path, 'may not be added: it leads outside the tree')
          continue
        }
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, (byPath.get(path) as ProofFile).content)
        put.push(path)
      }
      const groups = new Map<string, { suite?: Suite; files: string[] }>()
      for (const path of put) {
        const suite = suiteOf(deps.profile, path)
        const key = suite?.name ?? 'main'
        const g = groups.get(key) ?? { ...(suite ? { suite } : {}), files: [] }
        g.files.push(path)
        groups.set(key, g)
      }
      // the dependency volumes verification uses, mounted read-only
      const nm = put.length
        ? await ensureDeps(deps.sandbox, deps.profile, tree, deps.repoName, deps.log)
        : undefined
      for (const [name, g] of groups) {
        if (!nm) break
        const command = g.suite?.test ?? nm.toolchain.test
        const run = await runTests(deps.sandbox, deps.profile, tree, suiteFiles(command, g.files), {
          deps: nm,
          timeout_s: deps.timeout_s,
          ...(g.suite ? { suite: g.suite } : {}),
        }).catch((e: Error) => {
          log += `=== suite ${name}\ncould not run: ${e.message}\n`
          return null
        })
        if (run) log += `=== suite ${name}\n${run.exec.stdout}\n${run.exec.stderr}\n`
        for (const f of g.files) runs.set(f, run)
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
    return {
      ...c,
      ...judgeProof({ ...c, test_name: c.test_name }, runs.get(c.test) ?? null),
    }
  })
  return { results, log }
}

import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { RepoProfileSchema } from '../profile/profile.js'
import type { ExecRequest, Sandbox } from '../sandbox/sandbox.js'
import { tempDir } from '../util/temp-dir.testing.js'
import {
  ASSERTION_MAX,
  ASSERTION_MIN,
  assertionMatches,
  assertionProblem,
  failureText,
  judgeProof,
  MATCH_TEXT_MAX,
  MATCH_TIMEOUT_MS,
  PROOF_FILE_MAX,
  type ProofFile,
  proofFiles,
  proveFindings,
  takeProofFiles,
} from './proof.js'
import { TaskRepo } from './repo.js'
import { parseReview, type ReviewFinding, ReviewReportSchema } from './review.js'

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', a, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim()

/**
 * A repo whose "test runner" is the sandbox below. A test file lists one test per line:
 * `<title> pass`, or `<title> fail <message>`; a file whose first line is `syntax error` does not
 * compile (the runner reports the file failed with no test in it). `exit0` in a file makes the
 * runner exit 0 whatever the report says; `noreport` makes it write none.
 */
async function fixture() {
  const root = tempDir('tiller-proof-')
  const src = join(root, 'src')
  mkdirSync(src)
  git(src, 'init', '-q')
  writeFileSync(join(src, 'lock'), 'l')
  writeFileSync(join(src, 'a.ts'), 'export const a = 1\n')
  writeFileSync(join(src, 'a.test.ts'), 'adds pass\n')
  git(src, 'add', '-A')
  git(src, 'commit', '-qm', 'base')
  const head = git(src, 'rev-parse', 'HEAD')
  mkdirSync(join(root, 'work'))
  const ws = join(root, 'work', 'task-T-1')
  const repo = new TaskRepo(join(root, 'work', 'task-T-1.repo'), ws)
  await repo.init(src, head, 'tiller/t-1')
  const requests: ExecRequest[] = []
  const trees: string[] = []
  const installs: { readerFile: boolean; network: string | undefined }[] = []
  const sandbox: Sandbox = {
    exec: async (req) => {
      const done = { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
      const cmd = req.cmd.join(' ')
      if (!cmd.includes('RUNTESTS')) {
        // the dependency step: what of the reader's files it could see in the tree
        const tree = req.mounts?.find((m) => m.container === '/workspace')?.host
        installs.push({
          readerFile: !!tree && existsSync(join(tree, FILE)),
          network: req.network,
        })
        return done
      }
      requests.push(req)
      const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
      const out = req.mounts?.find((m) => m.container === '/tiller-out')?.host as string
      trees.push(tree)
      const files = [...cmd.matchAll(/'([^']+)'/g)].map((m) => m[1] as string)
      let failed = false
      let exit0 = false
      let noReport = false
      const testResults = files.map((f) => {
        const text = readFileSync(join(tree, f), 'utf8')
        exit0 ||= text.includes('exit0')
        noReport ||= text.includes('noreport')
        if (text.startsWith('syntax error')) {
          failed = true
          return {
            name: `/workspace/${f}`,
            status: 'failed',
            message: `Transform failed with 1 error:\n/workspace/${f}:1:7: ERROR: Expected ";"`,
            assertionResults: [],
          }
        }
        const assertionResults = text
          .trim()
          .split('\n')
          .filter((l) => / (pass|fail)( |$)/.test(l))
          .map((l) => {
            const [title, result, ...message] = l.split(' ')
            if (result === 'fail') failed = true
            return {
              ancestorTitles: ['proof'],
              title,
              status: result === 'pass' ? 'passed' : 'failed',
              failureMessages: result === 'fail' ? [`\x1b[31m${message.join(' ')}\x1b[39m`] : [],
            }
          })
        return { name: `/workspace/${f}`, status: 'passed', assertionResults }
      })
      if (!noReport) writeFileSync(join(out, 'report.json'), JSON.stringify({ testResults }))
      return { ...done, exitCode: failed && !exit0 ? 1 : 0, stdout: 'ran' }
    },
  }
  const profile = RepoProfileSchema.parse({
    image: 'i',
    toolchains: [
      {
        lockfile: 'lock',
        setup: 'true',
        test: 'RUNTESTS {{out}} {{files}}',
        cache: { volume: 'v', path: '/c' },
      },
    ],
    parser: 'vitest-json',
  })
  const deps = { sandbox, profile, repo, repoName: 'o/r', timeout_s: 120 }
  return { deps, head, ws, repo, requests, trees, installs, src }
}

/** a finding of a recorded reading: it has an id (one for all, unless said) */
const finding = (f: Partial<ReviewFinding>): ReviewFinding => ({
  id: 1,
  kind: 'verification',
  weight: 'change',
  file: 'a.ts',
  title: 't',
  detail: '',
  ...f,
})

const FILE = 'src/proof.test.ts'
const claim = (test_name: string, assertion?: string) =>
  finding({ test: FILE, test_name: `proof > ${test_name}`, ...(assertion ? { assertion } : {}) })

it('a test that fails with the named assertion proves the finding; one that fails otherwise, passes or does not compile does not', async () => {
  const { deps, head, requests, ws, trees } = await fixture()
  const before = git(ws, 'rev-parse', 'HEAD')
  const files: ProofFile[] = [
    {
      path: FILE,
      content: [
        'expired fail AssertionError: expected 401 to be 200',
        'other fail TypeError: cannot read properties of undefined',
        'fine pass',
      ].join('\n'),
    },
    { path: 'src/broken.test.ts', content: 'syntax error\nx fail expected 401' },
  ]
  const findings = [
    claim('expired', 'expected 401'),
    finding({ title: 'no test' }),
    claim('other', 'expected 401'),
    claim('fine', 'expected 401'),
    finding({ test: 'src/broken.test.ts', test_name: 'proof > x', assertion: 'expected 401' }),
    claim('expired', '/expected \\d+ to be 200/'),
    // a finding without an id cannot be named by a proof: left out
    { ...claim('expired', 'expected 401'), id: undefined },
  ].map((f, i) => (f.id === undefined ? f : { ...f, id: 40 + i }))
  const { results, log } = await proveFindings(deps, head, files, findings)
  // each result names its finding by the finding's id, not by its place
  expect(results.map((r) => [r.finding_id, r.state, r.reason ?? null, r.outcome])).toEqual([
    [40, 'proven', null, 'failed'],
    [42, 'claimed', 'other_failure', 'failed'],
    [43, 'claimed', 'passed', 'passed'],
    [44, 'claimed', 'did_not_compile', 'errored'],
    [45, 'proven', null, 'failed'],
  ])
  expect(results[0]?.detail).toBe('AssertionError: expected 401 to be 200')
  expect(results[1]?.detail).toContain('cannot read properties of undefined')
  expect(results[3]?.detail).toContain('Expected ";"')
  expect(log).toContain('=== suite main')
  // one run, both files, offline, the deps read-only, nothing from the host's environment
  expect(requests).toHaveLength(1)
  const req = requests[0] as ExecRequest
  expect(req.cmd.join(' ')).toContain(`'${FILE}' 'src/broken.test.ts'`)
  expect(req.network).toBe('none')
  expect(req.env).toBeUndefined()
  expect(req.limits.timeout_s).toBe(120)
  // in a fresh export that is gone afterwards; the task's workspace and branch never see the tests
  expect(trees[0]).not.toBe(ws)
  expect(existsSync(trees[0] as string)).toBe(false)
  expect(existsSync(join(ws, FILE))).toBe(false)
  expect(git(ws, 'status', '--porcelain')).toBe('')
  expect(git(ws, 'rev-parse', 'HEAD')).toBe(before)
})

it('a failure the runner does not confirm, no report, or a missing test name leave the finding claimed', async () => {
  const { deps, head } = await fixture()
  const run = (content: string, f: ReviewFinding = claim('expired', 'expected 401')) =>
    proveFindings(deps, head, [{ path: FILE, content }], [f]).then((r) => r.results[0])
  // the report says failed, the runner exited 0: a report the test could have written itself
  expect(await run('expired fail expected 401\nexit0')).toMatchObject({
    state: 'claimed',
    reason: 'no_report',
    outcome: 'failed',
  })
  expect(await run('expired fail expected 401\nnoreport')).toMatchObject({
    state: 'claimed',
    reason: 'no_report',
    outcome: 'no_report',
  })
  expect(await run('fine pass')).toMatchObject({ reason: 'not_run', outcome: 'not_run' })
  expect(
    await run('expired fail expected 401', finding({ test: FILE, assertion: 'expected 401' })),
  ).toMatchObject({ reason: 'not_run', detail: 'the finding names no test (test_name)' })
  expect(await run('expired fail expected 401', claim('expired'))).toMatchObject({
    reason: 'bad_assertion',
    outcome: 'failed',
  })
})

it('only new test files are added: no runner configuration, no file of the head, no path out of the tree', async () => {
  const { deps, head, requests, ws, repo } = await fixture()
  const bad = [
    'vitest.config.ts',
    'tests/conftest.py',
    'src/a.ts',
    'a.test.ts',
    '../escape.test.ts',
    '/abs.test.ts',
    'src/./x.test.ts',
    '.git/hooks/x.test.ts',
  ]
  const { results } = await proveFindings(
    deps,
    head,
    [...bad.map((path) => ({ path, content: 'expired fail expected 401' }))],
    [
      ...bad.map((test) =>
        finding({ test, test_name: 'proof > expired', assertion: 'expected 401' }),
      ),
      finding({ test: 'src/none.test.ts', test_name: 'x', assertion: 'y' }),
    ],
  )
  expect(results.map((r) => r.reason)).toEqual(Array(bad.length + 1).fill('not_run'))
  expect(results.map((r) => r.detail)).toEqual([
    'may not be added: not a test file by its name',
    'may not be added: a file that decides how tests run',
    'may not be added: not a test file by its name',
    'may not be added: a file of that name is at the head already',
    'may not be added: not a plain repo-relative path',
    'may not be added: not a plain repo-relative path',
    'may not be added: not a plain repo-relative path',
    'may not be added: not a plain repo-relative path',
    'the reader gave no file of that path',
  ])
  // nothing was run at all
  expect(requests).toHaveLength(0)

  // a directory of the head that is a link out of the tree is not written through
  const outside = tempDir('tiller-proof-out-')
  symlinkSync(outside, join(ws, 'linked'))
  const linked = (await repo.commitAll('link')) as string
  const through = await proveFindings(
    deps,
    linked,
    [{ path: 'linked/x.test.ts', content: 'expired fail expected 401' }],
    [
      finding({
        test: 'linked/x.test.ts',
        test_name: 'proof > expired',
        assertion: 'expected 401',
      }),
    ],
  )
  expect(through.results[0]).toMatchObject({
    state: 'claimed',
    reason: 'not_run',
    detail: 'may not be added: it runs through linked, a symbolic link at the head',
  })
  expect(existsSync(join(outside, 'x.test.ts'))).toBe(false)
})

it('a reading without tests runs nothing', async () => {
  const { deps, head, requests } = await fixture()
  expect(await proveFindings(deps, head, [], [finding({})])).toEqual({ results: [], log: '' })
  expect(requests).toHaveLength(0)
})

it('the assertion is looked for as text, or matched as /regex/', () => {
  expect(assertionMatches('expected 401 to be 200', 'expected 401 to be')).toBe(true)
  expect(assertionMatches('expected\n   401', 'expected 401')).toBe(true)
  expect(assertionMatches('expected 401', 'expected 403')).toBe(false)
  expect(assertionMatches('got 401 back', '/got 4\\d\\d back/')).toBe(true)
  expect(assertionMatches('GOT 401 BACK', '/got 401 back/i')).toBe(true)
})

it('a finding may name its test; old reports and bad values still read', () => {
  const text = (findings: unknown[]) =>
    `\`\`\`json\n${JSON.stringify({ summary: 's', findings })}\n\`\`\``
  const old = parseReview(text([{ title: 'x', file: 'a.ts' }]))
  expect(old.findings[0]).not.toHaveProperty('test')
  const withTest = parseReview(
    text([{ title: 'x', test: FILE, test_name: 'proof > expired', assertion: 'expected 401' }]),
  )
  expect(withTest.findings[0]).toMatchObject({
    test: FILE,
    test_name: 'proof > expired',
    assertion: 'expected 401',
  })
  const bad = ReviewReportSchema.parse({ findings: [{ title: 'x', test: 3, assertion: '' }] })
  expect(bad.findings[0]?.test).toBeUndefined()
  expect(bad.findings[0]?.assertion).toBeUndefined()
})

it('a path through an in-tree symbolic link is refused: the root files stay as they are', async () => {
  const { deps, ws, repo, requests } = await fixture()
  mkdirSync(join(ws, 'tests'))
  symlinkSync('..', join(ws, 'tests', 'up'))
  const head = (await repo.commitAll('link up')) as string
  const paths = ['tests/up/package.json', 'tests/up/src/auth.test.ts', 'tests/up/lock']
  const { results } = await proveFindings(
    deps,
    head,
    paths.map((path) => ({ path, content: 'expired fail expected 401' })),
    paths.map((test) => finding({ test, test_name: 'proof > expired', assertion: 'expected 401' })),
  )
  expect(results.map((r) => [r.reason, r.detail])).toEqual([
    ['not_run', 'may not be added: a manifest or lockfile: it decides what is installed'],
    ['not_run', 'may not be added: it runs through tests/up, a symbolic link at the head'],
    ['not_run', 'may not be added: a manifest or lockfile: it decides what is installed'],
  ])
  expect(requests).toHaveLength(0)
  expect(readFileSync(join(ws, 'lock'), 'utf8')).toBe('l')
  expect(existsSync(join(ws, 'package.json'))).toBe(false)
  expect(existsSync(join(ws, 'src', 'auth.test.ts'))).toBe(false)
})

it("dependencies are installed on the pristine export, before the reader's files are in it", async () => {
  const { deps, head, installs, requests } = await fixture()
  // a repository of its own: the install of another test's volume is not done again
  const { results } = await proveFindings(
    { ...deps, repoName: 'o/pristine' },
    head,
    [{ path: FILE, content: 'expired fail AssertionError: expected 401 to be 200' }],
    [claim('expired', 'expected 401')],
  )
  expect(results[0]?.state).toBe('proven')
  expect(installs.length).toBeGreaterThan(0)
  expect(installs.every((i) => !i.readerFile)).toBe(true)
  // and the test run mounts them read-only, offline
  const req = requests[0] as ExecRequest
  expect(req.network).toBe('none')
  expect(req.volumes?.every((v) => v.readonly)).toBe(true)
})

it('an adopted test an install made huge is not read, and other findings still get their result', async () => {
  const { deps, ws, repo } = await fixture()
  const content = 'expired fail expected 401'
  mkdirSync(join(ws, 'src'), { recursive: true })
  writeFileSync(join(ws, FILE), content)
  const head = (await repo.commitAll('adopted')) as string
  const { sandbox } = deps
  const growing: Sandbox = {
    exec: async (req) => {
      const tree = req.mounts?.find((m) => m.container === '/workspace')?.host
      if (tree && !req.cmd.join(' ').includes('RUNTESTS') && existsSync(join(tree, FILE)))
        truncateSync(join(tree, FILE), 1024 ** 3)
      return sandbox.exec(req)
    },
  }
  const other = 'src/other.test.ts'
  const { results } = await proveFindings(
    { ...deps, sandbox: growing, repoName: 'o/grow' },
    head,
    [
      { path: FILE, content },
      { path: other, content },
    ],
    [
      claim('expired', 'expected 401'),
      finding({ id: 2, test: other, test_name: 'proof > expired', assertion: 'expected 401' }),
    ],
    { present: new Set([FILE]) },
  )
  expect(results.map((r) => [r.state, r.detail])).toEqual([
    [
      'claimed',
      'may not be added: after the install the file at the head is larger than 1048576 bytes',
    ],
    ['proven', 'expected 401'],
  ])
})

it('blank, short and match-everything assertions prove nothing', () => {
  for (const a of [' ', '   ', 'expected', '/.*/', '/(?:)/', '/[\\s\\S]*/', '/.+/', '/x?/', '/(/'])
    expect(assertionProblem(a), a).toBeDefined()
  expect(assertionProblem(null)).toBe('the finding names no assertion')
  expect(assertionProblem('x'.repeat(ASSERTION_MIN - 1))).toMatch(/fewer than/)
  expect(assertionProblem('expected 401 to be 200')).toBeUndefined()
  expect(assertionProblem('/expected 40\\d to be 200/')).toBeUndefined()
  const run = (message: string) => ({
    cases: [{ id: `${FILE} > proof > t`, passed: false, message }],
    exec: { exitCode: 1, timedOut: false, stdout: '', stderr: '', duration_s: 0 },
  })
  for (const assertion of [' ', '/.*/', '/(?:)/'])
    expect(
      judgeProof({ test: FILE, test_name: 'proof > t', assertion }, run('Error: anything')),
    ).toMatchObject({ state: 'claimed', reason: 'bad_assertion' })
})

it('a regular expression that backtracks without end is stopped and proves nothing', () => {
  const slow = '/^(a+)+ is wrong$/'
  const message = `${'a'.repeat(60)} is wrong!`
  const t0 = Date.now()
  expect(assertionMatches(message, slow)).toBe(false)
  const exec = { exitCode: 1, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
  // several failures of the same test: the slow match is paid once, not per failure
  const cases = [1, 2, 3, 4].map(() => ({ id: `${FILE} > proof > t`, passed: false, message }))
  const r = judgeProof({ test: FILE, test_name: 'proof > t', assertion: slow }, { cases, exec })
  expect(r).toMatchObject({ state: 'claimed', reason: 'bad_assertion' })
  expect(r.detail).toMatch(/takes too long/)
  expect(Date.now() - t0).toBeLessThan(MATCH_TIMEOUT_MS * 2 + 2000)
  // slow already on the samples every assertion is tried on
  expect(assertionProblem('/^(.*)*(.*)*(.*)*(.*)*(.*)*(.*)*(.*)*(.*)*(.*)*(.*)*\\d{9}$/')).toMatch(
    /takes too long/,
  )
})

it('an assertion has a longest length and sees only the start of a long message', () => {
  expect(assertionProblem('x'.repeat(ASSERTION_MAX + 1))).toMatch(/more than/)
  expect(assertionProblem(`/${'x'.repeat(ASSERTION_MAX)}/`)).toMatch(/more than/)
  const long = `${'-'.repeat(MATCH_TEXT_MAX)}expected 401 to be 200`
  expect(assertionMatches(long, '/expected 401 to be 200/')).toBe(false)
  expect(assertionMatches(long, 'expected 401 to be 200')).toBe(false)
  expect(assertionMatches(long.slice(100), 'expected 401 to be 200')).toBe(true)
})

it('the assertion is matched against the message, not the stack or the file path', () => {
  const stack = `AssertionError: expected 200 to be 401\n    at /workspace/${FILE}:12:5\n    at runTest (node_modules/vitest/dist/x.js:1:1)`
  expect(failureText(stack, FILE)).toBe('AssertionError: expected 200 to be 401')
  const judge = (message: string, assertion: string) =>
    judgeProof(
      { test: FILE, test_name: 'proof > t', assertion },
      {
        cases: [{ id: `${FILE} > proof > t`, passed: false, message }],
        exec: { exitCode: 1, timedOut: false, stdout: '', stderr: '', duration_s: 0 },
      },
    )
  // the file's own path, or a frame of the stack, is no part of the failure
  expect(judge(stack, 'src/proof.test.ts')).toMatchObject({ reason: 'other_failure' })
  expect(judge(stack, 'runTest (node_modules')).toMatchObject({ reason: 'other_failure' })
  expect(judge(stack, 'expected 200 to be 401')).toMatchObject({ state: 'proven' })
  // a bad import, a name that is not there, a timeout, a hook: proves nothing, whatever it says
  for (const [message, why] of [
    ['TypeError: (0 , auth.check) is not a function: expected 401', "test's own code"],
    ['ReferenceError: expected401 is not defined', "test's own code"],
    ["Error: Cannot find module './auth' expected 401", "test's own code"],
    ['Error: Test timed out in 5000ms. expected 401', 'timed out'],
    [
      'Error: expected 401 to be reachable\n    at /workspace/src/proof.test.ts:3:9\n    at callSuiteHook (node_modules/@vitest/runner/dist/index.js:1:1)',
      'hook',
    ],
  ] as const)
    expect(judge(message, 'expected 401').detail, message).toContain(why)
  // pytest: the traceback and the source pointer are left out, the E line stays
  const py = [
    'AssertionError: assert 200 == 401',
    'Traceback (most recent call last):',
    '  File "tests/test_auth.py", line 3, in test_x',
    'tests/test_auth.py:3: AssertionError: expected 401',
  ].join('\n')
  expect(failureText(py, 'tests/test_auth.py')).toBe('AssertionError: assert 200 == 401')
  // go: the location prefix goes, the message stays
  const go =
    '=== RUN   TestParse\n    parse_test.go:12: expected 401, got 200\n--- FAIL: TestParse (0.00s)'
  expect(failureText(go, 'pkg/parse_test.go')).toBe('expected 401, got 200')
})

it("go: the named test is the one of the file's package, never a test of the same name elsewhere", () => {
  const exec = { exitCode: 1, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
  const scope = { module: 'example.com/m', parser: 'go-test-json' as const }
  const claimGo = {
    test: 'pkg/parse_proof_test.go',
    test_name: 'TestParse',
    assertion: 'expected 401, got 200',
  }
  const elsewhere = {
    id: 'example.com/m/other > TestParse',
    passed: false,
    message: '    parse_test.go:3: expected 401, got 200\n',
  }
  const broken = {
    id: 'example.com/m/pkg > (package)',
    passed: false,
    message: '# example.com/m/pkg\npkg/parse_proof_test.go:5:2: undefined: Check\n',
  }
  expect(judgeProof(claimGo, { cases: [elsewhere, broken], exec }, scope)).toMatchObject({
    state: 'claimed',
    reason: 'did_not_compile',
  })
  expect(judgeProof(claimGo, { cases: [elsewhere], exec }, scope)).toMatchObject({
    reason: 'not_run',
  })
  const mine = { ...elsewhere, id: 'example.com/m/pkg > TestParse' }
  expect(judgeProof(claimGo, { cases: [elsewhere, mine], exec }, scope)).toMatchObject({
    state: 'proven',
    detail: 'expected 401, got 200',
  })
  // a package at the module's root
  expect(
    judgeProof(
      { ...claimGo, test: 'parse_proof_test.go' },
      { cases: [{ ...mine, id: 'example.com/m > TestParse' }], exec },
      scope,
    ),
  ).toMatchObject({ state: 'proven' })
})

it('pytest: a collection error of the file did not compile; its tests are found by module', () => {
  const exec = { exitCode: 1, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
  const scope = { parser: 'junit-xml' as const }
  const py = { test: 'tests/test_x.py', test_name: 'test_a', assertion: 'assert 200 == 401' }
  expect(
    judgeProof(
      py,
      {
        cases: [
          {
            id: 'tests.test_x',
            passed: false,
            errored: true,
            message: 'collection failure\nImportError',
          },
        ],
        exec,
      },
      scope,
    ),
  ).toMatchObject({ state: 'claimed', reason: 'did_not_compile', outcome: 'errored' })
  expect(
    judgeProof(
      py,
      {
        cases: [
          {
            id: 'tests.test_x > test_a',
            passed: false,
            message: 'AssertionError: assert 200 == 401',
          },
          { id: 'tests.test_other > test_a', passed: true },
        ],
        exec,
      },
      scope,
    ),
  ).toMatchObject({ state: 'proven' })
})

it("a proof runs only the reader's files: a command in another directory gets them relative, one that cannot be told runs nothing", async () => {
  expect(proofFiles('RUNTESTS {{out}} {{files}}', ['src/a.test.ts'])).toEqual(["'src/a.test.ts'"])
  expect(
    proofFiles('cd py && pytest --junitxml={{out}} {{files}}', ['py/tests/test_x.py']),
  ).toEqual(["'tests/test_x.py'"])
  expect(proofFiles('cd py && pytest {{files}}', ['tests/test_x.py'])).toBeUndefined()
  expect(proofFiles('cd "$(dirname x)" && pytest {{files}}', ['a/test_x.py'])).toBeUndefined()
  expect(proofFiles('pnpm test --reporter=json', ['src/a.test.ts'])).toBeUndefined()

  const { deps, head, requests } = await fixture()
  const moving = {
    ...deps,
    profile: {
      ...deps.profile,
      toolchains: deps.profile.toolchains.map((t) => ({
        ...t,
        test: 'cd "$(pwd)" && RUNTESTS {{out}} {{files}}',
      })),
    },
  }
  const { results } = await proveFindings(
    moving,
    head,
    [{ path: FILE, content: 'expired fail expected 401' }],
    [claim('expired', 'expected 401')],
  )
  expect(results[0]).toMatchObject({ state: 'claimed', reason: 'not_run' })
  expect(results[0]?.detail).toMatch(/never runs a whole suite/)
  expect(requests).toHaveLength(0)
})

it("takes only the named test files out of a reader's export: inside it, no link, size-capped", async () => {
  const tree = tempDir('tiller-take-')
  const outside = tempDir('tiller-outside-')
  writeFileSync(join(outside, 'secret.test.ts'), 'secret')
  mkdirSync(join(tree, 'src'))
  writeFileSync(join(tree, 'src', 'ok.test.ts'), 'ok pass\n')
  writeFileSync(join(tree, 'src', 'big.test.ts'), 'x'.repeat(PROOF_FILE_MAX + 1))
  writeFileSync(join(tree, 'src', 'other.test.ts'), 'not named')
  symlinkSync(join(outside, 'secret.test.ts'), join(tree, 'src', 'file-link.test.ts'))
  symlinkSync(outside, join(tree, 'linked'))
  mkdirSync(join(tree, 'src', 'dir.test.ts'))
  execFileSync('mkfifo', [join(tree, 'src', 'fifo.test.ts')])
  const named = (test: string) => finding({ test, test_name: 'proof > x' })
  const { files, refused } = await takeProofFiles(tree, [
    named('src/ok.test.ts'),
    named('src/ok.test.ts'),
    named('src/big.test.ts'),
    named('src/file-link.test.ts'),
    named('linked/secret.test.ts'),
    named('../outside/secret.test.ts'),
    named('/etc/hostname'),
    named('src/missing.test.ts'),
    named('src/dir.test.ts'),
    named('src/fifo.test.ts'),
    finding({ title: 'no test' }),
  ])
  expect(files).toEqual([{ path: 'src/ok.test.ts', content: 'ok pass\n' }])
  expect(Object.fromEntries(refused)).toEqual({
    'src/big.test.ts': `larger than ${PROOF_FILE_MAX} bytes`,
    'src/file-link.test.ts': 'it runs through src/file-link.test.ts, a link',
    'linked/secret.test.ts': 'it runs through linked, a link',
    '../outside/secret.test.ts': 'not a plain repo-relative path',
    '/etc/hostname': 'not a plain repo-relative path',
    'src/missing.test.ts': 'the reader wrote no file at that path',
    'src/dir.test.ts': 'not a regular file',
    'src/fifo.test.ts': 'not a regular file',
  })
})

it("a re-run after a fix: a pass counts only when the runner's exit code agrees and the test is in the report as passed", () => {
  const claim = { test: FILE, test_name: 'proof > t', assertion: 'expected 401 to be 200' }
  const passed = (exitCode: number) => ({
    cases: [{ id: `${FILE} > proof > t`, passed: true }],
    exec: { exitCode, timedOut: false, stdout: '', stderr: '', duration_s: 0 },
  })
  expect(judgeProof(claim, passed(0), {}, { rerun: true })).toMatchObject({
    outcome: 'passed',
  })
  // the code under test rewrote the report: it says passed, the runner exited 1
  expect(judgeProof(claim, passed(1), {}, { rerun: true })).toEqual({
    state: 'claimed',
    reason: 'no_report',
    outcome: 'no_report',
    detail: 'the report says the test passed, the runner exited 1: the two disagree',
  })
  // the test is not in the report (left out, skipped): not passed
  expect(
    judgeProof(
      claim,
      { ...passed(0), cases: [{ id: `${FILE} > proof > other`, passed: true }] },
      {},
      { rerun: true },
    ),
  ).toMatchObject({ outcome: 'not_run' })
  // no report at all
  expect(judgeProof(claim, { ...passed(0), cases: null }, {}, { rerun: true })).toMatchObject({
    outcome: 'no_report',
  })
  // the reader's first run (on the branch) is judged as before
  expect(judgeProof(claim, passed(1))).toMatchObject({ outcome: 'passed' })
})

it('an install that puts a link where the test goes gets nothing written through it', async () => {
  const { deps, head, requests } = await fixture()
  const out = tempDir('tiller-proof-out-')
  const { sandbox } = deps
  const swapping: Sandbox = {
    exec: async (req) => {
      const tree = req.mounts?.find((m) => m.container === '/workspace')?.host
      if (tree && !req.cmd.join(' ').includes('RUNTESTS') && !existsSync(join(tree, 'src')))
        symlinkSync(out, join(tree, 'src'))
      return sandbox.exec(req)
    },
  }
  const { results } = await proveFindings(
    { ...deps, sandbox: swapping, repoName: 'o/swap' },
    head,
    [{ path: FILE, content: 'expired fail expected 401' }],
    [claim('expired', 'expected 401')],
  )
  expect(readdirSync(out)).toEqual([])
  expect(results[0]?.detail).toBe('may not be added: after the install it runs through src, a link')
  expect(requests).toHaveLength(0)
})

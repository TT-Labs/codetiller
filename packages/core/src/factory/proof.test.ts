import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { RepoProfileSchema } from '../profile/profile.js'
import type { ExecRequest, Sandbox } from '../sandbox/sandbox.js'
import { assertionMatches, type ProofFile, proveFindings } from './proof.js'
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
  const root = mkdtempSync(join(tmpdir(), 'tiller-proof-'))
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
  const sandbox: Sandbox = {
    exec: async (req) => {
      const done = { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
      const cmd = req.cmd.join(' ')
      if (!cmd.includes('RUNTESTS')) return done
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
  return { deps, head, ws, repo, requests, trees }
}

const finding = (f: Partial<ReviewFinding>): ReviewFinding => ({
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
  const { results, log } = await proveFindings(deps, head, files, [
    claim('expired', 'expected 401'),
    finding({ title: 'no test' }),
    claim('other', 'expected 401'),
    claim('fine', 'expected 401'),
    finding({ test: 'src/broken.test.ts', test_name: 'proof > x', assertion: 'expected 401' }),
    claim('expired', '/expected \\d+ to be 200/'),
  ])
  expect(results.map((r) => [r.finding, r.state, r.reason ?? null, r.outcome])).toEqual([
    [0, 'proven', null, 'failed'],
    [2, 'claimed', 'other_failure', 'failed'],
    [3, 'claimed', 'passed', 'passed'],
    [4, 'claimed', 'did_not_compile', 'errored'],
    [5, 'proven', null, 'failed'],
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
    reason: 'other_failure',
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
  const outside = mkdtempSync(join(tmpdir(), 'tiller-proof-out-'))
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
    detail: 'may not be added: it leads outside the tree',
  })
  expect(existsSync(join(outside, 'x.test.ts'))).toBe(false)
})

it('a reading without tests runs nothing', async () => {
  const { deps, head, requests } = await fixture()
  expect(await proveFindings(deps, head, [], [finding({})])).toEqual({ results: [], log: '' })
  expect(requests).toHaveLength(0)
})

it('the assertion is looked for as text, or matched as /regex/', () => {
  expect(assertionMatches('\x1b[31mexpected 401\x1b[39m to be 200', 'expected 401 to be')).toBe(
    true,
  )
  expect(assertionMatches('expected\n   401', 'expected 401')).toBe(true)
  expect(assertionMatches('expected 401', 'expected 403')).toBe(false)
  expect(assertionMatches('got 401', '/got 4\\d\\d/')).toBe(true)
  expect(assertionMatches('GOT 401', '/got/i')).toBe(true)
  // a regular expression that does not compile is plain text
  expect(assertionMatches('a /(/ b', '/(/')).toBe(true)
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

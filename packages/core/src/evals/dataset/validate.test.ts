import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { RepoProfileSchema } from '../../profile/profile.js'
import type { Sandbox } from '../../sandbox/sandbox.js'
import { GitWorkspaces } from '../../workspace/git.js'
import { collectEvidence } from '../improve/collect.js'
import type { Task } from './task.js'
import { validateTask } from './validate.js'

const HIDDEN = 'a.test.ts'
const id = (title: string) => `${HIDDEN} > ${title}`
const profile = RepoProfileSchema.parse({
  image: 'img',
  toolchains: [{ lockfile: 'l', setup: 's', test: 'run {{out}} {{files}}' }],
  parser: 'vitest-json',
})

/**
 * A repository with a base and a fix that adds the hidden test, and a sandbox whose tests report
 * what `tests` says of the tree they ran on: title → passed.
 */
function fixture(tests: (fixed: boolean) => Record<string, boolean>) {
  const root = mkdtempSync(join(tmpdir(), 'tiller-validate-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const cache = join(root, 'cache', 'repos', 'o__r')
  mkdirSync(cache, { recursive: true })
  const g = (...a: string[]) => execFileSync('git', a, { cwd: cache, encoding: 'utf8' }).trim()
  const commit = (files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(cache, f), text)
    g('add', '-A')
    g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'c')
    return g('rev-parse', 'HEAD')
  }
  g('init', '-q', '-b', 'main')
  const base_commit = commit({ 'a.ts': 'broken\n', l: 'lock\n' })
  const fix_commit = commit({ 'a.ts': 'fixed\n', [HIDDEN]: 'hidden\n' })
  const sandbox: Sandbox = {
    exec: async (req) => {
      const host = (at: string) => req.mounts?.find((m) => m.container === at)?.host
      const out = host('/tiller-out')
      if (out) {
        const fixed = readFileSync(join(host('/workspace') ?? '', 'a.ts'), 'utf8') === 'fixed\n'
        const assertionResults = Object.entries(tests(fixed)).map(([title, passed]) => ({
          ancestorTitles: [],
          title,
          status: passed ? 'passed' : 'failed',
        }))
        const testResults = [{ name: `/workspace/${HIDDEN}`, assertionResults }]
        writeFileSync(join(out, 'report.json'), JSON.stringify({ testResults }))
      }
      // `test -f <marker>`: the dependency volume is empty, an install follows
      const exitCode = req.cmd[0] === 'test' ? 1 : 0
      return { exitCode, timedOut: false, stdout: '', stderr: '', duration_s: 1 }
    },
  }
  const task = (pass_to_pass: Task['pass_to_pass']): Task => ({
    id: 't-1',
    repo: 'o/r',
    base_commit,
    fix_commit,
    issue: { title: 'Fix it', body: 'It is broken.' },
    hidden_tests: [HIDDEN],
    fail_to_pass: [id('is fixed')],
    pass_to_pass,
    tags: [],
    spec_hash: 'h',
  })
  return { root, task, sandbox, workspaces: new GitWorkspaces(join(root, 'cache')) }
}

it('a listed pass_to_pass test must be in the report at the base and at the fix', async () => {
  const f = fixture((fixed) => ({
    'is fixed': fixed,
    'still works': true,
    ...(fixed ? { 'only at the fix': true } : { 'only at the base': true }),
  }))
  const reasons = async (p2p: Task['pass_to_pass']) =>
    (await validateTask(f.task(p2p), profile, f)).reasons
  expect(await reasons('suite')).toEqual([])
  expect(await reasons([id('still works')])).toEqual([])
  const gone = [id('no such'), id('only at the base'), id('only at the fix')]
  expect((await reasons([id('still works'), ...gone])).sort()).toEqual(
    gone.map((x) => `pass_to_pass not found: ${x}`),
  )
})

it('evidence: a sandbox that fails is not told as a patch that does not apply', async () => {
  const f = fixture(() => {
    throw new Error('Cannot connect to the Docker daemon')
  })
  const failing = async (from: string) => {
    mkdirSync(join(f.root, 'artifacts', 'r-1'), { recursive: true })
    writeFileSync(
      join(f.root, 'artifacts', 'r-1', 'diff.patch'),
      `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-${from}\n+agent\n`,
    )
    const deps = { ...f, profile, artifactsDir: join(f.root, 'artifacts') }
    return (await collectEvidence({ id: 'r-1', task: f.task('suite') }, deps)).failing_output
  }
  expect(await failing('broken')).toBe(
    '(tests could not be run again: Cannot connect to the Docker daemon)',
  )
  expect(await failing('something else')).toMatch(/^\(patch does not apply: /)
})

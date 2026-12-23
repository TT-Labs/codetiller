import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { Config } from '../config/config.js'
import { RepoProfileSchema } from '../profile/profile.js'
import type { ExecResult, Sandbox } from '../sandbox/sandbox.js'
import { Store } from '../store/store.js'
import { GitWorkspaces } from '../workspace/git.js'
import type { Task } from './dataset/task.js'
import { runTask } from './run.js'

const HIDDEN = 'a.test.ts'
const F2P = `${HIDDEN} > is fixed`
const P2P = [`${HIDDEN} > still works`, `${HIDDEN} > works too`]

const profile = RepoProfileSchema.parse({
  image: 'img',
  toolchains: [{ lockfile: 'l', setup: 's', test: 'run {{out}} {{files}}' }],
  parser: 'vitest-json',
})
const config: Config = {
  name: 'c',
  harness: 'claude-code',
  model: 'm',
  skills: [],
  prompt_template: 'p.md',
  limits: { max_turns: 10, timeout_s: 60, budget_usd: 1 },
}

/** a vitest report of the hidden file: title → passed */
const report = (tests: Record<string, boolean>) =>
  JSON.stringify({
    testResults: [
      {
        name: `/workspace/${HIDDEN}`,
        assertionResults: Object.entries(tests).map(([title, passed]) => ({
          ancestorTitles: [],
          title,
          status: passed ? 'passed' : 'failed',
        })),
      },
    ],
  })
const ALL_PASS = { 'is fixed': true, 'still works': true, 'works too': true }

/**
 * One run on a real repository (a base commit, and a fix that adds the hidden test) with a fake
 * sandbox: the "agent" rewrites a.ts, the test container leaves what `tests` returns as its
 * report (undefined = none).
 */
async function run(
  tests: () => string | undefined,
  opts: { pass_to_pass?: Task['pass_to_pass']; workspaces?: typeof GitWorkspaces } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'tiller-run-'))
  const store = new Store(':memory:', join(root, 'artifacts'))
  onTestFinished(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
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
  const fix_commit = commit({ 'a.ts': 'upstream fix\n', [HIDDEN]: 'hidden\n' })

  /** the tree the tests ran on */
  const tested: { code: string; hidden: string }[] = []
  const done: ExecResult = { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 1 }
  const sandbox: Sandbox = {
    exec: async (req) => {
      const host = (at: string) => req.mounts?.find((m) => m.container === at)?.host
      const ws = host('/workspace') ?? ''
      // the marker of an empty dependency volume: an install follows
      if (req.cmd[0] === 'test') return { ...done, exitCode: 1 }
      if (host('/tiller/prompt.md')) {
        writeFileSync(join(ws, 'a.ts'), 'fixed by the agent\n')
        const result = { type: 'result', subtype: 'success', total_cost_usd: 0.5, num_turns: 2 }
        return { ...done, stdout: JSON.stringify(result) }
      }
      const out = host('/tiller-out')
      if (out) {
        const text = (f: string) => readFileSync(join(ws, f), 'utf8')
        tested.push({ code: text('a.ts'), hidden: text(HIDDEN) })
        const written = tests()
        if (written !== undefined) writeFileSync(join(out, 'report.json'), written)
      }
      return done
    },
  }
  const Workspaces = opts.workspaces ?? GitWorkspaces
  const r = await runTask(
    {
      task: {
        id: 't-1',
        repo: 'o/r',
        base_commit,
        fix_commit,
        issue: { title: 'Fix it', body: 'It is broken.' },
        hidden_tests: [HIDDEN],
        fail_to_pass: [F2P],
        pass_to_pass: opts.pass_to_pass ?? 'suite',
        tags: [],
        spec_hash: 'h',
      },
      dataset: 'ds',
      profile,
      config,
      promptTemplate: '{{issue}}',
    },
    {
      sandbox,
      workspaces: new Workspaces(join(root, 'cache')),
      store,
      env: { ANTHROPIC_API_KEY: 'k' },
    },
  )
  // what is kept is what is returned, and an agent that ran is paid for whatever came of it
  expect(store.sql.one('SELECT outcome, cost_usd FROM runs WHERE id = ?', r.run.id)).toEqual({
    outcome: r.run.outcome,
    cost_usd: 0.5,
  })
  return { ...r, tested, log: (f: string) => readFileSync(join(r.dir, 'checks', f), 'utf8') }
}

it('success: the hidden tests pass on the base with the change of the agent', async () => {
  const r = await run(() => report(ALL_PASS))
  expect(r.run).toMatchObject({ outcome: 'success', score: 1, agent_exit: 'ok', diff_files: 1 })
  expect(r.tested).toEqual([{ code: 'fixed by the agent\n', hidden: 'hidden\n' }])
  expect(r.checks).toEqual([
    { name: 'fail_to_pass', passed: true, total: 1, failed: 0 },
    { name: 'pass_to_pass', passed: true, total: 2, failed: 0 },
  ])
})

it('fail: a hidden test fails', async () => {
  const r = await run(() => report({ ...ALL_PASS, 'is fixed': false }))
  expect(r.run.outcome).toBe('fail')
  expect(r.checks[0]).toEqual({ name: 'fail_to_pass', passed: false, total: 1, failed: 1 })
})

it('fail: the patch does not apply; no test runs', async () => {
  class Moved extends GitWorkspaces {
    override async create(repo: string, commit: string, name: string) {
      const ws = await super.create(repo, commit, name)
      writeFileSync(join(ws, 'a.ts'), 'something else\n')
      return ws
    }
  }
  const r = await run(() => report(ALL_PASS), { workspaces: Moved })
  expect(r.run).toMatchObject({ outcome: 'fail', score: 0 })
  expect(r.tested).toEqual([])
  expect(r.log('apply.log')).toContain('a.ts')
})

it('error: the test container leaves no report', async () => {
  const r = await run(() => undefined)
  expect(r.run).toMatchObject({ outcome: 'error', score: 0 })
  expect(r.checks).toEqual([])
})

it('error, not a fail of the agent: the tests could not be started', async () => {
  const r = await run(() => {
    throw new Error('Cannot connect to the Docker daemon')
  })
  expect(r.run).toMatchObject({ outcome: 'error', score: 0 })
  expect(r.log('verify.log')).toContain('Cannot connect to the Docker daemon')
})

it('listed pass_to_pass tests: all there pass, one that vanished fails', async () => {
  const there = await run(() => report(ALL_PASS), { pass_to_pass: P2P })
  expect(there.run.outcome).toBe('success')
  const gone = await run(() => report({ 'is fixed': true, 'still works': true }), {
    pass_to_pass: P2P,
  })
  expect(gone.run.outcome).toBe('fail')
  expect(gone.checks).toEqual([
    { name: 'fail_to_pass', passed: true, total: 1, failed: 0 },
    { name: 'pass_to_pass', passed: false, total: 2, failed: 1 },
  ])
})

import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { inferFailToPass } from '../evals/dataset/infer.js'
import { type Task, TaskSchema } from '../evals/dataset/task.js'
import { validateTask } from '../evals/dataset/validate.js'
import { collectEvidence } from '../evals/improve/collect.js'
import { runTask } from '../evals/run.js'
import { RepoProfileSchema } from '../profile/profile.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { Store } from '../store/store.js'
import { GitWorkspaces } from '../workspace/git.js'
import { preflightFactory, taskWithPr } from './test-support.testing.js'

// A container that did not stop goes on writing into the workspace of its task. The factory keeps
// out of it until the sandbox says it has ended.
vi.setConfig({ testTimeout: 30_000 })

const LINE =
  "the pod p-1 may still write into the task's workspace: nothing is done in it until that has ended. Try again then"

/** a task with work of its own whose workspace the pod `p-1` can write while `held.by` is set */
async function heldTask() {
  const t = await taskWithPr(['Done.'])
  onTestFinished(() => rmSync(t.root, { recursive: true, force: true }))
  // for the agent to start: dependencies (a.txt as the lockfile) and the implement prompt
  const profile = join(t.root, 'datasets', 'p', 'profile.yaml')
  writeFileSync(profile, readFileSync(profile, 'utf8').replace('lockfile: l,', 'lockfile: a.txt,'))
  const implement = new URL('../../../../defaults/prompts/factory/implement.md', import.meta.url)
  writeFileSync(join(t.root, 'prompts', 'factory', 'implement.md'), readFileSync(implement))
  const held = { by: undefined as string | undefined, asked: [] as string[] }
  const { sandbox } = (t.factory as unknown as { deps: { sandbox: Sandbox } }).deps
  sandbox.writer = async (dir) => {
    held.asked.push(dir)
    return held.by
  }
  writeFileSync(join(t.ws, 'left.txt'), 'uncommitted\n')
  const events = () => t.items.events(t.item.id).map((e) => e.text ?? '')
  const agents = () => t.prompts.length
  return { ...t, held, events, agents, head: await t.repo.head() }
}

it('a run is refused while a container may write into the workspace, and starts on the next try', async () => {
  const t = await heldTask()
  t.held.by = 'the pod p-1'
  await t.factory.enqueue(t.item.id, undefined, { skipPreflight: true })
  await t.factory.drain(5).catch(() => {})
  expect(t.items.get(t.item.id)?.state).toBe('FAILED')
  expect(t.events().at(-1)).toBe(`run error: ${LINE}`)
  expect(new Set(t.held.asked)).toEqual(new Set([t.ws]))
  expect(t.agents()).toBe(0)
  expect(t.items.runs(t.item.id)).toEqual([])
  expect(await t.repo.head()).toBe(t.head)

  t.held.by = undefined
  await t.factory.enqueue(t.item.id, undefined, { skipPreflight: true })
  await t.factory.drain(5).catch(() => {})
  expect(t.agents()).toBeGreaterThan(0)
  expect(await t.repo.paths(await t.repo.head())).toContain('left.txt')
})

it('an update of the branch is refused the same way', async () => {
  const t = await heldTask()
  t.push('other.txt', 'main moved\n')
  t.held.by = 'the pod p-1'
  await expect(t.factory.update(t.item.id)).rejects.toThrow(LINE)
  expect(await t.repo.head()).toBe(t.head)
  t.held.by = undefined
  const { result, done } = await t.factory.update(t.item.id)
  expect(result).toBe('merged')
  await done
})

it('a verification asked for by a person is refused the same way', async () => {
  const t = await heldTask()
  t.held.by = 'the pod p-1'
  await (await t.factory.verifyAgain(t.item.id)).done
  expect(t.events().at(-1)).toBe(`verification failed to run: ${LINE}`)
  t.held.by = undefined
  await (await t.factory.verifyAgain(t.item.id)).done
  expect(t.events().at(-1)).not.toContain('p-1')
})

const g = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
    cwd,
    encoding: 'utf8',
  }).trim()

/**
 * A sandbox whose `sticksAt`-th test container (or, with `agent`, its agent) does not stop: it has
 * put a link to `outside` in place of the `.git` of its tree, which host git would write through.
 */
function sticking(outside: string, sticksAt: number, agent = false) {
  const held = { tree: undefined as string | undefined, runs: 0 }
  const done = { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 1 }
  const stick = (tree: string) => {
    rmSync(join(tree, '.git'), { recursive: true, force: true })
    symlinkSync(outside, join(tree, '.git'))
    held.tree = tree
    throw new Error('the pod p-1 did not stop within 60 s')
  }
  const writer = async (dir: string) => (held.tree === dir ? 'the pod p-1' : undefined)
  const sandbox: Sandbox = {
    writer,
    exec: async (req) => {
      const at = (c: string) => req.mounts?.find((m) => m.container === c)?.host
      const tree = at('/workspace') as string
      if (at('/tiller/prompt.md')) {
        if (agent) stick(tree)
        writeFileSync(join(tree, 'a.txt'), 'by the agent\n')
        return { ...done, stdout: JSON.stringify({ type: 'result', subtype: 'success' }) }
      }
      const out = at('/tiller-out')
      if (out) {
        if (++held.runs === sticksAt) stick(tree)
        const test = { ancestorTitles: [], title: 't', status: 'passed' }
        writeFileSync(
          join(out, 'report.json'),
          JSON.stringify({ testResults: [{ name: '/workspace/t', assertionResults: [test] }] }),
        )
      }
      return { ...done, exitCode: req.cmd[0] === 'test' ? 1 : 0 }
    },
  }
  /** nothing of the host's went into the tree or through the link */
  const untouched = () => {
    const tree = held.tree as string
    expect(tree).toBeDefined()
    expect(readdirSync(outside)).toEqual([])
    expect(readlinkSync(join(tree, '.git'))).toBe(outside)
  }
  return { sandbox, writer, held, untouched }
}

/** a repo cache of `o/r` with a base and a fix commit, and a benchmark task over them */
function dataset() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tiller-writer-')))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const outside = join(root, 'outside')
  mkdirSync(outside)
  const repo = join(root, 'cache', 'repos', 'o__r')
  mkdirSync(repo, { recursive: true })
  g(repo, 'init', '-q')
  const commit = (text: string) => {
    for (const f of ['a.txt', 'test.txt', 'l']) writeFileSync(join(repo, f), `${text}\n`)
    g(repo, 'add', '-A')
    g(repo, 'commit', '-qm', text)
    return g(repo, 'rev-parse', 'HEAD')
  }
  const base_commit = commit('base')
  const fix_commit = commit('fix')
  const task: Task = {
    ...TaskSchema.parse({
      id: 'o-r-1',
      repo: 'o/r',
      base_commit,
      fix_commit,
      issue: { title: 't', body: 'b' },
      hidden_tests: ['test.txt'],
      fail_to_pass: ['t > t'],
      pass_to_pass: 'suite',
    }),
    spec_hash: 'h',
  }
  const profile = RepoProfileSchema.parse({
    image: 'i',
    toolchains: [{ lockfile: 'l', setup: 's', test: 'T {{out}}' }],
    parser: 'vitest-json',
  })
  const artifacts = join(root, 'artifacts')
  mkdirSync(join(artifacts, 'run-1'), { recursive: true })
  const patch = g(repo, 'diff', base_commit, fix_commit, '--', 'a.txt')
  writeFileSync(join(artifacts, 'run-1', 'diff.patch'), `${patch}\n`)
  return { root, outside, task, profile, artifacts, cache: join(root, 'cache') }
}

type Dataset = ReturnType<typeof dataset>
const benchmark = (d: Dataset, sandbox: Sandbox, workspaces: GitWorkspaces) => {
  const store = new Store(':memory:', d.artifacts)
  onTestFinished(() => store.close())
  return runTask(
    {
      task: d.task,
      dataset: 'ds',
      profile: d.profile,
      config: {
        name: 'c',
        harness: 'claude-code',
        model: 'm',
        skills: [],
        prompt_template: 'p.md',
        limits: { max_turns: 10, timeout_s: 60, budget_usd: 1 },
      },
      promptTemplate: '{{issue}}',
    },
    { sandbox, workspaces, store, env: { ANTHROPIC_API_KEY: 'k' } },
  )
}

const EVALS: Record<string, (d: Dataset, s: Sandbox, w: GitWorkspaces) => Promise<unknown>> = {
  validate: (d, sandbox, workspaces) => validateTask(d.task, d.profile, { sandbox, workspaces }, 1),
  infer: (d, sandbox, workspaces) => inferFailToPass(d.task, d.profile, { sandbox, workspaces }, 1),
  collect: (d, sandbox, workspaces) =>
    collectEvidence(
      { id: 'run-1', task: d.task },
      { sandbox, workspaces, profile: d.profile, artifactsDir: d.artifacts },
    ),
}
for (const [name, call] of Object.entries(EVALS))
  it(`${name}: a workspace a container may still write is not cleaned up, nor used again`, async () => {
    const d = dataset()
    const s = sticking(d.outside, 1)
    const workspaces = new GitWorkspaces(d.cache, { writer: s.writer })
    const line = /^the pod p-1 may still write into the workspace \S+: nothing is done in it/
    await expect(call(d, s.sandbox, workspaces)).rejects.toThrow(line)
    s.untouched()
    // the same command again, while it is still there: no container starts
    const { runs } = s.held
    await expect(call(d, s.sandbox, workspaces)).rejects.toThrow(line)
    expect(s.held.runs).toBe(runs)
    s.untouched()
    // and once it has ended: the workspace is made anew
    s.held.tree = undefined
    await call(d, s.sandbox, workspaces)
    expect(readdirSync(join(d.cache, 'work'))).toEqual([])
    expect(readdirSync(d.outside)).toEqual([])
  })

it('a benchmark run whose agent or tests did not stop leaves the workspace; an agent that ran is recorded', async () => {
  const d = dataset()
  const agent = sticking(d.outside, 0, true)
  const of = (writer: typeof agent.writer) => new GitWorkspaces(d.cache, { writer })
  await expect(benchmark(d, agent.sandbox, of(agent.writer))).rejects.toThrow(/^the pod p-1 /)
  agent.untouched()

  const tests = sticking(d.outside, 1)
  const { run } = await benchmark(d, tests.sandbox, of(tests.writer))
  expect(run.outcome).toBe('error')
  tests.untouched()
})

// the first run of the first suite, its second run, and the second run of the last suite
for (const at of [1, 2, 4])
  it(`onboarding ends when the container of test run ${at} did not stop, and is not recorded`, async () => {
    const run = await preflightFactory('unused')
    onTestFinished(() => rmSync(run.root, { recursive: true, force: true }))
    const remote = join(run.root, 'remote')
    mkdirSync(join(remote, '.factory'), { recursive: true })
    writeFileSync(
      join(remote, '.factory', 'factory.yaml'),
      'sandbox:\n  image: img\n  toolchains:\n    - { lockfile: a.txt, setup: s, test: "T {{out}}" }\n  parser: vitest-json\n  suites:\n    - { name: more, test: "M {{out}}", parser: vitest-json }\n',
    )
    g(remote, 'add', '-A')
    g(remote, 'commit', '-qm', 'profile')
    const outside = join(run.root, 'outside')
    mkdirSync(outside)
    const s = sticking(outside, at)
    const { deps } = run.factory as unknown as {
      deps: { sandbox: Sandbox; workspaces: GitWorkspaces }
    }
    deps.sandbox = s.sandbox
    Object.assign(deps.workspaces, { remote: { writer: s.writer } })
    const line =
      'the pod p-1 may still write into the workspace onboard-o-r: nothing is done in it until that has ended. Try again then'
    const before = run.items.repos.get('o/r')
    await expect(run.factory.onboard('o/r', { config: 'c' })).rejects.toThrow(line)
    // no suite after it ran in that tree
    expect(s.held.runs).toBe(at)
    s.untouched()
    expect(run.items.repos.get('o/r')).toEqual(before)
    await expect(run.factory.onboard('o/r', { config: 'c' })).rejects.toThrow(line)
    s.untouched()

    s.held.tree = undefined
    const o = await run.factory.onboard('o/r', { config: 'c' })
    expect(o.check).toMatchObject({
      installed: true,
      suites: [
        { name: 'main', tests: 1, failing: 0, rerun: { tests: 1, unstable: [] } },
        { name: 'more', tests: 1, failing: 0, rerun: { tests: 1, unstable: [] } },
      ],
    })
    expect(existsSync(join(run.root, 'cache', 'work', 'onboard-o-r'))).toBe(false)
  })

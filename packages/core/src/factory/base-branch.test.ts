import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ExecRequest, Sandbox } from '../sandbox/sandbox.js'
import { Store } from '../store/store.js'
import { GitWorkspaces } from '../workspace/git.js'
import { FactoryBase } from './base.js'
import type { FactoryDeps } from './deps.js'
import { checkEventRows } from './event-rows.testing.js'
import { Factory } from './factory.js'
import type { Forge, NewPullRequest, PrStatus } from './forge.js'
import { WorkItems } from './items.js'
import { type RepoSettings, repoSettings } from './security.js'
import { seedState } from './state.testing.js'

// the runs, deliveries and syncs of this file write every entry with its cause
checkEventRows()

/**
 * tiller.yaml `factory.repos.o/r.base: next`: a local "remote" with `main` (its default branch)
 * and `next` one commit ahead, cloned into the repo cache; an agent that changes `work.txt` and
 * says done; a test command that passes; a forge that records the pull requests it opens.
 */
function nextFactory(settings: Record<string, unknown> = { 'o/r': { base: 'next' } }) {
  const root = mkdtempSync(join(tmpdir(), 'tiller-base-'))
  const remote = join(root, 'remote')
  const g = (...a: string[]) => execFileSync('git', a, { cwd: remote, encoding: 'utf8' }).trim()
  mkdirSync(remote)
  g('init', '-q', '-b', 'main')
  const commit = (file: string, text: string) => {
    writeFileSync(join(remote, file), text)
    g('add', '-A')
    g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', file)
    return g('rev-parse', 'HEAD')
  }
  /** a commit on `branch` of the remote; the remote stays on main */
  const push = (branch: string, file: string, text: string) => {
    g('checkout', '-q', branch)
    const sha = commit(file, text)
    g('checkout', '-q', 'main')
    return sha
  }
  writeFileSync(join(remote, 'l'), 'lock\n')
  commit('a.txt', 'a\n')
  g('branch', 'next')
  const nextAt = push('next', 'next.txt', 'on next\n')
  const mainAt = g('rev-parse', 'main')
  mkdirSync(join(root, 'cache', 'repos'), { recursive: true })
  execFileSync('git', ['clone', '-q', remote, join(root, 'cache', 'repos', 'o__r')])
  mkdirSync(join(root, 'datasets', 'p'), { recursive: true })
  writeFileSync(
    join(root, 'datasets', 'p', 'profile.yaml'),
    'image: img\ntoolchains:\n  - { lockfile: l, setup: s, test: t }\nparser: vitest-json\n',
  )
  mkdirSync(join(root, 'configs'))
  writeFileSync(
    join(root, 'configs', 'c.yaml'),
    'name: c\nharness: claude-code\nmodel: m\nskills: []\nprompt_template: prompts/default.md\nlimits: { max_turns: 60, timeout_s: 1200, budget_usd: 1 }\n',
  )
  mkdirSync(join(root, 'prompts', 'factory'), { recursive: true })
  for (const name of [
    'preflight.md',
    'review.md',
    'review-round.md',
    'implement.md',
    'continue.md',
  ]) {
    const prompt = new URL(`../../../../defaults/prompts/factory/${name}`, import.meta.url)
    writeFileSync(join(root, 'prompts', 'factory', name), readFileSync(prompt, 'utf8'))
  }
  const ok = { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 1 }
  const mount = (req: ExecRequest, at: string) => req.mounts?.find((m) => m.container === at)?.host
  const sandbox: Sandbox = {
    exec: async (req) => {
      if (mount(req, '/tiller/prompt.md')) {
        writeFileSync(join(mount(req, '/workspace') as string, 'work.txt'), 'the change\n')
        const result = {
          type: 'result',
          subtype: 'success',
          result: 'Changed work.txt.\n\nTILLER: DONE',
          session_id: 's',
          total_cost_usd: 0.01,
          num_turns: 1,
        }
        return { ...ok, stdout: JSON.stringify(result) }
      }
      const out = mount(req, '/tiller-out')
      if (out && req.cmd.join(' ') === 'sh -c t')
        writeFileSync(
          join(out, 'report.json'),
          JSON.stringify({
            testResults: [
              {
                name: '/workspace/a.test.ts',
                assertionResults: [{ ancestorTitles: [], title: 'works', status: 'passed' }],
              },
            ],
          }),
        )
      // `test -f <marker>`: the dependency volume is empty, an install follows
      return { ...ok, exitCode: req.cmd[0] === 'test' ? 1 : 0 }
    },
  }
  const opened: NewPullRequest[] = []
  const live: { status: PrStatus } = { status: { state: 'open', merged: false, conflict: false } }
  const forge: Forge = {
    remoteUrl: () => remote,
    gitAuth: async () => '',
    openDraft: async (pr) => {
      opened.push(pr)
      return { number: 7, url: 'https://github.com/o/r/pull/7' }
    },
    status: async () => live.status,
    comments: async () => [],
    comment: async () => {},
    acknowledge: async () => {},
  }
  const items = new WorkItems(new Store(':memory:', join(root, 'artifacts')))
  const deps: FactoryDeps = {
    items,
    sandbox,
    workspaces: new GitWorkspaces(join(root, 'cache')),
    root,
    env: { ANTHROPIC_API_KEY: 'k' },
    forge,
    repos: repoSettings(settings),
  }
  const factory = new Factory(deps)
  const create = (over: { ref?: string; source?: string } = {}) =>
    factory.create({ title: 'Do it', body: 'b', repo: 'o/r', dataset: 'p', config: 'c', ...over })
  /** create, run once and open the draft pull request */
  const delivered = async () => {
    const item = await create()
    await factory.enqueue(item.id, undefined, { skipPreflight: true })
    await factory.execute(item.id)
    return item
  }
  const setRepos = (s: Record<string, RepoSettings>) => {
    deps.repos = s
  }
  return {
    root,
    remote,
    items,
    factory,
    forge,
    opened,
    live,
    mainAt,
    nextAt,
    push,
    create,
    delivered,
    setRepos,
    g,
    deps,
  }
}

it('base: next: a new task starts from next; an explicit --ref still wins', async () => {
  const { create, mainAt, nextAt } = nextFactory()
  expect(nextAt).not.toBe(mainAt)
  expect((await create()).base_commit).toBe(nextAt)
  expect((await create({ ref: 'main' })).base_commit).toBe(mainAt)
})

it('without base a new task starts from the default branch, as before', async () => {
  const { create, mainAt } = nextFactory({})
  expect((await create()).base_commit).toBe(mainAt)
})

it('base that is not on the remote: creating a task says which branch is missing', async () => {
  const { create } = nextFactory({ 'o/r': { base: 'nope' } })
  await expect(create()).rejects.toThrow(/no branch nope in o\/r/)
})

it('base: next: the draft pull request targets next and the task records it', async () => {
  const { items, opened, delivered } = nextFactory()
  const item = await delivered()
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  expect(opened).toHaveLength(1)
  expect(opened[0]).toMatchObject({ repo: 'o/r', head: item.branch, base: 'next' })
  expect(items.pulls.target(item.id)).toBe('next')
})

it('without base the draft pull request names no base (the default branch) and records NULL', async () => {
  const { items, opened, delivered } = nextFactory({})
  const item = await delivered()
  expect(opened[0]).not.toHaveProperty('base')
  expect(items.pulls.target(item.id)).toBeNull()
})

it('base: next: sync compares with next, not the default branch', async () => {
  const { items, factory, push, delivered, live } = nextFactory()
  const item = await delivered()
  await factory.syncPrs()
  expect(items.pulls.state(item.id)?.sync).toBe('current')
  // the default branch moving says nothing about a PR into next
  push('main', 'main.txt', 'on main\n')
  await factory.syncPrs()
  expect(items.pulls.state(item.id)?.sync).toBe('current')
  push('next', 'more.txt', 'more on next\n')
  await factory.syncPrs()
  expect(items.pulls.state(item.id)?.sync).toBe('behind')
  live.status = { state: 'open', merged: false, conflict: true }
  await factory.syncPrs()
  expect(items.pulls.state(item.id)?.sync).toBe('conflict')
  expect(items.events(item.id).map((e) => e.text)).toContain(
    'PR #7 conflicts with the base branch next: update the task to resolve it',
  )
})

it('base: next: update merges next into the task, not the default branch', async () => {
  const { items, factory, push, delivered } = nextFactory()
  const item = await delivered()
  push('main', 'main.txt', 'on main\n')
  expect((await factory.update(item.id)).result).toBe('current')
  const moved = push('next', 'more.txt', 'more on next\n')
  const { result, done } = await factory.update(item.id)
  expect(result).toBe('merged')
  await done
  expect(items.get(item.id)?.base_commit).toBe(moved)
  const ws = factory.workspaceDir(item.id)
  expect(readFileSync(join(ws, 'more.txt'), 'utf8')).toBe('more on next\n')
  expect(existsSync(join(ws, 'main.txt'))).toBe(false)
  const texts = items.events(item.id).map((e) => e.text ?? '')
  expect(texts.some((t) => /^update \w{8} → \w{8}: merged without conflicts$/.test(t))).toBe(true)
  // verified and pushed: the PR is current against next again
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  expect(items.pulls.state(item.id)?.sync).toBe('current')
})

it('base: next: a pull request merged into next completes the task', async () => {
  const { items, factory, live, delivered } = nextFactory()
  const item = await delivered()
  live.status = { state: 'closed', merged: true, conflict: null }
  expect((await factory.syncPrs()).closed).toEqual([item.id])
  expect(items.get(item.id)?.state).toBe('COMPLETED')
})

it('base: next: a push to an open pull request is current when next has not moved', async () => {
  const { items, factory, delivered } = nextFactory()
  const item = await delivered()
  // as if a sync had seen it behind: the push after verification looks at next again
  items.pulls.setState(item.id, 'behind')
  await (await factory.verifyAgain(item.id)).done
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  // with the default branch here it would stay behind: main is not the task's base
  expect(items.pulls.state(item.id)?.sync).toBe('current')
})

it('verifying a task again records the head of a pull request with no push recorded, without an agent run: CI fixes are back', async () => {
  const { items, factory, delivered } = nextFactory()
  const item = await delivered()
  const head = items.lastVerified(item.id)?.verdict?.head as string
  items.store.sql.run('DELETE FROM work_pushes')
  items.pulls.setCi(item.id, { head, state: 'failed', failing: [], total: 1 })
  await expect(factory.fixCi(item.id, 'human')).rejects.toThrow('the factory did not push')
  // an update while the base has not moved records nothing
  expect((await factory.update(item.id)).result).toBe('current')
  expect(items.pulls.pushed(item.id, head)).toBe(false)
  const runs = items.runs(item.id).length
  await (await factory.verifyAgain(item.id)).done
  expect(items.runs(item.id)).toHaveLength(runs)
  expect(items.pulls.pushed(item.id, head)).toBe(true)
  expect(await factory.fixCi(item.id, 'human')).toBe(true)
})

it('base: next: a task from the tracker starts its first run from where next is then', async () => {
  const { items, factory, create, push } = nextFactory()
  const item = await create({ source: 'dependabot' })
  push('main', 'main.txt', 'on main\n')
  const moved = push('next', 'more.txt', 'more on next\n')
  await factory.enqueue(item.id, undefined, { skipPreflight: true })
  await factory.execute(item.id)
  expect(items.get(item.id)?.base_commit).toBe(moved)
  expect(items.events(item.id).map((e) => e.text)).toContain(
    `base moved to the current base branch next: ${item.base_commit.slice(0, 8)} → ${moved.slice(0, 8)}`,
  )
})

it('an open pull request keeps the branch it targets when base changes; NULL stays the default branch', async () => {
  const { items, factory, push, delivered, setRepos, g, mainAt } = nextFactory()
  const item = await delivered()
  g('branch', 'other', mainAt)
  // the operator points the repository elsewhere: the open PR still targets next
  setRepos(repoSettings({ 'o/r': { base: 'other' } }))
  push('other', 'other.txt', 'on other\n')
  await factory.syncPrs()
  expect(items.pulls.state(item.id)?.sync).toBe('current')
  push('next', 'more.txt', 'more on next\n')
  await factory.syncPrs()
  expect(items.pulls.state(item.id)?.sync).toBe('behind')

  // a pull request recorded without a target (opened before base was set) is measured
  // against the default branch, whatever base says now
  const old = items.create({ ...item, title: 'Older' })
  items.pulls.setPr(old.id, { number: 8, url: 'https://github.com/o/r/pull/8' })
  seedState(items, old.id, ['IMPORTED'], 'PR_OPEN')
  items.setBase(old.id, g('rev-parse', 'main'))
  await factory.syncPrs()
  expect(items.pulls.state(old.id)?.sync).toBe('current')
  push('main', 'main.txt', 'on main\n')
  await factory.syncPrs()
  expect(items.pulls.state(old.id)?.sync).toBe('behind')
})

const startedOther =
  'the task started from other, not from next; a pull request into next would carry every commit of other that next lacks. Recreate the task from next with `--ref next`, or open the pull request by hand.'

it('base: next: a task that started from the default branch opens its pull request there', async () => {
  const { items, factory, create, opened, push } = nextFactory()
  // main moves on past where next forked: next lacks the task's base
  push('main', 'main.txt', 'on main\n')
  const item = await create({ ref: 'main' })
  await factory.enqueue(item.id, undefined, { skipPreflight: true })
  await factory.execute(item.id)
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  // a PR into next would carry main's commits that next lacks: it goes where the task started
  expect(opened).toHaveLength(1)
  expect(opened[0]).not.toHaveProperty('base')
  expect(items.pulls.target(item.id)).toBeNull()
  expect(items.events(item.id).map((e) => e.text)).toContain(
    'the task started from the default branch, not from next: its pull request targets the default branch',
  )
})

it('base: next: a task that started from another branch does not run at all', async () => {
  const { items, factory, create, opened, g, mainAt, push } = nextFactory()
  g('branch', 'other', mainAt)
  push('other', 'other.txt', 'on other\n')
  const item = await create({ ref: 'other' })
  await factory.enqueue(item.id, undefined, { skipPreflight: true })
  await factory.execute(item.id)
  // refused before the agent: no run, no cost, no pull request
  expect(items.runs(item.id)).toHaveLength(0)
  expect(opened).toHaveLength(0)
  expect(items.get(item.id)?.state).toBe('FAILED')
  expect(items.events(item.id).map((e) => e.text)).toContain(`not started: ${startedOther}`)
  // and there is nothing an update could merge into
  await expect(factory.update(item.id)).rejects.toThrow()
})

it('base: next: a pull request that would carry another branch is refused, also after an update', async () => {
  const { items, factory, create, opened, g, mainAt, push, setRepos, forge, deps } = nextFactory({})
  g('branch', 'other', mainAt)
  push('other', 'other.txt', 'on other\n')
  const item = await create({ ref: 'other' })
  // the first run before base was set, and without a forge: no pull request yet
  deps.forge = undefined
  await factory.enqueue(item.id, undefined, { skipPreflight: true })
  await factory.execute(item.id)
  expect(items.get(item.id)?.state).toBe('REVIEW')
  deps.forge = forge
  setRepos(repoSettings({ 'o/r': { base: 'next' } }))

  // the next run delivers: its branch would bring other.txt into next
  await factory.enqueue(item.id, undefined, { skipPreflight: true })
  await factory.execute(item.id)
  expect(items.runs(item.id)).toHaveLength(2)
  expect(opened).toHaveLength(0)
  expect(items.get(item.id)?.state).toBe('REVIEW')
  expect(items.events(item.id).map((e) => e.text)).toContain(`no pull request: ${startedOther}`)
  // nothing was pushed
  expect(g('branch', '--list', item.branch)).toBe('')

  // an update toward next would not change what the branch brings: it is refused
  await expect(factory.update(item.id)).rejects.toThrow(`can't update: ${startedOther}`)
  expect(items.get(item.id)?.base_commit).toBe(item.base_commit)
})

it('base: next: a task branch with its own commits and a merge of next opens against next', async () => {
  const { items, factory, create, opened, push, forge, deps } = nextFactory()
  const item = await create()
  // the first run without a forge: no pull request yet
  deps.forge = undefined
  await factory.enqueue(item.id, undefined, { skipPreflight: true })
  await factory.execute(item.id)
  expect(items.get(item.id)?.state).toBe('REVIEW')
  deps.forge = forge
  // next moves on; the update before the pull request merges next, where the task started
  const moved = push('next', 'more.txt', 'more on next\n')
  const { result, done } = await factory.update(item.id)
  expect(result).toBe('merged')
  await done
  expect(items.get(item.id)?.base_commit).toBe(moved)
  expect(opened).toHaveLength(1)
  expect(opened[0]).toMatchObject({ head: item.branch, base: 'next' })
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
})

it('base: next: a task created before base was set, from main, opens against main', async () => {
  const { items, factory, create, opened, setRepos, push } = nextFactory({})
  push('main', 'main.txt', 'on main\n')
  const item = await create()
  setRepos(repoSettings({ 'o/r': { base: 'next' } }))
  await factory.enqueue(item.id, undefined, { skipPreflight: true })
  await factory.execute(item.id)
  expect(opened[0]).not.toHaveProperty('base')
  expect(items.pulls.target(item.id)).toBeNull()
})

it('base: next: a git error is not a "no": it is logged and the answer is the target', async () => {
  const { create, deps } = nextFactory()
  const logged: string[] = []
  deps.log = (m) => logged.push(m)
  const base = new FactoryBase(deps, () => {})
  const item = await create()
  // a base commit the cache does not have (a rebuilt cache): `--is-ancestor` exits 128, not 1
  const gone = { ...item, base_commit: 'f'.repeat(40) }
  expect(await base.branches.startedOn(gone)).toEqual({ branch: 'next' })
  expect(logged.some((m) => m.startsWith(`${item.id}: where the task started:`))).toBe(true)
})

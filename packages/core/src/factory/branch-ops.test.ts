import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { Sandbox } from '../sandbox/sandbox.js'
import type { FactoryBase } from './base.js'
import type { Delivery } from './delivery.js'
import { checkEventRows } from './event-rows.testing.js'
import { seedState } from './state.testing.js'
import { answerWith, prComment, preflightFactory, taskWithPr } from './test-support.testing.js'

checkEventRows()

it('update: nothing to do while the default branch has not moved', async () => {
  const { items, factory, item } = await taskWithPr()
  expect((await factory.update(item.id)).result).toBe('current')
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  expect(items.pulls.state(item.id)?.sync).toBe('current')
})

it('update: a clean merge moves the base and goes through verification without an agent run', async () => {
  const { items, factory, item, ws, repo, push, comments, requests } = await taskWithPr()
  const main = push('other.txt', 'added on main\n')
  const { result, done } = await factory.update(item.id)
  expect(result).toBe('merged')
  expect(items.get(item.id)?.state).toBe('RUNNING')
  await done
  // the branch now contains main, and is measured against it
  expect(readFileSync(join(ws, 'other.txt'), 'utf8')).toBe('added on main\n')
  expect(items.get(item.id)?.base_commit).toBe(main)
  expect(await repo.diff(main, await repo.head())).not.toContain('added on main')
  // no agent was started: every container was a test run of the verification
  expect(requests.every((r) => !r.cmd.join(' ').includes('claude -p'))).toBe(true)
  // the fake sandbox writes no test report, so verification errs and nothing is pushed
  expect(items.get(item.id)?.state).toBe('REVIEW')
  const texts = items.events(item.id).map((e) => e.text ?? '')
  expect(texts.some((t) => /^update \w{8} → \w{8}: merged without conflicts$/.test(t))).toBe(true)
  expect(texts.some((t) => t.startsWith('verification error'))).toBe(true)
  // the verdict is on the entry itself, not read back from its text
  expect(items.lastVerified(item.id)?.verdict).toMatchObject({ status: 'error', failing: [] })
  expect(comments.at(-1)).toContain('merged without conflicts but was not pushed')
  expect(items.runs(item.id)).toEqual([])
})

it('update and verify are refused on a task that waits at its gate and has not run', async () => {
  const report = { summary: 's', files: ['a.ts'], concepts: ['x'], questions: ['By date?'] }
  const { root, items, factory, item } = await preflightFactory(answerWith(report))
  await factory.enqueue(item.id)
  await factory.execute(item.id)
  expect(items.get(item.id)?.state).toBe('WAITING_FOR_HUMAN')
  // the base branch moves while the task waits for its answer
  const remote = join(root, 'remote')
  writeFileSync(join(remote, 'other.txt'), 'added on main\n')
  execFileSync('git', ['add', '-A'], { cwd: remote })
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'main: other'],
    { cwd: remote },
  )
  const repo = (factory as unknown as { base: FactoryBase }).base.paths.repo(item.id)
  const head = await repo.head()
  await expect(factory.update(item.id)).rejects.toThrow('the task has not run yet')
  // the gate stands: no merge commit, and its answer still starts the first run
  expect(items.get(item.id)).toMatchObject({ state: 'WAITING_FOR_HUMAN', base_commit: head })
  expect(await repo.head()).toBe(head)
  await factory.enqueue(item.id, 'By date.')
  expect(items.get(item.id)?.state).toBe('QUEUED')

  seedState(items, item.id, ['QUEUED'], 'FAILED')
  await expect(factory.verifyAgain(item.id)).rejects.toThrow('the task has not run yet')
  expect(items.get(item.id)?.state).toBe('FAILED')
})

it('update is refused while the agent waits for an answer: it went to RUNNING and dropped the question', async () => {
  const { items, factory, item, ws, repo, push } = await taskWithPr()
  const { base_commit } = items.get(item.id) ?? {}
  items.event(item.id, 'agent', 'question', 'By date or title?')
  seedState(items, item.id, ['PR_OPEN'], 'WAITING_FOR_HUMAN')
  writeFileSync(join(ws, 'half.txt'), 'half done\n')
  const head = await repo.head()
  const kinds = items.events(item.id).map((e) => e.kind)
  push('other.txt', 'added on main\n')
  await expect(factory.update(item.id)).rejects.toThrow(
    "can't update a task that waits for a person: queue its run first",
  )
  // nothing merged, nothing committed, nothing said; the question still waits
  expect(items.get(item.id)).toMatchObject({ state: 'WAITING_FOR_HUMAN', base_commit })
  expect(await repo.head()).toBe(head)
  expect((await repo.git(['status', '--porcelain'])).trim()).toBe('?? half.txt')
  expect(items.events(item.id).map((e) => e.kind)).toEqual(kinds)
  await factory.enqueue(item.id, 'By date.')
  expect(items.get(item.id)?.state).toBe('QUEUED')
  expect(items.pendingMessages(item.id)).toEqual(['By date.'])
})

it('an update whose task began to wait while the base branch was fetched is refused for that, current base or not', async () => {
  for (const moved of [true, false]) {
    const { root, items, factory, item, repo, push } = await taskWithPr()
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    if (moved) push('other.txt', 'added on main\n')
    const head = await repo.head()
    const { deps } = (factory as unknown as { base: FactoryBase }).base
    const fetch = deps.workspaces.fetch.bind(deps.workspaces)
    deps.workspaces.fetch = async (name) => {
      await fetch(name)
      seedState(items, item.id, ['PR_OPEN'], 'WAITING_FOR_HUMAN')
    }
    await expect(factory.update(item.id)).rejects.toThrow(
      "can't update a task that waits for a person: queue its run first",
    )
    expect(items.get(item.id)?.state).toBe('WAITING_FOR_HUMAN')
    expect(await repo.head()).toBe(head)
  }
})

it('a refused verification goes back to the state it left, not to the RUNNING read before the await', async () => {
  const { items, factory, item } = await taskWithPr()
  const { paths } = (factory as unknown as { base: FactoryBase }).base
  const repoOf = paths.repo.bind(paths)
  seedState(items, item.id, ['PR_OPEN'], 'RUNNING')
  paths.repo = (id) => {
    const repo = repoOf(id)
    const head = repo.head.bind(repo)
    // the task was read as RUNNING; its run ends before the verification takes it
    repo.head = async () => {
      seedState(items, id, ['RUNNING'], 'PR_OPEN')
      return head()
    }
    return repo
  }
  await expect(factory.verifyAgain(item.id, { acceptRemoved: true })).rejects.toThrow(
    'the last verification found no removed tests',
  )
  // it was RUNNING, with nothing running
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
})

it('the pull request is told apart what a person accepted: removed tests and changed check files', async () => {
  const { root, items, factory, item, repo, comments } = await taskWithPr()
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const last = { removed: ['b.test.ts > gone', 'b.test.ts > too'], sensitive: ['vitest.config.ts'] }
  const accept = async (what: { acceptRemoved?: boolean; acceptChecks?: boolean }) => {
    writeFileSync(join(repo.holder, 'verification.json'), JSON.stringify(last))
    await (await factory.verifyAgain(item.id, what)).done
    seedState(items, item.id, ['REVIEW'], 'PR_OPEN')
    return comments.at(-1)?.split('\n')[0]
  }
  expect(await accept({ acceptChecks: true })).toBe(
    '**Verified again, 1 changed check file(s) accepted by a human.** Nothing pushed.',
  )
  expect(await accept({ acceptRemoved: true, acceptChecks: true })).toBe(
    '**Verified again, 2 removed test(s) and 1 changed check file(s) accepted by a human.** Nothing pushed.',
  )
  expect(await accept({ acceptRemoved: true })).toBe(
    '**Verified again, 2 removed test(s) accepted by a human.** Nothing pushed.',
  )
})

it('an update that conflicts after the task left RUNNING queues nothing and says so; it said `enqueued`', async () => {
  const { items, factory, item, repo, push } = await taskWithPr()
  const { base } = factory as unknown as { base: FactoryBase }
  const author = base.author.bind(base)
  base.author = async () => {
    // a restarted server takes the update of the command line for an interrupted run
    items.recoverInterrupted()
    return author()
  }
  push('a.txt', 'main version\n')
  expect((await factory.update(item.id)).result).toBe('conflict')
  expect(items.get(item.id)?.state).toBe('FAILED')
  const events = items.events(item.id)
  expect(events.map((e) => e.kind)).not.toContain('enqueued')
  expect(events.some((e) => /queued/.test(e.text ?? ''))).toBe(false)
  // the merge is in the workspace: the timeline has it, and the next run is told
  expect(events.find((e) => e.cause === 'base_merged')).toMatchObject({
    text: expect.stringMatching(/: 1 file\(s\) conflict; the agent resolves them in its next run$/),
    detail: { conflict: true },
  })
  expect(await repo.merging()).toBe(true)
  expect(items.pendingMessages(item.id)).toEqual([
    expect.stringContaining('these files have conflicts'),
  ])
})

it('an update whose verification fails: queued with its entry, and without either once the task left RUNNING', async () => {
  for (const lost of [false, true]) {
    const { items, factory, item, push, comments } = await taskWithPr()
    // merges cleanly, and never passes: a file with conflict markers in it
    push('other.txt', '<<<<<<< a\n=======\n>>>>>>> b\n')
    const { delivery } = factory as unknown as { delivery: Delivery }
    const deliver = delivery.deliver.bind(delivery)
    delivery.deliver = async (...args) => {
      const d = await deliver(...args)
      if (lost) items.recoverInterrupted()
      return d
    }
    const { result, done } = await factory.update(item.id)
    expect(result).toBe('merged')
    await done
    expect(items.get(item.id)?.state).toBe(lost ? 'FAILED' : 'QUEUED')
    // lost, it said `enqueued` and `The agent is queued` all the same
    const enqueued = items.events(item.id).filter((e) => e.kind === 'enqueued')
    expect(enqueued).toHaveLength(lost ? 0 : 1)
    expect(comments).toHaveLength(1)
    expect(comments[0]).toContain(
      lost
        ? 'Comment `/tiller` to have the agent make the change work on the new default branch.'
        : 'The agent is queued to make the change work on the new default branch.',
    )
    if (lost) expect(comments[0]).not.toContain('queued')
    // the message for the next run stays
    expect(items.pendingMessages(item.id)).toEqual([
      expect.stringContaining('verification of the merged result fails'),
    ])
  }
})

it('update: the task is in flight while the base branch is merged, and no longer once it is queued or failed', async () => {
  const { factory, item, push } = await taskWithPr()
  const base = (factory as unknown as { base: FactoryBase }).base
  const author = base.author.bind(base)
  const during: boolean[] = []
  base.author = async () => {
    during.push(base.active.has(item.id))
    return author()
  }
  push('a.txt', 'main version\n')
  expect((await factory.update(item.id)).result).toBe('conflict')
  expect(during).toEqual([true])
  expect(base.active.has(item.id)).toBe(false)

  const failing = await taskWithPr()
  const failingBase = (failing.factory as unknown as { base: FactoryBase }).base
  failingBase.author = async () => {
    throw new Error('no author')
  }
  failing.push('other.txt', 'added on main\n')
  await expect(failing.factory.update(failing.item.id)).rejects.toThrow('no author')
  expect(failing.items.get(failing.item.id)?.state).toBe('FAILED')
  expect(failingBase.active.has(failing.item.id)).toBe(false)
})

it("a task's commits are by the forge's identity, from whichever handle on its repository", async () => {
  const { factory, item, ws, push } = await taskWithPr()
  const { base } = factory as unknown as { base: FactoryBase }
  const bot = { name: 'bot[bot]', email: '7+bot[bot]@users.noreply.github.com' }
  const { forge } = base.deps
  if (forge) forge.identity = async () => bot
  const by = `${bot.name} <${bot.email}>`
  const log = (n: number) =>
    base.paths.repo(item.id).git(['log', '--first-parent', `-${n}`, '--format=%an <%ae> %s'])

  // the work left uncommitted, and the merge
  writeFileSync(join(ws, 'left.txt'), 'uncommitted\n')
  push('other.txt', 'added on main\n')
  await (await factory.update(item.id)).done
  const [merge, kept] = (await log(2)).split('\n')
  expect(merge?.startsWith(`${by} Merge the default branch`)).toBe(true)
  expect(kept?.startsWith(`${by} Keep the work in progress`)).toBe(true)

  writeFileSync(join(ws, 'one.txt'), '1\n')
  await base.paths.repo(item.id).commitPaths(['one.txt'], 'some paths')
  expect((await log(1)).trim()).toBe(`${by} some paths`)
})

it('update: a conflict is handed to the agent with the files named; the base moves', async () => {
  const { items, factory, item, ws, repo, push } = await taskWithPr()
  const main = push('a.txt', 'main version\n')
  // no worker here: the queued run stays queued
  const { result } = await factory.update(item.id)
  expect(result).toBe('conflict')
  expect(items.get(item.id)).toMatchObject({ state: 'QUEUED', base_commit: main })
  expect(await repo.merging()).toBe(true)
  expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toContain('<<<<<<< ')
  const [message] = items.pendingMessages(item.id)
  expect(message).toContain(`merged it (${main.slice(0, 8)}) into your branch`)
  expect(message).toContain('- a.txt')
  expect(message).toContain('do not use git')
  // the entry that queued the run says why as data, for `tiller analyze`
  expect(items.events(item.id).findLast((e) => e.kind === 'enqueued')).toMatchObject({
    actor: 'human',
    cause: 'base_update',
  })
  // a second update while it is queued is refused
  await expect(factory.update(item.id)).resolves.toMatchObject({ result: 'current' })
})

it('update: an update left open by a failed run is refused, not committed with its markers', async () => {
  const { items, factory, item, ws, repo, push } = await taskWithPr()
  push('a.txt', 'main version\n')
  expect((await factory.update(item.id)).result).toBe('conflict')
  const merged = await repo.head()
  // its runs were cut off until the retries ran out: FAILED with the merge still open
  seedState(items, item.id, ['QUEUED'], 'FAILED')
  push('other.txt', 'later on main\n')
  for (let i = 0; i < 2; i++) {
    await expect(factory.update(item.id)).rejects.toThrow(
      'an update is still open: enqueue the task to finish it',
    )
    push(`more-${i}.txt`, 'x\n')
  }
  expect(items.get(item.id)?.state).toBe('FAILED')
  expect(await repo.merging()).toBe(true)
  expect(await repo.head()).toBe(merged)
  expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toContain('<<<<<<< ')
})

it('a merge left open without its message: the update is refused, the next run is told and concludes it', async () => {
  const fx = await taskWithPr('Resolved the conflict.\n\nTILLER-COMMIT: Resolve it\nTILLER: DONE')
  const { root, items, factory, item, ws, repo, push, prompts } = fx
  const profile = join(root, 'datasets', 'p', 'profile.yaml')
  writeFileSync(profile, readFileSync(profile, 'utf8').replace('lockfile: l,', 'lockfile: a.txt,'))
  for (const name of ['implement.md', 'continue.md']) {
    const prompt = new URL(`../../../../defaults/prompts/factory/${name}`, import.meta.url)
    writeFileSync(join(root, 'prompts', 'factory', name), readFileSync(prompt, 'utf8'))
  }
  // an update that died between its merge and queuing the task: the merge is open, no message
  const main = push('a.txt', 'main version\n')
  await repo.fetch(join(root, 'remote'), main)
  expect(await repo.merge(main, 'Merge the default branch')).toEqual({ conflicts: ['a.txt'] })
  const merged = await repo.head()
  seedState(items, item.id, ['PR_OPEN'], 'FAILED')
  expect(items.pendingMessages(item.id)).toEqual([])
  await expect(factory.update(item.id)).rejects.toThrow('an update is still open')
  expect(await repo.head()).toBe(merged)

  const deps = (factory as unknown as { deps: { sandbox: Sandbox; preflight?: unknown } }).deps
  deps.preflight = undefined
  const inner = deps.sandbox
  deps.sandbox = {
    ...inner,
    exec: async (req) => {
      const promptFile = req.mounts?.find((m) => m.container === '/tiller/prompt.md')?.host
      if (promptFile) {
        prompts.push(readFileSync(promptFile, 'utf8'))
        writeFileSync(join(ws, 'a.txt'), 'resolved\n')
      }
      return inner.exec(req)
    },
  }
  await factory.enqueue(item.id)
  await factory.execute(item.id)
  // the agent was told the merge is open, and which files git still records as conflicting
  expect(prompts.at(-1)).toContain('A merge of the base branch into your branch is still open')
  expect(prompts.at(-1)).toContain('- a.txt')
  // its commit concludes that merge, without markers
  expect(await repo.merging()).toBe(false)
  const head = await repo.head()
  const parents = (await repo.git(['rev-list', '--parents', '-n', '1', head])).trim().split(' ')
  expect(parents).toEqual([head, merged, main])
  expect(await repo.markers(head)).toEqual([])
  expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toBe('resolved\n')
})

const CLI = { how: 'cli' } as const

it('unpark: on a current base nothing is updated', async () => {
  const { items, factory, item } = await taskWithPr()
  await factory.park(item.id, CLI)
  const out = await factory.unpark(item.id, { how: 'dashboard', person: 'jan' })
  expect(out).toMatchObject({
    update: 'current',
    text: `${item.id} is unparked: nothing to update, it is on the current base branch`,
  })
  expect(items.parked(item.id)).toBeUndefined()
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  expect(items.events(item.id).at(-1)).toMatchObject({
    actor: 'human',
    person: 'jan',
    cause: 'unparked',
    detail: { how: 'dashboard', person: 'jan', update: 'current' },
    text: 'unparked: nothing to update, it is on the current base branch',
  })
})

it('unpark: a base that moved is merged in and verified, and the task is parked until then', async () => {
  const { items, factory, item, ws, push } = await taskWithPr()
  await factory.park(item.id, CLI)
  const main = push('other.txt', 'added on main\n')
  const { base } = factory as unknown as { base: FactoryBase }
  const author = base.author.bind(base)
  const during: boolean[] = []
  base.author = async () => {
    during.push(items.parked(item.id) !== undefined)
    return author()
  }
  const first = factory.unpark(item.id, CLI)
  // a second click while the update is made
  await expect(factory.unpark(item.id, CLI)).rejects.toThrow(`${item.id} is being unparked already`)
  const { update, done } = await first
  expect(update).toBe('merged')
  expect(during[0]).toBe(true)
  expect(items.parked(item.id)).toBeUndefined()
  expect(items.get(item.id)).toMatchObject({ state: 'RUNNING', base_commit: main })
  await done
  expect(readFileSync(join(ws, 'other.txt'), 'utf8')).toBe('added on main\n')
  // verified as after any update (this fixture writes no report: nothing is pushed)
  expect(items.lastVerified(item.id)).toBeDefined()
  expect(items.get(item.id)?.state).toBe('REVIEW')
})

it('unpark: a conflict goes to the agent', async () => {
  const { items, factory, item, push } = await taskWithPr()
  await factory.park(item.id, CLI)
  push('a.txt', 'main version\n')
  expect((await factory.unpark(item.id, CLI)).update).toBe('conflict')
  expect(items.parked(item.id)).toBeUndefined()
  expect(items.get(item.id)?.state).toBe('QUEUED')
  expect(items.pendingMessages(item.id)[0]).toContain('these files have conflicts')
})

it('unpark: when the update fails the task stays parked, with the error', async () => {
  const { items, factory, item, push } = await taskWithPr()
  await factory.park(item.id, CLI)
  push('other.txt', 'added on main\n')
  const { workspaces } = (factory as unknown as { base: FactoryBase }).base.deps
  const fetch = workspaces.fetch.bind(workspaces)
  workspaces.fetch = async () => {
    throw new Error('could not resolve host: github.com')
  }
  const events = items.events(item.id).length
  await expect(factory.unpark(item.id, CLI)).rejects.toThrow(
    `${item.id} stays parked, its update failed: could not resolve host: github.com`,
  )
  expect(items.parked(item.id)).toBeDefined()
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  expect(items.events(item.id)).toHaveLength(events)
  // tried again once GitHub answers
  workspaces.fetch = fetch
  const { update, done } = await factory.unpark(item.id, CLI)
  expect(update).toBe('merged')
  await done
})

it('unpark: a task that takes no update now is unparked, and told when and how to update', async () => {
  for (const [state, when] of [
    ['WAITING_FOR_HUMAN', /It waits for a person: queue its run first \(with the answer/],
    ['QUEUED', /Once its run is over, update it/],
    ['RUNNING', /Once its run is over, update it/],
  ] as const) {
    const { items, factory, item, repo, push } = await taskWithPr()
    await factory.park(item.id, CLI)
    seedState(items, item.id, ['PR_OPEN'], state)
    push('other.txt', 'added on main\n')
    const head = await repo.head()
    const { update, text } = await factory.unpark(item.id, CLI)
    expect(update).toBe('needed')
    expect(text).toContain('it needs an update: its base branch moved on')
    expect(text).toMatch(when)
    expect(text).toContain(`\`tiller task update ${item.id}\``)
    expect(text).toContain('`/tiller update` on the pull request')
    expect(items.parked(item.id)).toBeUndefined()
    // nothing merged, and it stands where it stood
    expect(items.get(item.id)?.state).toBe(state)
    expect(await repo.head()).toBe(head)
  }
  // the base did not move: no update is asked for
  const still = await taskWithPr()
  await still.factory.park(still.item.id, CLI)
  seedState(still.items, still.item.id, ['PR_OPEN'], 'WAITING_FOR_HUMAN')
  expect((await still.factory.unpark(still.item.id, CLI)).update).toBe('current')
})

it('unpark: with an earlier update still open the task is unparked, and told to finish that first', async () => {
  const { items, factory, item, repo, push } = await taskWithPr()
  push('a.txt', 'main version\n')
  expect((await factory.update(item.id)).result).toBe('conflict')
  seedState(items, item.id, ['QUEUED'], 'FAILED')
  await factory.park(item.id, CLI)
  const { update, text } = await factory.unpark(item.id, CLI)
  expect(update).toBe('needed')
  expect(text).toContain('an earlier one is still open. Queue the task')
  expect(items.parked(item.id)).toBeUndefined()
  expect(await repo.merging()).toBe(true)
})

it('unpark: a task with a pull request and no workspace here is unparked as needing an update, also on the pull request', async () => {
  const { items, factory, item, repo, push, comments } = await taskWithPr()
  const { forge } = (factory as unknown as { base: FactoryBase }).base.deps
  await repo.dispose()
  push('other.txt', 'added on main\n')
  await factory.park(item.id, CLI)
  const { update, text } = await factory.unpark(item.id, CLI)
  expect(update).toBe('needed')
  expect(text).toContain('no update ran: the factory has no workspace of it on this host')
  expect(items.parked(item.id)).toBeUndefined()
  expect(items.events(item.id).at(-1)?.detail).toMatchObject({ update: 'needed' })

  await factory.park(item.id, CLI)
  if (forge) forge.comments = async () => [prComment(21, '/tiller unpark')]
  await factory.syncPrs()
  expect(items.parked(item.id)).toBeUndefined()
  expect(comments).toHaveLength(1)
  expect(comments[0]).toContain('**Unparked, not updated:**')
  expect(comments[0]).toContain('no update ran: the factory has no workspace of it on this host')
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
})

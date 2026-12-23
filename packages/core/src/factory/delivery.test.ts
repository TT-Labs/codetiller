import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { Sandbox } from '../sandbox/sandbox.js'
import { settled } from './auto-merge.js'
import { checkEventRows } from './event-rows.testing.js'
import type { OpenPullRequest } from './forge.js'
import type { WorkItems } from './items.js'
import type { WorkItem } from './model.js'
import { TaskRepo } from './repo.js'
import { lockfileTask, resolvesTo, T22_LOCK, T22_LODASH, t22Alert } from './test-support.testing.js'

checkEventRows()

it("known-unstable tests: the run is told of them, and the repository's `verify.unstable: report` lets one that failed once through", async () => {
  const tests = (mode: 'block' | 'report') =>
    lockfileTask({
      files: { '.factory/factory.yaml': `verify: { unstable: ${mode} }\n` },
      passes: true,
      before: (items) =>
        items.repos.recordBaseline('o/r', [
          {
            suite: 'main',
            reported: null,
            unstable: [{ id: 'a.test.ts > works', outcomes: ['pass', 'fail'] }],
          },
        ]),
      // from the agent's run on, the second run of the suite (the change's) fails the test
      agent: (_ws, fx) => {
        const { sandbox } = (fx as unknown as { factory: { deps: { sandbox: Sandbox } } }).factory
          .deps
        const exec = sandbox.exec.bind(sandbox)
        let n = 0
        sandbox.exec = async (req) => {
          const r = await exec(req)
          const out = req.mounts?.find((m) => m.container === '/tiller-out')?.host
          if (out && req.cmd.join(' ') === 'sh -c t' && ++n === 2) {
            const failed = [{ ancestorTitles: [], title: 'works', status: 'failed' }]
            writeFileSync(
              join(out, 'report.json'),
              JSON.stringify({
                testResults: [{ name: '/workspace/a.test.ts', assertionResults: failed }],
              }),
            )
            return { ...r, exitCode: 1 }
          }
          return r
        }
      },
    })
  const report = await tests('report')
  expect(report.prompts[0]).toContain('## Known unstable tests')
  expect(report.prompts[0]).toContain('- a.test.ts > works')
  const passed = report.items.lastVerified(report.item.id)
  expect(passed?.verdict).toMatchObject({
    status: 'pass',
    unstable: ['a.test.ts > works (unstable, failed 1 of 2)'],
  })
  expect(passed?.text).toContain('Known unstable, not counted')

  const block = await tests('block')
  const failed = block.items.lastVerified(block.item.id)
  expect(failed?.verdict).toMatchObject({ status: 'fail', failing: ['a.test.ts > works'] })
  expect(failed?.text).toContain('- a.test.ts > works (unstable, failed 1 of 2)')
})

it('the head is recorded as the factory push before git pushes it: a sync reading the new head meanwhile knows it', async () => {
  let seen: { items: WorkItems; item: WorkItem } | undefined
  const during: (boolean | undefined)[] = []
  const push = vi.spyOn(TaskRepo.prototype, 'push').mockImplementation(async function (
    this: TaskRepo,
  ) {
    // GitHub may show the head before git returns: the record is there already
    if (seen) during.push(seen.items.pulls.pushed(seen.item.id, await this.head()))
  })
  try {
    const fx = await lockfileTask({
      files: { 'pnpm-lock.yaml': T22_LOCK },
      alerts: [t22Alert('< 4.17.22')],
      registry: T22_LODASH,
      write: resolvesTo('4.18.1'),
      passes: true,
      prs: [],
      before: (items, item) => {
        seen = { items, item }
      },
    })
    expect(push).toHaveBeenCalledTimes(1)
    expect(during).toEqual([true])
    expect(fx.items.events(fx.item.id).some((e) => e.text?.startsWith('draft PR #'))).toBe(true)
  } finally {
    push.mockRestore()
  }
})

it('an invalid `verify` section of the repository makes the verification an error, also with no test known to be unstable', async () => {
  const fx = await lockfileTask({
    files: { '.factory/factory.yaml': 'verify: { unstable: sometimes }\n' },
    passes: true,
  })
  expect(fx.items.repos.unstable('o/r')).toEqual([])
  const v = fx.items.lastVerified(fx.item.id)
  expect(v?.verdict).toMatchObject({ status: 'error' })
  expect(v?.text).toMatch(/^verification error: \.factory\/factory\.yaml verify: /)
})

it('a known-unstable test that passed at base and with the change counts a clean run, once per task; at `verify.unstable_clear_after` it is taken off the list', async () => {
  const listed = (clearAfter?: number) =>
    lockfileTask({
      ...(clearAfter
        ? {
            files: { '.factory/factory.yaml': `verify: { unstable_clear_after: ${clearAfter} }\n` },
          }
        : {}),
      passes: true,
      before: (items) =>
        items.repos.recordBaseline('o/r', [
          {
            suite: 'main',
            reported: null,
            unstable: [
              { id: 'a.test.ts > works', outcomes: ['pass', 'fail'] },
              // not run by the suite: no clean run for it
              { id: 'b.test.ts > other', outcomes: ['fail', 'pass'] },
            ],
          },
        ]),
    })
  // the default (10): one clean run counted, still listed
  const counted = await listed()
  expect(counted.items.lastVerified(counted.item.id)?.verdict).toMatchObject({ status: 'pass' })
  expect(counted.items.repos.unstable('o/r').map((t) => [t.test_id, t.clean_runs])).toEqual([
    ['a.test.ts > works', 1],
    ['b.test.ts > other', 0],
  ])
  // the same task verified again (same base commit): no second clean run
  await (await counted.factory.verifyAgain(counted.item.id)).done
  expect(counted.items.lastVerified(counted.item.id)?.verdict).toMatchObject({ status: 'pass' })
  expect(counted.items.repos.unstable('o/r').map((t) => t.clean_runs)).toEqual([1, 0])
  // the repository clears after one clean run
  const cleared = await listed(1)
  expect(cleared.items.repos.unstable('o/r').map((t) => t.test_id)).toEqual(['b.test.ts > other'])
})

/**
 * A task whose pull request cannot be opened: GitHub answers 422, as when one is open for the
 * branch. `open`: that one, given the head the factory pushed and the body it wanted.
 */
async function openedBefore(
  open: (head: string, body: string) => OpenPullRequest | undefined,
  comment: (body: string) => void = () => {},
  account: () => Promise<string | undefined> = async () => 'tiller[bot]',
  before: (items: WorkItems) => void = () => {},
) {
  let items: WorkItems | undefined
  let body = ''
  const fx = await lockfileTask({
    passes: true,
    prs: [],
    before: (i) => {
      items = i
      before(i)
    },
    forge: {
      openDraft: async (pr) => {
        body = pr.body
        throw new Error('GitHub POST /repos/o/r/pulls: 422 A pull request already exists')
      },
      findOpen: async () => {
        const pushed = items?.store.sql.all<{ head: string }>('SELECT head FROM work_pushes')
        return open(pushed?.at(-1)?.head ?? '', body)
      },
      comment: async (_repo, _n, text) => comment(text),
      account,
    },
  })
  onTestFinished(() => rmSync(fx.root, { recursive: true, force: true }))
  return fx
}

const URL_9 = 'https://github.com/o/r/pull/9'

it('a pull request the factory opened and did not record is adopted; the task ended without one for good', async () => {
  const comments: string[] = []
  // GitHub gives the text back with its own line ends
  const fx = await openedBefore(
    (head, body) => ({
      number: 9,
      url: URL_9,
      head,
      author: 'tiller[bot]',
      body: body.replaceAll('\n', '\r\n'),
    }),
    (c) => comments.push(c),
  )
  const { items, item } = fx
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  expect(items.pulls.pr(item.id)).toEqual({ number: 9, url: URL_9 })
  expect(items.pulls.target(item.id)).toBeNull()
  const texts = items.events(item.id).map((e) => e.text ?? '')
  expect(texts).toContain(
    `adopted PR #9: ${URL_9} (already open for the branch, opened by the factory; its title, description and draft state stay as they are)`,
  )
  expect(texts.some((t) => t.startsWith('push / PR failed'))).toBe(false)
  // its text is there already, and auto-merge stays possible
  expect(comments).toEqual([])
  expect(settled(items.events(item.id), 9, 'any')).toBeUndefined()
})

it("a person's pull request for the branch is adopted as it is: the factory's text is a comment, auto-merge stays off", async () => {
  const comments: string[] = []
  const { items, item } = await openedBefore(
    (head) => ({ number: 9, url: URL_9, head, author: 'alice', body: 'My own words' }),
    (c) => comments.push(c),
  )
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  expect(items.events(item.id).map((e) => e.text)).toContain(
    `adopted PR #9: ${URL_9} (already open for the branch, opened by alice; its title, description and draft state stay as they are)`,
  )
  expect(comments).toHaveLength(1)
  expect(comments[0]).toContain('Bumped lodash in package.json.')
  expect(comments[0]).toContain('## Verification')
  expect(comments[0]).not.toContain('Opened by codetiller')
  expect(settled(items.events(item.id), 9, 'any')).toBe('pull request')
})

it("the factory's line in a description does not make a pull request the factory's: its account must have opened it", async () => {
  const alice = await openedBefore((head, body) => ({
    number: 9,
    url: URL_9,
    head,
    body,
    author: 'alice',
  }))
  expect(alice.items.events(alice.item.id).some((e) => e.text?.includes('opened by alice'))).toBe(
    true,
  )
  expect(settled(alice.items.events(alice.item.id), 9, 'any')).toBe('pull request')
})

it("an adopted pull request is a person's when the factory's account cannot be read", async () => {
  const fx = await openedBefore(
    (head, body) => ({ number: 9, url: URL_9, head, body, author: 'tiller[bot]' }),
    undefined,
    async () => {
      throw new Error('502')
    },
  )
  expect(fx.items.pulls.pr(fx.item.id)?.number).toBe(9)
  expect(settled(fx.items.events(fx.item.id), 9, 'any')).toBe('pull request')
})

it("a person's pull request is never on record without the entries that say so, wherever adopting stops", async () => {
  // what a crash at that moment would leave behind
  const left = () => {
    const pr = store?.sql.one('SELECT number FROM work_prs')
    const causes = store?.sql
      .all<{ cause: string }>('SELECT cause FROM work_events WHERE cause IS NOT NULL')
      .map((e) => e.cause)
    return { pr, entries: ['pr_adopted', 'auto_merge_human'].filter((c) => causes?.includes(c)) }
  }
  let store: WorkItems['store'] | undefined
  const seen: ReturnType<typeof left>[] = []
  await openedBefore(
    (head) => ({ number: 9, url: URL_9, head, author: 'alice', body: 'My own words' }),
    () => {
      seen.push(left())
      throw new Error('502')
    },
    async () => {
      seen.push(left())
      return 'tiller[bot]'
    },
    (items) => {
      store = items.store
    },
  )
  expect(seen).toEqual([
    { pr: undefined, entries: [] },
    { pr: { number: 9 }, entries: ['pr_adopted', 'auto_merge_human'] },
  ])
})

it('a pull request at a commit the factory did not push is not adopted', async () => {
  const foreign = await openedBefore(() => ({
    number: 9,
    url: URL_9,
    head: 'f'.repeat(40),
    body: '',
  }))
  expect(foreign.items.pulls.pr(foreign.item.id)).toBeUndefined()
  expect(foreign.items.get(foreign.item.id)?.state).toBe('REVIEW')
  expect(foreign.items.events(foreign.item.id).map((e) => e.text)).toContain(
    'push / PR failed: PR #9 is open for the branch at fffffff, a commit the factory did not push: not adopted (GitHub POST /repos/o/r/pulls: 422 A pull request already exists)',
  )
})

it('a pull request that cannot be opened with none open for the branch leaves the failure', async () => {
  const none = await openedBefore(() => undefined)
  expect(none.items.pulls.pr(none.item.id)).toBeUndefined()
  expect(none.items.events(none.item.id).map((e) => e.text)).toContain(
    'push / PR failed: GitHub POST /repos/o/r/pulls: 422 A pull request already exists',
  )
})

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { Sandbox } from '../sandbox/sandbox.js'
import { checkEventRows } from './event-rows.testing.js'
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

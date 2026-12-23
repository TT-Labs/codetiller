import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { enablingEvent } from './auto-merge.js'
import type { FactoryDeps } from './deps.js'
import { checkEventRows, oldRow, reword } from './event-rows.testing.js'
import { AutoMergeRefused, AutoMergeUnreached, type PrComment, type PrReview } from './forge.js'
import type { WorkItems } from './items.js'
import type { EventCause } from './model.js'
import { REVIEW_DEFAULTS, type ReviewReport } from './review.js'
import { repoSettings } from './security.js'
import { seedState } from './state.testing.js'
import {
  alertOf,
  eligibleTask,
  FAILED_CI,
  lastDecision,
  lockfileTask,
  PROOF_FILE,
  proofFinding,
  resolvesTo,
  T22_LOCK,
  T22_LODASH,
  t22Alert,
  taskWithPr,
  withCi,
} from './test-support.testing.js'
import { VerdictSchema } from './verdict.js'

checkEventRows()

it('security.merge: auto records the merge decision once CI settles on the head; manual records none', async () => {
  const { items, factory, item, repo } = await taskWithPr()
  ;(items as unknown as { db: { run(sql: string, ...a: unknown[]): void } }).db.run(
    `UPDATE work_items SET source = 'dependabot' WHERE id = ?`,
    item.id,
  )
  const deps = (factory as unknown as { deps: FactoryDeps }).deps
  const decisions = () => items.events(item.id).filter((e) => e.text?.startsWith('merge decision:'))
  const live = withCi(factory, await repo.head())
  // the default, merge: manual: nothing is decided, whatever CI says
  deps.repos = repoSettings({ 'o/r': { security: { sources: ['dependabot'] } } })
  live.ci = { state: 'passed', failing: [], total: 2 }
  await factory.syncPrs()
  expect(decisions()).toEqual([])

  deps.repos = repoSettings({
    'o/r': { security: { sources: ['dependabot'], merge: 'auto', merge_only: ['patch'] } },
  })
  // CI still running: not yet, nothing on the timeline
  live.ci = { state: 'pending', failing: [], total: 2 }
  await factory.syncPrs()
  expect(decisions()).toEqual([])
  live.ci = { state: 'passed', failing: [], total: 2 }
  await factory.syncPrs()
  await factory.syncPrs()
  // once per settled CI state of the head, and it says which rules failed
  expect(decisions()).toHaveLength(1)
  const text = decisions()[0]?.text ?? ''
  expect(text.split('\n')).toEqual([
    'merge decision: a human merges, the pull request stays a draft',
    '- verification: the change has no verification verdict',
    '- review: the second reader has not read the head',
    '- diff: the alerts of the task are not of exactly one package',
  ])
  expect(decisions()[0]).toMatchObject({ actor: 'factory', kind: 'pr' })

  // a verdict and a reading of this head, one alert: the change's own file is what is left
  const head = await repo.head()
  items.alerts.add(item.id, 'o/r', 'dependabot', [alertOf(1, 'lodash')])
  items.verified(
    item.id,
    'verification passed',
    VerdictSchema.parse({
      status: 'pass',
      proof: 'proven',
      steps: [{ package: 'lodash', from: '1.0.0', to: '2.0.0', step: 'major' }],
      lockfiles: ['package-lock.json'],
      head,
    }),
  )
  items.pulls.addReview({
    run_id: 'review-1',
    item_id: item.id,
    head,
    verdict: 'ok',
    report: null,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  live.ci = FAILED_CI
  await factory.syncPrs()
  expect(decisions().at(-1)?.text?.split('\n')).toEqual([
    'merge decision: a human merges, the pull request stays a draft',
    '- ci: CI fails on the head: web, ci/legacy',
    '- diff: the change does more than bump lodash: a.txt: a file the alerts do not name',
    '- semver: lodash 1.0.0 → 2.0.0 (major): merge_only allows patch',
  ])
})

it('security.merge: auto: an eligible pull request is marked ready and gets auto-merge, never merged', async () => {
  const { factory, head, calls, timeline, pr } = await eligibleTask()
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', `enable #7 ${head}`])
  expect(pr).toMatchObject({ draft: false, autoMerge: true })
  const at = head.slice(0, 7)
  // first that it asks (a crash after it leaves the auto-merge known as the factory's), then
  // the setting that allowed it
  expect(timeline().map((t) => t?.split('\n'))).toEqual([
    [`enabling auto-merge on PR #7 at ${at}: asking GitHub`],
    [
      `auto-merge enabled on PR #7 at ${at} (squash): tiller.yaml factory.repos.o/r.security.merge is auto, merge_only allows patch`,
      '- merge decision: may merge without a human (lodash 4.17.20 → 4.17.21 (patch))',
      '- marked ready for review',
      '- GitHub merges it once the branch protection of main is satisfied; required checks: ci',
    ],
  ])
  // on: not asked again
  await factory.syncPrs()
  expect(calls).toHaveLength(2)
  expect(timeline()).toHaveLength(2)
})

/** a deep reading of `at` as stored */
const deepRow = (
  items: WorkItems,
  id: string,
  run_id: string,
  at: string,
  verdict: 'ok' | 'notes' | 'concerns' | 'error',
) =>
  items.pulls.addReview({
    run_id,
    item_id: id,
    head: at,
    reader: 'deep',
    verdict,
    report: null,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })

it('security.merge: auto: a head that touches a path of review.deep needs a deep reading of that head, without concerns or error', async () => {
  const { items, item, factory, head, calls, deps } = await eligibleTask()
  // the branch changes a.txt; the guarded paths are worked out again from the change
  deps.review = { ...REVIEW_DEFAULTS, enabled: true, deep: ['a.txt'] }
  // no deep reading at all: a human decides
  await factory.syncPrs()
  expect(calls).toEqual([])
  expect(lastDecision(items, item.id)).toEqual([
    'merge decision: a human merges, the pull request stays a draft',
    '- review: the deep reader has not read the head',
  ])
  // the second reader's latest reading is still the one that counts as its own
  expect(items.pulls.review(item.id)?.run_id).toBe('review-1')
  // the timeline keeps the decision of a settled CI state; auto-merge computes it again each sync
  for (const [run, at, verdict] of [
    ['deep-1', 'f'.repeat(40), 'ok'],
    ['deep-2', head, 'concerns'],
    ['deep-3', head, 'error'],
  ] as const) {
    deepRow(items, item.id, run, at, verdict)
    await factory.syncPrs()
    expect(calls).toEqual([])
  }
  deepRow(items, item.id, 'deep-4', head, 'notes')
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', `enable #7 ${head}`])
})

it('security.merge: auto: a head that touches a path of review.deep with the reader off is left to a human, saying why', async () => {
  const { items, item, factory, head, calls, deps } = await eligibleTask()
  deps.review = { ...REVIEW_DEFAULTS, enabled: false, deep: ['a.txt'] }
  // even a deep reading of the head from when the reader was on does not open it: off fails closed
  deepRow(items, item.id, 'deep-1', head, 'ok')
  await factory.syncPrs()
  expect(calls).toEqual([])
  expect(lastDecision(items, item.id)).toEqual([
    'merge decision: a human merges, the pull request stays a draft',
    '- review: the head touches a path of review.deep, but the second reader is off (review.enabled: false), so the deep reader never reads it',
  ])
  // a head that touches no path of review.deep needs no deep reader, on or off
  deps.review = { ...REVIEW_DEFAULTS, enabled: false, deep: ['src/sandbox/**'] }
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', `enable #7 ${head}`])
})

it('security.merge: auto: a deep reading of an earlier head counts for nothing once the head no longer touches review.deep', async () => {
  const { items, item, factory, head, calls, deps } = await eligibleTask()
  deps.review = { ...REVIEW_DEFAULTS, enabled: true, deep: ['src/sandbox/**'] }
  deepRow(items, item.id, 'deep-1', 'f'.repeat(40), 'concerns')
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', `enable #7 ${head}`])
})

it('security.merge: auto: a deep proof of an earlier head, never sent, holds the merge at a later head whose deep reading misses it', async () => {
  const { items, item, factory, head, calls, deps } = await eligibleTask()
  deps.review = { ...REVIEW_DEFAULTS, enabled: true, deep: ['a.txt'] }
  // H1: the deep reader proved a bug; the pull request was open, so nothing was sent
  const h1 = 'e'.repeat(40)
  items.pulls.addReview({
    run_id: 'deep-h1',
    item_id: item.id,
    head: h1,
    reader: 'deep',
    verdict: 'concerns',
    report: {
      summary: 'One proven.',
      findings: [{ ...proofFinding('symlinked parent accepted'), test: PROOF_FILE, id: 5 }],
    } as unknown as ReviewReport,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  items.pulls.addProof(
    'deep-h1',
    item.id,
    {
      finding_id: 5,
      test: PROOF_FILE,
      test_name: 'proof > through',
      assertion: 'accepted a symlinked parent',
      state: 'proven',
      outcome: 'failed',
      detail: 'AssertionError: accepted a symlinked parent',
    },
    { content: 'through fail AssertionError: accepted a symlinked parent\n' },
  )
  // H2 (the head): a CI fix; the new deep reading misses the bug and is ok
  deepRow(items, item.id, 'deep-h2', head, 'ok')
  await factory.syncPrs()
  // the H1 proof's test never passed on H2: the merge is held
  expect(calls).toEqual([])
  expect(lastDecision(items, item.id)).toEqual([
    'merge decision: a human merges, the pull request stays a draft',
    '- review: a finding proven by a test is open at the head (the test does not pass there): symlinked parent accepted',
  ])
  // its test passed on H2: closed there, the merge goes on
  items.pulls.setProofAfterFix('deep-h1', 5, 'passed', { head, detail: 'the test passed' })
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', `enable #7 ${head}`])
})

it('security.merge: auto: with prove_every_head off, an unsent proof of an earlier head does not hold the merge', async () => {
  const { items, item, factory, head, calls, deps } = await eligibleTask()
  deps.review = { ...REVIEW_DEFAULTS, enabled: true, deep: ['a.txt'], prove_every_head: false }
  items.pulls.addReview({
    run_id: 'deep-h1',
    item_id: item.id,
    head: 'e'.repeat(40),
    reader: 'deep',
    verdict: 'concerns',
    report: {
      summary: 'One proven.',
      findings: [{ ...proofFinding('symlinked parent accepted'), test: PROOF_FILE, id: 5 }],
    } as unknown as ReviewReport,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  items.pulls.addProof(
    'deep-h1',
    item.id,
    {
      finding_id: 5,
      test: PROOF_FILE,
      test_name: 'proof > through',
      assertion: 'accepted a symlinked parent',
      state: 'proven',
      outcome: 'failed',
      detail: 'AssertionError: accepted a symlinked parent',
    },
    { content: 'through fail AssertionError: accepted a symlinked parent\n' },
  )
  deepRow(items, item.id, 'deep-h2', head, 'ok')
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', `enable #7 ${head}`])
})

it('security.merge: auto: when the changed paths cannot be listed after the second reading, a human decides', async () => {
  const { items, item, factory, calls, deps } = await eligibleTask()
  deps.review = { ...REVIEW_DEFAULTS, enabled: true, deep: ['a.txt'] }
  const readers = (factory as unknown as { readers: { changedPaths(): Promise<string[]> } }).readers
  readers.changedPaths = async () => {
    throw new Error('git: object not found')
  }
  // the second reader read the head without concerns (eligibleTask), a deep row of the head too
  deepRow(items, item.id, 'deep-1', 'f'.repeat(40), 'ok')
  await factory.syncPrs()
  expect(calls).toEqual([])
  expect(lastDecision(items, item.id)).toEqual([
    'merge decision: a human merges, the pull request stays a draft',
    '- review: whether the change touches a path of review.deep could not be told',
  ])
})

it('security.merge: auto: a pull request GitHub could merge at once is marked ready and left to a human, with one comment', async () => {
  const { factory, head, calls, timeline, pr, comments } = await eligibleTask()
  pr.state = 'CLEAN'
  await factory.syncPrs()
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', `enable #7 ${head}`])
  expect(pr).toMatchObject({ draft: false, autoMerge: false })
  expect(timeline().at(-1)).toBe(
    `merge decision: merge; GitHub has nothing to wait for, left to a human (PR #7 at ${head.slice(0, 7)}, merge state CLEAN)`,
  )
  // once for the head, and it says every rule passed and that a human may merge
  expect(comments).toHaveLength(1)
  expect(comments[0]).toContain(
    `Every rule of the factory's merge decision passed for ${head.slice(0, 8)} (tiller.yaml factory.repos.o/r.security.merge is auto, merge_only allows patch): lodash 4.17.20 → 4.17.21 (patch).`,
  )
  expect(comments[0]).toContain('the factory never merges. A human may merge it.')
})

it('security.merge: auto: without allow_auto_merge, squash merges or required checks auto-merge is refused, with the reason', async () => {
  const { factory, head, calls, timeline, gate, pr } = await eligibleTask()
  gate.allowed = 'the repository does not allow auto-merge (allow_auto_merge is off)'
  await factory.syncPrs()
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', 'gate main'])
  expect(pr).toMatchObject({ draft: true, autoMerge: false })
  const at = head.slice(0, 7)
  // said once
  expect(timeline()).toEqual([
    `auto-merge refused on PR #7 at ${at}: the repository does not allow auto-merge (allow_auto_merge is off); the pull request stays a draft, a human merges`,
  ])
  gate.allowed = true
  gate.squash = 'the repository does not allow squash merges (allow_squash_merge is off)'
  await factory.syncPrs()
  expect(timeline().at(-1)).toBe(
    `auto-merge refused on PR #7 at ${at}: the repository does not allow squash merges (allow_squash_merge is off); the pull request stays a draft, a human merges`,
  )
  gate.squash = true
  gate.required = 'neither the branch protection nor the rulesets of main require a status check'
  // a human marked it ready meanwhile: no word of a draft
  pr.draft = false
  await factory.syncPrs()
  expect(timeline().at(-1)).toBe(
    `auto-merge refused on PR #7 at ${at}: neither the branch protection nor the rulesets of main require a status check; a human merges`,
  )
  expect(calls.some((c) => c.startsWith('enable'))).toBe(false)
  // the settings fixed: the next pass enables it
  gate.required = ['ci']
  await factory.syncPrs()
  expect(calls.at(-1)).toBe(`enable #7 ${head}`)
})

it('security.merge: auto: waits until every required check of the base branch passed on the head', async () => {
  const { factory, head, calls, timeline, gate, live } = await eligibleTask()
  // CI says passed, but only the CLA bot reported: the required check is not there yet
  gate.required = ['ci', 'build']
  live.ci = { state: 'passed', failing: [], total: 1, passed: ['cla'] }
  await factory.syncPrs()
  expect(timeline()).toEqual([
    `auto-merge waits on PR #7 at ${head.slice(0, 7)}: required checks of main have not passed on the head yet: ci, build`,
  ])
  live.ci = { state: 'passed', failing: [], total: 3, passed: ['cla', 'ci', 'build'] }
  await factory.syncPrs()
  expect(calls.at(-1)).toBe(`enable #7 ${head}`)
})

it('security.merge: auto: nothing is enabled unless the decision, computed again, says merge', async () => {
  const { factory, calls, timeline, deps, items, item, live } = await eligibleTask()
  // merge: manual
  deps.repos = repoSettings({ 'o/r': { security: { sources: ['dependabot'] } } })
  await factory.syncPrs()
  // CI still running
  deps.repos = repoSettings({
    'o/r': { security: { sources: ['dependabot'], merge: 'auto', merge_only: ['patch'] } },
  })
  live.ci = { state: 'pending', failing: [], total: 2, passed: ['cla'] }
  await factory.syncPrs()
  // a task the factory is about to run again
  live.ci = { state: 'passed', failing: [], total: 2, passed: ['ci', 'cla'] }
  seedState(items, item.id, ['PR_OPEN'], 'QUEUED')
  await factory.syncPrs()
  expect(calls).toEqual([])
  expect(timeline()).toEqual([])
})

it('security.merge: auto decides with ci.fix: off too: CI is read for it, and no failure goes to the agent', async () => {
  const { factory, head, calls, deps, items, item, live } = await eligibleTask()
  ;(deps as unknown as { ci: object }).ci = { fix: 'off', max_attempts: 2 }
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', `enable #7 ${head}`])
  // a failure is followed (and turns the factory's auto-merge off), but not sent to the agent
  live.ci = { state: 'failed', failing: [{ name: 'ci', url: null }], total: 2, passed: ['cla'] }
  expect((await factory.syncPrs()).queued).toEqual([])
  expect(calls.at(-1)).toBe('disable #7')
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  expect(items.pulls.ci(item.id)).toMatchObject({ state: 'failed', attempts: 0 })
})

it('security.merge: auto: GitHub refusing auto-merge leaves the head to a human, asked once', async () => {
  const { factory, head, calls, timeline, deps } = await eligibleTask()
  deps.forge.enableAutoMerge = async () => {
    calls.push('enable')
    throw new AutoMergeRefused('GitHub GraphQL: Something went wrong', true)
  }
  await factory.syncPrs()
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', 'enable'])
  const at = head.slice(0, 7)
  // it was marked ready before GitHub refused: no word of a draft
  expect(timeline()).toEqual([
    `enabling auto-merge on PR #7 at ${at}: asking GitHub`,
    `auto-merge not enabled on PR #7 at ${at}: GitHub refused (GitHub GraphQL: Something went wrong); a human merges`,
  ])
})

it('a push by someone else turns the factory auto-merge off for good, with or without a CI reading', async () => {
  const { factory, calls, timeline, kinds, pr, deps, push } = await eligibleTask()
  await factory.syncPrs()
  expect(pr.autoMerge).toBe(true)
  // someone pushed to the branch (a commit the factory's repository does not have), and CI
  // cannot be read for it: still turned off
  ;(deps.forge as { ci?: unknown }).ci = async () => {
    throw new Error('GitHub GET …/check-runs: 502 bad gateway')
  }
  const other = 'f'.repeat(40)
  pr.head = other
  await factory.syncPrs()
  expect(calls.at(-1)).toBe('disable #7')
  expect(timeline().at(-1)).toBe(
    'auto-merge stays off on PR #7 at fffffff: the head fffffff was not pushed by the factory; the factory turned its auto-merge off and does not turn it on again for this task, a human merges',
  )
  // once: the next passes neither disable again nor turn it on, on this head or another
  const n = calls.length
  await factory.syncPrs()
  pr.head = push('other.txt', 'a commit of main, not of the task branch\n')
  await factory.syncPrs()
  expect(calls).toHaveLength(n)
  expect(kinds()).toEqual(['enabling', 'enabled', 'human'])
})

// auto-merge is acted on by the cause and detail of its entries, whatever their words
it('reworded entries: turned off once when the head moves, and never on again', async () => {
  const on = await eligibleTask()
  await on.factory.syncPrs()
  expect(on.items.events(on.item.id).at(-1)).toMatchObject({
    cause: 'auto_merge_enabled',
    detail: { pr: 7, head: on.head },
  })
  reword(on.items)
  on.pr.head = 'f'.repeat(40)
  await on.factory.syncPrs()
  expect(on.calls.at(-1)).toBe('disable #7')
  expect(on.kinds()).toEqual(['enabling', 'enabled', 'human'])
  // a human took it over: never on again, on the head it was on either
  reword(on.items)
  const n = on.calls.length
  on.pr.head = on.head
  await on.factory.syncPrs()
  expect(on.calls).toHaveLength(n)
  expect(on.kinds()).toHaveLength(3)
})

it('reworded entries: turned off on GitHub, never on again', async () => {
  const off = await eligibleTask()
  await off.factory.syncPrs()
  reword(off.items)
  off.pr.autoMerge = false
  await off.factory.syncPrs()
  reword(off.items)
  await off.factory.syncPrs()
  expect(off.kinds()).toEqual(['enabling', 'enabled', 'human_off'])
  expect(off.calls).toEqual(['gate main', `enable #7 ${off.head}`])
})

it('reworded entries: a refusal and a wait are said once; another reason, or no draft any more, is said again', async () => {
  const said = await eligibleTask()
  const pass = async () => {
    await said.factory.syncPrs()
    reword(said.items)
    await said.factory.syncPrs()
    return said.kinds()
  }
  said.gate.required = ['ci', 'build']
  expect(await pass()).toEqual(['waits'])
  said.gate.allowed = 'not allowed'
  expect(await pass()).toEqual(['waits', 'refused'])
  said.pr.draft = false
  expect(await pass()).toEqual(['waits', 'refused', 'refused'])
  said.gate.allowed = 'not allowed at all'
  expect(await pass()).toEqual(['waits', 'refused', 'refused', 'refused'])
})

it("auto-merge from before entries had a cause is still the factory's: turned off when the head moves, a takeover kept", async () => {
  const at = (head: string) => `on PR #7 at ${head.slice(0, 7)}`
  const fx = await eligibleTask()
  oldRow(fx.items, fx.item.id, 'pr', `enabling auto-merge ${at(fx.head)}: asking GitHub`)
  oldRow(fx.items, fx.item.id, 'pr', `auto-merge enabled ${at(fx.head)} (squash): …`)
  fx.pr.autoMerge = true
  // the same head, by its first 7 characters: kept on
  await fx.factory.syncPrs()
  expect(fx.calls).toEqual([])
  fx.pr.head = 'f'.repeat(40)
  await fx.factory.syncPrs()
  expect(fx.calls).toEqual(['disable #7'])
  expect(fx.kinds()).toEqual(['enabling', 'enabled', 'human'])

  // a factory of that build still runs and took note of a human after this build's entries
  const taken = await eligibleTask()
  await taken.factory.syncPrs()
  oldRow(taken.items, taken.item.id, 'pr', `auto-merge stays off ${at(taken.head)}: alice …`)
  taken.pr.autoMerge = false
  await taken.factory.syncPrs()
  expect(taken.calls).toEqual(['gate main', `enable #7 ${taken.head}`])
  expect(taken.kinds()).toEqual(['enabling', 'enabled', 'human'])

  // what it said once is not said again
  const said = await eligibleTask()
  said.gate.allowed = 'not allowed'
  const refused = `auto-merge refused ${at(said.head)}: not allowed; the pull request stays a draft, a human merges`
  oldRow(said.items, said.item.id, 'pr', refused)
  await said.factory.syncPrs()
  expect(said.timeline()).toEqual([refused])
})

it('an auto-merge entry that cannot be read keeps it from being turned on again, and the one that is on is still turned off', async () => {
  for (const cause of ['auto_merge_enabled', 'auto_merge_paused']) {
    const fx = await eligibleTask()
    await fx.factory.syncPrs()
    expect(fx.pr.autoMerge).toBe(true)
    // without a detail, or of a later build
    oldRow(fx.items, fx.item.id, 'pr', 'x', { cause: cause as EventCause })
    // the same head: kept on
    await fx.factory.syncPrs()
    expect(fx.pr.autoMerge).toBe(true)
    fx.pr.head = 'f'.repeat(40)
    await fx.factory.syncPrs()
    expect(fx.calls).toEqual(['gate main', `enable #7 ${fx.head}`, 'disable #7'])
    expect(fx.kinds().at(-1)).toBe('disabled')
    // back at a head that may merge: not turned on again
    fx.pr.head = fx.head
    await fx.factory.syncPrs()
    expect(fx.calls).toHaveLength(3)
  }
})

it('a head the factory recorded pushing is its own, though its repository was made again from a new base', async () => {
  const { factory, calls, timeline, kinds, pr, item, items, repo, push, root } =
    await eligibleTask()
  const head = pr.head
  expect(items.pulls.pushed(item.id, head)).toBe(true)
  // a run of a task that moves to its branch's head: the base moved, the task's git dir is made
  // again from it, and the run pushes nothing; the pull request stays at the factory's commit
  const main = push('other.txt', 'added on main\n')
  await repo.dispose()
  await repo.init(join(root, 'remote'), main, item.branch)
  expect(
    await repo.git(['cat-file', '-e', `${head}^{commit}`]).then(
      () => true,
      () => false,
    ),
  ).toBe(false)
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', `enable #7 ${head}`])
  expect(kinds()).not.toContain('human')
  // a head the factory did not record pushing is someone else's, repository or not
  pr.head = 'f'.repeat(40)
  await factory.syncPrs()
  expect(calls.at(-1)).toBe('disable #7')
  expect(timeline().at(-1)).toMatch(
    /^auto-merge stays off on PR #7 at fffffff: the head fffffff was not pushed by the factory;/,
  )
})

it('the heads the factory pushed are those it recorded: none before the first', async () => {
  const { items, item } = await taskWithPr()
  expect(items.pulls.pushed(item.id, 'a'.repeat(40))).toBe(false)
  items.pulls.addPush(item.id, 'a'.repeat(40))
  items.pulls.addPush(item.id, 'a'.repeat(40))
  expect(items.pulls.pushed(item.id, 'a'.repeat(40))).toBe(true)
  expect(items.pulls.pushed(item.id, 'b'.repeat(40))).toBe(false)
})

it("a pull request with no push recorded is not the factory's: auto-merge is not turned on, one it had turned on is turned off once", async () => {
  const none = (fx: { items: WorkItems }) => fx.items.store.sql.run('DELETE FROM work_pushes')
  const why = (at: string) =>
    `auto-merge stays off on PR #7 at ${at}: the head ${at} was not pushed by the factory;`
  // never on: the head is on the task's branch in the factory's own repository, which says nothing
  const fresh = await eligibleTask()
  none(fresh)
  expect(await fresh.repo.head()).toBe(fresh.head)
  await fresh.factory.syncPrs()
  await fresh.factory.syncPrs()
  expect(fresh.calls).toEqual([])
  expect(fresh.pr).toMatchObject({ draft: true, autoMerge: false })
  expect(fresh.timeline()).toEqual([
    `${why(fresh.head.slice(0, 7))} the factory does not turn auto-merge on for this task, a human merges`,
  ])
  // for good, as any takeover by a human: a push recorded later does not bring it back
  fresh.items.pulls.addPush(fresh.item.id, fresh.head)
  await fresh.factory.syncPrs()
  expect(fresh.calls).toEqual([])

  // turned on by the build before the upgrade, with the task's repository there or gone
  for (const gone of [false, true]) {
    const on = await eligibleTask()
    await on.factory.syncPrs()
    expect(on.pr.autoMerge).toBe(true)
    none(on)
    if (gone) await on.repo.dispose()
    await on.factory.syncPrs()
    await on.factory.syncPrs()
    expect(on.calls).toEqual(['gate main', `enable #7 ${on.head}`, 'disable #7'])
    expect(on.kinds()).toEqual(['enabling', 'enabled', 'human'])
    expect(on.timeline().at(-1)).toBe(
      `${why(on.head.slice(0, 7))} the factory turned its auto-merge off and does not turn it on again for this task, a human merges`,
    )
  }
})

it('a force-push back to an earlier head the factory pushed turns its auto-merge off, decided anew; to one it did not, for good', async () => {
  const fx = await eligibleTask()
  const { factory, calls, timeline, pr, item, items, repo, ws } = fx
  const first = fx.head
  writeFileSync(join(ws, 'a.txt'), 'task version, again\n')
  await repo.commitAll('tiller: run 2')
  const second = await repo.head()
  items.pulls.addPush(item.id, second)
  items.verified(
    item.id,
    'verification passed',
    VerdictSchema.parse({
      status: 'pass',
      proof: 'proven',
      steps: [{ package: 'lodash', from: '4.17.20', to: '4.17.21', step: 'patch' }],
      lockfiles: ['package-lock.json'],
      head: second,
    }),
  )
  items.pulls.addReview({
    run_id: 'review-2',
    item_id: item.id,
    head: second,
    verdict: 'ok',
    report: null,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  pr.head = second
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', `enable #7 ${second}`])
  pr.head = first
  await factory.syncPrs()
  expect(calls.at(-1)).toBe('disable #7')
  expect(timeline().at(-1)).toBe(
    `auto-merge disabled on PR #7 at ${second.slice(0, 7)}: the pull request moved to ${first.slice(0, 7)}; the new head is decided anew`,
  )

  // a commit of the task's local branch the factory did not record pushing: someone else's push
  const back = await eligibleTask()
  await back.factory.syncPrs()
  back.pr.head = back.item.base_commit
  await back.factory.syncPrs()
  expect(back.calls.at(-1)).toBe('disable #7')
  expect(back.kinds()).toEqual(['enabling', 'enabled', 'human'])
})

it('a comment or review by a person turns the factory auto-merge off once and for good; bots and the factory do not', async () => {
  const fx = await eligibleTask()
  const { factory, calls, timeline, pr, deps, head } = fx
  const forge = deps.forge
  const comments: PrComment[] = [
    // the factory's own (the account that opened the pull request) and a bot's
    { id: 1, source: 'comment', author: 'tiller-bot', association: 'MEMBER', body: 'Run 1 pushed' },
    { id: 2, source: 'comment', author: 'codecov[bot]', association: 'NONE', body: 'coverage' },
    { id: 3, source: 'comment', author: 'ci-app', association: 'NONE', body: 'hi', bot: true },
  ]
  const reviews: PrReview[] = [{ id: 9, author: 'some-app[bot]', bot: true, state: 'APPROVED' }]
  forge.comments = async () => comments
  forge.reviews = async () => reviews
  const status = forge.status
  forge.status = async (r, n) => ({ ...(await status(r, n)), author: 'tiller-bot' })
  await factory.syncPrs()
  expect(pr.autoMerge).toBe(true)
  expect(calls).toEqual(['gate main', `enable #7 ${head}`])

  // a review by a person: off, once, said on the timeline
  reviews.push({ id: 10, author: 'alice', bot: false, state: 'CHANGES_REQUESTED' })
  await factory.syncPrs()
  expect(calls.at(-1)).toBe('disable #7')
  expect(pr.autoMerge).toBe(false)
  expect(timeline().at(-1)).toBe(
    `auto-merge stays off on PR #7 at ${head.slice(0, 7)}: alice reviewed the pull request (changes requested); the factory turned its auto-merge off and does not turn it on again for this task, a human merges`,
  )
  const n = calls.length
  await factory.syncPrs()
  expect(calls).toHaveLength(n)

  // before auto-merge was ever on: a person's comment keeps it off, nothing asked of GitHub
  const early = await eligibleTask()
  early.deps.forge.comments = async () => [
    { id: 4, source: 'review', author: 'bob', association: 'NONE', body: 'why?', path: 'a.txt' },
  ]
  await early.factory.syncPrs()
  expect(early.calls).toEqual([])
  expect(early.timeline()).toEqual([
    `auto-merge stays off on PR #7 at ${early.head.slice(0, 7)}: bob commented on the diff (comment 4); the factory does not turn auto-merge on for this task, a human merges`,
  ])

  // GitHub's comments could not be read: nothing turned on, and nothing recorded
  const unread = await eligibleTask()
  unread.deps.forge.reviews = async () => {
    throw new Error('GitHub GET …/reviews: 502 bad gateway')
  }
  await unread.factory.syncPrs()
  expect(unread.calls).toEqual([])
  expect(unread.timeline()).toEqual([])
})

it('auto-merge the factory enabled is turned off when the decision on the head no longer holds', async () => {
  const { factory, head, calls, timeline, pr, items, item } = await eligibleTask()
  await factory.syncPrs()
  expect(pr.autoMerge).toBe(true)
  // the second reader now has concerns on the head: off, and not enabled again for this head
  items.pulls.addReview({
    run_id: 'review-2',
    item_id: item.id,
    head,
    verdict: 'concerns',
    report: null,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  await factory.syncPrs()
  expect(calls.at(-1)).toBe('disable #7')
  expect(timeline().at(-1)?.split('\n')).toEqual([
    `auto-merge disabled on PR #7 at ${head.slice(0, 7)}: the merge decision no longer holds; a human merges`,
    '- review: the second reader raised concerns',
  ])
  const n = calls.length
  await factory.syncPrs()
  expect(calls).toHaveLength(n)
})

it('auto-merge someone turned off on GitHub is never turned on again on that pull request, on any head', async () => {
  const { factory, head, calls, timeline, pr, deps, items, item } = await eligibleTask()
  await factory.syncPrs()
  // turned off on GitHub; CI cannot be read this pass: still seen and recorded
  pr.autoMerge = false
  const read = deps.forge.ci
  deps.forge.ci = async () => {
    throw new Error('GitHub GET …/check-runs: 502 bad gateway')
  }
  await factory.syncPrs()
  deps.forge.ci = read
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', `enable #7 ${head}`])
  expect(timeline().at(-1)).toBe(
    `auto-merge turned off on GitHub on PR #7 at ${head.slice(0, 7)}: someone turned it off; the factory does not turn auto-merge on again for this pull request, a human merges`,
  )
  // a new head, verified and read again (as the factory's own push would bring): still not
  const next = 'e'.repeat(40)
  pr.head = next
  items.verified(
    item.id,
    'verification passed',
    VerdictSchema.parse({
      status: 'pass',
      proof: 'proven',
      steps: [{ package: 'lodash', from: '4.17.20', to: '4.17.21', step: 'patch' }],
      lockfiles: ['package-lock.json'],
      head: next,
    }),
  )
  items.pulls.addReview({
    run_id: 'review-2',
    item_id: item.id,
    head: next,
    verdict: 'ok',
    report: null,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  await factory.syncPrs()
  expect(calls).toHaveLength(2)
})

it('auto-merge the factory turned on is kept up after security.merge goes back to manual', async () => {
  const manual = () =>
    repoSettings({ 'o/r': { security: { sources: ['dependabot'], merge: 'manual' } } })
  // the setting alone: turned off, with the setting named
  const set = await eligibleTask()
  await set.factory.syncPrs()
  expect(set.pr.autoMerge).toBe(true)
  set.deps.repos = manual()
  await set.factory.syncPrs()
  expect(set.calls.at(-1)).toBe('disable #7')
  expect(set.timeline().at(-1)).toBe(
    `auto-merge disabled on PR #7 at ${set.head.slice(0, 7)}: tiller.yaml factory.repos.o/r.security.merge is no longer auto; a human merges`,
  )
  // off now: nothing more, and nothing turned on
  const n = set.calls.length
  await set.factory.syncPrs()
  expect(set.calls).toHaveLength(n)

  // the head moves under manual, with CI not read at all (ci.fix: off): still turned off
  const moved = await eligibleTask()
  await moved.factory.syncPrs()
  moved.deps.repos = manual()
  ;(moved.deps as unknown as { ci: object }).ci = { fix: 'off', max_attempts: 2 }
  moved.pr.head = 'f'.repeat(40)
  await moved.factory.syncPrs()
  expect(moved.calls.at(-1)).toBe('disable #7')
  expect(moved.timeline().at(-1)).toMatch(
    /^auto-merge stays off on PR #7 at fffffff: the head fffffff was not pushed by the factory; the factory turned its auto-merge off/,
  )

  // turned off on GitHub under manual: recorded, so it stays off when the setting comes back
  const human = await eligibleTask()
  await human.factory.syncPrs()
  human.deps.repos = manual()
  human.pr.autoMerge = false
  await human.factory.syncPrs()
  expect(human.timeline().at(-1)).toMatch(
    new RegExp(`^auto-merge turned off on GitHub on PR #7 at ${human.head.slice(0, 7)}`),
  )
  human.deps.repos = repoSettings({
    'o/r': { security: { sources: ['dependabot'], merge: 'auto', merge_only: ['patch'] } },
  })
  await human.factory.syncPrs()
  expect(human.calls).toEqual(['gate main', `enable #7 ${human.head}`])
})

it('auto-merge a human turned on is left alone', async () => {
  const { factory, calls, pr } = await eligibleTask()
  pr.autoMerge = true
  await factory.syncPrs()
  expect(calls).toEqual([])
})

it('a run queued on a task with the factory auto-merge on turns it off', async () => {
  const { factory, items, item, calls, timeline, pr, head } = await eligibleTask()
  await factory.syncPrs()
  expect(pr.autoMerge).toBe(true)
  // queued (held back, say): the next sync turns it off
  seedState(items, item.id, ['PR_OPEN'], 'QUEUED')
  await factory.syncPrs()
  expect(calls.at(-1)).toBe('disable #7')
  expect(timeline().at(-1)).toBe(
    `auto-merge disabled on PR #7 at ${head.slice(0, 7)}: a run of the task is queued; the head it pushes is decided anew`,
  )
  const n = calls.length
  await factory.syncPrs()
  expect(calls).toHaveLength(n)

  // a run that starts turns it off as it leaves the queue: see the test of a push after a run
})

it('GitHub not reached before auto-merge is asked for is tried again, and after 3 times at a head left to a human', async () => {
  const { factory, head, calls, timeline, deps } = await eligibleTask()
  const at = head.slice(0, 7)
  deps.forge.enableAutoMerge = async () => {
    calls.push('read')
    throw new AutoMergeUnreached('GitHub POST /graphql: 503 unavailable')
  }
  for (let i = 0; i < 4; i++) await factory.syncPrs()
  // asked three times, then not again
  expect(calls).toEqual(['gate main', 'read', 'gate main', 'read', 'gate main', 'read'])
  const lines = timeline().filter((t) => !t?.startsWith('enabling'))
  expect(lines).toEqual([
    `auto-merge could not reach GitHub on PR #7 at ${at}: GitHub POST /graphql: 503 unavailable; tried again on the next sync (1 of 3)`,
    `auto-merge could not reach GitHub on PR #7 at ${at}: GitHub POST /graphql: 503 unavailable; tried again on the next sync (2 of 3)`,
    `auto-merge could not reach GitHub on PR #7 at ${at}: GitHub POST /graphql: 503 unavailable; tried again on the next sync (3 of 3)`,
    `auto-merge not enabled on PR #7 at ${at}: could not reach GitHub 3 times (last: GitHub POST /graphql: 503 unavailable); the pull request stays a draft, a human merges`,
  ])
})

it('a crash while asking GitHub never leaves the factory auto-merge looking like a human one', async () => {
  const asked = await eligibleTask()
  // the factory stopped after asking: GitHub turned it on, no answer was recorded
  asked.items.say(asked.item.id, 'pr', enablingEvent(7, asked.head))
  asked.pr.autoMerge = true
  asked.pr.head = 'f'.repeat(40)
  await asked.factory.syncPrs()
  // still the factory's: turned off once the head moved
  expect(asked.calls).toEqual(['disable #7'])

  // the same, on the same head: GitHub's "on" is recorded, so a later switch-off is someone's
  const seen = await eligibleTask()
  const at2 = seen.head.slice(0, 7)
  seen.items.say(seen.item.id, 'pr', enablingEvent(7, seen.head))
  seen.pr.autoMerge = true
  await seen.factory.syncPrs()
  expect(seen.timeline().at(-1)).toBe(
    `auto-merge enabled on PR #7 at ${at2}: GitHub shows it on; the factory had stopped before its answer was recorded`,
  )
  await seen.factory.syncPrs()
  expect(seen.timeline()).toHaveLength(2)
  seen.pr.autoMerge = false
  await seen.factory.syncPrs()
  expect(seen.timeline().at(-1)).toMatch(
    new RegExp(`^auto-merge turned off on GitHub on PR #7 at ${at2}: someone turned it off`),
  )
  // and it is never turned on again
  await seen.factory.syncPrs()
  expect(seen.calls).toEqual([])
  // GitHub never turned it on: asked again, not taken for a human's switch-off
  const lost = await eligibleTask()
  lost.items.say(lost.item.id, 'pr', enablingEvent(7, lost.head))
  await lost.factory.syncPrs()
  expect(lost.timeline().at(1)).toBe(
    `auto-merge not confirmed on PR #7 at ${lost.head.slice(0, 7)}: no answer from GitHub was recorded (the factory stopped, or the request failed), and auto-merge is off; decided again`,
  )
  // decided again in the same pass
  expect(lost.calls).toEqual(['gate main', `enable #7 ${lost.head}`])
})

it('no answer to the request for auto-merge keeps the factory the owner: on GitHub it is confirmed, off it is decided again', async () => {
  const { factory, head, calls, timeline, pr, deps } = await eligibleTask()
  const at = head.slice(0, 7)
  const enable = deps.forge.enableAutoMerge
  // the request times out, and GitHub did turn it on
  deps.forge.enableAutoMerge = async () => {
    calls.push('enable (no answer)')
    pr.autoMerge = true
    pr.draft = false
    throw new Error('GitHub POST /graphql: fetch failed')
  }
  await factory.syncPrs()
  // the entry stays open: no "not enabled"
  expect(timeline()).toEqual([`enabling auto-merge on PR #7 at ${at}: asking GitHub`])
  deps.forge.enableAutoMerge = enable
  await factory.syncPrs()
  expect(timeline().at(-1)).toMatch(
    new RegExp(`^auto-merge enabled on PR #7 at ${at}: GitHub shows it on`),
  )
  // a later switch-off is someone's
  pr.autoMerge = false
  await factory.syncPrs()
  expect(timeline().at(-1)).toMatch(
    new RegExp(`^auto-merge turned off on GitHub on PR #7 at ${at}`),
  )
  expect(calls).toEqual(['gate main', 'enable (no answer)'])

  // the request fails with a 502, and GitHub did not turn it on: decided again, and turned on
  const off = await eligibleTask()
  const enableOff = off.deps.forge.enableAutoMerge
  off.deps.forge.enableAutoMerge = async () => {
    off.calls.push('enable (502)')
    throw new Error('GitHub POST /graphql: 502 bad gateway')
  }
  await off.factory.syncPrs()
  off.deps.forge.enableAutoMerge = enableOff
  await off.factory.syncPrs()
  const at2 = off.head.slice(0, 7)
  expect(off.calls).toEqual(['gate main', 'enable (502)', 'gate main', `enable #7 ${off.head}`])
  expect(off.timeline().map((t) => t?.split('\n')[0])).toEqual([
    `enabling auto-merge on PR #7 at ${at2}: asking GitHub`,
    `auto-merge not confirmed on PR #7 at ${at2}: no answer from GitHub was recorded (the factory stopped, or the request failed), and auto-merge is off; decided again`,
    `enabling auto-merge on PR #7 at ${at2}: asking GitHub`,
    `auto-merge enabled on PR #7 at ${at2} (squash): tiller.yaml factory.repos.o/r.security.merge is auto, merge_only allows patch`,
  ])
})

it('an unconfirmed auto-merge GitHub shows off is asked again only when GitHub never turned it on; a person switching it off is recorded', async () => {
  /** the factory asked at `head` a minute ago and no answer was recorded; GitHub shows auto-merge off */
  const asked = async () => {
    const fx = await eligibleTask()
    fx.items.say(fx.item.id, 'pr', enablingEvent(7, fx.head))
    const status = fx.deps.forge.status
    fx.deps.forge.status = async (r, n) => ({ ...(await status(r, n)), author: 'tiller-bot' })
    return fx
  }
  const later = (s: number) => new Date(Date.now() + s * 1000).toISOString()

  // GitHub turned it on and alice turned it off: hers, never on again for this pull request
  const human = await asked()
  const at = human.head.slice(0, 7)
  human.events.push(
    { kind: 'enabled', at: later(1), actor: 'tiller-bot', bot: false },
    { kind: 'disabled', at: later(2), actor: 'alice', bot: false },
  )
  await human.factory.syncPrs()
  expect(human.timeline().at(-1)).toBe(
    `auto-merge turned off on GitHub on PR #7 at ${at}: alice turned it off; the factory does not turn auto-merge on again for this pull request, a human merges`,
  )
  await human.factory.syncPrs()
  expect(human.calls).toEqual([])

  // an earlier switch-off, long before the factory asked, does not count: asked again
  const old = await asked()
  old.events.push({ kind: 'disabled', at: '2020-01-01T00:00:00Z', actor: 'alice', bot: false })
  await old.factory.syncPrs()
  expect(old.timeline().at(1)).toMatch(/^auto-merge not confirmed on PR #7 at /)
  expect(old.calls).toEqual(['gate main', `enable #7 ${old.head}`])

  // on and off with nobody GitHub names: the head is left to a human, never asked again
  const unsure = await asked()
  unsure.events.push(
    { kind: 'enabled', at: later(1), actor: 'tiller-bot', bot: false },
    { kind: 'disabled', at: later(2), actor: null, bot: false },
  )
  await unsure.factory.syncPrs()
  expect(unsure.timeline().at(-1)).toBe(
    `auto-merge not enabled on PR #7 at ${unsure.head.slice(0, 7)}: no answer from GitHub was recorded and auto-merge is off; GitHub shows auto-merge enabled by tiller-bot, disabled by nobody GitHub names since the factory asked, so the factory does not ask again; the pull request stays a draft, a human merges`,
  )
  await unsure.factory.syncPrs()
  expect(unsure.calls).toEqual([])

  // GitHub's events cannot be read: the same
  const unread = await asked()
  unread.deps.forge.autoMergeEvents = async () => {
    throw new Error('GitHub POST /graphql: 502 bad gateway')
  }
  await unread.factory.syncPrs()
  expect(unread.timeline().at(-1)).toMatch(
    /^auto-merge not enabled on PR #7 at \w+: no answer from GitHub was recorded and auto-merge is off; GitHub's auto-merge events could not be read, so the factory does not ask again/,
  )
  expect(unread.calls).toEqual([])
})

it('before a new commit is pushed, auto-merge the factory enabled is turned off; if it cannot be, nothing is pushed', async () => {
  const deliver = async (
    disable: () => Promise<void>,
    onGitHub = true,
    entry = 'auto-merge enabled on PR #1 at abc1234 (squash): …',
    damaged = false,
  ) => {
    const calls: string[] = []
    const fx = await lockfileTask({
      files: { 'pnpm-lock.yaml': T22_LOCK },
      alerts: [t22Alert('< 4.17.22')],
      registry: T22_LODASH,
      write: resolvesTo('4.18.1'),
      passes: true,
      prs: [],
      // the pull request is open, with auto-merge the factory enabled for an earlier head
      before: (items, item) => {
        items.pulls.setPr(item.id, { number: 1, url: 'https://github.com/o/r/pull/1' })
        // (by the build before the entries had a cause)
        oldRow(items, item.id, 'pr', entry)
        if (damaged) oldRow(items, item.id, 'pr', 'x', { cause: 'auto_merge_enabled' })
      },
      forge: {
        status: async () => ({
          state: 'open',
          merged: false,
          conflict: false,
          autoMerge: onGitHub,
        }),
        disableAutoMerge: async () => {
          calls.push('disable')
          await disable()
        },
      },
    })
    return { ...fx, calls, texts: fx.items.events(fx.item.id).map((e) => e.text ?? '') }
  }
  const ok = await deliver(async () => {})
  expect(ok.calls).toEqual(['disable'])
  const off = ok.texts.findIndex((t) =>
    t.startsWith(
      'auto-merge disabled on PR #1 at abc1234: a run of the task starts; the head it pushes is decided anew',
    ),
  )
  const pushed = ok.texts.findIndex((t) =>
    t.startsWith('pushed run 1 to https://github.com/o/r/pull/1'),
  )
  expect(off).toBeGreaterThan(-1)
  expect(pushed).toBeGreaterThan(off)
  // the head it pushed is recorded: what tells the factory's heads on the pull request later
  const verified = ok.items.lastVerified(ok.item.id)?.verdict?.head
  expect(verified).toMatch(/^[0-9a-f]{40}$/)
  expect(ok.items.pulls.pushed(ok.item.id, verified as string)).toBe(true)

  // an entry after it that cannot be read does not make the factory forget it
  const damaged = await deliver(async () => {}, true, undefined, true)
  expect(damaged.calls).toEqual(['disable'])

  const refused = await deliver(async () => {
    throw new Error('GitHub GraphQL: Something went wrong')
  })
  expect(refused.texts.some((t) => t.startsWith('pushed run'))).toBe(false)
  expect(refused.texts.at(-1)).toContain('push / PR failed: GitHub GraphQL: Something went wrong')
  const notPushed = refused.items.lastVerified(refused.item.id)?.verdict?.head
  expect(notPushed).toMatch(/^[0-9a-f]{40}$/)
  expect(refused.items.pulls.pushed(refused.item.id, notPushed as string)).toBe(false)

  // someone turned it off on GitHub already: recorded as theirs (never on again), then pushed
  const human = await deliver(async () => {}, false)
  expect(human.calls).toEqual([])
  expect(
    human.texts.some((t) =>
      t.startsWith('auto-merge turned off on GitHub on PR #1 at abc1234: someone turned it off'),
    ),
  ).toBe(true)
  expect(human.texts.some((t) => t.startsWith('pushed run 1'))).toBe(true)

  // the factory stopped while asking, and GitHub turned it on: recorded as on, then turned off
  const crashed = await deliver(
    async () => {},
    true,
    'enabling auto-merge on PR #1 at abc1234: asking GitHub',
  )
  expect(crashed.calls).toEqual(['disable'])
  const confirmed = crashed.texts.findIndex((t) =>
    t.startsWith('auto-merge enabled on PR #1 at abc1234: GitHub shows it on'),
  )
  const turnedOff = crashed.texts.findIndex((t) =>
    t.startsWith('auto-merge disabled on PR #1 at abc1234'),
  )
  expect(confirmed).toBeGreaterThan(-1)
  expect(turnedOff).toBeGreaterThan(confirmed)
}, 30_000)

it('parking turns the factory auto-merge off and no sync turns it on; once unparked the same head is decided anew', async () => {
  const { factory, items, item, head, calls, timeline, kinds, pr } = await eligibleTask()
  await factory.syncPrs()
  expect(pr.autoMerge).toBe(true)
  expect(await factory.park(item.id, { how: 'cli' })).toEqual({
    text: `${item.id} is parked: overlapping tasks do not wait for it`,
  })
  expect(calls.at(-1)).toBe('disable #7')
  expect(pr.autoMerge).toBe(false)
  expect(timeline().at(-1)).toBe(
    `auto-merge off while parked on PR #7 at ${head.slice(0, 7)}: a person parked the task and the factory turned its auto-merge off; decided anew once the task is unparked`,
  )
  const n = calls.length
  await factory.syncPrs()
  await factory.syncPrs()
  expect(calls).toHaveLength(n)
  expect(kinds()).toEqual(['enabling', 'enabled', 'parked'])

  // whatever its words, the entry does not settle the head
  reword(items)
  expect((await factory.unpark(item.id, { how: 'cli' })).update).toBe('current')
  await factory.syncPrs()
  expect(calls.at(-1)).toBe(`enable #7 ${head}`)
  expect(pr.autoMerge).toBe(true)

  // parked before auto-merge was ever on: never asked for
  const early = await eligibleTask()
  await early.factory.park(early.item.id, { how: 'cli' })
  await early.factory.syncPrs()
  expect(early.calls).toEqual([])
  expect(early.timeline()).toEqual([])
  await early.factory.unpark(early.item.id, { how: 'cli' })
  await early.factory.syncPrs()
  expect(early.calls).toEqual(['gate main', `enable #7 ${early.head}`])
})

it('parked and unparked by comment, auto-merge is decided anew; any other word of a person still ends it', async () => {
  const fx = await eligibleTask()
  const { factory, items, item, head, calls, kinds, pr, deps } = fx
  const said: PrComment[] = []
  deps.forge.comments = async () => said
  const by = (id: number, body: string): PrComment => ({
    id,
    source: 'comment',
    author: 'alice',
    association: 'MEMBER',
    mayPush: true,
    body,
  })
  await factory.syncPrs()
  expect(pr.autoMerge).toBe(true)
  said.push(by(1, '/tiller park'))
  await factory.syncPrs()
  expect(items.parked(item.id)).toMatchObject({ person: 'alice' })
  expect(pr.autoMerge).toBe(false)
  said.push(by(2, '/tiller unpark\n\n— Alice'))
  await factory.syncPrs()
  // taken before auto-merge is decided: on again in the same pass
  expect(calls).toEqual([
    'gate main',
    `enable #7 ${head}`,
    'disable #7',
    'gate main',
    `enable #7 ${head}`,
  ])
  expect(kinds()).not.toContain('human')
  // GitHub does not say any more that alice may push: the commands it took stay commands
  said.splice(0, 2, { ...by(1, '/tiller park'), mayPush: false }, by(2, '/tiller unpark'))
  await factory.syncPrs()
  expect(pr.autoMerge).toBe(true)
  // more than the command is a person's word on the pull request
  said.push(by(3, '/tiller unpark\n\n— Alice\nLet me look at it first.'))
  await factory.syncPrs()
  expect(pr.autoMerge).toBe(false)
  expect(kinds().at(-1)).toBe('human')

  // from someone who may not push it is a comment like any other
  const stranger = await eligibleTask()
  stranger.deps.forge.comments = async () => [{ ...by(1, '/tiller park'), mayPush: false }]
  await stranger.factory.syncPrs()
  expect(stranger.items.parked(stranger.item.id)).toBeUndefined()
  expect(stranger.kinds()).toEqual(['human'])
})

it('a switch-off GitHub does not take is told, and every sync tries again while the task is parked', async () => {
  const { factory, item, calls, kinds, pr, deps, head } = await eligibleTask()
  await factory.syncPrs()
  const disable = deps.forge.disableAutoMerge
  deps.forge.disableAutoMerge = async () => {
    calls.push('disable (502)')
    throw new Error('GitHub POST /graphql: 502 bad gateway')
  }
  const { text, warning } = await factory.park(item.id, { how: 'cli' })
  expect(text).toContain('is parked')
  expect(warning).toContain(
    'GitHub may merge the pull request (GitHub POST /graphql: 502 bad gateway)',
  )
  await factory.syncPrs()
  expect(calls).toEqual(['gate main', `enable #7 ${head}`, 'disable (502)', 'disable (502)'])
  expect(pr.autoMerge).toBe(true)
  deps.forge.disableAutoMerge = disable
  await factory.syncPrs()
  expect(pr.autoMerge).toBe(false)
  expect(kinds()).toEqual(['enabling', 'enabled', 'parked'])
})

it('a task parked while GitHub is asked for auto-merge does not keep it; one a person turned on is left alone', async () => {
  // parked between the decision and the request: not asked
  const before = await eligibleTask()
  const gate = before.deps.forge.autoMergeGate
  before.deps.forge.autoMergeGate = async (repo, branch) => {
    await before.factory.park(before.item.id, { how: 'cli' })
    return (gate as NonNullable<typeof gate>)(repo, branch)
  }
  await before.factory.syncPrs()
  expect(before.calls).toEqual(['gate main'])
  expect(before.kinds()).toEqual([])

  // parked while the request was on its way: off again in the same pass
  const during = await eligibleTask()
  const enable = during.deps.forge.enableAutoMerge
  during.deps.forge.enableAutoMerge = async (repo, number, at) => {
    await during.factory.park(during.item.id, { how: 'cli' })
    return (enable as NonNullable<typeof enable>)(repo, number, at)
  }
  await during.factory.syncPrs()
  expect(during.calls).toEqual(['gate main', `enable #7 ${during.head}`, 'disable #7'])
  expect(during.kinds()).toEqual(['enabling', 'enabled', 'parked'])
  expect(during.pr.autoMerge).toBe(false)

  const human = await eligibleTask()
  human.pr.autoMerge = true
  await human.factory.park(human.item.id, { how: 'cli' })
  await human.factory.syncPrs()
  expect(human.calls).toEqual([])
  expect(human.pr.autoMerge).toBe(true)
})

it('auto-merge found off right after parking is not taken for a switch-off by a person', async () => {
  const { factory, items, item, kinds, pr } = await eligibleTask()
  await factory.syncPrs()
  // `tiller task park` in another process: parked, turned off on GitHub, not recorded yet
  items.setParked(item.id, 'cli')
  pr.autoMerge = false
  await factory.syncPrs()
  expect(kinds()).toEqual(['enabling', 'enabled'])
  // still nobody's a while later: then it was someone on GitHub
  const at = new Date(Date.now() - 10 * 60_000).toISOString()
  items.store.sql.run('UPDATE work_parked SET at = ?', at)
  await factory.syncPrs()
  expect(kinds()).toEqual(['enabling', 'enabled', 'human_off'])
})

it.each([
  ' — do not merge, broken',
  '\u2028do not merge',
  '\n\n— Jan\rdo not merge',
  '\n\n— Jan\u2029do not merge',
  '\n\n— Jan\ndo not merge',
  ' -- Jan',
])(
  'text a park comment carries beside the command is a takeover, unparking does not turn auto-merge on again: %j',
  async (text) => {
    const { factory, items, item, kinds, pr, deps } = await eligibleTask()
    const said: PrComment[] = []
    deps.forge.comments = async () => said
    const by = (id: number, body: string): PrComment => ({
      id,
      source: 'comment',
      author: 'jan',
      association: 'OWNER',
      body,
    })
    await factory.syncPrs()
    said.push(by(1, `/tiller park${text}`))
    await factory.syncPrs()
    expect(items.parked(item.id)).toBeUndefined()
    expect(kinds()).toEqual(['enabling', 'enabled', 'human'])
    // parked and unparked as it should be written: it stays a person's
    said.push(by(2, '/tiller park'), by(3, '/tiller unpark\r\n\r\n— Jan'))
    await factory.syncPrs()
    await factory.syncPrs()
    expect(items.parked(item.id)).toBeUndefined()
    expect(kinds()).toEqual(['enabling', 'enabled', 'human'])
    expect(pr.autoMerge).toBe(false)
  },
)

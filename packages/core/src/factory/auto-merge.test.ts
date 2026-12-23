import { expect, it } from 'vitest'
import {
  autoMergeStep,
  confirmedEvent,
  disabledEvent,
  enabledAt,
  enablingEvent,
  humanEvent,
  humanOffEvent,
  humanOnPr,
  interruptedEvent,
  leftEvent,
  notEnabledEvent,
  refusedEvent,
  settled,
  unconfirmedOff,
  unreachableEvent,
  unreachedAt,
  unreachedEvent,
  unsureEvent,
  waitEvent,
} from './auto-merge.js'
import type { AutoMergeEvent, AutoMergeGate, CiStatus, PrComment } from './forge.js'
import type { Said } from './model.js'

const HEAD = `abc1234${'0'.repeat(33)}`

const gate = (over: Partial<AutoMergeGate> = {}): AutoMergeGate => ({
  branch: 'main',
  allowed: true,
  squash: true,
  required: ['ci'],
  ...over,
})
const ci = (passed: string[], over: Partial<CiStatus> = {}): CiStatus => ({
  state: 'passed',
  failing: [],
  total: passed.length,
  passed,
  ...over,
})

it('enables when the repository allows it and every required check passed on the head', () => {
  expect(autoMergeStep(gate({ required: ['ci', 'build'] }), ci(['cla', 'build', 'ci']))).toEqual({
    action: 'enable',
    required: ['ci', 'build'],
  })
})

it('refuses without allow_auto_merge, squash merges or a required check, with the reason', () => {
  const off = 'the repository does not allow auto-merge (allow_auto_merge is off)'
  expect(autoMergeStep(gate({ allowed: off }), ci(['ci']))).toEqual({ action: 'refuse', why: off })
  const squash = 'the repository does not allow squash merges (allow_squash_merge is off)'
  expect(autoMergeStep(gate({ squash }), ci(['ci']))).toEqual({ action: 'refuse', why: squash })
  const none = 'neither the branch protection nor the rulesets of main require a status check'
  expect(autoMergeStep(gate({ required: none }), ci(['ci']))).toEqual({
    action: 'refuse',
    why: none,
  })
  // a reading that does not name what passed, or is partial, proves nothing
  expect(autoMergeStep(gate(), { state: 'passed', failing: [], total: 1 }).action).toBe('refuse')
  expect(autoMergeStep(gate(), ci(['ci'], { partial: 'statuses: not readable' })).action).toBe(
    'refuse',
  )
})

it('waits while a required check is missing or has not passed (an early CLA status alone)', () => {
  expect(autoMergeStep(gate({ required: ['ci', 'build'] }), ci(['cla', 'ci']))).toEqual({
    action: 'wait',
    why: 'required checks of main have not passed on the head yet: build',
  })
})

it('a refusal says the pull request stays a draft only while it is one', () => {
  expect(refusedEvent(7, HEAD, 'x', true)).toEqual({
    text: 'auto-merge refused on PR #7 at abc1234: x; the pull request stays a draft, a human merges',
    cause: 'auto_merge_refused',
    detail: { pr: 7, head: HEAD, reason: 'x', draft: true },
  })
  expect(refusedEvent(7, HEAD, 'x', false).text).toBe(
    'auto-merge refused on PR #7 at abc1234: x; a human merges',
  )
  expect(notEnabledEvent(7, HEAD, 'no', false).text).toBe(
    'auto-merge not enabled on PR #7 at abc1234: GitHub refused (no); a human merges',
  )
})

it('GitHub refusing, not reached often enough, or not to be told: the same cause, not enabled', () => {
  for (const said of [
    notEnabledEvent(7, HEAD, 'no', true),
    unreachableEvent(7, HEAD, 'no', true),
    unsureEvent(7, HEAD, 'no', true),
  ])
    expect(said).toMatchObject({
      cause: 'auto_merge_not_enabled',
      detail: { pr: 7, head: HEAD, reason: 'no', draft: true },
    })
})

/** an entry of the timeline that says what `said` does, in other words */
const f = (said: Said, actor = 'factory') => ({ actor, ...said, text: 'other words' })

it("the head the factory's own auto-merge is for: from the moment it asks, until it is off", () => {
  expect(enabledAt([], 7)).toBeUndefined()
  // asked, no answer recorded (a crash): still the factory's, not confirmed
  const asking = f(enablingEvent(7, HEAD))
  expect(enabledAt([asking], 7)).toEqual({ head: HEAD, confirmed: false })
  // GitHub showed it on (after an interruption, here): confirmed
  const on = f(confirmedEvent(7, HEAD))
  expect(enabledAt([asking, on], 7)).toEqual({ head: HEAD, confirmed: true })
  // another pull request, or an entry that is not the factory's, says nothing
  expect(enabledAt([on], 8)).toBeUndefined()
  expect(enabledAt([f(confirmedEvent(7, HEAD), 'human')], 7)).toBeUndefined()
  // a refusal and a wait say nothing of what is on
  expect(
    enabledAt([on, f(refusedEvent(7, HEAD, 'x', true)), f(waitEvent(7, HEAD, 'x'))], 7),
  ).toEqual({ head: HEAD, confirmed: true })
  // each way it ends
  for (const off of [
    disabledEvent(7, HEAD, 'moved'),
    notEnabledEvent(7, HEAD, 'no', false),
    interruptedEvent(7, HEAD),
    humanOffEvent(7, HEAD),
    leftEvent(7, HEAD, 'CLEAN'),
  ])
    expect(enabledAt([asking, f(off)], 7)).toBeUndefined()
  expect(
    enabledAt([on, f(disabledEvent(7, HEAD, 'moved')), f(enablingEvent(7, 'def5678'))], 7),
  ).toEqual({ head: 'def5678', confirmed: false })
})

it('entries without a cause are read by their text, between ones that have one, in any order', () => {
  const old = (text: string) => ({ actor: 'factory', text, cause: null, detail: null })
  const oldOn = old('auto-merge enabled on PR #7 at abc1234 (squash): …')
  expect(enabledAt([f(enablingEvent(7, HEAD)), oldOn], 7)).toEqual({
    head: 'abc1234',
    confirmed: true,
  })
  expect(enabledAt([oldOn, f(disabledEvent(7, HEAD, 'moved'))], 7)).toBeUndefined()
  expect(
    enabledAt([f(confirmedEvent(7, HEAD)), old('auto-merge disabled on PR #7 at abc1234: x')], 7),
  ).toBeUndefined()
  // an old takeover counts whatever this build wrote after it
  const taken = old('auto-merge stays off on PR #7 at abc1234: alice …')
  expect(settled([taken, f(confirmedEvent(8, HEAD))], 8, HEAD)).toBe('pull request')
  // attempts are counted together, whichever of the two names the head in full
  const attempts = [
    old('auto-merge could not reach GitHub on PR #7 at abc1234: x'),
    f(unreachedEvent(7, HEAD, 'x', 2)),
    f(interruptedEvent(7, 'abc1234')),
  ]
  expect(unreachedAt(attempts, 7, HEAD)).toBe(3)
  expect(unreachedAt(attempts, 7, 'abc1234')).toBe(3)
  // with a cause, the text is not read
  expect(enabledAt([{ ...oldOn, cause: 'pr_conflict' as const }], 7)).toBeUndefined()
})

it('an auto-merge entry whose detail is missing or does not fit counts as a takeover by a human', () => {
  const on = f(confirmedEvent(7, HEAD))
  for (const detail of [null, {}, { pr: 7 }, { pr: 7, head: '' }, { pr: '7', head: HEAD }]) {
    const broken = { ...on, detail: detail as never }
    expect(settled([broken], 7, HEAD)).toBe('pull request')
    expect(settled([broken], 8, 'f'.repeat(40))).toBe('pull request')
    // what the factory turned on before it is still the factory's to turn off
    expect(enabledAt([on, broken], 7)).toEqual({ head: HEAD, confirmed: true })
    expect(enabledAt([f(enablingEvent(7, HEAD)), broken], 7)).toEqual({
      head: HEAD,
      confirmed: false,
    })
    // but not what is off by an entry that can be read, on another pull request, or unknown
    expect(enabledAt([on, f(disabledEvent(7, HEAD, 'moved')), broken], 7)).toBeUndefined()
    expect(enabledAt([on, broken], 8)).toBeUndefined()
    expect(enabledAt([broken], 7)).toBeUndefined()
  }
})

it('an auto-merge cause this build does not know counts as a takeover, whatever its detail and text', () => {
  const on = f(confirmedEvent(7, HEAD))
  const unknown = {
    ...on,
    cause: 'auto_merge_paused' as never,
    text: 'auto-merge disabled on PR #7 at abc1234: x',
  }
  expect(settled([unknown], 7, HEAD)).toBe('pull request')
  expect(enabledAt([on, unknown], 7)).toEqual({ head: HEAD, confirmed: true })
  // any other unknown cause is none: the text says what the entry is
  const other = { ...unknown, cause: 'paused' as never }
  expect(settled([other], 7, HEAD)).toBe('head')
  expect(enabledAt([on, other], 7)).toBeUndefined()
})

it('a head left to a human, or a pull request whose auto-merge someone turned off, is settled', () => {
  const head = HEAD
  expect(settled([], 7, head)).toBeUndefined()
  // an interrupted request is asked again
  expect(settled([f(interruptedEvent(7, head))], 7, head)).toBeUndefined()
  for (const t of [
    disabledEvent(7, head, 'decision'),
    notEnabledEvent(7, head, 'no', true),
    leftEvent(7, head, 'CLEAN'),
  ]) {
    expect(settled([f(t)], 7, head)).toBe('head')
    // another head is decided anew
    expect(settled([f(t)], 7, 'f'.repeat(40))).toBeUndefined()
  }
  // turned off on GitHub: never again on this pull request, whatever the head
  expect(settled([f(humanOffEvent(7, head))], 7, 'f'.repeat(40))).toBe('pull request')
  expect(settled([f(humanOffEvent(7, head))], 8, head)).toBeUndefined()
})

it('a person on the pull request: a head the factory did not push, then a comment, then a review; never a bot or the factory', () => {
  const head = 'c'.repeat(40)
  const comment = (author: string, over: Partial<PrComment> = {}): PrComment => ({
    id: 1,
    source: 'comment',
    author,
    association: 'NONE',
    body: 'hi',
    ...over,
  })
  const none = { head, pushed: true, self: 'tiller', comments: [], reviews: [] }
  expect(humanOnPr(none)).toBeUndefined()
  expect(humanOnPr({ ...none, pushed: undefined })).toBeUndefined()
  expect(humanOnPr({ ...none, pushed: false })).toBe(
    'the head ccccccc was not pushed by the factory',
  )
  const bots = [comment('tiller'), comment('renovate[bot]'), comment('app', { bot: true })]
  expect(humanOnPr({ ...none, comments: bots })).toBeUndefined()
  expect(humanOnPr({ ...none, comments: [...bots, comment('alice', { id: 5 })] })).toBe(
    'alice commented on the pull request (comment 5)',
  )
  expect(humanOnPr({ ...none, comments: [comment('bob', { source: 'review', id: 6 })] })).toBe(
    'bob commented on the diff (comment 6)',
  )
  expect(
    humanOnPr({
      ...none,
      reviews: [
        { id: 1, author: 'tiller', bot: false, state: 'COMMENTED' },
        { id: 2, author: 'carol', bot: false, state: 'CHANGES_REQUESTED' },
      ],
    }),
  ).toBe('carol reviewed the pull request (changes requested)')
  expect(humanEvent(7, head, 'carol reviewed the pull request (approved)', true).text).toBe(
    'auto-merge stays off on PR #7 at ccccccc: carol reviewed the pull request (approved); the factory turned its auto-merge off and does not turn it on again for this task, a human merges',
  )
})

it('a recorded human takeover settles the task for any head and any pull request number', () => {
  const head = 'c'.repeat(40)
  const said = humanEvent(7, head, 'alice commented on the pull request', false)
  const events = [f(said)]
  expect(settled(events, 7, 'd'.repeat(40))).toBe('pull request')
  expect(settled(events, 8, head)).toBe('pull request')
  // a human's own words that look like it are not the factory's entry
  expect(settled([{ actor: 'human', text: said.text }], 7, head)).toBeUndefined()
})

it('an unconfirmed auto-merge GitHub shows off: a person switched it off, GitHub never turned it on, or it cannot be told', () => {
  const since = '2026-12-01T10:00:00.000Z'
  const ev = (kind: AutoMergeEvent['kind'], at: string, actor: string | null, bot = false) => ({
    kind,
    at,
    actor,
    bot,
  })
  expect(unconfirmedOff([], since, 'tiller')).toEqual({ verdict: 'retry' })
  // before the factory asked (beyond the clock margin): another time's events
  expect(
    unconfirmedOff([ev('disabled', '2026-12-01T09:50:00Z', 'alice')], since, 'tiller'),
  ).toEqual({ verdict: 'retry' })
  expect(
    unconfirmedOff(
      [
        ev('enabled', '2026-12-01T10:00:01Z', 'tiller'),
        ev('disabled', '2026-12-01T10:01:00Z', 'alice'),
      ],
      since,
      'tiller',
    ),
  ).toEqual({ verdict: 'human', actor: 'alice' })
  // a little behind the factory's clock still counts
  expect(
    unconfirmedOff([ev('disabled', '2026-12-01T09:59:00Z', 'alice')], since, 'tiller'),
  ).toEqual({
    verdict: 'human',
    actor: 'alice',
  })
  for (const off of [
    ev('disabled', '2026-12-01T10:01:00Z', null),
    ev('disabled', '2026-12-01T10:01:00Z', 'some-app', true),
    ev('disabled', '2026-12-01T10:01:00Z', 'tiller'),
  ])
    expect(
      unconfirmedOff([ev('enabled', '2026-12-01T10:00:01Z', 'tiller'), off], since, 'tiller'),
    ).toMatchObject({ verdict: 'unsure' })
  expect(unconfirmedOff(undefined, since, 'tiller')).toEqual({
    verdict: 'unsure',
    why: "GitHub's auto-merge events could not be read",
  })
  // no event at all says GitHub never turned it on, whenever the factory asked
  expect(unconfirmedOff([], undefined, 'tiller')).toEqual({ verdict: 'retry' })
  expect(
    unconfirmedOff([ev('disabled', '2026-12-01T10:01:00Z', 'alice')], undefined, 'tiller'),
  ).toMatchObject({ verdict: 'unsure' })
})

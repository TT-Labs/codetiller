import { expect, it } from 'vitest'
import {
  autoMergeStep,
  confirmedText,
  disabledText,
  enabledAt,
  enablingText,
  humanOffText,
  humanOnPr,
  humanText,
  interruptedText,
  leftText,
  notEnabledText,
  refusedText,
  settled,
  unconfirmedOff,
} from './auto-merge.js'
import type { AutoMergeEvent, AutoMergeGate, CiStatus, PrComment } from './forge.js'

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
  expect(refusedText(7, 'abc1234', 'x', true)).toBe(
    'auto-merge refused on PR #7 at abc1234: x; the pull request stays a draft, a human merges',
  )
  expect(refusedText(7, 'abc1234', 'x', false)).toBe(
    'auto-merge refused on PR #7 at abc1234: x; a human merges',
  )
  expect(notEnabledText(7, 'abc1234', 'no', false)).toBe(
    'auto-merge not enabled on PR #7 at abc1234: GitHub refused (no); a human merges',
  )
})

const f = (text: string, actor = 'factory') => ({ actor, text })

it("the head the factory's own auto-merge is for: from the moment it asks, until it is off", () => {
  expect(enabledAt([], 7)).toBeUndefined()
  // asked, no answer recorded (a crash): still the factory's, not confirmed
  const asking = f(enablingText(7, 'abc1234'))
  expect(enabledAt([asking], 7)).toEqual({ head: 'abc1234', confirmed: false })
  const on = f('auto-merge enabled on PR #7 at abc1234 (squash): …')
  expect(enabledAt([asking, on], 7)).toEqual({ head: 'abc1234', confirmed: true })
  // GitHub showed it on after an interruption: confirmed
  expect(enabledAt([asking, f(confirmedText(7, 'abc1234'))], 7)).toEqual({
    head: 'abc1234',
    confirmed: true,
  })
  // another pull request, or a human's words, say nothing
  expect(enabledAt([on], 8)).toBeUndefined()
  expect(enabledAt([f('auto-merge enabled on PR #7 at abc1234', 'human')], 7)).toBeUndefined()
  // each way it ends
  for (const off of [
    disabledText(7, 'abc1234', 'moved'),
    notEnabledText(7, 'abc1234', 'no', false),
    interruptedText(7, 'abc1234'),
    humanOffText(7, 'abc1234'),
    leftText(7, 'abc1234', 'CLEAN'),
  ])
    expect(enabledAt([asking, f(off)], 7)).toBeUndefined()
  expect(
    enabledAt([on, f(disabledText(7, 'abc1234', 'moved')), f(enablingText(7, 'def5678'))], 7),
  ).toEqual({ head: 'def5678', confirmed: false })
})

it('a head left to a human, or a pull request whose auto-merge someone turned off, is settled', () => {
  const head = `abc1234${'0'.repeat(33)}`
  expect(settled([], 7, head)).toBeUndefined()
  // an interrupted request is asked again
  expect(settled([f(interruptedText(7, head))], 7, head)).toBeUndefined()
  for (const t of [
    disabledText(7, head, 'decision'),
    notEnabledText(7, head, 'no', true),
    leftText(7, head, 'CLEAN'),
  ]) {
    expect(settled([f(t)], 7, head)).toBe('head')
    // another head is decided anew
    expect(settled([f(t)], 7, 'f'.repeat(40))).toBeUndefined()
  }
  // turned off on GitHub: never again on this pull request, whatever the head
  expect(settled([f(humanOffText(7, head))], 7, 'f'.repeat(40))).toBe('pull request')
  expect(settled([f(humanOffText(7, head))], 8, head)).toBeUndefined()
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
  expect(humanText(7, head, 'carol reviewed the pull request (approved)', true)).toBe(
    'auto-merge stays off on PR #7 at ccccccc: carol reviewed the pull request (approved); the factory turned its auto-merge off and does not turn it on again for this task, a human merges',
  )
})

it('a recorded human takeover settles the task for any head and any pull request number', () => {
  const head = 'c'.repeat(40)
  const events = [
    { actor: 'factory', text: humanText(7, head, 'alice commented on the pull request', false) },
  ]
  expect(settled(events, 7, 'd'.repeat(40))).toBe('pull request')
  expect(settled(events, 8, head)).toBe('pull request')
  // a human's own words that look like it are not the factory's entry
  expect(settled([{ actor: 'human', text: events[0]?.text }], 7, head)).toBeUndefined()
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

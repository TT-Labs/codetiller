import { expect, it } from 'vitest'
import {
  autoMergeStep,
  confirmedText,
  disabledText,
  enabledAt,
  enablingText,
  humanOffText,
  interruptedText,
  leftText,
  notEnabledText,
  refusedText,
  settled,
} from './auto-merge.js'
import type { AutoMergeGate, CiStatus } from './forge.js'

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

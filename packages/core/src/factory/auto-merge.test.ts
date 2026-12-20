import { expect, it } from 'vitest'
import { autoMergeStep, enabledAt } from './auto-merge.js'
import type { AutoMergeGate, CiStatus } from './forge.js'

const gate = (over: Partial<AutoMergeGate> = {}): AutoMergeGate => ({
  branch: 'main',
  allowed: true,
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

it('refuses without allow_auto_merge or without a required check, with the reason', () => {
  const off = 'the repository does not allow auto-merge (allow_auto_merge is off)'
  expect(autoMergeStep(gate({ allowed: off }), ci(['ci']))).toEqual({ action: 'refuse', why: off })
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

it("the head the factory's own auto-merge is for, until it turned it off", () => {
  const e = (text: string, actor = 'factory') => ({ actor, text })
  expect(enabledAt([], 7)).toBeUndefined()
  const on = e('auto-merge enabled on PR #7 at abc1234 (squash): …')
  expect(enabledAt([on], 7)).toBe('abc1234')
  // another pull request, or a human's words, say nothing
  expect(enabledAt([on], 8)).toBeUndefined()
  expect(enabledAt([e('auto-merge enabled on PR #7 at abc1234', 'human')], 7)).toBeUndefined()
  expect(enabledAt([on, e('auto-merge disabled on PR #7 at abc1234: moved')], 7)).toBeUndefined()
  expect(
    enabledAt(
      [
        on,
        e('auto-merge disabled on PR #7 at abc1234: moved'),
        e('auto-merge enabled on PR #7 at def5678 (squash)'),
      ],
      7,
    ),
  ).toBe('def5678')
})

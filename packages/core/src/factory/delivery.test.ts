import { expect, it } from 'vitest'
import { afterPrSkip, answersSentFindings, budgetSpentWithin, provenRules } from './delivery.js'
import type { WorkEvent } from './model.js'
import { REVIEW_DEFAULTS } from './review.js'

let id = 0
const ev = (
  actor: WorkEvent['actor'],
  kind: WorkEvent['kind'],
  text: string | null = null,
  run_id: string | null = null,
  cause: WorkEvent['cause'] = null,
): WorkEvent => ({
  id: ++id,
  item_id: 'T',
  at: '2026-12-01T00:00:00Z',
  actor,
  kind,
  text,
  run_id,
  verdict: null,
  person: null,
  cause,
})

const BY_HAND = 'findings of the second reader sent to the agent by hand: 1 concern ([quality] x)'
const run1 = () => [ev('human', 'enqueued'), ev('factory', 'run_started', 'run 1', 'r1')]
const run2 = () => ev('factory', 'run_started', 'run 2', 'r2')

it('a run is a round only when findings sent to the agent queued it, and nothing else did', () => {
  // findings a person sent
  expect(
    answersSentFindings(
      [
        ...run1(),
        ev('human', 'message', 'A human sends…'),
        ev('human', 'enqueued', BY_HAND, null, 'findings_by_hand'),
        run2(),
      ],
      'r2',
    ),
  ).toBe(true)
  // the factory's automatic round
  const auto = 'second reader: 1 concern ([quality] x) sent to the agent (round 1 of 1)'
  expect(
    answersSentFindings(
      [
        ...run1(),
        ev('factory', 'message', 'A second reader…'),
        ev('factory', 'enqueued', auto, null, 'review_round'),
        run2(),
      ],
      'r2',
    ),
  ).toBe(true)
  // a human message (or a /tiller comment) on top of them: read in full
  expect(
    answersSentFindings(
      [
        ...run1(),
        ev('human', 'message', 'A human sends…'),
        ev('human', 'enqueued', BY_HAND, null, 'findings_by_hand'),
        ev('human', 'message', 'and rename it'),
        run2(),
      ],
      'r2',
    ),
  ).toBe(false)
  // a human message, a CI failure, a base update
  for (const queued of [
    () => [ev('human', 'message', 'rename it'), ev('human', 'enqueued')],
    () => [
      ev('factory', 'message', 'CI failed: …'),
      ev('factory', 'enqueued', 'CI failed on PR #1'),
    ],
    () => [ev('factory', 'enqueued', 'update from main')],
  ]) {
    const before = run1()
    expect(answersSentFindings([...before, ...queued(), run2()], 'r2')).toBe(false)
  }
  // a retry: nothing queued it since the run before
  expect(
    answersSentFindings(
      [
        ...run1(),
        ev('human', 'message', 'A human sends…'),
        ev('human', 'enqueued', BY_HAND, null, 'findings_by_hand'),
        ev('factory', 'run_started', 'run 2', 'r2'),
        ev('factory', 'run_started', 'run 3', 'r3'),
      ],
      'r3',
    ),
  ).toBe(false)
  // the entries are told by their cause, not their text: the same text without it is no round,
  // and the deep reader's findings sent by hand are read in full
  for (const [actor, text, cause] of [
    ['human', BY_HAND, null],
    ['factory', auto, null],
    [
      'human',
      'findings of the deep reader sent to the agent by hand: 1 concern',
      'deep_findings_by_hand',
    ],
    ['factory', BY_HAND, 'findings_by_hand'],
    ['human', auto, 'review_round'],
  ] as const)
    expect(
      answersSentFindings(
        [
          ...run1(),
          ev(actor, 'message', 'findings…'),
          ev(actor, 'enqueued', text, null, cause),
          run2(),
        ],
        'r2',
      ),
    ).toBe(false)
  // whatever the entry says, its cause makes it a round
  expect(
    answersSentFindings(
      [
        ...run1(),
        ev('factory', 'message', 'findings…'),
        ev('factory', 'enqueued', 'findings went back', null, 'review_round'),
        run2(),
      ],
      'r2',
    ),
  ).toBe(true)
  // the first run, and a run not on the timeline
  expect(answersSentFindings(run1(), 'r1')).toBe(false)
  expect(answersSentFindings(run1(), 'nope')).toBe(false)
})

it('a run the rate limit cut off since the last run: its messages and an open merge reach this run, so it is no round', () => {
  // PR open; `/tiller do X` queues run B, the rate limit cuts it off (until FAILED); a person
  // sends the old reading's findings, run C carries "do X" too
  const doX = () => [
    ...run1(),
    ev('human', 'message', 'do X'),
    ev('human', 'enqueued', 'PR comment'),
    ev('factory', 'run_started', 'run 2', 'rB'),
    ev('factory', 'state', 'model API rate limit on m …', 'rB'),
    ev('human', 'message', 'A human sends…'),
    ev('human', 'enqueued', BY_HAND, null, 'findings_by_hand'),
    ev('factory', 'run_started', 'run 3', 'rC'),
  ]
  expect(answersSentFindings(doX(), 'rC', new Set(['rB']))).toBe(false)
  // an `/tiller update` whose merge the cut-off run left open: the base's changes are in C's diff
  const update = [
    ...run1(),
    ev('factory', 'enqueued', 'update from main: conflicts in a.ts'),
    ev('factory', 'run_started', 'run 2', 'rB'),
    ev('factory', 'state', 'model API rate limit on m …', 'rB'),
    ev('human', 'message', 'A human sends…'),
    ev('human', 'enqueued', BY_HAND, null, 'findings_by_hand'),
    ev('factory', 'run_started', 'run 3', 'rC'),
  ]
  expect(answersSentFindings(update, 'rC', new Set(['rB']))).toBe(false)
  // the findings run itself cut off: its retry is read in full too
  const retried = [
    ...run1(),
    ev('human', 'message', 'A human sends…'),
    ev('human', 'enqueued', BY_HAND, null, 'findings_by_hand'),
    ev('factory', 'run_started', 'run 2', 'rB'),
    ev('factory', 'state', 'model API rate limit on m …', 'rB'),
    ev('factory', 'run_started', 'run 3', 'rC'),
  ]
  expect(answersSentFindings(retried, 'rC', new Set(['rB']))).toBe(false)
  // two sends before the run, nothing cut off: still a round
  expect(
    answersSentFindings(
      [
        ...run1(),
        ev('human', 'message', 'A human sends…'),
        ev('human', 'enqueued', BY_HAND, null, 'findings_by_hand'),
        ev('human', 'message', 'A human sends…'),
        ev('human', 'enqueued', BY_HAND, null, 'findings_by_hand'),
        run2(),
      ],
      'r2',
      new Set(),
    ),
  ).toBe(true)
})

it('proven findings carried past their reading: none with prove_after_fix off, else as prove_every_head says', () => {
  expect(provenRules(REVIEW_DEFAULTS)).toEqual({ afterFix: true, everyHead: true })
  expect(provenRules({ ...REVIEW_DEFAULTS, prove_every_head: false })).toEqual({
    afterFix: true,
    everyHead: false,
  })
  // off: nothing is carried, a reading's own proofs still count at its head (fix-round.ts)
  expect(provenRules({ ...REVIEW_DEFAULTS, prove_after_fix: false })).toMatchObject({
    afterFix: false,
  })
})

it('the review budget within a round: spent once what was spent reaches it, only while the loop runs before the pull request', () => {
  const loop = { ...REVIEW_DEFAULTS, enabled: true, fix: 'auto' as const, budget_usd: 1 }
  const at = { prOpen: false, spent: 0.6, extra: 0, rounds: 1 }
  expect(budgetSpentWithin(loop, at)).toBe(false)
  // the reading under way counts: its first try's cost reaches the budget
  expect(budgetSpentWithin(loop, { ...at, extra: 0.4 })).toBe(true)
  expect(budgetSpentWithin(loop, { ...at, spent: 1.2 })).toBe(true)
  // the pull request is open, or there is no loop: no cap here
  expect(budgetSpentWithin(loop, { ...at, spent: 1.2, prOpen: true })).toBe(false)
  expect(budgetSpentWithin({ ...loop, fix: 'off' }, { ...at, spent: 1.2 })).toBe(false)
  expect(budgetSpentWithin({ ...loop, enabled: false }, { ...at, spent: 1.2 })).toBe(false)
  // budget 0: no round starts, so nothing to cap: the first readings are made, whatever they cost
  expect(budgetSpentWithin({ ...loop, budget_usd: 0 }, { ...at, spent: 0 })).toBe(false)
  expect(budgetSpentWithin({ ...loop, budget_usd: 0 }, { ...at, spent: 0, extra: 0.01 })).toBe(
    false,
  )
  expect(budgetSpentWithin({ ...loop, budget_usd: 0 }, { ...at, spent: 2 })).toBe(false)
  // a budget below a round's expected cost (round_cost_usd, default 1): no round can start on a
  // task without one, so nothing to cap either; once a round ran (settings changed), the cap holds
  const low = { ...loop, budget_usd: 0.5 }
  expect(budgetSpentWithin(low, { ...at, spent: 0.6, rounds: 0 })).toBe(false)
  expect(budgetSpentWithin(low, { ...at, spent: 0.6, rounds: 1 })).toBe(true)
  expect(budgetSpentWithin({ ...low, round_cost_usd: 0.4 }, { ...at, spent: 0.6, rounds: 0 })).toBe(
    true,
  )
  // at round_cost_usd exactly, a round could start: the cap holds
  expect(budgetSpentWithin({ ...loop, round_cost_usd: 1 }, { ...at, spent: 1, rounds: 0 })).toBe(
    true,
  )
})

it('after the pull request opens: a head is not read once the readings since reach the cap, nor a clean base update with the skip on', () => {
  const settings = { after_pr_budget_usd: 2, skip_base_update_readings: false }
  const at = (spent: number, baseUpdate = false) => ({ baseUpdate, spent: () => spent })
  expect(afterPrSkip(settings, at(0))).toBeUndefined()
  expect(afterPrSkip(settings, at(1.99))).toBeUndefined()
  // a base update is read as any head while the skip is off
  expect(afterPrSkip(settings, at(1.99, true))).toBeUndefined()
  // reached, not only passed: the reading that crossed the cap was the last one
  expect(afterPrSkip(settings, at(2))).toBe(
    'review.after_pr_budget_usd ($2.00) is spent for this task ($2.00 of readings since the pull request opened)',
  )
  expect(afterPrSkip(settings, at(2.345, true))).toMatch(
    /^review\.after_pr_budget_usd \(\$2\.00\) is spent for this task \(\$2\.35 /,
  )
  // 0: nothing is read after the pull request opens
  expect(afterPrSkip({ ...settings, after_pr_budget_usd: 0 }, at(0))).toMatch(
    /after_pr_budget_usd \(\$0\.00\)/,
  )
  // the skip: only a clean base update, whatever is left of the cap
  const skip = { ...settings, skip_base_update_readings: true }
  expect(afterPrSkip(skip, at(0, true))).toBe(
    'review.skip_base_update_readings is on, and this head is a clean update from the base branch',
  )
  expect(afterPrSkip(skip, at(0))).toBeUndefined()
})

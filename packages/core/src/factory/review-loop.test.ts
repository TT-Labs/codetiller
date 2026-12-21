import { expect, it } from 'vitest'
import { Store } from '../store/store.js'
import { WorkItems } from './items.js'
import { REVIEW_DEFAULTS, type ReviewFinding, resolveReview } from './review.js'
import {
  answeredOutcome,
  type Candidate,
  counts,
  findingKey,
  loopSection,
  nextRound,
  parseFindingAnswers,
} from './review-loop.js'

const f = (title: string, over: Partial<ReviewFinding> = {}): ReviewFinding => ({
  kind: 'quality',
  weight: 'change',
  file: 'a.ts',
  title,
  detail: '',
  scenario: undefined,
  ...over,
})

const c = (finding: ReviewFinding, proven = false): Candidate => ({
  reader: 'second',
  finding,
  reading: 'rv-1',
  index: 0,
  proven,
})

it('a finding counts by its failing case or its proof; with counts: all, every one the level sends', () => {
  expect(counts(f('a', { scenario: '[] → 1' }), false, 'evidence')).toBe(true)
  expect(counts(f('a'), true, 'evidence')).toBe(true)
  // a concern by weight alone, or one whose case is none, is an idea: it starts no round
  expect(counts(f('a'), false, 'evidence')).toBe(false)
  expect(counts(f('a', { scenario: null }), false, 'evidence')).toBe(false)
  expect(counts(f('a', { weight: 'note' }), false, 'all')).toBe(true)
})

it('the same words are the same finding: reader, file and title, case and spaces aside, not the detail', () => {
  const k = findingKey('second', f('Off  by one'))
  expect(findingKey('second', f('off by one ', { detail: 'still open after the round: x' }))).toBe(
    k,
  )
  expect(findingKey('deep', f('off by one'))).not.toBe(k)
  expect(findingKey('second', f('off by one', { file: 'b.ts' }))).not.toBe(k)
  expect(findingKey('second', f('off by two'))).not.toBe(k)
})

it("the agent's answers by number: fixed with a test, refused with a reason", () => {
  const a = parseFindingAnswers(
    [
      'Done.',
      '',
      'Fixed finding 1: `src/a.test.ts`',
      '- Fixed finding #2: test/b_test.go.',
      '> Fixed finding 4',
      '* Refuse finding 3: the task asks for 10',
      'Refused finding 5:   out of scope ',
      'I fixed finding 6 by the way',
    ].join('\n'),
  )
  expect([...a.fixed]).toEqual([
    [1, 'src/a.test.ts'],
    [2, 'test/b_test.go'],
    [4, null],
  ])
  expect([...a.refused]).toEqual([
    [3, 'the task asks for 10'],
    [5, 'out of scope'],
  ])
  expect(parseFindingAnswers('')).toEqual({ fixed: new Map(), refused: new Map() })
})

it('the loop goes on while a finding counts, and stops at the round limit, the budget, a halt', () => {
  const settings = { ...REVIEW_DEFAULTS, counts: 'evidence' as const }
  const real = c(f('real', { scenario: 'x → y' }))
  const idea = c(f('idea'))
  const base = {
    settings,
    candidates: [real, idea],
    refused: new Set<string>(),
    rounds: 0,
    spent: 0,
  }
  expect(nextRound(base)).toEqual({ send: [real] })
  // a proven finding counts without words
  expect(nextRound({ ...base, candidates: [c(f('p'), true)] })).toMatchObject({
    send: [{ proven: true }],
  })
  expect(nextRound({ ...base, candidates: [idea] })).toEqual({ stop: 'no_findings' })
  expect(nextRound({ ...base, candidates: [], readerFailed: true })).toEqual({
    stop: 'reader_failed',
  })
  // refused: never sent again
  expect(nextRound({ ...base, refused: new Set([findingKey('second', real.finding)]) })).toEqual({
    stop: 'no_findings',
  })
  expect(nextRound({ ...base, rounds: 2 })).toEqual({ stop: 'max_rounds' })
  expect(nextRound({ ...base, spent: 3 })).toEqual({ stop: 'budget' })
  expect(nextRound({ ...base, spent: 2.99 })).toEqual({ send: [real] })
  expect(nextRound({ ...base, halted: 'no_change' })).toEqual({ stop: 'no_change' })
  expect(nextRound({ ...base, halted: 'verification_failed' })).toEqual({
    stop: 'verification_failed',
  })
  expect(nextRound({ ...base, settings: { ...settings, counts: 'all' } })).toEqual({
    send: [real, idea],
  })
})

it("a sent finding's outcome: the refusal first, then a proof's rerun, then the reader's word", () => {
  expect(answeredOutcome({ refusal: 'no', proofPassed: true, stillRaised: false })).toEqual({
    outcome: 'refused',
    reason: 'no',
  })
  expect(answeredOutcome({ proofPassed: true, stillRaised: true })).toMatchObject({
    outcome: 'fixed',
  })
  expect(answeredOutcome({ proofPassed: false, stillRaised: false })).toMatchObject({
    outcome: 'open',
  })
  expect(answeredOutcome({ stillRaised: false })).toMatchObject({ outcome: 'fixed' })
  expect(answeredOutcome({ stillRaised: true })).toMatchObject({ outcome: 'open' })
  expect(answeredOutcome({})).toEqual({
    outcome: 'open',
    reason: 'the answer was not read: the reader failed',
  })
})

it('a repository cannot raise the budget of its review rounds', () => {
  expect(() => resolveReview(REVIEW_DEFAULTS, 'review: { budget_usd: 100 }\n')).toThrow(
    /budget_usd is a setting of the factory's tiller\.yaml/,
  )
  expect(resolveReview(REVIEW_DEFAULTS, 'review: { counts: all, max_rounds: 1 }\n')).toMatchObject({
    counts: 'all',
    max_rounds: 1,
    budget_usd: 3,
  })
})

it('the store keeps rounds, findings and the stop; a refused finding stays refused, open and refused come first', () => {
  const store = new Store(':memory:', '/tmp/unused')
  const items = new WorkItems(store)
  const t = items.create({
    title: 't',
    body: 'b',
    repo: 'o/r',
    dataset: 'ds',
    config: 'c0',
    base_commit: 'abc',
    source: 'manual',
    external_url: null,
  })
  const loops = items.loops
  expect(loops.summary(t.id)).toBeUndefined()
  items.pulls.addReview({
    run_id: 'rv-1',
    item_id: t.id,
    head: 'h1',
    verdict: 'concerns',
    report: null,
    cost_usd: 0.25,
    turns: 1,
    duration_s: 1,
  })
  loops.addRound(t.id, 1, 'h1')
  expect(loops.open(t.id)).toMatchObject({ n: 1, state: 'sent' })
  const sent = { reader: 'second' as const, reading: 'rv-1', index: 0 }
  loops.setFinding(
    t.id,
    { ...sent, finding: f('fixed one', { scenario: 'a → b' }) },
    {
      counts: true,
      outcome: 'sent',
      round: 1,
      number: 2,
    },
  )
  loops.setFinding(
    t.id,
    { ...sent, index: 1, finding: f('refused one', { scenario: 'c → d' }) },
    {
      counts: true,
      outcome: 'sent',
      round: 1,
      number: 1,
    },
  )
  expect(loops.sentIn(t.id, 1).map((x) => x.number)).toEqual([1, 2])
  loops.answer(t.id, 1, 'run-2', 'h2', 'answered')
  expect(loops.open(t.id)).toBeUndefined()
  loops.setOutcome(t.id, findingKey('second', f('fixed one')), 'fixed', { test: 'a.test.ts' })
  loops.setOutcome(t.id, findingKey('second', f('refused one')), 'refused', { reason: 'no' })
  // raised again in the same words: stays refused, with the agent's reason
  loops.setFinding(
    t.id,
    { ...sent, finding: f('Refused  one', { detail: 'again' }) },
    {
      counts: true,
      outcome: 'open',
      reason: 'not sent',
    },
  )
  loops.setFinding(
    t.id,
    { ...sent, index: 2, finding: f('style', { weight: 'note' }) },
    {
      counts: false,
      outcome: 'note',
    },
  )
  expect(loops.refused(t.id)).toEqual(new Set([findingKey('second', f('refused one'))]))
  loops.setStop(t.id, 'h2', 'no_findings')
  const s = loops.summary(t.id)
  expect(s?.findings.map((x) => [x.title, x.outcome, x.reason])).toEqual([
    // the row keeps the words it was first sent in
    ['refused one', 'refused', 'no'],
    ['fixed one', 'fixed', null],
    ['style', 'note', null],
  ])
  expect(s?.stop).toMatchObject({ stop: 'no_findings', rounds: 1, cost_usd: 0.25 })
  expect(s?.rounds).toMatchObject([{ n: 1, run_id: 'run-2', answer_head: 'h2', run_cost_usd: 0 }])
  if (!s) throw new Error('no loop')
  const text = loopSection({ ...s, stop: s.stop ?? undefined })
  expect(text).toContain('1 round with the agent · $0.25 for readings and round runs · stopped:')
  expect(text).toContain('- round 1: findings of h1 → h2 (answered), run $0.00, readings $0.00')
  expect(text.indexOf('**refused**')).toBeLessThan(text.indexOf('**fixed**'))
  expect(text).toContain(
    '- **fixed** in round 1 [second reader, quality] `a.ts` fixed one, test `a.test.ts`',
  )
  expect(text).toContain('### Notes that did not start a round')
  expect(loopSection({ rounds: [], findings: [], cost_usd: 0 })).toBe('')
  store.close()
})

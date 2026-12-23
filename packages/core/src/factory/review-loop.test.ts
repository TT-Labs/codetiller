import { expect, it } from 'vitest'
import { Store } from '../store/store.js'
import { checkEventRows } from './event-rows.testing.js'
import { WorkItems } from './items.js'
import {
  REVIEW_DEFAULTS,
  type ReviewFinding,
  ROUND_COST_DEFAULT,
  resolveReview,
  roundCost,
} from './review.js'
import {
  answeredOutcome,
  type Candidate,
  counts,
  countsNow,
  expectedRoundCost,
  LINE_SLACK,
  loopSection,
  matchFindings,
  nextRound,
  parseFindingAnswers,
  raisedIn,
  reopenedText,
  reopenReason,
  rowsOf,
  titleKey,
  toReopen,
} from './review-loop.js'

checkEventRows()

const f = (title: string, over: Partial<ReviewFinding> = {}): ReviewFinding => ({
  kind: 'quality',
  weight: 'change',
  file: 'a.ts',
  title,
  detail: '',
  scenario: undefined,
  ...over,
})

const c = (finding: ReviewFinding, over: Partial<Candidate> = {}): Candidate => ({
  reader: 'second',
  finding: { ...finding, id: finding.id ?? 1 },
  reading: 'rv-1',
  proven: false,
  ...over,
})

const evidence = { counts: 'evidence' as const, classify: 'scenario' as const }

it('a finding counts by its failing case, its proof, or a weight that is the evidence asked for', () => {
  expect(counts(f('a', { scenario: '[] → 1' }), false, evidence)).toBe(true)
  expect(counts(f('a'), true, evidence)).toBe(true)
  // the second reader's concern by weight alone, or one whose case is none: an idea, no round
  expect(counts(f('a'), false, evidence)).toBe(false)
  expect(counts(f('a', { scenario: null }), false, evidence)).toBe(false)
  // the deep reader's concern counts unproven (deep_prove off, a proof that did not compile)
  expect(counts(f('a', { scenario: null }), false, evidence, 'deep')).toBe(true)
  expect(counts(f('a', { weight: 'note', scenario: null }), false, evidence, 'deep')).toBe(false)
  // classify: weight asks for no failing case: the reader's weight decides, as before
  const weight = { ...evidence, classify: 'weight' as const }
  expect(counts(f('a'), false, weight)).toBe(true)
  expect(counts(f('a', { weight: 'note', kind: 'verification' }), false, weight)).toBe(true)
  expect(counts(f('a', { weight: 'note' }), false, weight)).toBe(false)
  expect(counts(f('a', { weight: 'note' }), false, { ...evidence, counts: 'all' })).toBe(true)
  // a stored finding that counted and is still open counts again, unproven by a round reading
  const open = c(f('a', { weight: 'note' }), { row: { id: 1, outcome: 'open', counts: true } })
  expect(countsNow(open, evidence)).toBe(true)
  expect(countsNow({ ...open, row: { id: 1, outcome: 'fixed', counts: true } }, evidence)).toBe(
    false,
  )
})

it('the same finding: reader, file and title (case and spaces aside, not the detail), and the nearest line within the slack', () => {
  const k = titleKey('second', f('Off  by one'))
  expect(titleKey('second', f('off by one ', { detail: 'still open after the round: x' }))).toBe(k)
  expect(titleKey('deep', f('off by one'))).not.toBe(k)
  expect(titleKey('second', f('off by one', { file: 'b.ts' }))).not.toBe(k)
  const row = (line: number | null) => ({ key: titleKey('second', f('missing check')), line })
  // two findings of one title in one file, lines 3 and 9: two rows, each matched to its own
  const rows = [row(3), row(9)]
  const later = [f('Missing check', { line: 11 }), f('missing check', { line: 4 })]
  expect(matchFindings(rows, 'second', later)).toEqual([rows[1], rows[0]])
  // one row is matched once per reading
  expect(
    matchFindings([row(3)], 'second', [
      f('missing check', { line: 3 }),
      f('missing check', { line: 4 }),
    ]),
  ).toEqual([row(3), undefined])
  // further than the slack: another finding
  expect(matchFindings([row(3)], 'second', [f('missing check', { line: 4 + LINE_SLACK })])).toEqual(
    [undefined],
  )
  // a line on one side only: the words decide
  expect(matchFindings([row(null)], 'second', [f('missing check', { line: 7 })])).toEqual([
    row(null),
  ])
  expect(matchFindings([row(3)], 'deep', [f('missing check', { line: 3 })])).toEqual([undefined])
})

it('a reading still raises a finding of the loop when it has a finding of its id, whatever its words or place', () => {
  const later = [f('other', { id: 4 }), f('Missing check, reworded', { id: 7, line: 40 })]
  expect(raisedIn({ finding_id: 7 }, later)).toBe(true)
  expect(raisedIn({ finding_id: 5 }, later)).toBe(false)
  expect(rowsOf([{ finding_id: 7 }, { finding_id: 4 }], later)).toEqual([
    { finding_id: 4 },
    { finding_id: 7 },
  ])
})

it('a round does not start when what was spent plus its expected cost would cross the budget', () => {
  const settings = { ...REVIEW_DEFAULTS, budget_usd: 3 }
  const real = c(f('real', { scenario: 'x → y' }))
  const base = { settings, candidates: [real], rounds: 0, spent: 1.5, expected: 1 }
  expect(nextRound(base)).toEqual({ send: [real] })
  // exactly at the budget: it may end there
  expect(nextRound({ ...base, spent: 2 })).toEqual({ send: [real] })
  expect(nextRound({ ...base, spent: 2.01 })).toEqual({ stop: 'budget' })
  expect(nextRound({ ...base, expected: 1.6 })).toEqual({ stop: 'budget' })
  // budget 0: no round starts, also one expected to cost nothing (a local model)
  expect(
    nextRound({ ...base, settings: { ...settings, budget_usd: 0 }, spent: 0, expected: 0 }),
  ).toEqual({ stop: 'budget' })
})

it("a round's expected cost: the mean of the task's earlier rounds, else the setting", () => {
  expect(expectedRoundCost([], 1)).toBe(1)
  expect(expectedRoundCost([], roundCost(REVIEW_DEFAULTS))).toBe(ROUND_COST_DEFAULT)
  expect(roundCost({ round_cost_usd: 0.4 })).toBe(0.4)
  expect(
    expectedRoundCost(
      [
        { run_cost_usd: 1, readings_cost_usd: 0.5 },
        { run_cost_usd: 0.3, readings_cost_usd: 0.2 },
      ],
      9,
    ),
  ).toBe(1)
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

it("the agent's answers are read in the shapes Markdown gives them", () => {
  const a = parseFindingAnswers(
    [
      '1. Fixed finding 1: `src/a.test.ts`',
      '2) **Refuse finding 2**: the task asks for 10',
      '`Fixed finding 3: ./src/c.test.ts`',
      '**Fixed finding 4:** added `/workspace/src/d.test.ts:12`.',
      '- **Refuse finding 5: out of scope**',
      'Refuse finding 6 - the caller checks it',
      '- Fix finding 10 - not yet, will do later',
      'Fixed finding 11 - src/e.test.ts',
      'Fixed finding 12 — added `f_test.go`',
      '`Refuse finding 7: `x` is never null`',
      '- Fixed finding 8.',
      'Fixed finding 9-10 were easy',
    ].join('\n'),
  )
  expect([...a.fixed]).toEqual([
    [1, 'src/a.test.ts'],
    [3, 'src/c.test.ts'],
    [4, 'src/d.test.ts'],
    [11, 'src/e.test.ts'],
    [12, 'f_test.go'],
  ])
  expect([...a.refused]).toEqual([
    [2, 'the task asks for 10'],
    [5, 'out of scope'],
    [7, '`x` is never null'],
  ])
})

it("underscores of a test's path are the path's own, in backticks or not", () => {
  const a = parseFindingAnswers(
    [
      'Fixed finding 1: `__tests__/a.test.ts`',
      'Fixed finding 2: `src/__snapshots__`',
      '- **Fixed finding 3:** `_internal/a_test.py`',
      'Fixed finding 4: __tests__/b.test.ts.',
      'Fixed finding 5: **src/__mocks__**',
    ].join('\n'),
  )
  expect([...a.fixed]).toEqual([
    [1, '__tests__/a.test.ts'],
    [2, 'src/__snapshots__'],
    [3, '_internal/a_test.py'],
    [4, '__tests__/b.test.ts'],
    [5, 'src/__mocks__'],
  ])
})

it('the loop goes on while a finding counts, and stops at the round limit, the budget, a halt', () => {
  const settings = { ...REVIEW_DEFAULTS, counts: 'evidence' as const }
  const real = c(f('real', { scenario: 'x → y' }))
  const idea = c(f('idea'))
  const base = { settings, candidates: [real, idea], rounds: 0, spent: 0, expected: 0 }
  expect(nextRound(base)).toEqual({ send: [real] })
  // a proven finding counts without words
  expect(nextRound({ ...base, candidates: [c(f('p'), { proven: true })] })).toMatchObject({
    send: [{ proven: true }],
  })
  expect(nextRound({ ...base, candidates: [idea] })).toEqual({ stop: 'no_findings' })
  expect(nextRound({ ...base, candidates: [], readerFailed: true })).toEqual({
    stop: 'reader_failed',
  })
  // the same finding, refused: never sent again
  const refused = { ...real, row: { id: 1, outcome: 'refused' as const, counts: true } }
  expect(nextRound({ ...base, candidates: [refused, idea] })).toEqual({ stop: 'no_findings' })
  // a later finding of the same title that is not the same finding has no row: it counts
  expect(nextRound({ ...base, candidates: [refused, real] })).toEqual({ send: [real] })
  expect(nextRound({ ...base, rounds: 2 })).toEqual({ stop: 'max_rounds' })
  expect(nextRound({ ...base, spent: 3 })).toEqual({ stop: 'budget' })
  expect(nextRound({ ...base, spent: 2.99 })).toEqual({ send: [real] })
  expect(nextRound({ ...base, halted: 'no_change' })).toEqual({ stop: 'no_change' })
  expect(nextRound({ ...base, halted: 'budget' })).toEqual({ stop: 'budget' })
  expect(nextRound({ ...base, halted: 'verification_failed' })).toEqual({
    stop: 'verification_failed',
  })
  expect(nextRound({ ...base, settings: { ...settings, counts: 'all' } })).toEqual({
    send: [real, idea],
  })
  // classify: weight: the concern by weight goes back, as before the loop
  expect(nextRound({ ...base, settings: { ...settings, classify: 'weight' } })).toEqual({
    send: [real, idea],
  })
})

it("a sent finding's outcome: the refusal first, then a proof's rerun, then the reader's word and the named test", () => {
  const tested = { path: 'a.test.ts' }
  expect(
    answeredOutcome({ refusal: 'no', proofPassed: true, stillRaised: false, test: tested }),
  ).toEqual({ outcome: 'refused', reason: 'no' })
  expect(answeredOutcome({ proofPassed: true, stillRaised: true })).toMatchObject({
    outcome: 'fixed',
  })
  expect(answeredOutcome({ proofPassed: false, stillRaised: false })).toMatchObject({
    outcome: 'open',
  })
  expect(answeredOutcome({ stillRaised: false, test: tested })).toEqual({
    outcome: 'fixed',
    reason: null,
  })
  // no longer raised, but no test of the round to show it
  expect(answeredOutcome({ stillRaised: false, test: { path: null } })).toEqual({
    outcome: 'fixed_no_test',
    reason: 'the agent named no test',
  })
  expect(
    answeredOutcome({
      stillRaised: false,
      test: { path: 'a.test.ts', problem: 'not in the round' },
    }),
  ).toEqual({ outcome: 'fixed_no_test', reason: 'not in the round' })
  expect(answeredOutcome({ stillRaised: true, test: tested })).toMatchObject({ outcome: 'open' })
  expect(answeredOutcome({})).toEqual({
    outcome: 'open',
    reason: 'the answer was not read: the reader failed',
  })
})

const fixture = () => {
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
  return { store, items, t }
}

it('the store keeps rounds, findings and the stop; a refused finding stays refused, an open one is never a note', () => {
  const { store, items, t } = fixture()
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
  /** a finding of the reading rv-1, with its id */
  const at = (id: number, finding: ReviewFinding) => ({
    reader: 'second' as const,
    reading: 'rv-1',
    finding: { ...finding, id },
  })
  const sent = { counts: true, outcome: 'sent' as const, round: 1 }
  // two findings of one title, lines 3 and 9: two rows
  const a = loops.setFinding(t.id, at(1, f('missing check', { line: 3, scenario: 'x → y' })), {
    ...sent,
    number: 1,
  })
  const b = loops.setFinding(t.id, at(2, f('missing check', { line: 9, scenario: 'z → w' })), {
    ...sent,
    number: 2,
  })
  const p = loops.setFinding(t.id, at(3, f('proven one', { line: 20 })), { ...sent, number: 3 })
  expect(new Set([a, b, p]).size).toBe(3)
  expect(loops.sentIn(t.id, 1).map((x) => [x.number, x.line])).toEqual([
    [1, 3],
    [2, 9],
    [3, 20],
  ])
  loops.answer(t.id, 1, 'run-2', 'h2', 'answered')
  expect(loops.open(t.id)).toBeUndefined()
  // the refusal of 1 is kept for 1 only; 2 is fixed
  loops.setOutcome(a, 'refused', { reason: 'the task asks for it' })
  loops.setOutcome(b, 'fixed', { test: 'a.test.ts' })
  loops.setOutcome(p, 'open', { reason: 'its test still does not pass' })
  // read again: the refused one and the open one, raised as notes; neither is taken down
  loops.setFinding(
    t.id,
    at(1, f('Missing  check', { line: 4, weight: 'note' })),
    { counts: false, outcome: 'note' },
    a,
  )
  loops.setFinding(
    t.id,
    at(3, f('proven one', { line: 21, weight: 'note' })),
    { counts: false, outcome: 'note' },
    p,
  )
  loops.setFinding(t.id, at(4, f('style', { weight: 'note' })), { counts: false, outcome: 'note' })
  expect(loops.setStop(t.id, 'h2', 'no_findings')).toBe(true)
  // a later delivery finds the loop stopped the same way: the stop keeps its time, the head moves
  store.sql.run('UPDATE work_review_loops SET at = ? WHERE item_id = ?', '2026-01-01', t.id)
  expect(loops.setStop(t.id, 'h3', 'no_findings')).toBe(false)
  expect(loops.stop(t.id)).toMatchObject({ head: 'h3', at: '2026-01-01' })
  // another reason is another stop
  expect(loops.setStop(t.id, 'h3', 'max_rounds')).toBe(true)
  expect(loops.stop(t.id)?.at).not.toBe('2026-01-01')
  loops.setStop(t.id, 'h2', 'no_findings')
  const s = loops.summary(t.id)
  expect(s?.findings.map((x) => [x.line, x.outcome, x.counts, x.reason])).toEqual([
    [21, 'open', true, 'its test still does not pass'],
    [4, 'refused', true, 'the task asks for it'],
    [9, 'fixed', true, null],
    [null, 'note', false, null],
  ])
  // each row names its finding by id
  expect(loops.findings(t.id).map((x) => x.finding_id)).toEqual([1, 2, 3, 4])
  expect(s?.stop).toMatchObject({ stop: 'no_findings', rounds: 1, cost_usd: 0.25 })
  if (!s) throw new Error('no loop')
  const text = loopSection({ ...s, stop: s.stop ?? undefined })
  expect(text).toContain('1 round with the agent · $0.25 for readings and round runs · stopped:')
  expect(text.indexOf('**open**')).toBeLessThan(text.indexOf('**refused**'))
  expect(text.indexOf('**refused**')).toBeLessThan(text.indexOf('**fixed**'))
  expect(text).toContain(
    '- **fixed** in round 1 [second reader, quality] `a.ts:9` missing check, test `a.test.ts`',
  )
  expect(text).toContain('### Notes that did not start a round')
  expect(loopSection({ rounds: [], findings: [], cost_usd: 0 })).toBe('')
  store.close()
})

it('a finding fixed without a test the round added or changed says so in the pull request', () => {
  const { store, items, t } = fixture()
  const id = items.loops.setFinding(
    t.id,
    { reader: 'deep', reading: 'rv-1', finding: { ...f('way through', { line: 2 }), id: 1 } },
    { counts: true, outcome: 'sent', round: 1, number: 1 },
  )
  items.loops.setOutcome(id, 'fixed_no_test', { reason: 'the agent named no test' })
  const s = items.loops.summary(t.id)
  if (!s) throw new Error('no loop')
  expect(loopSection({ ...s, stop: undefined })).toContain(
    '- **fixed (no test)** in round 1 [deep reader, quality] `a.ts:2` way through: the agent named no test',
  )
  store.close()
})

it('a fixed finding whose proven test fails again at a later head is open again, by its id, once', () => {
  const { store, items, t } = fixture()
  const row = (id: number, outcome: 'fixed' | 'fixed_no_test' | 'refused' | 'open' | 'sent') => {
    const r = items.loops.setFinding(
      t.id,
      { reader: 'second', reading: 'rv-1', finding: { ...f(`finding ${id}`, { line: id }), id } },
      { counts: true, outcome: 'sent', round: 1, number: id },
    )
    if (outcome !== 'sent') items.loops.setOutcome(r, outcome, { reason: 'before' })
    return r
  }
  const fixed = row(1, 'fixed')
  const noTest = row(2, 'fixed_no_test')
  row(3, 'refused')
  row(4, 'open')
  row(5, 'sent')
  const passed = row(6, 'fixed')
  const head = 'c'.repeat(40)
  const out = toReopen(
    items.loops.findings(t.id),
    [
      { finding_id: 1, outcome: 'failed' },
      // a second proof of the same finding: reopened once
      { finding_id: 1, outcome: 'errored' },
      { finding_id: 2, outcome: 'no_report' },
      { finding_id: 3, outcome: 'failed' },
      { finding_id: 4, outcome: 'failed' },
      { finding_id: 5, outcome: 'failed' },
      { finding_id: 6, outcome: 'passed' },
    ],
    head,
  )
  // a re-run that gave no result of the test (no report, not run, errored) reopens nothing
  expect(out.map((o) => [o.row.id, o.reason])).toEqual([
    [fixed, 'its proven test fails again at ccccccc'],
  ])
  expect(out.some((o) => o.row.id === noTest || o.row.id === passed)).toBe(false)
  expect(
    toReopen(
      items.loops.findings(t.id),
      [
        { finding_id: 1, outcome: 'not_run' },
        { finding_id: 1, outcome: 'errored' },
      ],
      head,
    ),
  ).toEqual([])
  expect(
    toReopen(items.loops.findings(t.id), [{ finding_id: 2, outcome: 'failed' }], head).map(
      (o) => o.row.id,
    ),
  ).toEqual([noTest])
  expect(reopenReason(head)).toBe('its proven test fails again at ccccccc')
  expect(reopenedText(out[0]?.row as never, out[0]?.reason as string)).toBe(
    '**Finding reopened.** [second reader, quality] `a.ts:1` finding 1: its proven test fails again at ccccccc. The review rounds section of this pull request says it was fixed in round 1; it is open again, as the merge decision counts it, until its test passes on a later head.',
  )
  store.close()
})

it('a round is kept with its enqueued entry, and the rows are what counts the rounds', () => {
  const { store, items, t } = fixture()
  // an entry that only says it is a round makes none
  items.event(t.id, 'factory', 'enqueued', 'second reader: 1 concern sent (round 1 of 2)')
  expect(items.loops.rounds(t.id)).toEqual([])
  const e = items.event(
    t.id,
    'factory',
    'enqueued',
    'second reader: 1 concern sent (round 1 of 2)',
    undefined,
    undefined,
    'review_round',
  )
  items.loops.addRound(t.id, 1, 'h1', e)
  expect(items.events(t.id).find((x) => x.id === e)?.cause).toBe('review_round')
  expect(items.loops.rounds(t.id)).toMatchObject([{ n: 1, event_id: e, state: 'sent' }])
  // answering it keeps the entry
  items.loops.answer(t.id, 1, 'r1', 'h2', 'answered')
  expect(items.loops.rounds(t.id)).toMatchObject([{ n: 1, event_id: e, state: 'answered' }])
  store.close()
})

it("a round's cost is every write run of it: failed, cut off or asking ones too, up to the one that answered", () => {
  const { store, items, t } = fixture()
  const ran = (id: string, cost: number) => {
    items.startRun({ id, item_id: t.id, config_id: 'c0', session_id: null })
    items.finishRun(id, {
      session_id: null,
      duration_s: 1,
      cost_usd: cost,
      turns: 1,
      agent_exit: 'ok',
      signal: 'done',
      commit_sha: null,
      diff_files: 0,
      diff_lines: 0,
    })
  }
  // a clock that moves on with every write, as time does between runs
  let tick = 0
  ;(store.sql as { now: () => string }).now = () =>
    new Date(Date.UTC(2026, 11, 1, 0, 0, tick++)).toISOString()
  store.sql.run(
    `INSERT INTO configs (id, name, harness, model, skills, prompt_template_hash, limits, created_at)
     VALUES ('c0', 'default', 'claude-code', 'm', '[]', 'h', '{}', 't')`,
  )
  ran('r1', 1) // the run before the loop: not a round's
  items.loops.addRound(t.id, 1, 'h1')
  ran('r2', 0.5) // failed
  ran('r3', 0.25) // asked a question
  ran('r4', 0.125) // answered
  items.loops.answer(t.id, 1, 'r4', 'h2', 'answered')
  ran('r5', 2) // after the loop: a person's
  expect(items.loops.roundCosts(t.id)).toMatchObject([{ n: 1, run_cost_usd: 0.875 }])
  expect(items.loops.spent(t.id)).toBe(0.875)
  // a round still open counts every run since it was sent
  items.loops.addRound(t.id, 2, 'h2')
  ran('r6', 1)
  expect(items.loops.roundCosts(t.id)[1]).toMatchObject({ n: 2, run_cost_usd: 1 })
  expect(items.loops.spent(t.id)).toBe(1.875)
  // a round no run answered before the next one was sent: its runs end where the next starts
  items.loops.addRound(t.id, 3, 'h3')
  ran('r7', 4)
  expect(items.loops.roundCosts(t.id).map((r) => [r.n, r.run_cost_usd])).toEqual([
    [1, 0.875],
    [2, 1],
    [3, 4],
  ])
  expect(items.loops.spent(t.id)).toBe(5.875)
  store.close()
})
it('a repository cannot raise the budget of its review rounds', () => {
  expect(() => resolveReview(REVIEW_DEFAULTS, 'review: { budget_usd: 100 }\n')).toThrow(
    /budget_usd is a setting of the factory's tiller\.yaml/,
  )
  expect(() => resolveReview(REVIEW_DEFAULTS, 'review: { round_cost_usd: 0 }\n')).toThrow(
    /round_cost_usd is a setting of the factory's tiller\.yaml/,
  )
  expect(
    resolveReview(REVIEW_DEFAULTS, 'review: { counts: evidence, max_rounds: 1 }\n'),
  ).toMatchObject({
    counts: 'evidence',
    max_rounds: 1,
    budget_usd: 3,
  })
})

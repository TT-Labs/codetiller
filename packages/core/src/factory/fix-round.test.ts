import { expect, it } from 'vitest'
import {
  besidePath,
  openProven,
  proofStatus,
  proofStatusLines,
  provenSection,
  provenTests,
  recheckedText,
  toRecheck,
  wasSent,
} from './fix-round.js'
import { prBody } from './messages.js'
import type { WorkItem } from './model.js'
import type { StoredProof, StoredReview } from './pulls.js'
import {
  findingsMessage,
  orderedFindings,
  parseRefusals,
  type ReviewFinding,
  type ReviewReport,
} from './review.js'
import { VerdictSchema } from './verdict.js'

const finding = (
  id: number,
  title: string,
  weight: 'change' | 'note' = 'change',
): ReviewFinding => ({
  id,
  kind: 'quality',
  weight,
  file: 'src/a.ts',
  title,
  detail: '',
  scenario: undefined,
})

// a note first: concerns are listed first, so no finding's id, place and number agree
const REPORT: ReviewReport = {
  summary: '',
  findings: [
    finding(11, 'a note', 'note'),
    finding(12, 'token'),
    finding(13, 'audit'),
    finding(14, 'words'),
  ],
}
/** the ids of the findings written at `places` (0-based) */
const ids = (...places: number[]) => places.map((p) => REPORT.findings[p]?.id as number)
const OLD = 'o'.repeat(40)
const NEW = 'n'.repeat(40)

const reading = (o: Partial<StoredReview> = {}): StoredReview => ({
  run_id: 'rv',
  item_id: 'T-1',
  head: OLD,
  reader: 'second',
  verdict: 'concerns',
  report: REPORT,
  cost_usd: null,
  turns: null,
  duration_s: null,
  created_at: 't',
  scope: 'full',
  sent: null,
  ...o,
})

/** the proof of the finding written at `finding` (0-based): named by that finding's id */
const proof = (finding: number, o: Partial<StoredProof> = {}): StoredProof => ({
  run_id: 'rv',
  item_id: 'T-1',
  finding_id: ids(finding)[0] as number,
  state: 'proven',
  test_path: `src/p${finding}.test.ts`,
  test_name: 'p > x',
  assertion: 'expected 401',
  test_content: `it('x', …) // ${finding}`,
  artifact: null,
  result_on_branch: 'failed',
  result_after_fix: null,
  reason: null,
  detail: 'AssertionError: expected 401, got 200',
  created_at: 't',
  updated_at: 't',
  after_fix_head: null,
  refusal: null,
  ...o,
})

it('a proof and the findings sent name a finding by its id, not by where a report lists it', () => {
  const sent = reading({ sent: ids(2) })
  expect([0, 1, 2, 3].map((i) => wasSent(sent, proof(i)))).toEqual([false, false, true, false])
  // a later report that lists the findings in another order (a round report: concerns first)
  // changes nothing: the proof of `audit` is still the proof of `audit`
  const reordered = { ...REPORT, findings: orderedFindings(REPORT).reverse() }
  const later = reading({ report: reordered, sent: ids(2) })
  expect([0, 1, 2, 3].map((i) => wasSent(later, proof(i)))).toEqual([false, false, true, false])
  expect(toRecheck([later], [proof(2)], [], NEW, SENT_ONLY).map((c) => c.title)).toEqual(['audit'])
})

it('the proven tests of the findings sent, matched by id, each under its own finding object', () => {
  const sent = [structuredClone(REPORT.findings[1]), structuredClone(REPORT.findings[3])]
  const proofs = [proof(1), proof(2), proof(3, { state: 'claimed', reason: 'passed' })]
  const tests = provenTests(proofs, sent as ReviewFinding[])
  expect(tests).toEqual([
    {
      finding: sent[0],
      test: 'src/p1.test.ts',
      test_name: 'p > x',
      detail: 'AssertionError: expected 401, got 200',
      content: "it('x', …) // 1",
    },
  ])
  expect(tests[0]?.finding).toBe(sent[0])
  // a test not kept goes with no finding
  expect(provenTests([proof(1, { test_content: null })], sent as ReviewFinding[])).toEqual([])
})

it('the message: a proven finding with its test and the terms, one in words as before', () => {
  const [token, words] = [REPORT.findings[1], REPORT.findings[3]] as ReviewFinding[]
  const plain = findingsMessage([token, words], { round: { n: 1, of: 1 } })
  const proven = findingsMessage(
    [token, words],
    { round: { n: 1, of: 1 } },
    [],
    [
      {
        finding: token,
        test: 'src/p1.test.ts',
        test_name: 'p > x',
        detail: 'AssertionError: expected 401',
        content: 'a ``` b\n',
      },
    ],
  )
  expect(proven).toContain(
    '1. [quality] `src/a.ts` token\n\n  Proven: the test `src/p1.test.ts` › `p > x` fails on your change: AssertionError: expected 401\n\n```ts\na ``\u200b` b\n```\n',
  )
  expect(proven).toContain('2. [quality] `src/a.ts` words')
  expect(proven).toContain('The fix must make that test pass')
  expect(proven).toContain('you may refuse it')
  // without proofs the message is what it was
  expect(plain).not.toContain('Proven')
  expect(findingsMessage([token, words], { round: { n: 1, of: 1 } }, [], [])).toBe(plain)
  expect(proven.split('\n')[0]).toBe(plain.split('\n')[0])
})

it("the agent's refusals are read from its summary, by path", () => {
  const summary = [
    'Fixed the token.',
    'Refuse test src/p2.test.ts: the task never asked for an audit line',
    '- refuse test `src/p3.test.ts`:  out of scope ',
    'I refuse nothing else. Refuse test: no path',
  ].join('\n')
  expect([...parseRefusals(summary)]).toEqual([
    ['src/p2.test.ts', 'the task never asked for an audit line'],
    ['src/p3.test.ts', 'out of scope'],
  ])
  expect(parseRefusals('').size).toBe(0)
  // underscores are the path's own
  const under = ['Refuse test `__tests__/a.test.ts`: r', '**Refuse test _internal/a_test.py**: r']
  expect([...parseRefusals(under.join('\n')).keys()]).toEqual([
    '__tests__/a.test.ts',
    '_internal/a_test.py',
  ])
  // a line number or a test's name after the path is not the reason
  const placed = [
    '**Refuse test `./src/a.test.ts:10`** — it asserts what the task never asked for',
    'Refuse test src/b.test.ts:12:3: reason here',
    'Refuse test tests/test_c.py::test_x: r',
    'Refuse test `tests/test_d.py::TestD::test_y`: r',
  ]
  expect([...parseRefusals(placed.join('\n'))]).toEqual([
    ['src/a.test.ts', 'it asserts what the task never asked for'],
    ['src/b.test.ts', 'reason here'],
    ['tests/test_c.py', 'r'],
    ['tests/test_d.py', 'r'],
  ])
  // as a numbered item, in emphasis, with the path as the container has it
  const marked = [
    '1. **Refuse test `./src/p4.test.ts`**: not asked for',
    '2. Refuse test /workspace/src/p5.test.ts: the caller checks it',
    // a dash is the colon only after a path in backticks
    'Refuse test src/p6.test.ts - later maybe',
  ].join('\n')
  expect([...parseRefusals(marked)]).toEqual([
    ['src/p4.test.ts', 'not asked for'],
    ['src/p5.test.ts', 'the caller checks it'],
  ])
})

const MID = 'm'.repeat(40)
/** `review.prove_every_head` on (the default) and off */
const EVERY = { afterFix: true, everyHead: true }
const SENT_ONLY = { afterFix: true, everyHead: false }
const NONE = { afterFix: false, everyHead: true }
const check = (finding: number, head: string, outcome: 'passed' | 'failed') => ({
  run_id: 'rv',
  finding_id: ids(finding)[0] as number,
  head,
  outcome,
})

it('what runs again at a new head: proven and sent, not run there yet, whatever it did before', () => {
  const sent = reading({ sent: ids(1, 2, 3) })
  const proofs = [proof(1), proof(2), proof(3, { state: 'claimed', reason: 'passed' }), proof(0)]
  // a pass on an earlier head spares nothing: both proven and sent ones run on NEW
  const before = [check(1, MID, 'failed'), check(2, MID, 'passed')]
  expect(
    toRecheck([sent], proofs, before, NEW, SENT_ONLY).map((c) => [c.proof.finding_id, c.title]),
  ).toEqual([
    [12, 'token'],
    [13, 'audit'],
  ])
  // not sent (the note): nothing; the reading's own head: nothing; run there already: nothing
  expect(toRecheck([reading()], proofs, [], NEW, SENT_ONLY)).toEqual([])
  expect(toRecheck([sent], proofs, [], OLD, SENT_ONLY)).toEqual([])
  expect(
    toRecheck([sent], proofs, [check(1, NEW, 'failed'), check(2, NEW, 'passed')], NEW, SENT_ONLY),
  ).toEqual([])
})

it('open at a head: proven there, or sent and not passing on that very head; findings without proof never', () => {
  const sent = reading({ sent: ids(1, 2, 3, 0) })
  const proofs = [proof(1), proof(2)]
  const titles = (r: StoredReview[], c: ReturnType<typeof check>[], head: string) =>
    openProven(r, proofs, c, head, SENT_ONLY).map((f) => f.title)
  // H2 (MID): token passed, audit failed. H3 (NEW): token failed again
  const checks = [check(1, MID, 'passed'), check(2, MID, 'failed'), check(1, NEW, 'failed')]
  expect(titles([sent], checks, MID)).toEqual(['audit'])
  // a pass at MID closes nothing at NEW; audit never ran at NEW: open, it fails closed
  expect(titles([sent], checks, NEW)).toEqual(['token', 'audit'])
  // a head never run on (a foreign push): every sent proven finding is open
  expect(titles([sent], checks, 'f'.repeat(40))).toEqual(['token', 'audit'])
  // the reading of the head itself proved them: both open
  expect(titles([sent], checks, OLD)).toEqual(['token', 'audit'])
  // not sent and of an older reading: the reading of the head says what is open
  expect(titles([reading()], [], NEW)).toEqual([])
  // a claimed one is never open as proven
  expect(
    openProven([sent], [proof(1, { state: 'claimed', reason: 'passed' })], [], OLD, EVERY),
  ).toEqual([])
})

it('prove_every_head: a proven finding never sent runs again and stays open at every later head until its test passes there', () => {
  // the deep reader proved two findings at OLD; nothing was sent (the PR was open already)
  const unsent = reading({ reader: 'deep' })
  const proofs = [proof(1), proof(2)]
  // H2 (MID) is delivered: both tests run there
  expect(toRecheck([unsent], proofs, [], MID, EVERY).map((c) => c.title)).toEqual([
    'token',
    'audit',
  ])
  // before they ran (or never ran: a foreign push) both are open at MID, fails closed
  expect(openProven([unsent], proofs, [], MID, EVERY).map((f) => f.title)).toEqual([
    'token',
    'audit',
  ])
  // token passed at MID, audit failed: only audit holds MID
  const checks = [check(1, MID, 'passed'), check(2, MID, 'failed')]
  expect(openProven([unsent], proofs, checks, MID, EVERY).map((f) => f.title)).toEqual(['audit'])
  // a later reading of NEW that misses both does not close them: they run again at NEW
  const later = reading({ run_id: 'rv-later', reader: 'deep', head: NEW })
  expect(toRecheck([unsent, later], proofs, checks, NEW, EVERY).map((c) => c.title)).toEqual([
    'token',
    'audit',
  ])
  expect(openProven([unsent, later], proofs, checks, NEW, EVERY).map((f) => f.title)).toEqual([
    'token',
    'audit',
  ])
  // off: as before, an unsent proof belongs to its reading and is neither run nor open later
  expect(toRecheck([unsent], proofs, [], MID, SENT_ONLY)).toEqual([])
  expect(openProven([unsent], proofs, [], MID, SENT_ONLY)).toEqual([])
})

it('prove_after_fix off: a proven finding counts at the head its reading read, and is carried nowhere', () => {
  const sent = reading({ sent: ids(1, 2) })
  const proofs = [proof(1), proof(2)]
  // the reading of the head itself proved them: open there, sent or not
  expect(openProven([sent], proofs, [], OLD, NONE).map((f) => f.title)).toEqual(['token', 'audit'])
  expect(openProven([reading()], proofs, [], OLD, NONE).map((f) => f.title)).toEqual([
    'token',
    'audit',
  ])
  // a later head: nothing runs again, nothing is open, sent or not, a check or none
  expect(toRecheck([sent], proofs, [], NEW, NONE)).toEqual([])
  expect(openProven([sent], proofs, [], NEW, NONE)).toEqual([])
  expect(openProven([sent], proofs, [check(1, NEW, 'failed')], NEW, NONE)).toEqual([])
})

it('a refusal before the pull request opens is in its body, with the test', () => {
  const sent = reading({ sent: ids(1, 2) })
  const proofs = [
    proof(1, { result_after_fix: 'passed', after_fix_head: NEW }),
    proof(2, {
      result_after_fix: 'failed',
      after_fix_head: NEW,
      refusal: 'the task never asked for an audit line',
      test_content: "it('logs @someone', …)",
    }),
  ]
  const section = provenSection(
    openProven(
      [sent],
      proofs,
      [check(1, NEW, 'passed'), check(2, NEW, 'failed')],
      NEW,
      EVERY,
    ).filter((f) => f.proof.after_fix_head !== null),
  )
  const item = {
    id: 'T-1',
    repo: 'o/r',
    source: 'github',
    external_url: null,
  } as unknown as WorkItem
  const body = prBody(
    item,
    'Done.',
    { ...VerdictSchema.parse({ status: 'pass' }), tests: [], log: '', total: 1 } as never,
    undefined,
    undefined,
    undefined,
    section,
  )
  expect(body).toContain('## Proven findings still open')
  expect(body).toContain('- [second reader] audit: test `src/p2.test.ts` › `p > x`')
  expect(body).toContain(
    'The agent refused the test of the second reader\'s proven finding "audit", `src/p2.test.ts` › `p > x`: the task never asked for an audit line',
  )
  // the test reads as written, in a code block; the mention in it is broken there too
  expect(body).toContain("```ts\nit('logs @\u200Bsomeone', …)\n```")
  expect(body).not.toContain('token')
  // nothing open: no section, the body as before
  expect(provenSection([])).toBe('')
})

it("the timeline's entry after the fix: closed and open, a refusal with its test", () => {
  const sent = reading({ sent: ids(1, 2) })
  const [a, b] = toRecheck([sent], [proof(1), proof(2)], [], NEW, EVERY)
  const text = recheckedText(NEW, [
    { ...(a as NonNullable<typeof a>), outcome: 'passed', detail: 'the test passed on the branch' },
    {
      ...(b as NonNullable<typeof b>),
      outcome: 'errored',
      detail: 'did not compile',
      refusal: 'out of scope',
    },
  ])
  expect(text.split('\n').slice(0, 3)).toEqual([
    'proven findings checked again on nnnnnnn: 1 closed, 1 open',
    '- [second reader] token: test `src/p1.test.ts` › `p > x` passes: closed',
    '- [second reader] audit: test `src/p2.test.ts` › `p > x` did not pass (errored): stays open (did not compile)',
  ])
  expect(text).toContain('`src/p2.test.ts` › `p > x`: out of scope')
  expect(text).toContain("```ts\nit('x', …) // 2\n```")
})

it('a test the head has a file of runs beside it, under a name of the same kind', () => {
  expect(besidePath('src/a.test.ts')).toBe('src/a.tiller-proof.test.ts')
  expect(besidePath('src/a.spec.mjs')).toBe('src/a.tiller-proof.spec.mjs')
  expect(besidePath('pkg/a_test.go')).toBe('pkg/a_tiller_proof_test.go')
  expect(besidePath('tests/test_a.py')).toBe('tests/test_a_tiller_proof.py')
  expect(besidePath('tests/a_test.py')).toBe('tests/a_tiller_proof_test.py')
})

it("a reading's proofs for the page: by finding, a proven one open at the head as the merge counts it", () => {
  const sent = reading({ sent: ids(1, 2) })
  const proofs = [
    proof(2, { result_after_fix: 'failed', after_fix_head: NEW }),
    proof(1, { result_after_fix: 'passed', after_fix_head: NEW }),
    proof(3, { state: 'claimed', reason: 'passed', result_on_branch: 'passed' }),
    proof(1, { run_id: 'other' }),
  ]
  const checks = [check(1, NEW, 'passed'), check(2, NEW, 'failed')]
  const status = proofStatus(sent, [sent], proofs, checks, NEW, EVERY)
  expect(status.map((p) => [p.finding_id, p.state, p.result_after_fix, p.open])).toEqual([
    [12, 'proven', 'passed', false],
    [13, 'proven', 'failed', true],
    [14, 'claimed', null, false],
  ])
  expect(status[0]).not.toHaveProperty('test_content')
  // on the head the reader read, every proven one is open
  expect(proofStatus(sent, [sent], proofs, [], OLD, EVERY).map((p) => p.open)).toEqual([
    true,
    true,
    false,
  ])
})

it('`--findings` lines: each finding with proven (still open or fixed) or claimed, the test and both results', () => {
  const sent = reading({ sent: ids(1, 2) })
  const proofs = proofStatus(
    sent,
    [sent],
    [
      proof(1, { result_after_fix: 'passed', after_fix_head: NEW }),
      proof(2, {
        result_after_fix: 'failed',
        after_fix_head: NEW,
        refusal: 'not asked for',
      }),
      proof(3, {
        state: 'claimed',
        reason: 'passed',
        result_on_branch: 'passed',
        test_name: null,
        detail: 'the test passed',
      }),
    ],
    [check(1, NEW, 'passed'), check(2, NEW, 'failed')],
    NEW,
    EVERY,
  )
  expect(proofStatusLines(REPORT, proofs)).toEqual([
    '1. [quality] `src/a.ts` token',
    '   proven, fixed: test `src/p1.test.ts` › `p > x`',
    '   on the branch at ooooooo: failed: AssertionError: expected 401, got 200',
    `   after the fix: passed at ${NEW.slice(0, 7)}`,
    '2. [quality] `src/a.ts` audit',
    '   proven, still open: test `src/p2.test.ts` › `p > x`',
    '   on the branch at ooooooo: failed: AssertionError: expected 401, got 200',
    `   after the fix: failed at ${NEW.slice(0, 7)}`,
    '   refused by the agent: not asked for',
    '3. [quality] `src/a.ts` words',
    '   claimed: test `src/p3.test.ts`',
    '   on the branch at ooooooo: passed (passed): the test passed',
    '   after the fix: not run yet',
    '4. [note] `src/a.ts` a note',
    '   claimed: no test, a claim in words',
  ])
  // a reading that proved nothing: the findings alone
  expect(proofStatusLines(REPORT, [])).toHaveLength(4)
})

it("a round reading that carries a proven finding shows that finding's proof, with the head it was made at; newest first", () => {
  const sent = reading({ sent: ids(1, 2) })
  // the round reading at NEW: `audit` still open, listed first now, `token` resolved
  const round = reading({
    run_id: 'rv-round',
    head: NEW,
    created_at: 'u',
    scope: 'round',
    report: { summary: '', findings: [REPORT.findings[2] as ReviewFinding] },
  })
  const proofs = [proof(1), proof(2)]
  const status = proofStatus(round, [sent, round], proofs, [], NEW, EVERY)
  // only the finding the round reading has, from the reading that proved it
  expect(status.map((p) => [p.finding_id, p.run_id, p.head])).toEqual([[13, 'rv', OLD]])
  const lines = proofStatusLines(round.report as ReviewReport, status)
  expect(lines.slice(0, 3)).toEqual([
    '1. [quality] `src/a.ts` audit',
    '   proven, still open: test `src/p2.test.ts` › `p > x`',
    '   on the branch at ooooooo: failed: AssertionError: expected 401, got 200',
  ])
  // a later reading that proved it again: both, its own first
  const again = { ...proof(2), run_id: 'rv-round', test_path: 'src/again.test.ts' }
  const both = proofStatus(round, [sent, round], [...proofs, again], [], NEW, EVERY)
  expect(both.map((p) => [p.run_id, p.head])).toEqual([
    ['rv-round', NEW],
    ['rv', OLD],
  ])
  // a proof of a reading not of this task's readings is not shown
  expect(proofStatus(round, [round], proofs, [], NEW, EVERY)).toEqual([])
})

it('a summary of blank lines is read in a moment', () => {
  const blank = '\n'.repeat(200_000)
  const t0 = performance.now()
  expect(parseRefusals(blank).size).toBe(0)
  expect(parseRefusals(`${'\r\n \t'.repeat(50_000)}Refuse test src/a.test.ts: no`).size).toBe(1)
  expect(performance.now() - t0).toBeLessThan(100)
  // what stands before an answer is still taken, on its own line
  expect([
    ...parseRefusals('\n\n  > - **Refuse test `src/__tests__/a.test.ts:12`: no**\n'),
  ]).toEqual([['src/__tests__/a.test.ts', 'no']])
  expect(parseRefusals('1. Refuse test src/a.test.ts no colon').size).toBe(0)
})

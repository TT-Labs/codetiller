import { expect, it } from 'vitest'
import {
  besidePath,
  findingNumber,
  openProven,
  provenSection,
  provenTests,
  recheckedText,
  toRecheck,
} from './fix-round.js'
import { prBody } from './messages.js'
import type { WorkItem } from './model.js'
import type { StoredProof, StoredReview } from './pulls.js'
import { findingsMessage, parseRefusals, type ReviewFinding, type ReviewReport } from './review.js'
import { VerdictSchema } from './verdict.js'

const finding = (title: string, weight: 'change' | 'note' = 'change'): ReviewFinding => ({
  kind: 'quality',
  weight,
  file: 'src/a.ts',
  title,
  detail: '',
  scenario: undefined,
})

// a note first: the numbers `sent` keeps are concerns first, the proofs' places as written
const REPORT: ReviewReport = {
  summary: '',
  findings: [finding('a note', 'note'), finding('token'), finding('audit'), finding('words')],
}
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

const proof = (finding: number, o: Partial<StoredProof> = {}): StoredProof => ({
  run_id: 'rv',
  item_id: 'T-1',
  finding,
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

it("a proof's finding is numbered as the findings sent are: concerns first", () => {
  expect([0, 1, 2, 3, 9].map((i) => findingNumber(REPORT, i))).toEqual([4, 1, 2, 3, undefined])
})

it('the proven tests of the findings sent, matched by value, each under its own finding object', () => {
  const sent = [structuredClone(REPORT.findings[1]), structuredClone(REPORT.findings[3])]
  const proofs = [proof(1), proof(2), proof(3, { state: 'claimed', reason: 'passed' })]
  const tests = provenTests(REPORT, proofs, sent as ReviewFinding[])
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
  expect(provenTests(REPORT, [proof(1, { test_content: null })], sent as ReviewFinding[])).toEqual(
    [],
  )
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
    '- [quality] `src/a.ts` token\n\n  Proven: the test `src/p1.test.ts` › `p > x` fails on your change: AssertionError: expected 401\n\n```ts\na ``\u200b` b\n```\n',
  )
  expect(proven).toContain('- [quality] `src/a.ts` words')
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
})

it('what runs again at a new head: proven and sent, not yet passing, not run there yet', () => {
  const sent = reading({ sent: [1, 2, 3] })
  const proofs = [
    proof(1),
    proof(2, { result_after_fix: 'passed', after_fix_head: 'x'.repeat(40) }),
    proof(3, { state: 'claimed', reason: 'passed' }),
    proof(0),
  ]
  expect(toRecheck([sent], proofs, NEW).map((c) => [c.proof.finding, c.title])).toEqual([
    [1, 'token'],
  ])
  // not sent (the note): nothing; the reading's own head: nothing; run there already: nothing
  expect(toRecheck([reading()], proofs, NEW)).toEqual([])
  expect(toRecheck([sent], proofs, OLD)).toEqual([])
  expect(
    toRecheck([sent], [proof(1, { after_fix_head: NEW, result_after_fix: 'failed' })], NEW),
  ).toEqual([])
  // still failing at an earlier head: runs again
  expect(
    toRecheck([sent], [proof(1, { after_fix_head: OLD, result_after_fix: 'failed' })], NEW),
  ).toHaveLength(1)
})

it('open at a head: proven there, or sent and not seen passing since; findings without proof never', () => {
  const sent = reading({ sent: [1, 2, 3, 4] })
  const proofs = [
    proof(1, { result_after_fix: 'passed', after_fix_head: NEW }),
    proof(2, { result_after_fix: 'failed', after_fix_head: NEW }),
  ]
  const titles = (r: StoredReview[], p: StoredProof[], head: string) =>
    openProven(r, p, head).map((f) => f.title)
  expect(titles([sent], proofs, NEW)).toEqual(['audit'])
  // never run at a head (not delivered by the factory): open, it fails closed
  expect(titles([sent], [proof(1)], NEW)).toEqual(['token'])
  // the reading of the head itself proved them: both open
  expect(titles([sent], proofs, OLD)).toEqual(['token', 'audit'])
  // not sent and of an older reading: the reading of the head says what is open
  expect(titles([reading()], [proof(1)], NEW)).toEqual([])
  // a claimed one is never open as proven
  expect(titles([sent], [proof(1, { state: 'claimed', reason: 'passed' })], OLD)).toEqual([])
})

it('a refusal before the pull request opens is in its body, with the test', () => {
  const sent = reading({ sent: [1, 2] })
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
    openProven([sent], proofs, NEW).filter((f) => f.proof.after_fix_head !== null),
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
  // the test as written, in a code block: a mention in it notifies nobody
  expect(body).toContain("```ts\nit('logs @someone', …)\n```")
  expect(body).not.toContain('token')
  // nothing open: no section, the body as before
  expect(provenSection([])).toBe('')
})

it("the timeline's entry after the fix: closed and open, a refusal with its test", () => {
  const sent = reading({ sent: [1, 2] })
  const [a, b] = toRecheck([sent], [proof(1), proof(2)], NEW)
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

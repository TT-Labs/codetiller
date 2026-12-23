// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TaskDetail } from '../../api'
import { StatusBlock } from './Status'

const NOTHING_NAMED = {
  failing: [],
  removed: [],
  gone: [],
  sensitive: [],
  unproven: [],
  baseChecks: [],
  checks: [],
  more: {},
}

/** a task after one run, as `GET /api/tasks/:id` answers; `over` changes what a test is about */
const detail = (over: Record<string, unknown> = {}) =>
  ({
    item: { id: 'T-1', title: 'Fix upload', state: 'REVIEW', repo: 'o/r' },
    runs: [{ id: 'r1', seq: 1, cost_usd: 0.4, duration_s: 90 }],
    events: [],
    pr: null,
    prState: null,
    verification: null,
    ci: null,
    review: null,
    deepReview: null,
    reviewCost: 0,
    preflight: null,
    order: null,
    model: null,
    experiment: false,
    canRun: true,
    ...over,
  }) as unknown as TaskDetail

const verified = (status: string, text: string, lists: Record<string, unknown> = {}) => ({
  status,
  text,
  ...NOTHING_NAMED,
  ...lists,
  run_id: 'r1',
  at: '2026-12-15T10:00:00Z',
})

const requests: { url: string; body: unknown }[] = []
beforeEach(() => {
  requests.length = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(new URL(String(input), location.href), init)
      requests.push({
        url: new URL(request.url).pathname,
        body: await request.json().catch(() => null),
      })
      return Response.json({ ok: true, accepted: 1 })
    }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const show = (data: TaskDetail) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <StatusBlock data={data} />
      </MemoryRouter>
    </QueryClientProvider>,
  )

it('a task that was never verified says so and offers nothing to accept', () => {
  show(detail())
  expect(screen.getByText('not run')).toBeTruthy()
  expect(
    screen.getByText('The agent is done. Review the changes, then accept or request changes.'),
  ).toBeTruthy()
  expect(screen.queryByText('Verify again')).toBeNull()
  expect(screen.queryByText('Newly failing tests')).toBeNull()
})

it('a passed verification reads as passed, with the count from the verdict line', () => {
  show(detail({ verification: verified('pass', 'verification passed: 12 tests') }))
  expect(screen.getByText('passed')).toBeTruthy()
  expect(screen.getByText('12 tests')).toBeTruthy()
  expect(
    screen.getByText(
      'The agent is done and verification passed. Review the changes, then accept or request changes.',
    ),
  ).toBeTruthy()
})

it('names what failed under what it means, from the stored verdict', () => {
  show(
    detail({
      verification: verified(
        'fail',
        'verification failed: 1 of 12 tests newly failing, 1 check failed',
        {
          failing: ['a.test.ts > adds'],
          checks: ['typecheck'],
          sensitive: ['vitest.config.ts'],
        },
      ),
    }),
  )
  expect(screen.getByText('failed')).toBeTruthy()
  expect(screen.getByText('checks changed')).toBeTruthy()
  const under = (title: string) =>
    within(screen.getByText(title).closest('div')?.parentElement as HTMLElement)
  expect(under('Newly failing tests').getByText('a.test.ts > adds')).toBeTruthy()
  expect(
    under('Failed checks (type check, lint, build: they passed before this change)').getByText(
      'typecheck',
    ),
  ).toBeTruthy()
  expect(under('This change modifies how it is checked').getByText('vitest.config.ts')).toBeTruthy()
  expect(screen.queryByText('Tests that no longer run (they passed before this change)')).toBeNull()
})

it('a long list shows its first names and how many more there are', () => {
  const failing = Array.from({ length: 40 }, (_, i) => `t.test.ts > case ${i}`)
  show(
    detail({
      verification: verified('fail', 'verification failed: 40 of 90 tests newly failing', {
        failing,
      }),
    }),
  )
  expect(screen.getByText('t.test.ts > case 24')).toBeTruthy()
  expect(screen.queryByText('t.test.ts > case 25')).toBeNull()
  expect(screen.getByText('… 15 more')).toBeTruthy()
})

it('counts the names the stored list itself leaves out', () => {
  const failing = Array.from({ length: 200 }, (_, i) => `t.test.ts > case ${i}`)
  show(
    detail({
      verification: verified('fail', 'verification failed: 500 of 900 tests newly failing', {
        failing,
        more: { failing: 300 },
      }),
    }),
  )
  expect(screen.getByText('… 475 more')).toBeTruthy()
})

it('removed tests are accepted by the human, after a confirmation, and the branch is verified again', async () => {
  const confirm = vi.fn(() => false)
  vi.stubGlobal('confirm', confirm)
  show(
    detail({
      verification: verified('fail', 'verification failed: 1 test no longer run', {
        removed: ['b.test.ts > gone'],
      }),
    }),
  )
  fireEvent.click(screen.getByText('Accept removed tests'))
  expect(confirm).toHaveBeenCalledOnce()
  expect(requests).toEqual([])

  confirm.mockReturnValue(true)
  fireEvent.click(screen.getByText('Accept removed tests'))
  await waitFor(() => expect(requests.some((r) => r.url === '/api/tasks/T-1/verify')).toBe(true))
  expect(requests.find((r) => r.url === '/api/tasks/T-1/verify')?.body).toEqual({
    acceptRemoved: true,
  })
})

it('changed checks can be accepted only when the change fails with the old ones, told from the data', () => {
  const sensitive = ['vitest.config.ts']
  const offered = (status: string, lists: Record<string, unknown>) => {
    // the words of the verdict say nothing to the button
    const text = 'verification: some words'
    const view = show(detail({ verification: verified(status, text, { sensitive, ...lists }) }))
    const button = screen.queryByText('Accept changed checks')
    view.unmount()
    return button !== null
  }
  expect(offered('pass', {})).toBe(false)
  expect(offered('error', {})).toBe(false)
  expect(offered('fail', { baseChecks: ['x.test.ts > subtracts'] })).toBe(true)
  // the run with the old checks gave no report: it names no test, and nothing else failed
  expect(offered('fail', {})).toBe(true)
  expect(offered('fail', { failing: ['a.test.ts > adds'] })).toBe(false)
  // nor does it hide behind the tests that fail or are gone besides
  expect(offered('fail', { failing: ['a.test.ts > adds'], baseChecksUnread: true })).toBe(true)
  expect(offered('fail', { removed: ['a.test.ts > adds'], baseChecksUnread: true })).toBe(true)
  expect(offered('fail', { sensitive: [] })).toBe(false)
})

it('nothing can be verified or accepted while the agent is running', () => {
  show(
    detail({
      item: { id: 'T-1', title: 'Fix upload', state: 'RUNNING', repo: 'o/r' },
      verification: verified('fail', 'verification failed: 1 test no longer run', {
        removed: ['b.test.ts > gone'],
      }),
    }),
  )
  expect(screen.getByText('The agent is working (run 1).')).toBeTruthy()
  expect(screen.getByText('b.test.ts > gone')).toBeTruthy()
  expect(screen.queryByText('Verify again')).toBeNull()
  expect(screen.queryByText('Accept removed tests')).toBeNull()
})

it('a dependency task shows the resolved-version check of its verification', () => {
  const view = show(
    detail({
      verification: verified(
        'pass',
        [
          'verification passed: 3 tests',
          '',
          'Resolved version, checked against the alerts and the registry facts:',
          '- resolved lodash 5.0.0: allowed, not the target (target: 4.18.1)',
        ].join('\n'),
      ),
    }),
  )
  expect(screen.getByText('Resolved version')).toBeTruthy()
  expect(
    screen.getByText('resolved lodash 5.0.0: allowed, not the target (target: 4.18.1)').className,
  ).toContain('text-warning')
  view.unmount()
  show(
    detail({
      verification: verified(
        'fail',
        [
          'verification failed: lodash resolved to 4.18.0, which is not allowed',
          '',
          'Resolved version, checked against the alerts and the registry facts:',
          '- resolved lodash 4.18.0: not allowed (deprecated on the registry)',
          '- cannot read b/bun.lockb: bun.lockb is binary',
          '',
          'A deprecated version, or one inside a vulnerable range of the alerts, is not allowed.',
        ].join('\n'),
      ),
    }),
  )
  expect(screen.getByText('lodash resolved to 4.18.0, which is not allowed')).toBeTruthy()
  expect(
    screen.getByText('resolved lodash 4.18.0: not allowed (deprecated on the registry)').className,
  ).toContain('text-danger')
  expect(screen.getByText('cannot read b/bun.lockb: bun.lockb is binary').className).toContain(
    'text-danger',
  )
})

it('a task without a resolved-version check shows none', () => {
  show(detail({ verification: verified('pass', 'verification passed: 3 tests') }))
  expect(screen.queryByText('Resolved version')).toBeNull()
})

it('a pull request behind or in conflict names the branch it targets', () => {
  const pr = { number: 7, url: 'https://github.com/o/r/pull/7' }
  const open = { id: 'T-1', title: 'Fix upload', state: 'PR_OPEN', repo: 'o/r' }
  show(detail({ item: open, pr, prState: { sync: 'behind' }, prTarget: 'next' }))
  expect(screen.getByText('behind the base branch next')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Update' }).getAttribute('title')).toMatch(
    /^Merge the base branch next into the task\./,
  )
  cleanup()
  show(detail({ item: open, pr, prState: { sync: 'conflict' }, prTarget: null }))
  expect(screen.getByText('conflicts with the default branch')).toBeTruthy()
  expect(screen.getByText(/The pull request conflicts with the default branch\./)).toBeTruthy()
})

it('a task that waits for an answer has no Update button though its pull request is behind, and says why', () => {
  const pr = { number: 7, url: 'https://github.com/o/r/pull/7' }
  const item = { id: 'T-1', title: 'Fix upload', state: 'WAITING_FOR_HUMAN', repo: 'o/r' }
  show(detail({ item, pr, prState: { sync: 'behind' }, prTarget: null }))
  expect(screen.getByText('behind the default branch')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Update' })).toBeNull()
  expect(screen.getByText('answer first, then update')).toBeTruthy()
  cleanup()
  show(detail({ item, pr, prState: { sync: 'current' }, prTarget: null }))
  expect(screen.queryByText('answer first, then update')).toBeNull()
})

const stored = (verdict: string, findings: unknown[]) => ({
  run_id: 'rv',
  item_id: 'T-1',
  head: 'abc',
  verdict,
  report: { summary: '', findings },
  cost_usd: 0.1,
  turns: 3,
  duration_s: 20,
  created_at: '2026-12-15T10:00:00Z',
})

it("shows the deep reader's verdict and findings next to the second reader's", () => {
  show(
    detail({
      review: stored('ok', []),
      deepReview: stored('concerns', [
        {
          kind: 'quality',
          weight: 'change',
          file: 'src/gateway.ts',
          line: 40,
          title: 'URL field leaks data',
          detail: 'the query string is not checked',
        },
      ]),
    }),
  )
  expect(screen.getAllByText('Second reader').length).toBe(1)
  expect(screen.getAllByText('Deep reader').length).toBe(2)
  expect(screen.getByText('no concerns')).toBeTruthy()
  expect(screen.getByText('concerns')).toBeTruthy()
  expect(screen.getByText('1 to change · 0 notes')).toBeTruthy()
  expect(screen.getByText('URL field leaks data')).toBeTruthy()
  expect(screen.getByText('src/gateway.ts:40')).toBeTruthy()
  // the deep reader's findings are shown, not sent from here: no boxes
  expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
})

it('no deep reading, no deep reader', () => {
  show(detail({ review: stored('ok', []) }))
  expect(screen.getByText('Second reader')).toBeTruthy()
  expect(screen.queryByText('Deep reader')).toBeNull()
})

it('a queued task held back by overlapping files says what it waits for and can start anyway', async () => {
  show(
    detail({
      item: { id: 'T-2', title: 'Add export', state: 'QUEUED', repo: 'o/r' },
      runs: [],
      hold: {
        id: 'T-1',
        state: 'PR_OPEN',
        why: 'pr',
        pr: 7,
        files: ['src/a.ts'],
        waits: true,
        text: 'waits for T-1 (PR #7 open): both are expected to change src/a.ts. Starts when that pull request is merged or closed. Three ways out: wait, park T-1, or send this one out of order',
      },
    }),
  )
  expect(
    screen.getByText(
      'Queued. It waits for T-1 (PR #7 open): both are expected to change src/a.ts. Starts when that pull request is merged or closed. Three ways out: wait, park T-1, or send this one out of order.',
    ),
  ).toBeTruthy()
  fireEvent.click(screen.getByText('Start without waiting'))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]).toEqual({
    url: '/api/tasks/T-2/enqueue',
    body: { message: '', outOfOrder: true },
  })
})

it('a queued part whose part before it was cancelled says why it is held and can start anyway', async () => {
  show(
    detail({
      item: { id: 'T-128', title: 'Dashboard', state: 'QUEUED', repo: 'o/r' },
      runs: [],
      order: {
        parent: 'T-124',
        position: 2,
        total: 2,
        after: 'T-127',
        waitsFor: { id: 'T-127', state: 'CANCELLED', text: 'held' },
      },
    }),
  )
  expect(
    screen.getByText(
      'Queued, held. T-127, the part before it, was cancelled and not replaced: it starts when a person starts it without waiting, or when T-127 is replaced (split, or another attempt of it picked).',
    ),
  ).toBeTruthy()
  fireEvent.click(screen.getByText('Start without waiting'))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]).toEqual({
    url: '/api/tasks/T-128/enqueue',
    body: { message: '', outOfOrder: true },
  })
})

it('a part not queued yet whose part before it was cancelled can start without waiting too', async () => {
  show(
    detail({
      item: { id: 'T-128', title: 'Dashboard', state: 'IMPORTED', repo: 'o/r' },
      runs: [],
      order: {
        parent: 'T-124',
        position: 2,
        total: 2,
        after: 'T-127',
        waitsFor: { id: 'T-127', state: 'CANCELLED', text: 'held' },
      },
    }),
  )
  expect(screen.getByText(/^Not started\. T-127, the part before it, was cancelled/)).toBeTruthy()
  fireEvent.click(screen.getByText('Start without waiting'))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]).toEqual({
    url: '/api/tasks/T-128/enqueue',
    body: { message: '', outOfOrder: true },
  })
})

it('an overlap with a failed task is named, but the task does not wait for it', () => {
  show(
    detail({
      item: { id: 'T-2', title: 'Add export', state: 'QUEUED', repo: 'o/r' },
      runs: [],
      hold: {
        id: 'T-1',
        state: 'FAILED',
        why: 'pr',
        pr: 7,
        files: ['src/a.ts'],
        waits: false,
        text: 'overlaps with T-1 (FAILED, PR #7 open): both are expected to change src/a.ts. Does not wait for a failed task',
      },
    }),
  )
  expect(screen.getByText(/^Queued\. It overlaps with T-1 \(FAILED, PR #7 open\)/)).toBeTruthy()
  expect(screen.queryByText('Start without waiting')).toBeNull()
})

const reading = (state: string) =>
  detail({
    item: { id: 'T-1', title: 'Fix upload', state, repo: 'o/r' },
    review: {
      run_id: 'rv-1',
      verdict: 'concerns',
      report: {
        summary: '',
        findings: [
          { kind: 'quality', weight: 'note', file: '', title: 'style', detail: '' },
          { kind: 'quality', weight: 'change', file: 'a.ts', title: 'wrong name', detail: '' },
          { kind: 'quality', weight: 'note', file: '', title: 'naming', detail: '' },
        ],
      },
    },
  })

it("the second reader's findings go to the agent in one action, the ticked ones, numbered concerns first", async () => {
  show(reading('PR_OPEN'))
  const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
  expect(boxes).toHaveLength(3)
  expect(boxes.every((b) => b.checked)).toBe(true)
  // the concern is first: 2 = style, 3 = naming
  fireEvent.click(screen.getByLabelText(/style/))
  fireEvent.click(screen.getByText('Send 2 to the agent'))
  await waitFor(() =>
    expect(requests.some((r) => r.url === '/api/tasks/T-1/review/send')).toBe(true),
  )
  expect(requests.find((r) => r.url === '/api/tasks/T-1/review/send')?.body).toEqual({
    reading: 'rv-1',
    findings: [1, 3],
  })
})

it('a task that cannot be queued shows the findings without boxes', () => {
  show(reading('RUNNING'))
  expect(screen.getByText('wrong name')).toBeTruthy()
  expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  expect(screen.queryByText(/to the agent$/)).toBeNull()
})

const proof = (over: Record<string, unknown>) => ({
  run_id: 'rv-1',
  head: 'abc1234567',
  state: 'proven',
  test_name: null,
  reason: null,
  detail: 'expected 1 to be 2',
  result_on_branch: 'failed',
  result_after_fix: null,
  after_fix_head: null,
  refusal: null,
  open: false,
  ...over,
})

it('per finding: proven or claimed, the test, the result on the branch and after the fix', () => {
  show(
    detail({
      item: { id: 'T-1', title: 'Fix upload', state: 'RUNNING', repo: 'o/r' },
      review: {
        ...stored('concerns', [
          // each finding with its id: proofs name it by that, not by its place
          {
            id: 31,
            kind: 'quality',
            weight: 'change',
            file: 'a.ts',
            title: 'still broken',
            detail: '',
          },
          {
            id: 32,
            kind: 'quality',
            weight: 'change',
            file: 'b.ts',
            title: 'was broken',
            detail: '',
          },
          {
            id: 33,
            kind: 'quality',
            weight: 'change',
            file: 'c.ts',
            title: 'maybe broken',
            detail: '',
          },
          { id: 34, kind: 'quality', weight: 'note', file: '', title: 'in words', detail: '' },
        ]),
        proofs: [
          proof({
            finding_id: 31,
            test_path: 'src/a.proof.test.ts',
            test_name: 'rejects empty',
            result_after_fix: 'failed',
            after_fix_head: 'def4567890',
            open: true,
          }),
          proof({
            finding_id: 32,
            test_path: 'src/b.proof.test.ts',
            result_after_fix: 'passed',
            after_fix_head: 'def4567890',
          }),
          proof({
            finding_id: 33,
            state: 'claimed',
            test_path: 'src/c.proof.test.ts',
            reason: 'passed',
            detail: 'the test passed',
            result_on_branch: 'passed',
          }),
        ],
      },
    }),
  )
  const item = (title: string) => screen.getByText(title).closest('li') as HTMLElement
  // proven, still open: its test failed again after the fix
  const open = within(item('still broken'))
  expect(open.getByText('proven')).toBeTruthy()
  expect(open.getByText('still open')).toBeTruthy()
  expect(open.getByText('src/a.proof.test.ts › rejects empty')).toBeTruthy()
  expect(open.getByText('On the branch at abc1234: failed: expected 1 to be 2')).toBeTruthy()
  expect(open.getByText('After the fix: failed at def4567')).toBeTruthy()
  // proven, fixed: its test passes after the fix
  const fixed = within(item('was broken'))
  expect(fixed.getByText('proven')).toBeTruthy()
  expect(fixed.getByText('fixed')).toBeTruthy()
  expect(fixed.queryByText('still open')).toBeNull()
  expect(fixed.getByText('After the fix: passed at def4567')).toBeTruthy()
  // claimed: the test passed on the branch, so it proves nothing; never run after a fix
  const claimed = within(item('maybe broken'))
  expect(claimed.getByText('claimed')).toBeTruthy()
  expect(claimed.queryByText('proven')).toBeNull()
  expect(claimed.queryByText('still open')).toBeNull()
  expect(claimed.getByText('src/c.proof.test.ts')).toBeTruthy()
  expect(
    claimed.getByText('On the branch at abc1234: passed (passed): the test passed'),
  ).toBeTruthy()
  expect(claimed.getByText('After the fix: not run yet')).toBeTruthy()
  // a finding without a test is a claim in words
  const words = within(item('in words'))
  expect(words.getByText('claimed')).toBeTruthy()
  expect(words.getByText(/no test: a claim in words/)).toBeTruthy()
})

it("the deep reader's proofs show the same; a reading that proved nothing shows no badges", () => {
  show(
    detail({
      review: stored('concerns', [
        { kind: 'quality', weight: 'change', file: 'a.ts', title: 'unproved', detail: '' },
      ]),
      deepReview: {
        ...stored('concerns', [
          {
            id: 5,
            kind: 'quality',
            weight: 'change',
            file: 'g.ts',
            title: 'guard bypass',
            detail: '',
          },
        ]),
        proofs: [proof({ finding_id: 5, test_path: 'src/g.proof.test.ts', open: true })],
      },
    }),
  )
  expect(
    within(screen.getByText('unproved').closest('li') as HTMLElement).queryByText(/claimed|proven/),
  ).toBeNull()
  const deep = within(screen.getByText('guard bypass').closest('li') as HTMLElement)
  expect(deep.getByText('proven')).toBeTruthy()
  expect(deep.getByText('still open')).toBeTruthy()
  expect(deep.getByText('After the fix: not run yet')).toBeTruthy()
})

let loopId = 0
const loopFinding = (over: Record<string, unknown>) => ({
  id: ++loopId,
  item_id: 'T-1',
  key: String(over.title),
  reader: 'second',
  tag: 'quality',
  file: '',
  line: null,
  detail: '',
  scenario: null,
  counts: true,
  round: 1,
  number: 1,
  reading: 'rv-1',
  finding_id: loopId,
  test: null,
  reason: null,
  created_at: 't',
  updated_at: 't',
  ...over,
})

it('the review loop shows its rounds and cost, open and refused findings first, then the notes', () => {
  show(
    detail({
      reviewLoop: {
        rounds: [
          {
            item_id: 'T-1',
            n: 1,
            head: 'aaaaaaa1',
            answer_head: 'bbbbbbb2',
            state: 'answered',
            run_id: 'r2',
            run_cost_usd: 0.5,
            readings_cost_usd: 0.1,
            created_at: 't',
            updated_at: 't',
          },
        ],
        findings: [
          loopFinding({
            title: 'empty list',
            outcome: 'open',
            reason: 'its test still does not pass',
            scenario: '[] → crash',
          }),
          loopFinding({ title: 'wrong limit', outcome: 'refused', reason: 'the task sets 10' }),
          loopFinding({
            title: 'no test',
            outcome: 'fixed_no_test',
            reason: 'the agent named no test',
          }),
          loopFinding({ title: 'null name', outcome: 'fixed', test: 'a.test.ts' }),
          loopFinding({
            title: 'rename x',
            outcome: 'note',
            tag: 'note',
            counts: false,
            round: null,
          }),
        ],
        stop: {
          item_id: 'T-1',
          head: 'bbbbbbb2',
          stop: 'max_rounds',
          rounds: 1,
          cost_usd: 0.7,
          at: 't',
        },
        cost_usd: 0.7,
      },
    }),
  )
  expect(screen.getByText('Review rounds')).toBeTruthy()
  expect(
    screen.getByText(/1 round with the agent .* stopped: the round limit was reached/),
  ).toBeTruthy()
  expect(screen.getByText(/Round 1: aaaaaaa → bbbbbbb/)).toBeTruthy()
  const titles = ['empty list', 'wrong limit', 'null name', 'rename x'].map((t) =>
    screen.getByText(t),
  )
  // in the server's order: the open one before the refused one before the fixed one
  for (const [a, b] of [
    [0, 1],
    [1, 2],
  ] as const)
    expect(
      (titles[a] as HTMLElement).compareDocumentPosition(titles[b] as HTMLElement) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  expect(screen.getByText('The agent: the task sets 10')).toBeTruthy()
  expect(screen.getByText('Round 1: test a.test.ts')).toBeTruthy()
  expect(screen.getByText('fixed (no test)')).toBeTruthy()
  expect(screen.getByText('Round 1: the agent named no test')).toBeTruthy()
  expect(screen.getByText(/Notes that did not start a round/)).toBeTruthy()
})

it('PREFLIGHT tells the assessment from the approach; at the gate the approach waits for you', () => {
  const state = (s: string) => ({ id: 'T-1', title: 'Fix upload', state: s, repo: 'o/r' })
  const requested = { state: 'requested', cost_usd: null }
  const cases: [Record<string, unknown>, string][] = [
    [
      { item: state('PREFLIGHT'), runs: [], preflightLimits: { max_files: 10 } },
      'A read-only agent is assessing the task before the first run.',
    ],
    [
      {
        item: state('PREFLIGHT'),
        runs: [],
        preflightLimits: { max_files: 10 },
        preflight: { verdict: 'pass', cost_usd: 0.02 },
        approach: requested,
      },
      'A read-only agent is writing the approach; the first run waits until you approve it.',
    ],
    [
      { item: state('PREFLIGHT'), runs: [], preflightLimits: null, approach: requested },
      'A read-only agent is writing the approach; the first run waits until you approve it.',
    ],
    [
      {
        item: state('WAITING_FOR_HUMAN'),
        runs: [],
        preflight: { verdict: 'pass', cost_usd: 0.02 },
        approach: { state: 'waiting', cost_usd: 0.04 },
      },
      'Stopped before the first run: the approach waits for you. Approve it, or correct it; the run follows the approved text.',
    ],
  ]
  for (const [over, text] of cases) {
    show(detail(over))
    expect(screen.getByText(text)).toBeTruthy()
    cleanup()
  }
})

it('a refused experiment toggle says why', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ ok: false, error: 'no task T-1' }, { status: 400 })),
  )
  show(detail())
  fireEvent.click(screen.getByText('Mark as experiment'))
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('no task T-1'))
})

const answers = (body: unknown) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(new URL(String(input), location.href), init)
      requests.push({ url: new URL(request.url).pathname, body: await request.json() })
      return Response.json(body)
    }),
  )

it('a task that may be parked has the control, and says when auto-merge could not be turned off', async () => {
  answers({ ok: true, text: 'T-1 is parked', warning: "GitHub's auto-merge is still on" })
  show(detail({ parked: null, parkable: true }))
  expect(screen.queryByText('Unpark')).toBeNull()
  fireEvent.click(screen.getByText('Park'))
  await waitFor(() => expect(requests).toEqual([{ url: '/api/tasks/T-1/park', body: {} }]))
  expect(await screen.findByText("GitHub's auto-merge is still on.")).toBeTruthy()
})

it('a parked task says since when and by whom, and unparking says what is left to do', async () => {
  answers({ ok: true, update: 'needed', text: 'T-1 is unparked: it needs an update' })
  show(
    detail({
      parked: { at: '2026-12-20T10:00:00.000Z', person: 'jan', how: 'dashboard', by: 'by jan' },
      parkable: false,
    }),
  )
  expect(screen.getByText('parked')).toBeTruthy()
  expect(screen.getByText(/^since .+ by jan: overlapping tasks do not wait for it/)).toBeTruthy()
  expect(screen.queryByText('Park')).toBeNull()
  fireEvent.click(screen.getByText('Unpark'))
  await waitFor(() => expect(requests).toEqual([{ url: '/api/tasks/T-1/unpark', body: {} }]))
  expect(await screen.findByText('T-1 is unparked: it needs an update.')).toBeTruthy()
})

it('an unpark whose update failed shows the error; a task that holds no one has no control', async () => {
  answers({ ok: false, error: 'T-1 stays parked, its update failed: no route to host' })
  show(
    detail({
      parked: {
        at: '2026-12-20T10:00:00.000Z',
        person: null,
        how: 'cli',
        by: 'from the command line',
      },
      parkable: false,
    }),
  )
  fireEvent.click(screen.getByText('Unpark'))
  expect(
    await screen.findByText('T-1 stays parked, its update failed: no route to host'),
  ).toBeTruthy()
  cleanup()
  show(detail({ parked: null, parkable: false }))
  expect(screen.queryByText('Park')).toBeNull()
  expect(screen.queryByText('Unpark')).toBeNull()
})

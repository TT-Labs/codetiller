import { expect, it } from 'vitest'
import { factoryMetrics, type TaskFacts, weekOf } from './metrics.js'
import type { Said, WorkEvent, WorkItem, WorkRun } from './model.js'
import { heldEvent } from './overlap.js'
import { bareVerdict } from './verdict.js'

let seq = 0
const ev = (kind: WorkEvent['kind'], text: string | null = null): WorkEvent => ({
  id: ++seq,
  item_id: 'T',
  at: '2026-11-15T00:00:00Z',
  // messages are the human's; everything else here is the factory's record
  actor: kind === 'message' ? 'human' : 'factory',
  kind,
  text,
  run_id: null,
  verdict:
    kind === 'verification' && text
      ? bareVerdict(text.includes('passed') ? 'pass' : text.includes('failed') ? 'fail' : 'error')
      : null,
})
/** an entry of the factory by its cause and detail, whatever its words */
const said = (kind: WorkEvent['kind'], cause: Said['cause'], detail?: Said['detail']) => ({
  ...ev(kind, 'reworded'),
  cause,
  detail: detail ?? null,
})
/** the factory merged the base head `head` into the task's branch */
const merged = (head: string, conflict = false) => said('state', 'base_merged', { head, conflict })
const conflicting = () => said('pr', 'pr_conflict')
const run = (cost: number): WorkRun =>
  ({ id: `r${++seq}`, cost_usd: cost, duration_s: 10 }) as WorkRun
const task = (
  over: Partial<TaskFacts> & { state?: WorkItem['state']; repo?: string },
): TaskFacts => ({
  item: {
    id: `T-${++seq}`,
    repo: over.repo ?? 'o/r',
    config: 'c0',
    state: over.state ?? 'PR_OPEN',
  } as WorkItem,
  runs: [],
  events: [],
  ...over,
})

it('measures delivery, first pass, interventions and cost per delivered task', () => {
  const tasks = [
    // delivered by one run, no intervention: first pass
    task({
      runs: [run(0.1)],
      events: [
        ev('message', 'extra instructions'),
        ev('run_started'),
        ev('verification', 'verification passed: 3 tests'),
      ],
      pr: { number: 1, url: 'u' },
      preflight: {
        verdict: 'pass',
        report: null,
        run_id: null,
        cost_usd: 0.05,
        turns: 3,
        duration_s: 9,
      },
      // an approach written before the run is part of what the task cost
      approachCost: 0.2,
    }),
    // delivered after review feedback: two runs, one intervention; later merged
    task({
      state: 'COMPLETED',
      runs: [run(0.2), run(0.1)],
      events: [
        ev('run_started'),
        ev('verification', 'verification failed: 1 of 3 tests newly failing'),
        ev('message', 'fix the test'),
        ev('run_started'),
        ev('verification', 'verification passed: 3 tests'),
      ],
      pr: { number: 2, url: 'u' },
    }),
    // stopped by the preflight, never ran
    task({
      state: 'WAITING_FOR_HUMAN',
      repo: 'o/other',
      events: [ev('preflight', 'too large')],
      preflight: {
        verdict: 'too_large',
        report: null,
        run_id: null,
        cost_usd: 0.1,
        turns: 3,
        duration_s: 30,
      },
    }),
    // ran, verification failed, nothing delivered: its cost still counts
    task({
      state: 'REVIEW',
      runs: [run(0.3)],
      events: [ev('run_started'), ev('verification', 'verification error: no report')],
    }),
    // never started
    task({ state: 'IMPORTED' }),
  ]
  const m = factoryMetrics(tasks)
  expect(m.total).toMatchObject({
    tasks: 5,
    ran: 3,
    delivered: 2,
    accepted: 1,
    firstPass: 1,
    interventions: 1,
    runs: 4,
    firstPassRate: 0.5,
  })
  expect(m.total.cost_usd).toBeCloseTo(1.05)
  expect(m.total.costPerDelivered).toBeCloseTo(0.525)
  expect(m.total.costPerAccepted).toBeCloseTo(1.05)
  expect(m.total.interventionsPerTask).toBeCloseTo(1 / 3)
  expect(Object.fromEntries(m.funnel.map((f) => [f.stage, f.tasks]))).toEqual({
    Created: 5,
    'Started (assessed or run)': 4,
    'Stopped by preflight': 1,
    'Agent ran': 3,
    'Delivered (verified)': 2,
    'Pull request opened': 2,
    Accepted: 1,
  })
  // two PRs: one still open, one merged after the human asked for a fix (asked before the PR
  // opened does not count: no `pr` event precedes that message here, so it is "as is")
  expect(m.review).toMatchObject({ prs: 2, pending: 1, rejected: 0 })
  expect(m.preflight).toEqual({ pass: 1, too_large: 1 })
  expect(m.verification).toEqual({ pass: 2, fail: 1, error: 1 })
  expect(m.byRepo.map((g) => [g.key, g.tasks, g.delivered])).toEqual([
    ['o/other', 1, 0],
    ['o/r', 4, 2],
  ])
})

it('a message before the pull request opened is not a change asked for on it', () => {
  const m = factoryMetrics([
    task({
      state: 'COMPLETED',
      runs: [run(0.1), run(0.1)],
      events: [
        ev('run_started'),
        said('pr', 'no_pull_request'),
        ev('message', 'open it against main'),
        ev('run_started'),
        ev('pr', 'draft PR #1'),
      ],
      pr: { number: 1, url: 'u' },
    }),
  ])
  expect(m.review).toMatchObject({ acceptedAsIs: 1, acceptedAfterChanges: 0 })
})

it('classifies decided pull requests by what the human had to do', () => {
  const pr = { number: 1, url: 'u' }
  const opened = () => [
    ev('run_started'),
    ev('verification', 'verification passed: 3 tests'),
    ev('pr', 'draft PR #1'),
  ]
  const m = factoryMetrics([
    task({ state: 'COMPLETED', runs: [run(0.1)], events: opened(), pr }),
    task({
      state: 'COMPLETED',
      runs: [run(0.1)],
      events: [ev('message', 'instructions'), ...opened()],
      pr,
    }),
    task({
      state: 'COMPLETED',
      runs: [run(0.1), run(0.1)],
      events: [...opened(), ev('message', 'rename it'), ev('run_started')],
      pr,
    }),
    task({ state: 'CANCELLED', runs: [run(0.1)], events: opened(), pr }),
    task({ state: 'PR_OPEN', runs: [run(0.1)], events: opened(), pr }),
    task({ state: 'COMPLETED', runs: [run(0.1)], events: [ev('run_started')] }),
  ])
  expect(m.review).toEqual({
    prs: 5,
    acceptedAsIs: 2,
    acceptedAfterChanges: 1,
    rejected: 1,
    pending: 1,
    asIsRate: 0.5,
  })
})

it('ratios are null without a denominator', () => {
  const m = factoryMetrics([task({ state: 'IMPORTED' })])
  expect(m.total).toMatchObject({
    interventionsPerTask: null,
    firstPassRate: null,
    costPerDelivered: null,
    costPerAccepted: null,
  })
})

it('a message the factory itself sent to the agent is not a human intervention', () => {
  const conflict: WorkEvent = { ...ev('message', 'these files have conflicts'), actor: 'factory' }
  const m = factoryMetrics(
    [
      task({
        runs: [run(0.1), run(0.1)],
        pr: { number: 1, url: '' },
        state: 'COMPLETED',
        events: [ev('run_started'), ev('pr', 'draft PR #1'), conflict, ev('run_started')],
      }),
    ],
    3,
  )
  expect(m.total.interventions).toBe(0)
  expect(m.review).toMatchObject({ acceptedAsIs: 1, acceptedAfterChanges: 0 })
  // experiments are counted, and are in no figure
  expect(m.experiments).toBe(3)
  expect(m.total.tasks).toBe(1)
})

it('counts base merges and conflicts per task that ran, by the week it was created', () => {
  const created = (at: string) => ({ created_at: at }) as Partial<WorkItem>
  const at = (t: TaskFacts, c: string) => ({ ...t, item: { ...t.item, ...created(c) } })
  const { cause, detail } = heldEvent({
    id: 'T-1',
    state: 'RUNNING',
    why: 'running',
    files: ['a.ts'],
  })
  const m = factoryMetrics([
    // week of Monday 2026-12-07: one clean merge, one merge with conflicts the forge then reports
    // too (one conflict), one PR conflict of its own that no update resolved yet
    at(
      task({
        runs: [run(0.1)],
        events: [merged('5e6f7a8b'), merged('9a8b7c6d', true), conflicting()],
      }),
      '2026-12-09T10:00:00Z',
    ),
    at(
      task({
        runs: [run(0.1)],
        events: [conflicting()],
      }),
      '2026-12-10T10:00:00Z',
    ),
    // same week, nothing moved
    at(task({ runs: [run(0.1)] }), '2026-12-13T23:00:00Z'),
    // next week: held back by its files, then nothing moved
    at(task({ runs: [run(0.1)], events: [said('state', cause, detail)] }), '2026-12-14T00:00:00Z'),
    // never ran: not counted
    at(task({ events: [merged('5e6f7a8b')] }), '2026-12-14T00:00:00Z'),
  ])
  expect(m.baseMoves).toEqual([
    {
      key: '2026-12-07',
      tasks: 3,
      held: 0,
      merges: 2,
      conflicts: 2,
      mergesPerTask: 2 / 3,
      conflictsPerTask: 2 / 3,
    },
    {
      key: '2026-12-14',
      tasks: 1,
      held: 1,
      merges: 0,
      conflicts: 0,
      mergesPerTask: 0,
      conflictsPerTask: 0,
    },
  ])
  // the words of an entry that says something else count for nothing; nor does the merge of a
  // task that waited for the part before it
  const words = [
    { ...said('state', 'waited', { task: 'T-1' }), text: 'update 1a2b3c4d → 5e6f7a8b: merged …' },
    { ...said('state', 'waited', { task: 'T-1' }), text: 'waits for T-1, which is running: …' },
    { ...said('pr', 'auto_merge_waits', { pr: 4, head: 'h' }), text: 'PR #4 conflicts with x' },
  ]
  expect(
    factoryMetrics([at(task({ runs: [run(0)], events: words }), '2026-12-14T00:00:00Z')])
      .baseMoves[0],
  ).toMatchObject({ held: 0, merges: 0, conflicts: 0 })
  expect(weekOf('2026-12-20T23:59:59Z')).toBe('2026-12-14')
  expect(weekOf('2026-12-21T00:00:00Z')).toBe('2026-12-21')
})

it('a conflict counts once whether the forge reports it before or after the update', () => {
  const at = (t: TaskFacts) => ({ ...t, item: { ...t.item, created_at: '2026-12-14T00:00:00Z' } })
  const count = (...events: WorkEvent[]) =>
    factoryMetrics([at(task({ runs: [run(0.1)], events }))]).baseMoves[0]
  // the forge first (sync saw the conflict), then the update it asks for; found again meanwhile
  expect(count(conflicting(), conflicting(), merged('5e6f7a8b', true))).toMatchObject({
    merges: 1,
    conflicts: 1,
  })
  // the update first (sync saw `behind`), then the forge reports what it left
  expect(count(merged('5e6f7a8b', true), conflicting())).toMatchObject({
    merges: 1,
    conflicts: 1,
  })
  // the forge first, the update then merges cleanly after all: still one
  expect(count(conflicting(), merged('5e6f7a8b'))).toMatchObject({
    merges: 1,
    conflicts: 1,
  })
  // two base heads, two conflicts
  expect(
    count(
      merged('5e6f7a8b', true),
      conflicting(),
      merged('9a8b7c6d'),
      conflicting(),
      merged('0f1e2d3c', true),
    ),
  ).toMatchObject({ merges: 3, conflicts: 2 })
  // an old entry names the head by 8 characters, a new one in full: the same head
  const full = `5e6f7a8b${'0'.repeat(32)}`
  expect(count(merged('5e6f7a8b', true), merged(full, true))).toMatchObject({ conflicts: 1 })
})

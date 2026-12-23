import { expect, it } from 'vitest'
import { Store } from '../store/store.js'
import { limitSaid, notStartedEvent, SecurityDay } from './auto-queue.js'
import { classified, readerOf } from './event-cause.js'
import { oldRow } from './event-rows.testing.js'
import { WorkItems } from './items.js'
import type { Actor, WorkEventKind } from './model.js'

const PATH = 'tiller.yaml factory.repos.o/r.security'
const COST = `${PATH}.max_cost_usd_per_day`
const AT = 'on PR #7 at abc1234'
const at = { pr: 7, head: 'abc1234' }

/**
 * The entries as the build before causes wrote them, word for word: one per pattern. Never
 * rewritten with the messages of today: databases hold these.
 */
const OLD: [WorkEventKind, string, string, unknown][] = [
  [
    'state',
    'model API rate limit on claude-opus-4-8; retrying at 2026-12-20T02:05:00.000Z (retry 1 of 5)',
    'rate_limited',
    { model: 'claude-opus-4-8', until: '2026-12-20T02:05:00.000Z' },
  ],
  [
    'state',
    'model API rate limit on m; held until 2026-12-20T03:00:00.000Z; 6 runs in a row cut off; enqueue again to retry',
    'rate_limited',
    { model: 'm', until: '2026-12-20T03:00:00.000Z' },
  ],
  ['enqueued', `queued automatically: ${PATH}.queue is auto`, 'auto_queued', null],
  ['enqueued', 'CI failed on the pull request', 'ci_failed', null],
  [
    'state',
    `not queued automatically: ${PATH}.max_per_day (1) reached: 1 task(s) queued automatically on 2026-12-19 (UTC); stays IMPORTED`,
    'not_auto_queued',
    { reason: 'daily_limit', setting: 'max_per_day' },
  ],
  [
    'state',
    `not queued automatically: ${COST} ($5.00) spent: $5.00 on 2026-12-19 (UTC); stays IMPORTED`,
    'not_auto_queued',
    { reason: 'daily_limit', setting: 'max_cost_usd_per_day' },
  ],
  [
    'state',
    'not queued automatically: an earlier task of its alerts ended without a change (alerts 1, 2 in T-1 (FAILED); alert 3 in T-2 (CANCELLED)); a human queues it',
    'not_auto_queued',
    {
      reason: 'ended_before',
      ended: 'alerts 1, 2 in T-1 (FAILED); alert 3 in T-2 (CANCELLED)',
    },
  ],
  [
    'state',
    `not queued automatically: ${COST} is spent for today (UTC); not started, stays IMPORTED`,
    'run_not_started',
    { reason: 'daily_limit', setting: 'max_cost_usd_per_day', to: 'IMPORTED' },
  ],
  [
    'state',
    `${COST} is spent for today (UTC): not started; enqueue it to run anyway`,
    'run_not_started',
    { reason: 'daily_limit', setting: 'max_cost_usd_per_day', to: 'WAITING_FOR_HUMAN' },
  ],
  [
    'state',
    `waits in the queue: what is left today (UTC) of ${COST} is held by runs in flight`,
    'waits_for_budget',
    { setting: 'max_cost_usd_per_day' },
  ],
  [
    'state',
    'waits for T-9, which is running: both are expected to change a.ts. Starts once T-9 is done (its pull request merged or closed, or the task completed, cancelled or failed)',
    'held',
    { task: 'T-9' },
  ],
  [
    'state',
    'waits for T-9 (PR #2 open): both are expected to change a.ts. Starts when that pull request is merged or closed',
    'held',
    { task: 'T-9' },
  ],
  [
    'state',
    'waits for T-9 (WAITING_FOR_HUMAN, no open pull request): both are expected to change a.ts. Starts once T-9 is done (its pull request merged or closed, or the task completed, cancelled or failed)',
    'held',
    { task: 'T-9' },
  ],
  [
    'state',
    'base moved to the current default branch: 1a2b3c4d → 5e6f7a8b (it waited for T-12)',
    'waited',
    { task: 'T-12' },
  ],
  [
    'state',
    'starts from the current default branch at 5e6f7a8b (it waited for T-12)',
    'waited',
    { task: 'T-12' },
  ],
  [
    'state',
    'base not brought up to date (it waited for T-12): an earlier update is still open; after it is resolved run tiller task update',
    'waited',
    { task: 'T-12' },
  ],
  [
    'state',
    'update 1a2b3c4d → 5e6f7a8b (it waited for T-12): 2 file(s) conflict; the agent resolves them in this run',
    'waited',
    { task: 'T-12' },
  ],
  [
    'state',
    'update 1a2b3c4d → 5e6f7a8b: merged without conflicts',
    'base_merged',
    { head: '5e6f7a8b', conflict: false },
  ],
  [
    'state',
    'update 1a2b3c4d → 5e6f7a8b: 2 file(s) conflict; queued for the agent',
    'base_merged',
    { head: '5e6f7a8b', conflict: true },
  ],
  [
    'state',
    'lockfile written by the factory through the registry proxy: pnpm-lock.yaml, web/package-lock.json (`pnpm install --lockfile-only`, `cd web && npm install --package-lock-only`) → abcdef12',
    'lockfile_written',
    {
      files: ['pnpm-lock.yaml', 'web/package-lock.json'],
      commands: ['pnpm install --lockfile-only', 'cd web && npm install --package-lock-only'],
      commit: 'abcdef12',
    },
  ],
  [
    'pr',
    'PR #4 conflicts with the default branch: update the task to resolve it',
    'pr_conflict',
    null,
  ],
  ['pr', 'no pull request: the task started on another branch', 'no_pull_request', null],
  ['pr', 'PR #7 merged → COMPLETED', 'completed', null],
  [
    'registry',
    '@babel/core is not imported: no JS/TS source under the repository root imports or requires it, so the tests say nothing about the new version (a note, not a failure)',
    'not_imported',
    { package: '@babel/core' },
  ],
  [
    'registry',
    'lodash is now imported: a JS/TS source under `web/` of the delivered change imports or requires it',
    'now_imported',
    { package: 'lodash' },
  ],
  ['pr', `enabling auto-merge ${AT}: asking GitHub`, 'auto_merge_enabling', at],
  [
    'pr',
    `auto-merge enabled ${AT} (squash): ${PATH}.merge is auto, merge_only allows patch\n- merge decision: may merge without a human (x)`,
    'auto_merge_enabled',
    at,
  ],
  [
    'pr',
    `auto-merge disabled ${AT}: the pull request moved to def5678; the new head is decided anew`,
    'auto_merge_disabled',
    at,
  ],
  [
    'pr',
    `auto-merge not enabled ${AT}: GitHub refused (no); a human merges`,
    'auto_merge_not_enabled',
    at,
  ],
  [
    'pr',
    `auto-merge not confirmed ${AT}: no answer from GitHub was recorded (the factory stopped, or the request failed), and auto-merge is off; decided again`,
    'auto_merge_interrupted',
    at,
  ],
  [
    'pr',
    `auto-merge could not reach GitHub ${AT}: 503; tried again on the next sync (1 of 3)`,
    'auto_merge_unreached',
    at,
  ],
  [
    'pr',
    `auto-merge turned off on GitHub ${AT}: alice turned it off; the factory does not turn auto-merge on again for this pull request, a human merges`,
    'auto_merge_human_off',
    at,
  ],
  [
    'pr',
    `auto-merge stays off ${AT}: alice commented on the pull request (comment 5); the factory does not turn auto-merge on for this task, a human merges`,
    'auto_merge_human',
    at,
  ],
  [
    'pr',
    'merge decision: merge; GitHub has nothing to wait for, left to a human (PR #7 at abc1234, merge state CLEAN)',
    'auto_merge_left',
    at,
  ],
  [
    'pr',
    `auto-merge refused ${AT}: squash is off: see settings; the pull request stays a draft, a human merges`,
    'auto_merge_refused',
    { ...at, reason: 'squash is off: see settings', draft: true },
  ],
  [
    'pr',
    `auto-merge refused ${AT}: squash is off; a human merges`,
    'auto_merge_refused',
    { ...at, reason: 'squash is off', draft: false },
  ],
  [
    'pr',
    `auto-merge waits ${AT}: required checks of main have not passed on the head yet: ci, build`,
    'auto_merge_waits',
    { ...at, reason: 'required checks of main have not passed on the head yet: ci, build' },
  ],
]

it.each(OLD)('an old %s entry of the factory: %s', (kind, text, cause, detail) => {
  const e = { actor: 'factory' as Actor, kind, text }
  expect(classified(e)).toEqual({ cause, detail })
  // one with a cause is not read by its text, whatever it says
  expect(classified({ ...e, cause: 'review_round' })).toEqual({
    cause: 'review_round',
    detail: null,
  })
  // nor is another kind of entry, or another's words
  expect(classified({ ...e, kind: 'message' }).cause).toBeNull()
  if (cause !== 'ci_failed') expect(classified({ ...e, actor: 'agent' }).cause).toBeNull()
  // a cause this build does not know is none
  expect(classified({ ...e, cause: 'later_build' as never })).toEqual({ cause, detail })
})

it("a person's entries: a completed task, a CI fix and an update they asked for", () => {
  const human = (kind: WorkEventKind, text: string) => classified({ actor: 'human', kind, text })
  expect(human('state', 'COMPLETED').cause).toBe('completed')
  expect(human('enqueued', 'CI failed on the pull request').cause).toBe('ci_failed')
  expect(human('enqueued', 'update from the default branch').cause).toBe('base_update')
  expect(human('state', 'CANCELLED').cause).toBeNull()
  expect(human('enqueued', 'queued automatically: forged').cause).toBeNull()
  expect(human('message', 'COMPLETED').cause).toBeNull()
})

it('entries that say none of it have no cause', () => {
  for (const [kind, text] of [
    ['state', 'run error: x'],
    ['state', 'lockfile in step with the manifests (`pnpm i`)'],
    ['state', 'not started: the task started on another branch'],
    ['state', 'overlaps with T-9 (FAILED): both are expected to change a.ts. Does not wait'],
    ['state', 'base moved to the current default branch: 1a2b3c4d → 5e6f7a8b'],
    ['pr', 'draft PR #7: https://github.com/o/r/pull/7'],
    ['pr', 'merge decision: merge\n- ci: passed'],
    ['pr', 'PR #7 closed without merge → CANCELLED'],
    ['registry', 'registry facts for lodash (npm):\n- resolved: 1.0.0'],
    ['state', null],
  ] as const)
    expect(classified({ actor: 'factory', kind, text })).toEqual({ cause: null, detail: null })
})

it("whose word a review entry is: by its detail, an old one's by its text", () => {
  const review = { actor: 'factory' as const, kind: 'review' as const, cause: null }
  expect(readerOf({ ...review, text: 'x', detail: { reader: 'second' } })).toBe('second')
  expect(readerOf({ ...review, text: 'second reader: x', detail: { reader: 'deep' } })).toBe('deep')
  expect(readerOf({ ...review, text: 'second reader: no concerns' })).toBe('second')
  // a skipped reading had its cause before it had a detail
  const skipped = { ...review, cause: 'reading_skipped' as const }
  expect(readerOf({ ...skipped, text: 'second reader and deep reader skipped: x' })).toBe('second')
  expect(readerOf({ ...skipped, text: 'deep reader skipped: x' })).toBeUndefined()
  expect(readerOf({ ...review, text: 'review loop stopped after 1 round: x' })).toBeUndefined()
  expect(readerOf({ ...review, kind: 'enqueued', text: 'second reader: x' })).toBeUndefined()
})

it('the daily limits count old entries with new ones: tasks queued today, and the note said today', () => {
  const store = new Store(':memory:', '/tmp/unused')
  Object.defineProperty(store.sql, 'now', { value: () => '2026-12-19T10:00:00.000Z' })
  const items = new WorkItems(store)
  const task = () =>
    items.create({
      title: 't',
      body: '',
      repo: 'o/r',
      dataset: 'd',
      config: 'c',
      base_commit: 'abc',
      source: 'dependabot',
      external_url: null,
    }).id
  const [a, b, c] = [task(), task(), task()]
  const day = new SecurityDay(items)
  oldRow(items, a, 'enqueued', `queued automatically: ${PATH}.queue is auto`)
  items.event(b, 'factory', 'enqueued', 'reworded', { cause: 'auto_queued' })
  // another cause: its words do not count
  oldRow(items, c, 'enqueued', 'queued automatically: x', { cause: 'review_round' })
  expect(day.queued('o/r', '2026-12-19')).toBe(2)
  // a cause this build does not know is none: they do
  const text = `queued automatically: ${PATH}.queue is auto`
  oldRow(items, task(), 'enqueued', text, { cause: 'later_build' as never })
  expect(day.queued('o/r', '2026-12-19')).toBe(3)

  const said = (id: string, setting: 'max_per_day' | 'max_cost_usd_per_day' = 'max_per_day') =>
    limitSaid(items.events(id), setting, '2026-12-19')
  oldRow(items, a, 'state', `not queued automatically: ${PATH}.max_per_day (1) reached: 1 …`)
  expect([said(a), said(a, 'max_cost_usd_per_day'), said(b)]).toEqual([true, false, false])
  expect(limitSaid(items.events(a), 'max_per_day', '2026-12-20')).toBe(false)
  // a run that went to a human is not the note of the day; one that went back to IMPORTED is
  items.say(b, 'state', notStartedEvent('o/r', 'WAITING_FOR_HUMAN'))
  oldRow(
    items,
    b,
    'state',
    `${COST} is spent for today (UTC): not started; enqueue it to run anyway`,
  )
  expect(said(b, 'max_cost_usd_per_day')).toBe(false)
  oldRow(
    items,
    b,
    'state',
    `not queued automatically: ${COST} is spent for today (UTC); not started, stays IMPORTED`,
  )
  expect(said(b, 'max_cost_usd_per_day')).toBe(true)
})

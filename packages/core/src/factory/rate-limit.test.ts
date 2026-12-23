import { expect, it } from 'vitest'
import type { GatewayUsage } from '../sandbox/gateway.js'
import { Store } from '../store/store.js'
import { checkEventRows, oldRow, reword } from './event-rows.testing.js'
import { WorkItems } from './items.js'
import {
  backoffSeconds,
  cutOffStreak,
  exhaustedEvent,
  preflightCutOffStreak,
  RateLimits,
  rateLimited,
  retryEvent,
} from './rate-limit.js'

checkEventRows()

const LIMIT_TEXT =
  "API Error: Request rejected (429) · This request would exceed your account's rate limit. Please try again later."

const usage = (over: Partial<GatewayUsage>): GatewayUsage => ({
  label: 'T-1 run 1',
  budget_usd: 1,
  spent_usd: 0.2,
  requests: 3,
  refused: 0,
  reasons: {},
  budget_hit: false,
  tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  models: {},
  ...over,
})

/** Claude Code's result event with `is_error`: its text is Claude Code's own message */
const cc = (over: {
  exit?: 'ok' | 'error' | 'timeout'
  finalText?: string
  limit?: 'max_turns'
}) => ({ exit: 'error' as const, result_is_error: true as const, ...over })

it("recognizes a run that ended on the model API's rate limit from Claude Code's own error", () => {
  expect(rateLimited(cc({ finalText: LIMIT_TEXT }), undefined)).toEqual({})
  // a subscription's usage limit says when it resets
  const now = Date.parse('2026-12-20T10:00:00Z')
  const reset = Math.floor(now / 1000) + 3 * 3600
  expect(
    rateLimited(cc({ finalText: `Claude AI usage limit reached|${reset}` }), undefined, now),
  ).toEqual({ retryAfterS: 3 * 3600 })
  // not an error, another limit, another error
  expect(rateLimited(cc({ exit: 'ok', finalText: LIMIT_TEXT }), undefined)).toBeUndefined()
  expect(rateLimited(cc({ exit: 'timeout', finalText: LIMIT_TEXT }), undefined)).toBeUndefined()
  expect(rateLimited(cc({ limit: 'max_turns', finalText: LIMIT_TEXT }), undefined)).toBeUndefined()
  expect(rateLimited(cc({ finalText: 'API Error: 500 overloaded' }), undefined)).toBeUndefined()
  // only at the start of the text: a message that quotes one is not one
  expect(
    rateLimited(cc({ finalText: `Retried the build.\n${LIMIT_TEXT}` }), undefined),
  ).toBeUndefined()
  expect(
    rateLimited(cc({ finalText: 'Note: the usage limit reached its cap in the test.' }), undefined),
  ).toBeUndefined()
})

it("never reads the agent's own prose: no is_error result, or another harness", () => {
  // the same text without Claude Code's is_error (OpenCode, Codex: the agent's final message)
  expect(rateLimited({ exit: 'error', finalText: LIMIT_TEXT }, undefined)).toBeUndefined()
  expect(
    rateLimited(
      { exit: 'error', finalText: 'Claude AI usage limit reached|1766224800' },
      undefined,
    ),
  ).toBeUndefined()
})

it("the gateway's count of upstream 429 answers decides over the text when it has one", () => {
  const limited = usage({ rate_limited: 4, rate_limited_last: true, retry_after_s: 90 })
  expect(rateLimited({ exit: 'error', finalText: 'whatever' }, limited)).toEqual({
    retryAfterS: 90,
  })
  expect(
    rateLimited({ exit: 'error' }, usage({ rate_limited: 1, rate_limited_last: true })),
  ).toEqual({})
  // recovered from the 429s, then failed otherwise: not the rate limit, whatever the text says
  const recovered = usage({ rate_limited: 3, rate_limited_last: false })
  expect(rateLimited(cc({ finalText: LIMIT_TEXT }), recovered)).toBeUndefined()
  // a gateway without the count: the text
  expect(rateLimited(cc({ finalText: LIMIT_TEXT }), usage({}))).toEqual({})
})

it('backs off 5 minutes, doubling up to an hour, or longer when the API asks', () => {
  expect([1, 2, 3, 4, 5, 6].map((n) => backoffSeconds(n))).toEqual([
    300, 600, 1200, 2400, 3600, 3600,
  ])
  expect(backoffSeconds(1, 60)).toBe(300)
  expect(backoffSeconds(1, 7200)).toBe(7200)
})

function task() {
  const items = new WorkItems(new Store(':memory:', '/tmp/unused'))
  const item = items.create({
    title: 'Fix it',
    body: 'details',
    repo: 'o/r',
    dataset: 'd',
    config: 'c',
    base_commit: 'abc',
    source: 'manual',
    external_url: null,
  })
  const run = (n: number, cut: boolean) => {
    const id = `run-${n}`
    items.event(item.id, 'factory', 'run_started', `run ${n}`, { runId: id })
    if (cut) items.say(item.id, 'state', retryEvent('m', new Date(n * 1000), n), id)
  }
  return { items, id: item.id, run }
}

it('a cut-off run leaves the messages it carried pending; counts the cut-off runs in a row', () => {
  const { items, id, run } = task()
  items.event(id, 'human', 'message', 'use the hook')
  items.event(id, 'human', 'enqueued', null)
  run(1, false)
  expect(items.pendingMessages(id)).toEqual([])
  items.event(id, 'factory', 'message', "the second reader's concerns")
  run(2, true)
  expect(items.pendingMessages(id)).toEqual(["the second reader's concerns"])
  run(3, true)
  expect(items.pendingMessages(id)).toEqual(["the second reader's concerns"])
  expect(items.cutOffRuns(id)).toEqual(new Set(['run-2', 'run-3']))
  expect(cutOffStreak(items.events(id), items.cutOffRuns(id))).toBe(2)
  // a human asking again starts the count anew
  items.event(id, 'human', 'enqueued', null)
  expect(cutOffStreak(items.events(id), items.cutOffRuns(id))).toBe(0)
  run(4, true)
  expect(cutOffStreak(items.events(id), items.cutOffRuns(id))).toBe(1)
  // a run that was not cut off ends the streak, and takes the messages
  run(5, false)
  expect(cutOffStreak(items.events(id), items.cutOffRuns(id))).toBe(0)
  expect(items.pendingMessages(id)).toEqual([])
})

it('holds a model until the latest time on the timeline: a restarted worker reads it back', async () => {
  const { items, id, run } = task()
  run(1, false)
  const now = Date.parse('2026-12-20T10:00:00Z')
  const at = (min: number) => new Date(now + min * 60_000)
  items.say(id, 'state', retryEvent('m', at(10), 1), 'r-a')
  items.say(id, 'state', exhaustedEvent('other', at(30), 6), 'r-a')
  items.say(id, 'state', retryEvent('m', at(5), 1), 'r-a')
  // read from the detail, whatever the words
  reword(items)
  const limits = new RateLimits(items, () => now)
  expect(limits.until('m')).toBe(at(10).getTime())
  expect(limits.until('other')).toBe(at(30).getTime())
  expect(limits.until('free')).toBeUndefined()
  limits.now = () => now + 11 * 60_000
  expect(limits.until('m')).toBeUndefined()
  // a task held back is skipped until its time, while its next run is on the held model
  limits.holdTask(id, 'm', at(20).getTime())
  let model = 'm'
  const modelOf = async () => model
  expect(await limits.taskHeld(id, modelOf)).toBe(true)
  expect(limits.heldTasks()).toEqual([id])
  // moved to another model: let go
  model = 'free'
  expect(await limits.taskHeld(id, modelOf)).toBe(false)
  expect(limits.heldTasks()).toEqual([])
  model = 'm'
  limits.holdTask(id, 'm', at(20).getTime())
  limits.now = () => now + 21 * 60_000
  expect(await limits.taskHeld(id, modelOf)).toBe(false)
  expect(limits.heldTasks()).toEqual([])
})

it('marks from before they had a cause hold too; the words of an entry with another cause do not', () => {
  const { items, id, run } = task()
  const until = '2026-12-20T10:10:00.000Z'
  items.event(id, 'human', 'message', 'use the hook')
  run(1, false)
  const text = `model API rate limit on old; retrying at ${until} (retry 1 of 5)`
  oldRow(items, id, 'state', text, { run_id: 'run-1' })
  // one that names no time marks the run and holds nothing
  oldRow(items, id, 'state', 'model API rate limit', { run_id: 'run-0' })
  const other = text.replace(' old;', ' other;')
  oldRow(items, id, 'state', other, { run_id: 'run-9', cause: 'held' })
  expect(items.rateLimitMarks().map((m) => m.detail)).toEqual([{ model: 'old', until }])
  expect(items.cutOffRuns(id)).toEqual(new Set(['run-1', 'run-0']))
  expect(items.pendingMessages(id)).toEqual(['use the hook'])
  const limits = new RateLimits(items, () => Date.parse('2026-12-20T10:00:00Z'))
  expect(limits.until('old')).toBe(Date.parse(until))
  expect(limits.until('other')).toBeUndefined()
  // counted in a row with this build's
  items.say(id, 'state', retryEvent('m', new Date(0), 2), 'pre-2')
  expect(preflightCutOffStreak(items.events(id).filter((e) => e.kind !== 'run_started'))).toBe(4)
})

// The runs of the gateway before a restart, from what it wrote down (gateway-journal.ts).
import type { GatewayUsage } from '../../packages/core/src/sandbox/gateway-types.ts'
import { isObject } from './common.ts'
import { num } from './gateway-prices.ts'
import type { Run } from './gateway-runs.ts'

/** What is written down of the runs. `t`: the run's token. */
export type JournalRecord =
  /** a run was opened, at this time, with this grant */
  | { did: 'open'; t: string; at: number; grant: unknown }
  /** before a model call goes upstream: the most it can cost is held back */
  | { did: 'hold'; t: string; id: number; model: string; usd: number }
  /** the run's count, after the call `id` was counted */
  | { did: 'count'; t: string; id?: number; count: Count }
  /** the run is being closed: its key serves nothing more */
  | { did: 'closing'; t: string }
  /** the run was closed: its report, kept until then */
  | { did: 'closed'; t: string; report: unknown; until: number }

type Count = Pick<
  Run,
  | 'spent_usd'
  | 'requests'
  | 'refused'
  | 'reasons'
  | 'budget_hit'
  | 'rate_limited'
  | 'rate_limited_last'
  | 'retry_after_s'
  | 'key_refused'
  | 'key_refused_last'
  | 'tokens'
  | 'by_model'
>

export const countOf = (run: Run): Count => ({
  spent_usd: run.spent_usd,
  requests: run.requests,
  refused: run.refused,
  reasons: run.reasons,
  budget_hit: run.budget_hit,
  rate_limited: run.rate_limited,
  rate_limited_last: run.rate_limited_last,
  retry_after_s: run.retry_after_s,
  key_refused: run.key_refused,
  key_refused_last: run.key_refused_last,
  tokens: run.tokens,
  by_model: run.by_model,
})

/** a record that does not read: what the runs spent is not known then */
const unreadable = (what: string): never => {
  throw new Error(`${what} does not read`)
}
const amount = (v: unknown, what: string): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : unreadable(what)

function setCount(run: Run, count: unknown) {
  if (!isObject(count) || !isObject(count.tokens) || !isObject(count.by_model))
    return unreadable('a count')
  run.spent_usd = amount(count.spent_usd, 'the spend of a run')
  run.requests = amount(count.requests, 'the requests of a run')
  run.refused = num(count.refused)
  run.reasons = {}
  if (isObject(count.reasons))
    for (const [why, times] of Object.entries(count.reasons)) run.reasons[why] = num(times)
  run.budget_hit = count.budget_hit === true
  run.rate_limited = num(count.rate_limited)
  run.rate_limited_last = count.rate_limited_last === true
  run.retry_after_s = typeof count.retry_after_s === 'number' ? count.retry_after_s : undefined
  run.key_refused = num(count.key_refused)
  run.key_refused_last = count.key_refused_last === true
  const { input, output, cache_read, cache_write } = count.tokens
  run.tokens = {
    input: num(input),
    output: num(output),
    cache_read: num(cache_read),
    cache_write: num(cache_write),
  }
  run.by_model = {}
  for (const [model, of] of Object.entries(count.by_model))
    if (isObject(of)) run.by_model[model] = { requests: num(of.requests), usd: num(of.usd) }
}

/** add a call to what the run spent on a model */
export function countModel(by_model: GatewayUsage['models'], model: string, usd: number) {
  const of = by_model[model] ?? { requests: 0, usd: 0 }
  by_model[model] = { requests: of.requests + 1, usd: Math.round((of.usd + usd) * 1e6) / 1e6 }
}

/**
 * Charge what was held back for calls that were never counted: they went upstream, and what they
 * cost was lost with the process. Returns how much.
 */
function chargeHeld(run: Run): number {
  let usd = 0
  for (const held of run.held_back.values()) {
    usd += held.usd
    run.requests++
    countModel(run.by_model, held.model, held.usd)
  }
  run.held_back.clear()
  run.spent_usd += usd
  if (run.spent_usd >= run.budget_usd) run.budget_hit = true
  return usd
}

export interface Restored {
  open: { run: Run; closing: boolean; charged_usd: number }[]
  closed: { token: string; report: unknown; until: number }[]
}

/**
 * The runs as the records leave them; `runOf` makes a run of a grant as opening one does. Throws
 * on a record that does not read.
 */
export function restored(
  records: unknown[],
  runOf: (grant: unknown, at: number) => Run | undefined,
): Restored {
  const open = new Map<string, { run: Run; closing: boolean }>()
  const closed: Restored['closed'] = []
  for (const record of records) {
    if (!isObject(record) || typeof record.t !== 'string') return unreadable('a record')
    const { did, t: token } = record
    if (did === 'open') {
      const run = runOf(record.grant, amount(record.at, 'the time of a run'))
      if (run) open.set(token, { run, closing: false })
      continue
    }
    if (did === 'closed') {
      open.delete(token)
      closed.push({ token, report: record.report, until: amount(record.until, 'a report') })
      continue
    }
    const of = open.get(token)
    // of a run that is not restored: it is unknown from now on, and serves nothing
    if (!of) continue
    if (did === 'closing') of.closing = true
    else if (did === 'hold')
      of.run.held_back.set(amount(record.id, 'a reservation'), {
        model: String(record.model),
        usd: amount(record.usd, 'a reservation'),
      })
    else if (did === 'count') {
      setCount(of.run, record.count)
      if (record.id !== undefined) of.run.held_back.delete(amount(record.id, 'a reservation'))
    } else return unreadable('a record')
  }
  return {
    open: [...open.values()].map((of) => ({ ...of, charged_usd: chargeHeld(of.run) })),
    closed,
  }
}

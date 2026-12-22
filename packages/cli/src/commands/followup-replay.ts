import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type CacheTtlEstimate,
  cacheTiming,
  expectedReplayCost,
  type FollowupFilter,
  type FollowupRound,
  followupSummary,
  type RereadSpend,
  type RoundResult,
  renderCacheTiming,
  renderFollowupSummary,
  roundCost,
  roundLine,
  UserError,
} from '@codetiller/core'
import { askToContinue, defaultMaxUsd, instant } from './reread.js'

export interface FollowupsOpts {
  replay?: boolean
  since?: string
  until?: string
  repo?: string
  yes?: boolean
  json?: boolean
  /** stop once the batch has spent this much (US dollars) */
  maxUsd?: string
}

/** what `tiller task followups` needs of the factory */
export interface FollowupReplayer {
  followupRounds(filter: FollowupFilter): {
    rounds: FollowupRound[]
    left: { factory: number; cut_off: number; unfinished: number }
  }
  followupCacheTtl(rounds: FollowupRound[]): Promise<CacheTtlEstimate>
  replayFollowup(round: FollowupRound): Promise<RoundResult>
  /** records what the batch has spent so far (`factory_costs`, kind `followups`); returns its id */
  recordFollowups(spend: RereadSpend): number
}

const usd = (n: number) => `$${n.toFixed(2)}`
const mins = (s: number | null) => (s === null ? '?' : `${Math.round(s / 60)} min`)

/** a round as JSON: ids and figures, not the task */
const roundJson = (r: FollowupRound) => ({
  task: r.item.id,
  run: r.run.id,
  seq: r.run.seq,
  previous: r.previous.id,
  started_at: r.run.started_at,
  messages: r.messages.map((m) => ({ id: m.id, actor: m.actor, at: m.at })),
  recorded: { cost_usd: r.run.cost_usd, turns: r.run.turns, duration_s: r.run.duration_s },
  answer_after_s: r.answer_after_s,
  start_after_s: r.start_after_s,
})

/**
 * `tiller task followups`: the recorded follow-up rounds of a period (runs after a task's first,
 * started by a human's messages; tasks marked as experiments left out) and, from the recorded
 * runs, how soon after the run before the answer came and the run started (what
 * `factory.followup.cache_ttl` decides on). Reads only.
 *
 * With `--replay`, each round runs again twice from the commit it started from, in a throwaway
 * workspace through the gateway with the run's config: `resume` (a copy of the task's session as
 * it was before the round, `continue.md`) and `fresh` (`continue-fresh.md`). Each head gets the
 * factory's verification and, when it passes, the second reader. Prints per round and in total
 * cost, cache tokens, turns, duration and whether the fix was delivered, with the paired deltas
 * and their bootstrap interval, and writes it all to `<artifacts>/followups-<time>/followups.json`.
 * The expected cost and the cap (`--max-usd`) are said first and asked about (unless `--yes`); no
 * round starts once the cap is reached. Records nothing on the tasks; what it spends is recorded
 * as the factory's (kind `followups`, after each round), shown by `tiller analyze`, and counts
 * toward no budget. The question and messages go to stderr; stdout carries the rounds and the
 * summary, or with `--json` the JSON alone.
 */
export async function followupsCommand(
  factory: FollowupReplayer,
  id: string | undefined,
  opts: FollowupsOpts,
  io: {
    artifacts: string
    out?: (s: string) => void
    err?: (s: string) => void
    confirm?: (question: string) => Promise<boolean>
    now?: () => Date
  },
) {
  const out = io.out ?? ((s: string) => process.stdout.write(`${s}\n`))
  const err = io.err ?? ((s: string) => process.stderr.write(`${s}\n`))
  const confirm = io.confirm ?? askToContinue
  if (opts.since === undefined)
    throw new UserError('tiller task followups needs --since <date>: the period of the rounds')
  if (!opts.replay) {
    const only = (['yes', 'maxUsd'] as const).filter((k) => opts[k] !== undefined)
    if (only.length)
      throw new UserError(
        `${only.map((k) => (k === 'maxUsd' ? '--max-usd' : '--yes')).join(', ')}: only with --replay`,
      )
  }
  let maxUsd: number | undefined
  if (opts.maxUsd !== undefined) {
    maxUsd = Number(opts.maxUsd)
    if (!opts.maxUsd.trim() || !Number.isFinite(maxUsd) || maxUsd <= 0)
      throw new UserError(`--max-usd: not an amount above 0: ${opts.maxUsd}`)
  }
  const filter: FollowupFilter = {
    since: instant('--since', opts.since),
    ...(opts.until !== undefined ? { until: instant('--until', opts.until) } : {}),
    ...(opts.repo ? { repo: opts.repo } : {}),
    ...(id ? { id } : {}),
  }
  const { rounds, left } = factory.followupRounds(filter)
  const leftOut = [
    left.factory ? `${left.factory} started by the factory alone` : '',
    left.cut_off ? `${left.cut_off} cut off by the rate limit` : '',
    left.unfinished ? `${left.unfinished} unfinished` : '',
  ].filter(Boolean)
  const leftWords = leftOut.length ? ` (follow-up runs left out: ${leftOut.join(', ')})` : ''
  if (!rounds.length) {
    err(`no follow-up rounds started by a human's message in the period${leftWords}`)
    return
  }
  const timing = cacheTiming(rounds)
  const cacheTtl = await factory.followupCacheTtl(rounds)

  if (!opts.replay) {
    if (opts.json) {
      out(
        JSON.stringify(
          { filter, left, rounds: rounds.map(roundJson), timing, cache_ttl: cacheTtl },
          null,
          2,
        ),
      )
      return
    }
    for (const r of rounds)
      out(
        `${r.item.id} ${r.run.id} (run ${r.run.seq}, ${r.messages.length} message${r.messages.length === 1 ? '' : 's'}): answer ${mins(r.answer_after_s)} and run ${mins(r.start_after_s)} after the run before · recorded ${r.run.cost_usd === null ? '?' : usd(r.run.cost_usd)}`,
      )
    out('')
    out(`${rounds.length} rounds${leftWords}`)
    out(renderCacheTiming(timing, cacheTtl))
    return
  }

  const tasks = new Set(rounds.map((r) => r.item.id)).size
  const cost = expectedReplayCost(rounds)
  const cap = maxUsd ?? defaultMaxUsd(cost.usd)
  const unknown = cost.unknown ? `, ${cost.unknown} of them without a recorded cost` : ''
  const capSaid = `--max-usd${maxUsd === undefined ? ', default: the expected cost and a margin' : ''}`
  const what = `${rounds.length} follow-up rounds of ${tasks} tasks${leftWords}, each replayed twice (resume and fresh): expected cost about ${usd(cost.usd)} (twice what the rounds cost when recorded${unknown}; the second reader on each head that passes verification comes on top); no round starts once ${usd(cap)} is spent (${capSaid}); counts toward no budget`
  if (opts.yes) err(what)
  else if (!(await confirm(`${what}. Continue?`))) {
    err('nothing replayed')
    return
  }
  const started = (io.now ?? (() => new Date()))()
  const dir = join(io.artifacts, `followups-${started.toISOString().replace(/[:.]/g, '-')}`)
  const file = join(dir, 'followups.json')
  const results: RoundResult[] = []
  let spent = 0
  /** rounds replayed (not skipped) */
  let done = 0
  const record: RereadSpend = {
    cost_usd: 0,
    readings: 0,
    started_at: started.toISOString(),
    artifact: file,
  }
  record.id = factory.recordFollowups(record)
  const recordSpend = (finished?: boolean) =>
    factory.recordFollowups({ ...record, cost_usd: spent, readings: done, finished })
  let stop: string | undefined
  for (const round of rounds) {
    if (spent >= cap) {
      stop = `stopped at --max-usd ${usd(cap)}`
      break
    }
    // a round that fails in a way the replay did not foresee is said and skipped: the batch goes
    // on, and what the rounds before it spent is written and recorded
    const r = await factory.replayFollowup(round).catch(
      (e: Error): RoundResult => ({
        round,
        skipped: `could not be replayed: ${e.message.replace(/\s+/g, ' ').slice(0, 200)}`,
        arms: {},
      }),
    )
    spent += roundCost(r)
    if (!r.skipped) done++
    recordSpend()
    results.push(r)
    if (!opts.json) out(roundLine(r))
  }
  const notRun = rounds.slice(results.length)
  const stopped = stop ? `${stop}: ${notRun.length} of ${rounds.length} rounds not run` : undefined
  const summary = followupSummary(results, { notRun: notRun.length, timing, cacheTtl })
  const spentLine = `spent ${usd(spent)} on ${done} round${done === 1 ? '' : 's'}`
  const batch = {
    filter,
    left,
    expected_usd: cost.usd,
    max_usd: cap,
    spent_usd: spent,
    stopped: stopped ?? null,
    not_run: notRun.map((r) => r.run.id),
    summary,
    rounds: results.map((r) => ({
      ...roundJson(r.round),
      skipped: r.skipped ?? null,
      arms: r.arms,
    })),
  }
  await mkdir(dir, { recursive: true })
  await writeFile(file, `${JSON.stringify(batch, null, 2)}\n`)
  recordSpend(true)
  if (opts.json) {
    if (stopped) err(stopped)
    err(`${spentLine}; written to ${file}`)
    out(JSON.stringify({ ...batch, artifacts: file }, null, 2))
    return
  }
  out('')
  out(renderFollowupSummary(summary))
  if (stopped) out(stopped)
  out(`${spentLine}; written to ${file}`)
}

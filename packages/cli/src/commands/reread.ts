import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import {
  backoffSeconds,
  CLASSIFY_MODES,
  type Classify,
  expectedCost,
  type RereadCandidate,
  type RereadResult,
  type RereadSpend,
  renderRereadSummary,
  rereadLine,
  rereadSummary,
  UserError,
} from '@codetiller/core'

export interface RereadOpts {
  since?: string
  until?: string
  repo?: string
  classify?: string
  yes?: boolean
  json?: boolean
  /** stop once the batch's readings have spent this much (US dollars) */
  maxUsd?: string
  /** wait at most this many minutes in all for the model API's rate limit */
  maxWait?: string
}

/** what `--reread` needs of the factory */
export interface Rereader {
  rereadCandidates(filter: { since: string; until?: string; repo?: string; id?: string }): {
    candidates: RereadCandidate[]
    rounds: number
  }
  reread(c: RereadCandidate, classify?: Classify): Promise<RereadResult>
  /** records what the batch has spent so far (`factory_costs`); returns the record's id */
  recordReread(spend: RereadSpend): number
}

/** a date option as an instant (ISO) */
export function instant(flag: string, v: string): string {
  const t = Date.parse(v)
  if (Number.isNaN(t)) throw new UserError(`${flag}: not a date: ${v}`)
  return new Date(t).toISOString()
}

/** the question before spending, on stderr: yes only for y/yes */
export async function askToContinue(question: string): Promise<boolean> {
  if (!process.stdin.isTTY)
    throw new UserError(`${question}: no terminal to answer on; pass --yes to continue`)
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim())
  } finally {
    rl.close()
  }
}

/**
 * `--max-usd` when none is given: the expected cost and a margin (a quarter of it, at least $1),
 * for readings that take longer than they did when recorded.
 */
export const defaultMaxUsd = (expected: number) => Math.max(expected * 1.25, expected + 1)

/** `--max-wait` when none is given (minutes): the rate limit may hold the batch this long in all */
export const DEFAULT_MAX_WAIT_MIN = 60

const usd = (n: number) => `$${n.toFixed(2)}`

/**
 * `tiller task review --reread`: the second reader's recorded `notes` and `ok` readings of a
 * period read again with today's prompt, at the head each one read. The expected cost and the cap
 * (`--max-usd`) are said first and asked about (unless `--yes`); the batch stops once what it
 * spent reaches the cap. A reading the model API's rate limit (HTTP 429) cut off is read again after
 * the back-off of the factory's runs (doubling from 5 minutes, at least the API's `retry-after`),
 * as long as the waits stay within `--max-wait` in all; else the batch stops there and the
 * readings left are not read (not errors). Prints old against new verdicts and the total spent, and writes it all to
 * `<artifacts>/reread-<time>/reread.json`. Records nothing on the tasks; what it spends is recorded
 * as the factory's (after each reading, so an interrupted batch still counts), shown by `tiller
 * analyze` apart from the tasks' spend, and counts toward no budget. The question and messages go
 * to stderr; stdout carries the readings and the summary, or with `--json` the JSON alone.
 */
export async function rereadCommand(
  factory: Rereader,
  id: string | undefined,
  opts: RereadOpts,
  io: {
    /** where the batch's artifacts go: the factory's artifacts directory */
    artifacts: string
    /** stdout */
    out?: (s: string) => void
    /** stderr */
    err?: (s: string) => void
    confirm?: (question: string) => Promise<boolean>
    now?: () => Date
    /** waits out a rate limit's back-off */
    sleep?: (ms: number) => Promise<void>
  },
) {
  const out = io.out ?? ((s: string) => process.stdout.write(`${s}\n`))
  const err = io.err ?? ((s: string) => process.stderr.write(`${s}\n`))
  const confirm = io.confirm ?? askToContinue
  if (opts.since === undefined)
    throw new UserError('--reread needs --since <date>: the period whose readings are read again')
  const classify = opts.classify as Classify | undefined
  if (classify !== undefined && !CLASSIFY_MODES.includes(classify))
    throw new UserError(`--classify must be one of ${CLASSIFY_MODES.join(', ')}`)
  let maxUsd: number | undefined
  if (opts.maxUsd !== undefined) {
    maxUsd = Number(opts.maxUsd)
    if (!opts.maxUsd.trim() || !Number.isFinite(maxUsd) || maxUsd <= 0)
      throw new UserError(`--max-usd: not an amount above 0: ${opts.maxUsd}`)
  }
  let maxWaitMin = DEFAULT_MAX_WAIT_MIN
  if (opts.maxWait !== undefined) {
    maxWaitMin = Number(opts.maxWait)
    if (!opts.maxWait.trim() || !Number.isFinite(maxWaitMin) || maxWaitMin < 0)
      throw new UserError(`--max-wait: not a number of minutes: ${opts.maxWait}`)
  }
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const filter = {
    since: instant('--since', opts.since),
    ...(opts.until !== undefined ? { until: instant('--until', opts.until) } : {}),
    ...(opts.repo ? { repo: opts.repo } : {}),
    ...(id ? { id } : {}),
  }
  const { candidates, rounds } = factory.rereadCandidates(filter)
  const skipped = rounds ? ` (${rounds} round readings left out)` : ''
  if (!candidates.length) {
    err(`no notes or ok readings of the second reader in the period${skipped}`)
    return
  }
  const notes = candidates.filter((c) => c.reading.verdict === 'notes').length
  const tasks = new Set(candidates.map((c) => c.item.id)).size
  const cost = expectedCost(candidates)
  const cap = maxUsd ?? defaultMaxUsd(cost.usd)
  const unknown = cost.unknown ? `, ${cost.unknown} of them without a recorded cost` : ''
  const how = classify ? `review.classify: ${classify}` : "each task's review.classify"
  const capSaid = `--max-usd${maxUsd === undefined ? ', default: the expected cost and a margin' : ''}`
  const what = `${candidates.length} readings of ${tasks} tasks (${notes} notes, ${candidates.length - notes} ok)${skipped}, read again with ${how}: expected cost about ${usd(cost.usd)} (what they cost when recorded${unknown}); stops once it has spent ${usd(cap)} (${capSaid}); counts toward no budget`
  if (opts.yes) err(what)
  else if (!(await confirm(`${what}. Continue?`))) {
    err('nothing read')
    return
  }
  const started = (io.now ?? (() => new Date()))()
  const dir = join(io.artifacts, `reread-${started.toISOString().replace(/[:.]/g, '-')}`)
  const file = join(dir, 'reread.json')
  const results: RereadResult[] = []
  let spent = 0
  /** readings done (not skipped) */
  let done = 0
  const record: RereadSpend = {
    cost_usd: 0,
    readings: 0,
    started_at: started.toISOString(),
    artifact: file,
  }
  record.id = factory.recordReread(record)
  const recordSpend = (finished?: boolean) =>
    factory.recordReread({ ...record, cost_usd: spent, readings: done, finished })
  /** seconds waited for the rate limit, in all */
  let waited = 0
  /** readings cut off by the rate limit in a row: the back-off doubles with each */
  let inRow = 0
  let stop: string | undefined
  for (const c of candidates) {
    let r: RereadResult | undefined
    while (!stop && !r) {
      if (spent >= cap) {
        stop = `stopped at --max-usd ${usd(cap)}`
        break
      }
      const read = await factory.reread(c, classify)
      spent += read.cost_usd ?? 0
      if (!read.rateLimited && read.verdict !== 'skipped') done++
      recordSpend()
      if (!read.rateLimited) {
        inRow = 0
        r = read
        break
      }
      inRow++
      const wait = backoffSeconds(inRow, read.rateLimited.retryAfterS)
      if (waited + wait > maxWaitMin * 60) {
        stop = `stopped on the model API's rate limit: waiting ${wait} s more would pass --max-wait ${maxWaitMin} min (${Math.round(waited / 60)} min waited)`
        break
      }
      err(
        `${c.item.id} ${c.reading.run_id}: the model API's rate limit; reading it again in ${wait} s`,
      )
      await sleep(wait * 1000)
      waited += wait
    }
    if (!r) break
    results.push(r)
    if (!opts.json)
      out(
        `${rereadLine(r)}${r.verdict === 'error' || r.verdict === 'skipped' ? `: ${r.text}` : ''}`,
      )
  }
  const notRead = candidates.slice(results.length)
  const stopped = stop
    ? `${stop}: ${notRead.length} of ${candidates.length} readings not read`
    : undefined
  const spentLine = `spent ${usd(spent)} on ${done} reading${done === 1 ? '' : 's'}`
  const summary = rereadSummary(results, rounds, notRead.length)
  const batch = {
    filter,
    classify: classify ?? null,
    expected_usd: cost.usd,
    max_usd: cap,
    spent_usd: spent,
    max_wait_min: maxWaitMin,
    waited_s: waited,
    stopped: stopped ?? null,
    not_read: notRead.map((c) => c.reading.run_id),
    summary,
    readings: results.map((r) => ({
      task: r.candidate.item.id,
      reading: r.candidate.reading.run_id,
      head: r.candidate.reading.head,
      base: r.candidate.reading.base,
      acted_on: r.candidate.actedOn,
      old: r.candidate.reading.verdict,
      new: r.verdict,
      classify: r.classify,
      run_id: r.run_id,
      cost_usd: r.cost_usd,
      text: r.text,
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
  out(renderRereadSummary(summary))
  if (stopped) out(stopped)
  out(`${spentLine}; written to ${file}`)
}

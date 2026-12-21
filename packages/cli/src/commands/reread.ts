import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import {
  CLASSIFY_MODES,
  type Classify,
  expectedCost,
  type RereadCandidate,
  type RereadResult,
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
}

/** what `--reread` needs of the factory */
export interface Rereader {
  rereadCandidates(filter: { since: string; until?: string; repo?: string; id?: string }): {
    candidates: RereadCandidate[]
    rounds: number
  }
  reread(c: RereadCandidate, classify?: Classify): Promise<RereadResult>
}

/** a date option as an instant (ISO) */
function instant(flag: string, v: string): string {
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

const usd = (n: number) => `$${n.toFixed(2)}`

/**
 * `tiller task review --reread`: the second reader's recorded `notes` and `ok` readings of a
 * period read again with today's prompt, at the head each one read. The expected cost and the cap
 * (`--max-usd`) are said first and asked about (unless `--yes`); the batch stops once what it
 * spent reaches the cap. Prints old against new verdicts and the total spent, and writes it all to
 * `<artifacts>/reread-<time>/reread.json`. Records nothing on the tasks, and its cost counts toward
 * no budget. The question and messages go to stderr; stdout carries the readings and the summary,
 * or with `--json` the JSON alone.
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
  const results: RereadResult[] = []
  let spent = 0
  for (const c of candidates) {
    if (spent >= cap) break
    const r = await factory.reread(c, classify)
    results.push(r)
    spent += r.cost_usd ?? 0
    if (!opts.json) out(`${rereadLine(r)}${r.verdict === 'error' ? `: ${r.text}` : ''}`)
  }
  const notRead = candidates.slice(results.length)
  const stopped = notRead.length
    ? `stopped at --max-usd ${usd(cap)}: ${notRead.length} of ${candidates.length} readings not read`
    : undefined
  const spentLine = `spent ${usd(spent)} on ${results.length} reading${results.length === 1 ? '' : 's'}`
  const summary = rereadSummary(results, rounds)
  const dir = join(io.artifacts, `reread-${started.toISOString().replace(/[:.]/g, '-')}`)
  const file = join(dir, 'reread.json')
  const batch = {
    filter,
    classify: classify ?? null,
    expected_usd: cost.usd,
    max_usd: cap,
    spent_usd: spent,
    not_read: notRead.map((c) => c.reading.run_id),
    summary,
    readings: results.map((r) => ({
      task: r.candidate.item.id,
      reading: r.candidate.reading.run_id,
      head: r.candidate.reading.head,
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

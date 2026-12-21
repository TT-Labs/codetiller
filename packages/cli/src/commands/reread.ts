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

/** the question before spending: yes only for y/yes */
export async function askToContinue(question: string): Promise<boolean> {
  if (!process.stdin.isTTY)
    throw new UserError(`${question}: no terminal to answer on; pass --yes to continue`)
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim())
  } finally {
    rl.close()
  }
}

/**
 * `tiller task review --reread`: the second reader's recorded `notes` and `ok` readings of a
 * period read again with today's prompt, at the head each one read. The expected cost is said
 * first and asked about (unless `--yes`). Prints old against new verdicts; records nothing.
 */
export async function rereadCommand(
  factory: Rereader,
  id: string | undefined,
  opts: RereadOpts,
  io: {
    log?: (s: string) => void
    confirm?: (question: string) => Promise<boolean>
  } = {},
) {
  const log = io.log ?? console.log
  const confirm = io.confirm ?? askToContinue
  if (opts.since === undefined)
    throw new UserError('--reread needs --since <date>: the period whose readings are read again')
  const classify = opts.classify as Classify | undefined
  if (classify !== undefined && !CLASSIFY_MODES.includes(classify))
    throw new UserError(`--classify must be one of ${CLASSIFY_MODES.join(', ')}`)
  const filter = {
    since: instant('--since', opts.since),
    ...(opts.until !== undefined ? { until: instant('--until', opts.until) } : {}),
    ...(opts.repo ? { repo: opts.repo } : {}),
    ...(id ? { id } : {}),
  }
  const { candidates, rounds } = factory.rereadCandidates(filter)
  const skipped = rounds ? ` (${rounds} round readings left out)` : ''
  if (!candidates.length) {
    log(`no notes or ok readings of the second reader in the period${skipped}`)
    return
  }
  const notes = candidates.filter((c) => c.reading.verdict === 'notes').length
  const tasks = new Set(candidates.map((c) => c.item.id)).size
  const cost = expectedCost(candidates)
  const unknown = cost.unknown ? `, ${cost.unknown} of them without a recorded cost` : ''
  const how = classify ? `review.classify: ${classify}` : "each task's review.classify"
  const what = `${candidates.length} readings of ${tasks} tasks (${notes} notes, ${candidates.length - notes} ok)${skipped}, read again with ${how}: expected cost about $${cost.usd.toFixed(2)} (what they cost when recorded${unknown})`
  // the JSON is the whole output: the cost line is not part of it
  if (opts.yes) {
    if (!opts.json) log(what)
  } else if (!(await confirm(`${what}. Continue?`))) {
    log('nothing read')
    return
  }
  const results: RereadResult[] = []
  for (const c of candidates) {
    const r = await factory.reread(c, classify)
    results.push(r)
    if (!opts.json) log(`${rereadLine(r)}${r.verdict === 'error' ? `: ${r.text}` : ''}`)
  }
  const summary = rereadSummary(results, rounds)
  if (opts.json) {
    log(
      JSON.stringify(
        {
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
        },
        null,
        2,
      ),
    )
    return
  }
  log('')
  log(renderRereadSummary(summary))
}

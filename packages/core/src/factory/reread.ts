import { followedByHuman } from './analyze.js'
import type { WorkItems } from './items.js'
import type { WorkItem } from './model.js'
import type { StoredReview } from './pulls.js'
import type { Readers } from './readers.js'
import type { Classify, ReviewVerdict } from './review.js'

/**
 * `tiller task review --reread`: the second reader's recorded readings of a period read again, at
 * the head each one read, with the prompt and classification of today. What a change of the
 * reader's prompt does is measured on readings a human already answered: of the `notes` readings
 * a human acted on, how many it now calls `concerns`; of the `ok` readings, how many it now turns
 * into false alarms. Nothing is recorded on the tasks.
 */

/** the verdicts whose readings are read again */
export const REREAD_VERDICTS = ['notes', 'ok'] as const
type RereadVerdict = (typeof REREAD_VERDICTS)[number]

export interface RereadFilter {
  /** readings made on or after this instant (ISO) */
  since: string
  /** and before this one (ISO); none = up to now */
  until?: string
  /** of tasks of this repository (owner/name) */
  repo?: string
  /** of this task only */
  id?: string
}

/** A recorded reading to read again. */
export interface RereadCandidate {
  item: WorkItem
  /** `base`: what it diffed against; null = not recorded, read against where `head` left the base branch */
  reading: Pick<StoredReview, 'run_id' | 'head' | 'base' | 'cost_usd' | 'created_at'> & {
    verdict: RereadVerdict
  }
  /** a human message followed the reading before the task's next run (as `tiller analyze` counts) */
  actedOn: boolean
}

export interface RereadSelection {
  candidates: RereadCandidate[]
  /** readings of the period left out: round readings, which read a round against its findings */
  rounds: number
}

/**
 * The second reader's full readings with verdict `notes` or `ok` in the period, oldest first.
 * Tasks marked as experiments are left out, as in `tiller analyze`.
 */
export function rereadCandidates(items: WorkItems, filter: RereadFilter): RereadSelection {
  const since = Date.parse(filter.since)
  const until = filter.until === undefined ? undefined : Date.parse(filter.until)
  const marked = items.experiments()
  const tasks = (filter.id ? [items.get(filter.id)].flatMap((i) => i ?? []) : items.list())
    .filter((i) => !marked.has(i.id))
    .filter((i) => !filter.repo || i.repo === filter.repo)
  const candidates: RereadCandidate[] = []
  let rounds = 0
  for (const item of tasks) {
    const inPeriod = items.pulls.reviews(item.id).filter((r) => {
      const at = Date.parse(r.created_at)
      return at >= since && (until === undefined || at < until)
    })
    let events: ReturnType<WorkItems['events']> | undefined
    for (const r of inPeriod) {
      if (!isRereadVerdict(r.verdict)) continue
      if (r.scope === 'round') {
        rounds++
        continue
      }
      events ??= items.events(item.id)
      candidates.push({
        item,
        reading: {
          run_id: r.run_id,
          head: r.head,
          base: r.base,
          cost_usd: r.cost_usd,
          created_at: r.created_at,
          verdict: r.verdict,
        },
        actedOn: followedByHuman(events, r.created_at),
      })
    }
  }
  candidates.sort((a, b) => a.reading.created_at.localeCompare(b.reading.created_at))
  return { candidates, rounds }
}

const isRereadVerdict = (v: ReviewVerdict): v is RereadVerdict =>
  (REREAD_VERDICTS as readonly string[]).includes(v)

/**
 * What reading them again is expected to cost: what they cost when they were recorded. A reading
 * without a recorded cost is counted at the mean of the others (`unknown` says how many).
 */
export function expectedCost(candidates: RereadCandidate[]): { usd: number; unknown: number } {
  const known = candidates.flatMap((c) => (c.reading.cost_usd === null ? [] : [c.reading.cost_usd]))
  const sum = known.reduce((s, n) => s + n, 0)
  const unknown = candidates.length - known.length
  const mean = known.length ? sum / known.length : 0
  return { usd: sum + unknown * mean, unknown }
}

/**
 * What a `--reread` batch has spent so far, as the factory records it (`factory_costs`, kind
 * `reread`): recorded after each reading, so a batch that is interrupted still counts. No budget
 * counts it.
 */
export interface RereadSpend {
  /** the batch's record; absent the first time (the record is made and its id returned) */
  id?: number
  cost_usd: number
  /** readings done */
  readings: number
  /** when the batch started (ISO) */
  started_at: string
  /** the batch's file (`reread.json`), written when it finishes */
  artifact: string
  /** the batch is over (done, or stopped at a cap) */
  finished?: boolean
}

/** One reading read again: the new verdict, or why it could not be read. */
export interface RereadResult {
  candidate: RereadCandidate
  /**
   * the verdict of today's reader; `error` = it failed, or the head could not be read; `skipped` =
   * not read: the base it read against is not recorded and cannot be told
   */
  verdict: ReviewVerdict | 'skipped'
  /** how it classified (`--classify`, else the task's `review.classify`); none = never started */
  classify: Classify | null
  /** the new reading's run; none when the reading could not be started */
  run_id: string | null
  cost_usd: number | null
  /** the new reading's word (as on the timeline), or why it failed */
  text: string
  /**
   * the model API's rate limit (HTTP 429) ended the reading, and how long it asked to wait: not a
   * reading that errored but one not done yet; `--reread` waits and reads it again
   */
  rateLimited?: { retryAfterS?: number }
}

/**
 * A recorded reading of the second reader read again (`tiller task review --reread`): the whole
 * change from the base it read against to the head it read, with the task's reader settings of
 * today (`classify` in place of `review.classify` when given) and the human messages said
 * before it. A reading from before its base was kept reads against where its head left the base
 * branch (`Readers.readingBase`); when that cannot be told either, it is `skipped`, not read.
 * Nothing is recorded on the task. A head that cannot be read any more is an `error` result.
 */
export async function reread(
  readers: Readers,
  c: RereadCandidate,
  classify?: Classify,
): Promise<RereadResult> {
  let used: Classify | null = null
  try {
    const settings = await readers.reviewFor(c.item)
    used = classify ?? settings.classify
    const told = c.reading.base
      ? { base: c.reading.base }
      : await readers.readingBase(c.item, c.reading.head)
    if ('why' in told)
      return {
        candidate: c,
        verdict: 'skipped',
        classify: null,
        run_id: null,
        cost_usd: null,
        text: `the base it read against is not recorded and cannot be told: ${told.why}`,
      }
    const r = await readers.readChange(c.item, told.base, c.reading.head, {
      saidBefore: c.reading.created_at,
      model: settings.model,
      classify: used,
    })
    const { verdict, run_id, cost_usd } = r.stored
    return {
      candidate: c,
      verdict,
      classify: used,
      run_id,
      cost_usd,
      text: r.text,
      ...(r.rateLimited ? { rateLimited: r.rateLimited } : {}),
    }
  } catch (e) {
    const why = (e as Error).message.replace(/\s+/g, ' ').slice(0, 300)
    return {
      candidate: c,
      verdict: 'error',
      classify: used,
      run_id: null,
      cost_usd: null,
      text: `could not be read again: ${why}`,
    }
  }
}

export interface RereadSummary {
  /** the classifications the readings were made with */
  classify: Classify[]
  readings: number
  /** round readings of the period, not read again */
  rounds: number
  cost_usd: number
  notes: {
    readings: number
    /** followed by a human message */
    actedOn: number
    /** of those, now `concerns`: the finding a human had to ask for is now a concern */
    actedOnNowConcerns: number
    /** not followed by a human message, now `concerns` */
    otherNowConcerns: number
  }
  ok: {
    readings: number
    /** now `concerns` and no human message followed: false alarms */
    falseAlarms: number
    /** now `concerns` and a human message did follow */
    nowConcernsActedOn: number
    /** now `notes` */
    nowNotes: number
  }
  /** readings that could not be read again */
  errors: number
  /** readings not read: the base they read against is not recorded and cannot be told */
  skipped: number
  /**
   * readings not done: the batch stopped before them (`--max-usd`, or the model API's rate limit
   * outlasted `--max-wait`); not counted as errors
   */
  notRead: number
}

export function rereadSummary(all: RereadResult[], rounds = 0, notRead = 0): RereadSummary {
  // a skipped reading was not read: it counts in none of the comparisons
  const results = all.filter((r) => r.verdict !== 'skipped')
  // nor does one that could not be read again: it has no new verdict to compare
  const compared = results.filter((r) => r.verdict !== 'error')
  const of = (v: RereadVerdict) => compared.filter((r) => r.candidate.reading.verdict === v)
  const notes = of('notes')
  const ok = of('ok')
  const concerns = (r: RereadResult) => r.verdict === 'concerns'
  return {
    classify: [...new Set(results.flatMap((r) => r.classify ?? []))].sort(),
    readings: results.length,
    rounds,
    cost_usd: results.reduce((s, r) => s + (r.cost_usd ?? 0), 0),
    notes: {
      readings: notes.length,
      actedOn: notes.filter((r) => r.candidate.actedOn).length,
      actedOnNowConcerns: notes.filter((r) => r.candidate.actedOn && concerns(r)).length,
      otherNowConcerns: notes.filter((r) => !r.candidate.actedOn && concerns(r)).length,
    },
    ok: {
      readings: ok.length,
      falseAlarms: ok.filter((r) => !r.candidate.actedOn && concerns(r)).length,
      nowConcernsActedOn: ok.filter((r) => r.candidate.actedOn && concerns(r)).length,
      nowNotes: ok.filter((r) => r.verdict === 'notes').length,
    },
    errors: results.filter((r) => r.verdict === 'error').length,
    skipped: all.length - results.length,
    notRead,
  }
}

const pct = (n: number, of: number) => (of ? ` (${Math.round((n / of) * 100)}%)` : '')

/** one line per reading read again: task, the reading, old → new, whether a human acted */
export function rereadLine(r: RereadResult): string {
  const { item, reading, actedOn } = r.candidate
  const human = actedOn ? 'a human message followed' : 'no human message'
  return `${item.id} ${reading.run_id} at ${reading.head.slice(0, 7)}: ${reading.verdict} → ${r.verdict} (${human})`
}

/** The summary as `tiller task review --reread` prints it. */
export function renderRereadSummary(s: RereadSummary): string {
  return [
    `${s.readings} readings read again${s.classify.length ? ` with review.classify: ${s.classify.join(', ')}` : ''}, $${s.cost_usd.toFixed(2)}${s.rounds ? `; ${s.rounds} round readings left out` : ''}`,
    `notes  ${s.notes.readings} readings · a human message followed ${s.notes.actedOn} · of those now concerns ${s.notes.actedOnNowConcerns}${pct(s.notes.actedOnNowConcerns, s.notes.actedOn)} · without a human message now concerns ${s.notes.otherNowConcerns}`,
    `ok     ${s.ok.readings} readings · now concerns without a human message (false alarms) ${s.ok.falseAlarms}${pct(s.ok.falseAlarms, s.ok.readings)} · now concerns after which a human message followed ${s.ok.nowConcernsActedOn} · now notes ${s.ok.nowNotes}`,
    ...(s.errors ? [`errors ${s.errors} readings could not be read again`] : []),
    ...(s.skipped
      ? [`skipped ${s.skipped} readings: the base they read against cannot be told`]
      : []),
    ...(s.notRead ? [`not read ${s.notRead} readings: the batch stopped before them`] : []),
  ].join('\n')
}

import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type Config, configHash, loadConfig } from '../config/config.js'
import { contextFileFor } from '../context/skills.js'
import { ensureDeps } from '../sandbox/deps.js'
import { type ModelPrice, type Prices, priceFor } from '../sandbox/prices.js'
import { runIdFor } from '../util/ids.js'
import { readRegular } from '../util/read.js'
import { pairedBootstrapCI, seededRandom } from '../util/stats.js'
import type { FactoryBase } from './base.js'
import {
  CUT_OFF_FRESH,
  CUT_OFF_RESUME,
  freshPrompt,
  resumePrompt,
  stateSnapshotDir,
  TEMPLATES,
  workSoFar,
} from './followup.js'
import type { WorkItems } from './items.js'
import { MANIFEST_FILE, type RunManifest, readManifest } from './manifest.js'
import { issueText, markersRemain } from './messages.js'
import type { Actor, WorkEvent, WorkItem, WorkRun } from './model.js'
import { rateLimited } from './rate-limit.js'
import type { Readers } from './readers.js'
import { TaskRepo } from './repo.js'
import type { ReviewVerdict } from './review.js'
import { unstableFor, unstableSection } from './unstable.js'
import { verifyCommit } from './verify.js'
import { verificationSummary } from './verify-text.js'

/**
 * `tiller task followups --replay`: recorded follow-up rounds (a run after a task's first, started
 * by messages a human sent) replayed in pairs, to measure `factory.followup.continue` before its
 * default changes. Each round runs twice from the commit it started from, in a throwaway
 * workspace: `resume` goes on with a copy of the task's session as it was before the round, told
 * the round's messages (`continue.md`); `fresh` starts a new session with `continue-fresh.md`.
 * Both get the factory's verification of their head, and a head that passes is read by the second
 * reader against the task and the messages. Nothing is recorded on the tasks.
 */

export const FOLLOWUP_ARMS = ['resume', 'fresh'] as const
export type FollowupArm = (typeof FOLLOWUP_ARMS)[number]

export interface FollowupFilter {
  /** rounds whose run started on or after this instant (ISO) */
  since: string
  /** and before this one (ISO); none = up to now */
  until?: string
  /** of tasks of this repository (owner/name) */
  repo?: string
  /** of this task only */
  id?: string
}

/** A message the round's run carried: what was said since the run before. */
export interface RoundMessage {
  id: number
  text: string
  actor: Actor
  at: string
}

/** A recorded follow-up round: the run, the run before it and what was said in between. */
export interface FollowupRound {
  item: WorkItem
  /** the follow-up run */
  run: WorkRun
  /** the run before it: its session is the one the round resumed */
  previous: WorkRun
  /** the messages its prompt carried, a human's and the factory's, oldest first */
  messages: RoundMessage[]
  /** seconds from the end of the run before to the round's first human message; null = unknown */
  answer_after_s: number | null
  /** seconds from the end of the run before to the start of the round's run; null = unknown */
  start_after_s: number | null
}

export interface FollowupSelection {
  rounds: FollowupRound[]
  /** runs after a first run in the period that are no round of a human's: why, how many */
  left: {
    /** started by the factory's messages alone (a review round, CI, an update) or none */
    factory: number
    /** cut off by the model API's rate limit: its retry is the round */
    cut_off: number
    /** not finished (still running, or the worker died) */
    unfinished: number
  }
}

/** a run's own `run_started` entry */
const startOf = (events: WorkEvent[], runId: string) =>
  events.find((e) => e.kind === 'run_started' && e.run_id === runId)

const seconds = (from: string | null | undefined, to: string | null | undefined) => {
  if (!from || !to) return null
  const s = (Date.parse(to) - Date.parse(from)) / 1000
  return Number.isFinite(s) ? s : null
}

/**
 * The recorded follow-up rounds of the period, oldest first: runs after a task's first whose
 * prompt carried at least one human message, finished and not cut off by the rate limit. The
 * messages are those a run's prompt took (`pendingMessageEvents` at its start): every message
 * since the run before that the rate limit did not cut off. Tasks marked as experiments are left
 * out, as in `tiller analyze`.
 */
export function followupRounds(items: WorkItems, filter: FollowupFilter): FollowupSelection {
  const since = Date.parse(filter.since)
  const until = filter.until === undefined ? undefined : Date.parse(filter.until)
  const marked = items.experiments()
  const tasks = (filter.id ? [items.get(filter.id)].flatMap((i) => i ?? []) : items.list())
    .filter((i) => !marked.has(i.id))
    .filter((i) => !filter.repo || i.repo === filter.repo)
  const rounds: FollowupRound[] = []
  const left = { factory: 0, cut_off: 0, unfinished: 0 }
  for (const item of tasks) {
    const runs = items.runs(item.id)
    let events: WorkEvent[] | undefined
    let cutOff: Set<string> | undefined
    for (const [i, run] of runs.entries()) {
      if (i === 0) continue
      const at = Date.parse(run.started_at)
      if (at < since || (until !== undefined && at >= until)) continue
      cutOff ??= items.cutOffRuns(item.id)
      if (cutOff.has(run.id)) {
        left.cut_off++
        continue
      }
      if (!run.finished_at) {
        left.unfinished++
        continue
      }
      events ??= items.events(item.id)
      const started = startOf(events, run.id)
      const previous = runs[i - 1] as WorkRun
      // the messages since the last run start the rate limit did not cut off
      const before = events.filter(
        (e) =>
          e.kind === 'run_started' &&
          started !== undefined &&
          e.id < started.id &&
          !(e.run_id && cutOff?.has(e.run_id)),
      )
      const from = before.at(-1)?.id ?? 0
      const messages = events
        .filter((e) => e.kind === 'message' && e.id > from && (!started || e.id < started.id))
        .map((e) => ({ id: e.id, text: e.text ?? '', actor: e.actor, at: e.at }))
      const human = messages.find((m) => m.actor === 'human')
      if (!started || !human) {
        left.factory++
        continue
      }
      rounds.push({
        item,
        run,
        previous,
        messages,
        answer_after_s: seconds(previous.finished_at, human.at),
        start_after_s: seconds(previous.finished_at, run.started_at),
      })
    }
  }
  rounds.sort((a, b) => a.run.started_at.localeCompare(b.run.started_at))
  return { rounds, left }
}

/**
 * What replaying them is expected to cost: each round runs twice, each time at what the recorded
 * run cost. A run without a recorded cost is counted at the mean of the others (`unknown` says
 * how many). The readings of the heads that pass verification come on top.
 */
export function expectedReplayCost(rounds: FollowupRound[]): { usd: number; unknown: number } {
  const known = rounds.flatMap((r) => (r.run.cost_usd === null ? [] : [r.run.cost_usd]))
  const sum = known.reduce((s, n) => s + n, 0)
  const unknown = rounds.length - known.length
  const mean = known.length ? sum / known.length : 0
  return { usd: FOLLOWUP_ARMS.length * (sum + unknown * mean), unknown }
}

/** the most bytes of a session file that is read back: far more than any run writes */
const SESSION_MAX = 256 * 1024 * 1024

/**
 * Cut a copy of a task's agent state back to before `before` (ISO): in every file of session
 * `session` (Claude Code keeps one `<session>.jsonl` per session, an entry per line, each with its
 * `timestamp`), the entries from the first one at or after `before` on are dropped. The file is
 * only appended to, so what is left is the session as it was then. Returns why it cannot be done:
 * no file of the session, a line that is no entry, no entry before the instant.
 */
export async function cutBackSession(
  dir: string,
  session: string,
  before: string,
): Promise<{ cut: number } | { why: string }> {
  const name = `${session}.jsonl`
  const files: string[] = []
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = join(d, e.name)
      // links are not followed: the state dir was written by the agent
      if (e.isDirectory()) await walk(p)
      else if (e.isFile() && e.name === name) files.push(p)
    }
  }
  await walk(dir)
  if (!files.length) return { why: `the agent state has no file of session ${session}` }
  const until = Date.parse(before)
  let cut = 0
  for (const file of files) {
    const read = await readRegular(file, SESSION_MAX)
    if ('refused' in read) return { why: `the session ${name} is ${read.refused}` }
    const lines = read.bytes.toString('utf8').split('\n')
    if (lines.at(-1) === '') lines.pop()
    let keep = lines.length
    let kept = 0
    for (const [i, line] of lines.entries()) {
      let entry: { timestamp?: unknown }
      try {
        entry = JSON.parse(line) as { timestamp?: unknown }
      } catch {
        return { why: `line ${i + 1} of ${name} is not an entry of the session` }
      }
      const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN
      if (Number.isNaN(at)) continue
      if (at >= until) {
        keep = i
        break
      }
      kept++
    }
    if (!kept) return { why: `session ${session} has no entry from before the round` }
    cut += lines.length - keep
    await writeFile(
      file,
      lines
        .slice(0, keep)
        .map((l) => `${l}\n`)
        .join(''),
    )
  }
  return { cut }
}

/** One arm of a replayed round: what it cost and whether it delivered the fix. */
export interface ArmResult {
  arm: FollowupArm
  /** the replay's agent run (its artifacts); null = it never started */
  run_id: string | null
  /** the agent's exit; `error` also when the arm could not be set up */
  exit: string
  /** what the agent run spent (the gateway's count) */
  cost_usd: number | null
  /** the gateway's count of its tokens; null = no gateway report */
  tokens: { input: number; output: number; cache_read: number; cache_write: number } | null
  turns: number | null
  duration_s: number | null
  /** the head it left; null = no change */
  head: string | null
  /** the factory's verification of that head; `none` = no change to verify */
  verification: 'pass' | 'fail' | 'error' | 'none'
  /** the second reader's verdict on a head that passed; null = not read */
  reader: ReviewVerdict | null
  reader_cost_usd: number | null
  /** verification passed and the reader raised no concern: the fix was delivered */
  delivered: boolean
  /** why it failed, or the reader's word */
  text: string
  /** the model API's rate limit ended the agent run: the round is not counted */
  rateLimited?: boolean
  /**
   * the arm could not be judged: it could not be set up (the dependencies, the workspace) or the
   * reader failed on a head that passed. Not the setting's doing: the round is not counted
   */
  failed?: boolean
}

/** One recorded round replayed: both arms, or why it was not. */
export interface RoundResult {
  round: FollowupRound
  /** why it was not replayed (the session cannot be cut back, the commit is gone) */
  skipped?: string
  arms: Partial<Record<FollowupArm, ArmResult>>
}

/** What the round's replay spent: both arms' agent runs and readings. */
export const roundCost = (r: RoundResult) =>
  Object.values(r.arms).reduce((s, a) => s + (a?.cost_usd ?? 0) + (a?.reader_cost_usd ?? 0), 0)

/**
 * both arms ran to an end the comparison counts: not skipped, not cut off by the rate limit, each
 * judged
 */
export const paired = (r: RoundResult) =>
  !r.skipped &&
  FOLLOWUP_ARMS.every((k) => r.arms[k] && !r.arms[k]?.rateLimited && !r.arms[k]?.failed)

const cutOff = (r: RoundResult) => FOLLOWUP_ARMS.some((k) => r.arms[k]?.rateLimited)

/** a paired difference (fresh − resume): its mean and 95 % bootstrap interval */
export interface PairedDelta {
  mean: number
  lo: number
  hi: number
  /** the interval excludes zero */
  holds: boolean
}

export const ARM_METRICS = [
  'cost_usd',
  'cache_read',
  'cache_write',
  'turns',
  'duration_s',
  'delivered',
] as const
export type ArmMetric = (typeof ARM_METRICS)[number]

const metric = (a: ArmResult, m: ArmMetric): number | null => {
  if (m === 'delivered') return a.delivered ? 1 : 0
  if (m === 'cache_read' || m === 'cache_write') return a.tokens ? a.tokens[m] : null
  return a[m]
}

/** How soon the next request of a session came after the run before: what `cache_ttl` decides. */
export interface CacheTiming {
  rounds: number
  /** from the end of the run before to the round's first human message */
  answer: { within_5m: number; within_1h: number; later: number; unknown: number }
  /** to the start of the round's run: the first request of the resumed session */
  start: { within_5m: number; within_1h: number; later: number; unknown: number }
}

const FIVE_MIN = 5 * 60
const HOUR = 60 * 60

/** `within_1h` counts those within 5 minutes too */
export function cacheTiming(rounds: Pick<FollowupRound, 'answer_after_s' | 'start_after_s'>[]) {
  const count = (k: 'answer_after_s' | 'start_after_s') => {
    const of = rounds.map((r) => r[k])
    return {
      within_5m: of.filter((s) => s !== null && s <= FIVE_MIN).length,
      within_1h: of.filter((s) => s !== null && s <= HOUR).length,
      later: of.filter((s) => s !== null && s > HOUR).length,
      unknown: of.filter((s) => s === null).length,
    }
  }
  return {
    rounds: rounds.length,
    answer: count('answer_after_s'),
    start: count('start_after_s'),
  } satisfies CacheTiming
}

/** A recorded round's cache writes as its run's manifest has them, and its model. */
export interface RecordedWrites {
  start_after_s: number | null
  model: string
  /** the gateway's count of cache-write tokens; null = not recorded */
  cache_write: number | null
}

/**
 * What `cache_ttl: 1h` would have changed on the recorded rounds, at the model's prices: every
 * cache write costs `cache_write_1h` in place of `cache_write_5m` (`extra_usd`), and a round
 * whose run started between five minutes and an hour after the run before reads its conversation
 * at `cache_read` where it wrote it again (`saved_max_usd`: at most, as the round's writes also
 * hold what it added itself). Rounds without recorded writes or a price are not counted.
 */
export function cacheTtlEstimate(rounds: RecordedWrites[], prices?: Prices) {
  let counted = 0
  let extra = 0
  let saved = 0
  let between = 0
  for (const r of rounds) {
    const p: ModelPrice | undefined = priceFor(r.model, prices)
    if (r.cache_write === null || !p) continue
    counted++
    const tokens = r.cache_write / 1e6
    extra += tokens * (p.cache_write_1h - p.cache_write_5m)
    const s = r.start_after_s
    if (s !== null && s > FIVE_MIN && s <= HOUR) {
      between++
      saved += tokens * (p.cache_write_5m - p.cache_read)
    }
  }
  return { rounds: counted, between_5m_1h: between, extra_usd: extra, saved_max_usd: saved }
}
export type CacheTtlEstimate = ReturnType<typeof cacheTtlEstimate>

export interface ArmTotals {
  cost_usd: number
  reader_cost_usd: number
  cache_read: number
  cache_write: number
  turns: number
  duration_s: number
  delivered: number
}

export interface FollowupSummary {
  /** rounds replayed in pairs: the ones every figure below is of */
  rounds: number
  /** rounds not replayed: the session cannot be cut back, the commit is gone */
  skipped: number
  /** rounds an arm of which the rate limit cut off: not counted */
  rateLimited: number
  /** rounds an arm of which could not be judged (set up, read): not counted */
  failed: number
  /** rounds not replayed: the batch stopped before them (`--max-usd`) */
  notRun: number
  /** what the replays spent: agent runs and readings, all rounds */
  cost_usd: number
  arms: Record<FollowupArm, ArmTotals>
  /** fresh − resume per round, with the bootstrap interval */
  deltas: Record<ArmMetric, PairedDelta>
  timing: CacheTiming
  cache_ttl: CacheTtlEstimate | null
}

/** The paired comparison of the replayed rounds. Deterministic: the bootstrap is seeded. */
export function followupSummary(
  results: RoundResult[],
  opts: { notRun?: number; timing: CacheTiming; cacheTtl?: CacheTtlEstimate | null },
): FollowupSummary {
  const pairs = results.filter(paired)
  const totals = (arm: FollowupArm): ArmTotals => {
    const of = pairs.map((r) => r.arms[arm] as ArmResult)
    const sum = (f: (a: ArmResult) => number | null) => of.reduce((s, a) => s + (f(a) ?? 0), 0)
    return {
      cost_usd: sum((a) => a.cost_usd),
      reader_cost_usd: sum((a) => a.reader_cost_usd),
      cache_read: sum((a) => a.tokens?.cache_read ?? null),
      cache_write: sum((a) => a.tokens?.cache_write ?? null),
      turns: sum((a) => a.turns),
      duration_s: sum((a) => a.duration_s),
      delivered: of.filter((a) => a.delivered).length,
    }
  }
  const deltas = Object.fromEntries(
    ARM_METRICS.map((m) => {
      const d = pairs.flatMap((r) => {
        const a = metric(r.arms.resume as ArmResult, m)
        const b = metric(r.arms.fresh as ArmResult, m)
        return a === null || b === null ? [] : [b - a]
      })
      const ci = pairedBootstrapCI(d, 10_000, 0.05, seededRandom(1))
      return [m, { ...ci, holds: d.length > 1 && (ci.lo > 0 || ci.hi < 0) }]
    }),
  ) as Record<ArmMetric, PairedDelta>
  return {
    rounds: pairs.length,
    skipped: results.filter((r) => r.skipped).length,
    rateLimited: results.filter((r) => !r.skipped && cutOff(r)).length,
    failed: results.filter((r) => !r.skipped && !paired(r) && !cutOff(r)).length,
    notRun: opts.notRun ?? 0,
    cost_usd: results.reduce((s, r) => s + roundCost(r), 0),
    arms: { resume: totals('resume'), fresh: totals('fresh') },
    deltas,
    timing: opts.timing,
    cache_ttl: opts.cacheTtl ?? null,
  }
}

const usd = (n: number | null) => (n === null ? '?' : `$${n.toFixed(2)}`)
const mins = (s: number | null) => (s === null ? '?' : `${Math.round(s / 60)} min`)

function armWords(a: ArmResult | undefined): string {
  if (!a) return 'not run'
  const outcome = a.delivered
    ? 'delivered'
    : a.rateLimited
      ? "cut off by the model API's rate limit"
      : a.failed
        ? `not judged (${a.text})`
        : `not delivered (${a.verification === 'pass' ? `reader: ${a.reader ?? 'error'}` : a.exit !== 'ok' ? `agent ${a.exit}` : `verification ${a.verification}`})`
  return `${usd(a.cost_usd)} · ${a.turns ?? '?'} turns · ${mins(a.duration_s)} · ${outcome}`
}

/** one line per round: task, run, its messages, then each arm */
export function roundLine(r: RoundResult): string {
  const { item, run, messages } = r.round
  const head = `${item.id} ${run.id} (run ${run.seq}, ${messages.length} message${messages.length === 1 ? '' : 's'})`
  if (r.skipped) return `${head}: skipped: ${r.skipped}`
  return `${head}: resume ${armWords(r.arms.resume)} | fresh ${armWords(r.arms.fresh)}`
}

const pct = (n: number, of: number) => (of ? `${Math.round((n / of) * 100)}%` : '–')

function deltaWords(d: PairedDelta, fmt: (n: number) => string): string {
  return `${d.mean >= 0 ? '+' : ''}${fmt(d.mean)} [${fmt(d.lo)}, ${fmt(d.hi)}]${d.holds ? ' *' : ''}`
}

/** The summary as `tiller task followups --replay` prints it. */
export function renderFollowupSummary(s: FollowupSummary): string {
  const { resume, fresh } = s.arms
  const n = s.rounds
  const per = (v: number) => (n ? v / n : 0)
  const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`
  const num = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1))
  const tok = (v: number) => `${(v / 1000).toFixed(0)}k`
  const row = (name: string, a: string, b: string, d: string) =>
    `${name.padEnd(13)}${a.padStart(10)}${b.padStart(10)}  ${d}`
  return [
    `${n} rounds replayed in pairs, $${s.cost_usd.toFixed(2)} in all${s.skipped ? `; ${s.skipped} skipped` : ''}${s.rateLimited ? `; ${s.rateLimited} not counted (rate limit)` : ''}${s.failed ? `; ${s.failed} not counted (an arm could not be judged)` : ''}${s.notRun ? `; ${s.notRun} not run (the batch stopped)` : ''}`,
    row('per round', 'resume', 'fresh', 'fresh − resume, mean [95% bootstrap interval]'),
    row(
      'cost',
      money(per(resume.cost_usd)),
      money(per(fresh.cost_usd)),
      deltaWords(s.deltas.cost_usd, money),
    ),
    row(
      'cache read',
      tok(per(resume.cache_read)),
      tok(per(fresh.cache_read)),
      deltaWords(s.deltas.cache_read, tok),
    ),
    row(
      'cache write',
      tok(per(resume.cache_write)),
      tok(per(fresh.cache_write)),
      deltaWords(s.deltas.cache_write, tok),
    ),
    row('turns', num(per(resume.turns)), num(per(fresh.turns)), deltaWords(s.deltas.turns, num)),
    row(
      'duration',
      mins(per(resume.duration_s)),
      mins(per(fresh.duration_s)),
      deltaWords(s.deltas.duration_s, (v) => `${(v / 60).toFixed(1)} min`),
    ),
    row(
      'delivered',
      `${resume.delivered}/${n}`,
      `${fresh.delivered}/${n}`,
      deltaWords(s.deltas.delivered, (v) => `${(v * 100).toFixed(0)} pp`),
    ),
    '* the interval excludes zero (no rerun noise is known: each arm ran once per round)',
    '',
    renderCacheTiming(s.timing, s.cache_ttl),
  ].join('\n')
}

/** The cache-timing part alone, as `tiller task followups` without `--replay` prints it too. */
export function renderCacheTiming(t: CacheTiming, c: CacheTtlEstimate | null): string {
  const timing = (k: 'answer' | 'start', what: string) =>
    `${what} within 5 min ${t[k].within_5m} (${pct(t[k].within_5m, t.rounds)}) · within 1 h ${t[k].within_1h} (${pct(t[k].within_1h, t.rounds)}) · later ${t[k].later}${t[k].unknown ? ` · unknown ${t[k].unknown}` : ''}`
  return [
    `cache_ttl, from the recorded rounds (${t.rounds}):`,
    timing('answer', '  answer after the run before'),
    timing('start', '  run started after it      '),
    ...(c
      ? [
          `  1h on these rounds: writes ${usd(c.extra_usd)} more; reads in place of writes for the ${c.between_5m_1h} that started between 5 min and 1 h save at most ${usd(c.saved_max_usd)} (${c.rounds} rounds with recorded tokens)`,
        ]
      : []),
  ].join('\n')
}

/**
 * The factory's side of the replay: one recorded round run again in both arms, nothing recorded
 * on the task. Its agent runs keep their artifacts (prompt, transcript, manifest) as any run's.
 */
export class FollowupReplay {
  constructor(
    private readonly base: FactoryBase,
    private readonly readers: Readers,
  ) {}

  private get items() {
    return this.base.items
  }

  /** the recorded rounds of the filter */
  rounds(filter: FollowupFilter) {
    return followupRounds(this.items, filter)
  }

  /** the cache writes of the rounds' runs as their manifests recorded them */
  async cacheTtl(rounds: FollowupRound[]): Promise<CacheTtlEstimate> {
    const writes: RecordedWrites[] = []
    for (const r of rounds) {
      const m = await this.manifestOf(r.run.id).catch(() => undefined)
      writes.push({
        start_after_s: r.start_after_s,
        model: m?.agent.model ?? '',
        cache_write: m?.result?.gateway?.tokens.cache_write ?? null,
      })
    }
    return cacheTtlEstimate(writes, this.base.deps.prices)
  }

  private async manifestOf(runId: string): Promise<RunManifest> {
    return readManifest(await this.items.store.runDir(runId))
  }

  /**
   * the round's run's config as recorded: the task's config file (`configs/<item.config>.yaml`, as
   * its runs load it; the `name:` inside it need not be the file's), with the model, harness and
   * limits the run recorded
   */
  private async configOf(round: FollowupRound): Promise<Config> {
    const record = this.items.store.getConfig(round.run.config_id)
    if (!record) return this.base.configFor(round.item)
    const config = await loadConfig(await this.base.paths.configPath(round.item.config))
    return {
      ...config,
      harness: record.harness as Config['harness'],
      model: record.model,
      limits: { ...config.limits, ...(record.limits as Partial<Config['limits']>) },
    }
  }

  /**
   * The factory's notes of the round's prompt, as `Runs.promptFor` added them then: the
   * verification of the last run the rate limit did not cut off did not pass (unless a message of
   * the factory's speaks of it), and, when the run just before was cut off, the cut-off note in each arm's
   * wording. The open merge's note is not: the replay starts from a commit, with no merge open.
   * Nor is what followed a run that ended early (`endedEarly`): its note, and the messages told
   * again. Such a round is replayed with its own messages alone.
   */
  private notes(round: FollowupRound, events: WorkEvent[]): Record<FollowupArm, string[]> {
    const { item, run } = round
    const cutOff = this.items.cutOffRuns(item.id)
    const before = this.items.runs(item.id).filter((r) => r.seq < run.seq)
    const lastRun = before.filter((r) => !cutOff.has(r.id)).at(-1)
    const startId = startOf(events, run.id)?.id ?? Number.POSITIVE_INFINITY
    // the last verification before the round's run started, as `lastVerified` saw it then
    const verdict = events.findLast(
      (e) => e.kind === 'verification' && e.actor === 'factory' && e.id < startId,
    )
    const failed =
      verdict?.text &&
      verdict.run_id === lastRun?.id &&
      (verdict.verdict?.status === 'fail' || verdict.verdict?.status === 'error')
    const notes =
      failed &&
      !round.messages.some((m) => m.actor === 'factory' && m.text.includes('verification'))
        ? [
            `The factory's verification of your last commit did not pass, and nothing was pushed:\n\n${verdict.text}`,
          ]
        : []
    const last = before.at(-1)
    const wasCut = last !== undefined && cutOff.has(last.id)
    return {
      resume: wasCut ? [CUT_OFF_RESUME, ...notes] : notes,
      fresh: wasCut ? [CUT_OFF_FRESH, ...notes] : notes,
    }
  }

  /** both prompts of the round, as the factory would have sent them then */
  private async prompts(round: FollowupRound, repo: TaskRepo, base: string) {
    const { item } = round
    const events = this.items.events(item.id)
    const notes = this.notes(round, events)
    const messages = round.messages.map((m) => m.text)
    const resume = resumePrompt(
      await this.base.paths.prompt(TEMPLATES.resume),
      notes.resume,
      messages,
    )
    // the task as the first run read it, and what a human said before the round
    const open = new Set(round.messages.map((m) => m.id))
    const startId = startOf(events, round.run.id)?.id ?? Number.POSITIVE_INFINITY
    const said = events.filter(
      (e) => e.kind === 'message' && e.id < startId && !open.has(e.id) && e.text,
    )
    const firstRun = events.find((e) => e.kind === 'run_started')?.id ?? Number.POSITIVE_INFINITY
    const earlier = said.filter((e) => e.actor !== 'factory').map((e) => e.text as string)
    const withTask = said
      .filter((e) => e.actor === 'factory' && e.id < firstRun)
      .map((e) => e.text as string)
    const task = [
      issueText(
        item,
        earlier,
        this.items.preflight(item.id)?.report?.questions,
        withTask,
        this.items.approach(item.id)?.approved_text ?? undefined,
      ),
      unstableSection(this.items.repos.unstable(item.repo)),
    ]
      .filter(Boolean)
      .join('\n\n')
    const fresh = freshPrompt(await this.base.paths.prompt(TEMPLATES.fresh), {
      task,
      diff: workSoFar(await repo.branchDiff(base)),
      notes: notes.fresh,
      messages,
    })
    return { resume, fresh }
  }

  /** a throwaway clone of the task's history with its work tree at `head` */
  private async workspace(item: WorkItem, head: string, dir: string): Promise<TaskRepo> {
    const own = this.base.paths.repo(item.id)
    const src = (await own.exists())
      ? own.holder
      : await this.base.deps.workspaces.ensureRepo(item.repo, [head])
    const repo = new TaskRepo(join(dir, 'repo'), join(dir, 'workspace'), undefined, {
      log: (m) => this.base.log(`${item.id}: ${m}`),
      writer: async () => this.base.deps.sandbox.writer?.(join(dir, 'workspace')),
    })
    await repo.init(src, head, item.branch)
    return repo
  }

  /**
   * The agent state the resume arm goes on with: the copy taken before the round's run, else a
   * copy of the task's state cut back to before it. Why not, when neither can be had.
   */
  private async resumeState(round: FollowupRound, to: string): Promise<{ why: string } | null> {
    const session = round.previous.session_id
    if (!session) return { why: 'the run before it recorded no session' }
    const stateDir = this.base.paths.stateDir(round.item.id)
    const snapshot = stateSnapshotDir(stateDir, round.run.id)
    const from = (await lstat(snapshot).catch(() => null))?.isDirectory() ? snapshot : stateDir
    if (!(await lstat(from).catch(() => null))?.isDirectory())
      return { why: "the task's agent state is gone" }
    await cp(from, to, { recursive: true, verbatimSymlinks: true })
    const cut = await cutBackSession(to, session, round.run.started_at)
    return 'why' in cut ? { why: `the session cannot be cut back: ${cut.why}` } : null
  }

  /**
   * Replay one recorded round in both arms. A round whose starting point cannot be had (no
   * manifest, the commit or the session gone) is `skipped`; nothing of it ran.
   */
  async replay(round: FollowupRound): Promise<RoundResult> {
    const { item, run } = round
    const say = (m: string) => this.base.log(`${item.id}: followups ${run.id}: ${m}`)
    this.base.launcher.modelEnv()
    const work = join(this.base.deps.workspaces.cacheDir, 'work')
    await mkdir(work, { recursive: true })
    const dir = await mkdtemp(join(work, `replay-${item.id}-`))
    try {
      let manifest: RunManifest
      try {
        manifest = await this.manifestOf(run.id)
      } catch (e) {
        return {
          round,
          skipped: `no run manifest (${MANIFEST_FILE}) to tell the commit it started from: ${(e as Error).message.slice(0, 200)}`,
          arms: {},
        }
      }
      const { head_before: head, base_commit: base } = manifest.repo
      const state = join(dir, 'resume.state')
      const noResume = await this.resumeState(round, state)
      if (noResume) return { round, skipped: noResume.why, arms: {} }
      const repos: Partial<Record<FollowupArm, TaskRepo>> = {}
      try {
        for (const arm of FOLLOWUP_ARMS)
          repos[arm] = await this.workspace(item, head, join(dir, arm))
      } catch (e) {
        return {
          round,
          skipped: `the commit it started from (${head.slice(0, 8)}) cannot be had: ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 200)}`,
          arms: {},
        }
      }
      // what the arms run with: a round that cannot be set up is skipped, the batch goes on
      let setup: { config: Config; prompts: Record<FollowupArm, string>; context: string }
      try {
        setup = {
          config: await this.configOf(round),
          prompts: await this.prompts(round, repos.resume as TaskRepo, base),
          context: await readFile(
            join(await this.items.store.runDir(run.id), 'context.md'),
            'utf8',
          ).catch(() => ''),
        }
      } catch (e) {
        return {
          round,
          skipped: `the round cannot be set up: ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 200)}`,
          arms: {},
        }
      }
      const { config, prompts, context } = setup
      const fresh = join(dir, 'fresh.state')
      await mkdir(fresh)
      const arms: RoundResult['arms'] = {}
      for (const arm of FOLLOWUP_ARMS)
        arms[arm] = await this.arm(round, arm, {
          repo: repos[arm] as TaskRepo,
          head,
          base,
          config,
          context,
          prompt: prompts[arm],
          stateDir: arm === 'resume' ? state : fresh,
          session: arm === 'resume' ? (round.previous.session_id as string) : null,
          say,
        })
      return { round, arms }
    } finally {
      // both arms' workspaces are in it: left while a container that did not stop has one
      const who = await this.base.deps.sandbox
        .writer?.(dir)
        .catch((e: Error) => `a container (${e.message})`)
      if (who) say(`${dir} is left: ${who} may still write into it`)
      else await rm(dir, { recursive: true, force: true })
    }
  }

  /** one arm: the agent run in its throwaway workspace, verification, the reading */
  private async arm(
    round: FollowupRound,
    arm: FollowupArm,
    o: {
      repo: TaskRepo
      head: string
      base: string
      config: Config
      context: string
      prompt: string
      stateDir: string
      session: string | null
      say: (m: string) => void
    },
  ): Promise<ArmResult> {
    const { item } = round
    const none: ArmResult = {
      arm,
      run_id: null,
      exit: 'error',
      cost_usd: null,
      tokens: null,
      turns: null,
      duration_s: null,
      head: null,
      verification: 'none',
      reader: null,
      reader_cost_usd: null,
      delivered: false,
      text: '',
    }
    let result = none
    try {
      const profile = await this.base.profiles.forTask(item)
      const ws = o.repo.workTree
      const nm = await ensureDeps(this.base.deps.sandbox, profile, ws, item.repo, o.say)
      // the context file the round's run read (skills, the map, the repository's own), as it was
      const file = contextFileFor(o.config.harness)
      if (o.context) {
        await rm(join(ws, file), { recursive: true, force: true })
        await writeFile(join(ws, file), o.context)
      }
      const template = TEMPLATES[arm]
      const runId = runIdFor(`${item.id}-followup-${arm}`)
      const runDir = await this.items.store.runDir(runId)
      const { agent, usage, record } = await this.base.launcher.launch(item, {
        id: runId,
        dir: runDir,
        kind: 'run',
        seq: null,
        head: o.head,
        label: `${item.id} followup ${arm} of ${round.run.id}`,
        config: o.config,
        configId: configHash(o.config, await this.base.paths.prompt(template), o.context),
        skills: [],
        image: profile.image,
        workspace: ws,
        template,
        prompt: o.prompt,
        context: o.context,
        resumed: o.session,
        messages: round.messages.map((m) => m.id),
        volumes: nm.volumes,
        tmpfs: nm.scratch,
        stateDir: o.stateDir,
        cleanup: () => (o.context ? o.repo.restorePaths([file]) : Promise.resolve()),
      })
      result = {
        ...none,
        run_id: runId,
        exit: agent.exit,
        cost_usd: agent.cost_usd,
        tokens: usage ? usage.tokens : null,
        turns: agent.turns ?? null,
        duration_s: agent.duration_s,
      }
      if (rateLimited(agent, usage)) {
        await record({ signal: null, commit: null, verification: null })
        return { ...result, rateLimited: true, text: "the model API's rate limit ended the run" }
      }
      const after = await o.repo.commitAll(`followup replay (${arm}) of ${round.run.id}`)
      if (agent.exit !== 'ok' || !after) {
        await record({ signal: null, commit: after ?? null, verification: null })
        return {
          ...result,
          head: after ?? null,
          text: agent.exit !== 'ok' ? `agent ${agent.exit}` : 'no change',
        }
      }
      const v = await this.verifyReplay(item, o.repo, o.base, after, o.say)
      await record({ signal: null, commit: after, verification: v.note })
      result = { ...result, head: after, verification: v.status, text: v.note }
      if (v.status !== 'pass') return result
      const read = await this.readReplay(item, o.repo, o.base, after, round.run.started_at)
      return {
        ...result,
        reader: read.verdict,
        reader_cost_usd: read.cost_usd,
        delivered: read.verdict === 'ok' || read.verdict === 'notes',
        text: read.text,
        ...(read.verdict === 'error' ? { failed: true } : {}),
      }
    } catch (e) {
      const why = (e as Error).message.replace(/\s+/g, ' ').slice(0, 300)
      return { ...result, failed: true, text: `failed: ${why}` }
    }
  }

  /**
   * The factory's verification of a replayed follow-up's head in its throwaway clone `repo`:
   * conflict markers, then the suite on a fresh export as `Delivery.deliver` runs it, with the
   * repository's known-unstable tests. Nothing is recorded on the task: no lockfile is written, no
   * clean run counted, no verdict kept.
   */
  private async verifyReplay(
    item: WorkItem,
    repo: TaskRepo,
    base: string,
    head: string,
    log: (m: string) => void,
  ): Promise<{ status: 'pass' | 'fail' | 'error'; note: string }> {
    const unresolved = await repo.markers(head)
    if (unresolved.length) return { status: 'fail', note: markersRemain(unresolved) }
    try {
      const profile = await this.base.profiles.forTask(item)
      const unstable = await unstableFor(this.base, item)
      const v = await verifyCommit(
        {
          sandbox: this.base.deps.sandbox,
          profile,
          repo,
          repoName: item.repo,
          log,
          ...(unstable ? { unstable } : {}),
        },
        base,
        head,
      )
      return { status: v.status, note: verificationSummary(v, item.source) }
    } catch (e) {
      return { status: 'error', note: `verification error: ${(e as Error).message.slice(0, 500)}` }
    }
  }

  /**
   * The second reader on a replayed follow-up's head: the whole change from `base`, with the task
   * and what a human said before `saidBefore` (the round's messages with it), with the task's
   * reader settings. Nothing is recorded on the task.
   */
  private async readReplay(
    item: WorkItem,
    repo: TaskRepo,
    base: string,
    head: string,
    saidBefore: string,
  ): Promise<{ verdict: ReviewVerdict; cost_usd: number | null; text: string }> {
    const settings = await this.readers.reviewFor(item)
    const r = await this.readers.readChange(item, base, head, {
      saidBefore,
      model: settings.model,
      classify: settings.classify,
      repo,
    })
    return { verdict: r.stored.verdict, cost_usd: r.stored.cost_usd, text: r.text }
  }
}

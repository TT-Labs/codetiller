import type { Harness } from '../config/config.js'
import type { ModelChoice } from './deps.js'
import type { ProofStatus } from './fix-round.js'
import type { CiCheck, CiStatus } from './forge.js'
import type { ApproachRecord, ParkedRecord, Preflight } from './items.js'
import type { EventCause, ParkedHow, WorkEvent, WorkItem, WorkRun, WorkState } from './model.js'
import type { FileHold } from './overlap.js'
import type { PreflightReport, PreflightVerdict, ResolvedLimits } from './preflight.js'
import type { PrSyncState, StoredCi, StoredReview } from './pulls.js'
import type { Reader, ReviewReport, ReviewScope, ReviewVerdict } from './review.js'
import type { FindingOutcome, LoopStop, ReviewLoops, RoundState } from './review-loop.js'
import type { Verdict } from './verdict.js'

/*
 * What a task is outside this package: the shapes the API answers with (the dashboard and MCP
 * clients read that JSON) and the CLI prints from. A shape is written out field by field, and so
 * is the mapper that fills it from a row of the database: a mapper never spreads a row, so a new
 * column reaches nobody until it is named here. A field that is renamed or goes changes the API.
 *
 * What a row holds as JSON (a reader's report, a verdict, the preflight's report and limits) was
 * read through its schema, which keeps the keys it names and no other.
 */

/** A task. */
export interface TaskItem {
  id: string
  title: string
  body: string
  /** GitHub owner/name */
  repo: string
  /** the sandbox profile (datasets/<name>/profile.yaml); empty = the repository's own */
  dataset: string
  /** configs/<name>.yaml = harness, model, skills, limits */
  config: string
  base_commit: string
  branch: string
  state: WorkState
  session_id: string | null
  source: string
  external_url: string | null
  created_at: string
  updated_at: string
}

/** A task in the list of all of them. */
export interface TaskListEntry extends TaskItem {
  /** run to try the factory itself: left out of the metrics */
  experiment: boolean
  /** its write runs */
  runs: number
  /** what its runs, readings, preflight and approach cost */
  cost_usd: number
}

export interface TaskRun {
  id: string
  item_id: string
  seq: number
  config_id: string
  session_id: string | null
  started_at: string
  finished_at: string | null
  duration_s: number | null
  cost_usd: number | null
  turns: number | null
  agent_exit: string | null
  /** how the agent ended its run */
  signal: 'done' | 'needs_human' | 'none' | null
  commit_sha: string | null
  diff_files: number | null
  diff_lines: number | null
  /** the model this run used */
  model: string | null
}

export type TaskEventKind =
  | 'created'
  | 'enqueued'
  | 'message'
  | 'run_started'
  | 'run_finished'
  | 'question'
  | 'summary'
  | 'preflight'
  | 'approach'
  | 'registry'
  | 'verification'
  | 'review'
  | 'pr'
  | 'state'

/**
 * An entry of the timeline. Its `detail` is not here: it is what the factory decides by, and may
 * hold text from GitHub.
 */
export interface TaskEvent {
  id: number
  item_id: string
  at: string
  actor: 'human' | 'agent' | 'factory'
  kind: TaskEventKind
  text: string | null
  run_id: string | null
  /** `verification` entries of the factory: what it concluded; null = no verdict */
  verdict: Verdict | null
  /** which human, as the authenticating proxy named them; null = not known */
  person: string | null
  /** what the entry says, as data; null = none of the causes there are */
  cause: EventCause | null
  /** `mcp` = the human acted through an MCP client; null = otherwise */
  via: 'mcp' | null
}

/** The factory's latest verdict on the branch; `none` = it concluded nothing (nothing to verify). */
export interface TaskVerification {
  status: Verdict['status'] | 'none'
  /** newly failing tests */
  failing: string[]
  /** tests that no longer run, counted as a failure */
  removed: string[]
  /** tests that no longer run, not counted */
  gone: string[]
  /** changed files that decide the checks */
  sensitive: string[]
  /** added tests that also pass without the change */
  unproven: string[]
  /** what fails with the checks as they were before the change */
  baseChecks: string[]
  /** the run with those checks gave no report: it names nothing, and the change did not pass it */
  baseChecksUnread?: boolean
  /** checks of the profile that fail now and passed at base */
  checks: string[]
  /** the next five: absent = not judged, or not recorded */
  proof?: Verdict['proof']
  steps?: Verdict['steps']
  lockfiles?: string[]
  head?: string
  unstable?: string[]
  /** per list, how many names it leaves out */
  more: Record<string, number>
  text: string
  run_id: string | null
  at: string
}

export interface TaskPr {
  number: number
  url: string
}

/** How the PR stands against the branch it targets at the last sync. */
export interface TaskPrState {
  sync: PrSyncState
  checked_at: string
}

/** The repository's own CI on the pull request, as last seen. */
export interface TaskCi {
  item_id: string
  /** the commit CI speaks about */
  head: string
  state: CiStatus['state']
  failing: CiCheck[]
  total: number
  /** the commit whose failure was last handed to the agent */
  sent_head: string | null
  attempts: number
  checked_at: string
}

/** A reader's reading of the change. */
export interface TaskReading {
  run_id: string
  item_id: string
  /** the commit that was read */
  head: string
  verdict: ReviewVerdict
  report: ReviewReport | null
  cost_usd: number | null
  turns: number | null
  duration_s: number | null
  created_at: string
  reader: Reader
  /** the whole change, or only a round's */
  scope: ReviewScope
  /** the ids of its findings sent to the agent; null = none */
  sent: number[] | null
  /** the commit it diffed against; null = a reading from before it was kept */
  base: string | null
  /**
   * its tests per finding: proven or claimed, the result on the branch and after the fix, a proven
   * one still open at the branch's head; empty = the reading proved nothing
   */
  proofs: ProofStatus[]
}

export interface TaskLoopRound {
  item_id: string
  n: number
  /** the commit read whose findings were sent */
  head: string
  state: RoundState
  /** the agent run that answered; null = none yet */
  run_id: string | null
  /** the head that run delivered; null = none yet */
  answer_head: string | null
  created_at: string
  updated_at: string
  /** the round's `enqueued` entry; null = none recorded */
  event_id: number | null
  run_cost_usd: number
  readings_cost_usd: number
}

export interface TaskLoopFinding {
  id: number
  item_id: string
  key: string
  reader: Reader
  /** `verification` or `quality` for a concern, `note` for a note */
  tag: string
  title: string
  file: string
  line: number | null
  detail: string
  scenario: string | null
  counts: boolean
  outcome: FindingOutcome
  /** the round it was last sent in; null = never sent */
  round: number | null
  /** its number in that round's message; null = never sent */
  number: number | null
  /** the reading it was last seen in */
  reading: string
  /** the finding's id on its task, the `id` of a finding in a reading's report */
  finding_id: number
  /** the test the fix names; null = none */
  test: string | null
  /** the agent's reason for a refusal, or why a finding stays open */
  reason: string | null
  created_at: string
  updated_at: string
}

export interface TaskLoopStop {
  item_id: string
  head: string
  stop: LoopStop
  rounds: number
  cost_usd: number
  at: string
}

/** The review loop (`review.fix: auto`). */
export interface TaskLoop {
  /** its rounds with their cost */
  rounds: TaskLoopRound[]
  /** each finding it weighed with its outcome, open and refused first */
  findings: TaskLoopFinding[]
  /** why it stopped; null = it has not */
  stop: TaskLoopStop | null
  cost_usd: number
}

/** The assessment before the first run. */
export interface TaskPreflight {
  item_id: string
  /** artifacts dir of the assessment run */
  run_id: string | null
  verdict: PreflightVerdict
  /** the agent's estimates; null when the preflight failed or was skipped */
  report: PreflightReport | null
  cost_usd: number | null
  turns: number | null
  duration_s: number | null
  created_at: string
  /** the limits this task was gated with; null = not recorded */
  limits: ResolvedLimits | null
}

/**
 * Where a task's approach stands: asked for and not written yet, written and waiting for a person,
 * the agent's run failed (a person may write it), approved (as written or corrected).
 */
export type TaskApproachState = 'requested' | 'waiting' | 'failed' | 'approved'

/** The approach before the first run: what the agent wrote, what a person approved (and who). */
export interface TaskApproach {
  state: TaskApproachState
  requested: boolean
  /** what the agent wrote */
  text: string | null
  approved_text: string | null
  approved_by: string | null
  approved_at: string | null
  corrected: boolean
  run_id: string | null
  cost_usd: number | null
  written_at: string | null
}

/** A part of a split: its place in the series, and the part it waits for. */
export interface TaskOrder {
  parent: string
  position: number
  total: number
  after: string | null
  waitsFor: { id: string; state: WorkState; text: string } | null
}

/**
 * What a task overlaps with by its files before its first run; `waits: false` = named, but it
 * holds nobody back (failed, or without activity).
 */
export interface TaskHold {
  id: string
  state: WorkState
  why: FileHold['why']
  /** the number of the open pull request (`why: pr`) */
  pr?: number
  /** the files both are expected to change */
  files: string[]
  /** without activity for `days` whole days, at least the `after` days of the setting */
  stale?: { days: number; after: number }
  waits: boolean
  text: string
}

/** That a person parked the task: it holds no other task back. */
export interface TaskParked {
  /** since when */
  at: string
  /** who: as the proxy named them, or the comment's GitHub account; null = not known */
  person: string | null
  how: ParkedHow
  /** by whom, in words; without a name, from where */
  by: string
}

/** One of a group of attempts at the same work. */
export interface TaskAttempt {
  id: string
  position: number
  state: WorkState
  /** the model chosen for it; null = none */
  model: string | null
  /** the number of its pull request */
  pr: number | null
}

/** The model of the next run and where it comes from. */
export interface TaskModel {
  model: string
  source: ModelChoice['source']
  /** what a human chose for this task; null = nothing */
  chosen: string | null
  /** what it is without an own choice */
  fallback: string
  harness: Harness
}

/** All there is to show of one task (`Factory.taskView`). */
export interface TaskView {
  item: TaskItem
  runs: TaskRun[]
  events: TaskEvent[]
  pr: TaskPr | null
  /** how the PR stands against the branch it targets at the last sync: current, behind, conflict */
  prState: TaskPrState | null
  /** the branch the PR targets, as recorded when it opened; null = the default branch (or no PR) */
  prTarget: string | null
  /** the factory's latest verdict on the branch; null = never verified */
  verification: TaskVerification | null
  /** the repository's own CI on the pull request, as last seen; null = never looked at */
  ci: TaskCi | null
  /** the second reader's latest reading of the change (advisory); null = none */
  review: TaskReading | null
  /** the deep reader's latest reading, of a change to a path of `review.deep`; null = none */
  deepReview: TaskReading | null
  /** a person may send the deep reader's findings by hand (`review.deep_send`) */
  deepSend: boolean
  /** what every reading cost so far */
  reviewCost: number
  /** null = it never ran */
  reviewLoop: TaskLoop | null
  /** null = none yet */
  preflight: TaskPreflight | null
  /** null = none asked for or written */
  approach: TaskApproach | null
  /** every question of the preflight carries a recommendation: Accept recommendations */
  preflightRecommends: boolean
  /** null = not a part of a split */
  order: TaskOrder | null
  /** null = its files overlap with no work in flight */
  hold: TaskHold | null
  /** null = not parked */
  parked: TaskParked | null
  /** a person may park it: it has run or is being worked on, is not done and not parked */
  parkable: boolean
  /** the attempts of its group, itself among them; null = not one of several */
  attempts: TaskAttempt[] | null
  /** run to try the factory itself: left out of the metrics */
  experiment: boolean
  /** null = its config file cannot be read any more */
  model: TaskModel | null
}

export const taskParked = (p: ParkedRecord, by: string): TaskParked => ({
  at: p.at,
  person: p.person,
  how: p.how,
  by,
})

export const taskItem = (i: WorkItem): TaskItem => ({
  id: i.id,
  title: i.title,
  body: i.body,
  repo: i.repo,
  dataset: i.dataset,
  config: i.config,
  base_commit: i.base_commit,
  branch: i.branch,
  state: i.state,
  session_id: i.session_id,
  source: i.source,
  external_url: i.external_url,
  created_at: i.created_at,
  updated_at: i.updated_at,
})

export const taskListEntry = (
  i: WorkItem,
  experiment: boolean,
  totals: { runs: number; cost_usd: number } | undefined,
): TaskListEntry => ({
  ...taskItem(i),
  experiment,
  runs: totals?.runs ?? 0,
  cost_usd: totals?.cost_usd ?? 0,
})

export const taskRun = (r: WorkRun, model: string | null): TaskRun => ({
  id: r.id,
  item_id: r.item_id,
  seq: r.seq,
  config_id: r.config_id,
  session_id: r.session_id,
  started_at: r.started_at,
  finished_at: r.finished_at,
  duration_s: r.duration_s,
  cost_usd: r.cost_usd,
  turns: r.turns,
  agent_exit: r.agent_exit,
  signal: r.signal,
  commit_sha: r.commit_sha,
  diff_files: r.diff_files,
  diff_lines: r.diff_lines,
  model,
})

export const taskEvent = (e: WorkEvent): TaskEvent => ({
  id: e.id,
  item_id: e.item_id,
  at: e.at,
  actor: e.actor,
  kind: e.kind,
  text: e.text,
  run_id: e.run_id,
  verdict: e.verdict,
  person: e.person,
  cause: e.cause,
  via: e.via,
})

/** `events`: the task's timeline, oldest first; null = the factory never verified it. */
export function taskVerification(events: WorkEvent[]): TaskVerification | null {
  // the factory's latest; a human's acceptance of removed tests is not a verdict
  const e = events.findLast((x) => x.kind === 'verification' && x.actor === 'factory')
  if (!e) return null
  const v = e.verdict
  return {
    status: v?.status ?? 'none',
    failing: v?.failing ?? [],
    removed: v?.removed ?? [],
    gone: v?.gone ?? [],
    sensitive: v?.sensitive ?? [],
    unproven: v?.unproven ?? [],
    baseChecks: v?.baseChecks ?? [],
    ...(v?.baseChecksUnread ? { baseChecksUnread: true } : {}),
    checks: v?.checks ?? [],
    // absent, not undefined, on a verdict that has none
    ...(v?.proof ? { proof: v.proof } : {}),
    ...(v?.steps ? { steps: v.steps } : {}),
    ...(v?.lockfiles ? { lockfiles: v.lockfiles } : {}),
    ...(v?.head === undefined ? {} : { head: v.head }),
    ...(v?.unstable ? { unstable: v.unstable } : {}),
    more: v?.more ?? {},
    text: e.text ?? '',
    run_id: e.run_id,
    at: e.at,
  }
}

export const taskCi = (c: StoredCi): TaskCi => ({
  item_id: c.item_id,
  head: c.head,
  state: c.state,
  failing: c.failing,
  total: c.total,
  sent_head: c.sent_head,
  attempts: c.attempts,
  checked_at: c.checked_at,
})

export const taskReading = (r: StoredReview, proofs: ProofStatus[]): TaskReading => ({
  run_id: r.run_id,
  item_id: r.item_id,
  head: r.head,
  verdict: r.verdict,
  report: r.report,
  cost_usd: r.cost_usd,
  turns: r.turns,
  duration_s: r.duration_s,
  created_at: r.created_at,
  reader: r.reader,
  scope: r.scope,
  sent: r.sent,
  base: r.base,
  proofs,
})

export const taskLoop = (l: NonNullable<ReturnType<ReviewLoops['summary']>>): TaskLoop => ({
  rounds: l.rounds.map((r) => ({
    item_id: r.item_id,
    n: r.n,
    head: r.head,
    state: r.state,
    run_id: r.run_id,
    answer_head: r.answer_head,
    created_at: r.created_at,
    updated_at: r.updated_at,
    event_id: r.event_id,
    run_cost_usd: r.run_cost_usd,
    readings_cost_usd: r.readings_cost_usd,
  })),
  findings: l.findings.map((f) => ({
    id: f.id,
    item_id: f.item_id,
    key: f.key,
    reader: f.reader,
    tag: f.tag,
    title: f.title,
    file: f.file,
    line: f.line,
    detail: f.detail,
    scenario: f.scenario,
    counts: f.counts,
    outcome: f.outcome,
    round: f.round,
    number: f.number,
    reading: f.reading,
    finding_id: f.finding_id,
    test: f.test,
    reason: f.reason,
    created_at: f.created_at,
    updated_at: f.updated_at,
  })),
  stop: l.stop && {
    item_id: l.stop.item_id,
    head: l.stop.head,
    stop: l.stop.stop,
    rounds: l.stop.rounds,
    cost_usd: l.stop.cost_usd,
    at: l.stop.at,
  },
  cost_usd: l.cost_usd,
})

export const taskPreflight = (
  p: Preflight & { item_id: string; created_at: string },
): TaskPreflight => ({
  item_id: p.item_id,
  run_id: p.run_id,
  verdict: p.verdict,
  report: p.report,
  cost_usd: p.cost_usd,
  turns: p.turns,
  duration_s: p.duration_s,
  created_at: p.created_at,
  limits: p.limits ?? null,
})

const approachState = (a: ApproachRecord): TaskApproachState =>
  a.approved_text !== null
    ? 'approved'
    : a.agent_text !== null
      ? 'waiting'
      : a.run_id !== null
        ? 'failed'
        : 'requested'

export const taskApproach = (a: ApproachRecord): TaskApproach => ({
  state: approachState(a),
  requested: a.requested,
  text: a.agent_text,
  approved_text: a.approved_text,
  approved_by: a.approved_by,
  approved_at: a.approved_at,
  corrected: a.corrected,
  run_id: a.run_id,
  cost_usd: a.cost_usd,
  written_at: a.written_at,
})

import { z } from 'zod'
import { forgeLine } from './forge-text.js'
import type { Verdict } from './verdict.js'
/**
 * A work item (shown as "task") outlives its agent runs. Runs never start on their own:
 * a human enqueues every run; a `/tiller …` comment on the task's PR counts
 * as the human doing so. The exception is what the operator granted per repository: a task
 * from Dependabot or code scanning alerts with `security.queue: auto`, within its daily limits.
 */
export const WORK_STATES = [
  'IMPORTED', // created, not queued
  'QUEUED', // human asked for a run
  'PREFLIGHT', // read-only assessment before the first write run
  'RUNNING',
  'WAITING_FOR_HUMAN', // agent asked a question
  'REVIEW', // agent says done, nothing pushed (no forge, or verification failed): human reviews locally
  'PR_OPEN', // verified branch is on the PR; human reviews there
  'COMPLETED',
  'FAILED', // last run errored / timed out; human may retry
  'CANCELLED',
] as const
export type WorkState = (typeof WORK_STATES)[number]

/** States from which a human may (re)queue a run, optionally with a message. */
export const QUEUEABLE = [
  'IMPORTED',
  'WAITING_FOR_HUMAN',
  'REVIEW',
  'PR_OPEN',
  'FAILED',
] as const satisfies readonly WorkState[]
export const CLOSABLE = [
  'IMPORTED',
  'QUEUED',
  'WAITING_FOR_HUMAN',
  'REVIEW',
  'PR_OPEN',
  'FAILED',
] as const satisfies readonly WorkState[]
/**
 * States a human may cancel a task from: the closable ones and a running preflight (read-only;
 * its agent ends at its own limit and its result is dropped). A write run (RUNNING) cannot be
 * cancelled: it ends first.
 */
export const CANCELLABLE = [...CLOSABLE, 'PREFLIGHT'] as const satisfies readonly WorkState[]
/**
 * States from which a task's branch may be updated: it exists, no run is in flight and none waits
 * for a person's answer (that comes first: `BranchOps.update`).
 */
export const UPDATABLE = ['REVIEW', 'PR_OPEN', 'FAILED'] as const satisfies readonly WorkState[]
/** states in which a human may have the branch verified again: it exists and no run is in flight */
export const VERIFIABLE = ['REVIEW', 'PR_OPEN', 'FAILED'] as const satisfies readonly WorkState[]
/** What intake may cancel on its own: a task nobody has run yet. */
export const NOT_STARTED = ['IMPORTED', 'QUEUED'] as const satisfies readonly WorkState[]

/** `list.includes(state)` for a list above, whose type is its states and no other */
export const isOneOf = (list: readonly WorkState[], state: WorkState) => list.includes(state)

export interface WorkItem {
  id: string
  title: string
  body: string
  /** GitHub owner/name */
  repo: string
  /** datasets/<name>/profile.yaml = sandbox image + deps install */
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

export interface WorkRun {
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
  signal: AgentSignal | null
  commit_sha: string | null
  diff_files: number | null
  diff_lines: number | null
}

export type Actor = 'human' | 'agent' | 'factory'

/**
 * How the `state` entry that marks a write run cut off by the model API's rate limit begins
 * (`rate-limit.ts`; its cause is `rate_limited`). Such a run is neither finished nor failed: the
 * messages it carried stay pending for its retry.
 */
export const RATE_LIMITED = 'model API rate limit'
export type WorkEventKind =
  | 'created'
  | 'enqueued'
  | 'message' // human → agent (answer, review feedback)
  | 'run_started'
  | 'run_finished'
  | 'question' // agent → human
  | 'summary' // agent's done summary
  | 'preflight' // assessment before the first run: estimates, verdict, proposed split
  | 'approach' // how the task will be done, before its first run: written, approved, corrected
  | 'registry' // registry facts of a dependency task: current version, target, allowed ones
  | 'verification' // factory's test verdict on the agent's commit
  | 'review' // second reader: what a read-only agent found in the verified change (advisory)
  | 'pr' // draft PR opened / branch pushed / PR merged or closed
  | 'state'

export interface WorkEvent {
  id: number
  item_id: string
  at: string
  actor: Actor
  kind: WorkEventKind
  text: string | null
  run_id: string | null
  /** `verification` entries of the factory: what it concluded; null = no verdict */
  verdict: Verdict | null
  /** which human, as the authenticating proxy named them; null = not known (token, CLI, before) */
  person: string | null
  /** what the entry says, as data: what the factory decides by; null = none of {@link EVENT_CAUSES} */
  cause: EventCause | null
  /** the values the text names, per cause ({@link EVENT_DETAILS}); null = none, or not readable */
  detail: EventDetail | null
  /** how a human's entry came: `mcp` = through an MCP client (`server.mcp`); null = otherwise */
  via: Via | null
}

/** how a human's action came, when not through the dashboard or the CLI: an MCP client */
export type Via = 'mcp'

/**
 * What a timeline entry says, kept with it so nothing reads its text to tell. Only an entry that
 * something reads has one; the values its text names are its `detail` ({@link EVENT_DETAILS}).
 *
 * What an `enqueued` entry sent the agent: `review_round` = the factory's review round
 * (`work_review_rounds.event_id`), `findings_by_hand` = a person sent the second reader's findings,
 * `deep_findings_by_hand` = the deep reader's, `ci_failed` = the pull request's failing CI checks,
 * `base_update` = an update from the base branch that conflicted or whose tests failed. On a
 * `review` entry, `reading_skipped` = a setting left a head unread (`review.after_pr_budget_usd`,
 * `review.skip_base_update_readings`): the head and the reason are its `work_reading_skips` row.
 */
export const EVENT_CAUSES = [
  'review_round',
  'findings_by_hand',
  'deep_findings_by_hand',
  'ci_failed',
  'base_update',
  'reading_skipped',
  'rate_limited', // the model API's rate limit cut the run off (`rate-limit.ts`)
  'auto_queued', // `enqueued` by the factory itself (`security.queue: auto`)
  'not_auto_queued', // the factory left the task IMPORTED, and why
  'run_not_started', // a queued run did not start: the day's cost limit is spent
  'waits_for_budget', // a queued run waits: runs in flight hold what is left of the day
  'held', // the queue holds the task back behind work its files overlap with (`overlap.ts`)
  'waited', // brought up to the base that has the task it waited for (or that was skipped)
  // what the factory did about GitHub's auto-merge (`auto-merge.ts`)
  'auto_merge_enabling',
  'auto_merge_enabled',
  'auto_merge_disabled',
  'auto_merge_not_enabled',
  'auto_merge_interrupted',
  'auto_merge_unreached',
  'auto_merge_human_off',
  'auto_merge_human',
  'auto_merge_left',
  'auto_merge_refused',
  'auto_merge_waits',
  'auto_merge_parked', // turned off because the task is parked: decided anew once it is not
  'parked', // a person parked the task (`parking.ts`)
  'unparked',
  'base_merged', // an update merged the base branch into the task's branch
  'pr_conflict', // the forge finds the pull request conflicting with its base
  'pr_adopted', // a delivery went on in a pull request that was open for the branch already
  'no_pull_request', // a delivery that opened no pull request
  'ci_not_sent', // `ci.fix: auto` left a CI failure: the factory did not push the commit
  'completed', // the entry that made the task COMPLETED: a person's, or its pull request's merge
  'not_imported', // nothing in the repository imports the package (`import-scan.ts`)
  'now_imported',
  'lockfile_in_step', // the lockfile step ran and the lockfiles were as it writes them
  'lockfile_written', // the lockfile step wrote lockfiles and committed them (`dependency-checks.ts`)
] as const
export type EventCause = (typeof EVENT_CAUSES)[number]

export type AutoMergeCause = Extract<EventCause, `auto_merge_${string}`>

/** by its name: one this build does not know (a later build's) is about auto-merge too */
export const isAutoMergeCause = (cause: string | null | undefined): cause is AutoMergeCause =>
  cause?.startsWith('auto_merge_') ?? false

/**
 * A stored cause as this build reads it. One it does not know (a row of a later build, a damaged
 * one) is none, so the entry is read from its text; but an unknown `auto_merge_*` stays: it has no
 * detail that fits, and so counts as a human's takeover.
 */
export const knownCause = (cause: string | null | undefined): EventCause | null =>
  isAutoMergeCause(cause) ? cause : (EVENT_CAUSES.find((c) => c === cause) ?? null)

/** the daily limits of `security`, as the timeline names them */
export const DAILY_LIMITS = ['max_per_day', 'max_cost_usd_per_day'] as const
export type DailyLimit = (typeof DAILY_LIMITS)[number]

/** where a person parked or unparked a task: the task page, `tiller task`, a pull request comment */
export const PARKED_HOW = ['dashboard', 'cli', 'pr'] as const
export type ParkedHow = (typeof PARKED_HOW)[number]
/** what unparking did about the base branch (`Parking.unpark`) */
export const UNPARK_UPDATES = ['current', 'merged', 'conflict', 'needed'] as const
export type UnparkUpdate = (typeof UNPARK_UPDATES)[number]

const ParkedDetail = z.object({
  how: z.enum(PARKED_HOW),
  /** as the proxy named them, or the comment's GitHub account; null = not known */
  person: z.string().nullable(),
})
const TaskDetail = z.object({ task: z.string().min(1) })
const PackageDetail = z.object({ package: z.string().min(1) })
const AutoMergeDetail = z.object({
  pr: z.number().int().positive(),
  /** the commit it is about; 7 characters on an entry from before details were kept */
  head: z.string().regex(/^\w+$/),
  /** why, as the text says it (may hold text from GitHub) */
  reason: z.string().optional(),
  /** the pull request was still a draft */
  draft: z.boolean().optional(),
})

const LockfileStepDetail = z.object({
  commands: z.array(z.string()),
  commit: z.string().min(1),
  derived: z.array(z.string()).optional(),
  base: z.string().optional(),
  outputs: z.array(z.string()).optional(),
})

/**
 * What the `detail` of an entry holds, per cause; a cause that is not here has none. It names every
 * value of the text that a decision or a "said once" check needs. An `auto_merge_*` entry whose
 * detail does not fit is read as a human's takeover: auto-merge fails closed.
 */
export const EVENT_DETAILS = {
  reading_skipped: z.object({ reader: z.enum(['second', 'deep']) }),
  /** `until` = when runs on `model` may start again (ISO) */
  rate_limited: z.object({ model: z.string().min(1), until: z.string().min(1) }),
  not_auto_queued: z.discriminatedUnion('reason', [
    /** earlier tasks of its alerts ended without a change: which, as the text lists them */
    z.object({ reason: z.literal('ended_before'), ended: z.string() }),
    z.object({
      reason: z.literal('daily_limit'),
      setting: z.enum(DAILY_LIMITS),
      /** the UTC day, the limit and what was used of it; absent on an entry read from its text */
      day: z.string().optional(),
      limit: z.number().optional(),
      used: z.number().optional(),
    }),
  ]),
  run_not_started: z.object({
    reason: z.literal('daily_limit'),
    setting: z.enum(DAILY_LIMITS),
    /** where the task went: back to IMPORTED (queued again another day), or to a human */
    to: z.enum(['IMPORTED', 'WAITING_FOR_HUMAN']),
  }),
  waits_for_budget: z.object({ setting: z.enum(DAILY_LIMITS) }),
  /** the task it waits for */
  held: TaskDetail,
  /** the task it waited for */
  waited: TaskDetail,
  auto_merge_enabling: AutoMergeDetail,
  auto_merge_enabled: AutoMergeDetail,
  auto_merge_disabled: AutoMergeDetail,
  auto_merge_not_enabled: AutoMergeDetail,
  auto_merge_interrupted: AutoMergeDetail,
  auto_merge_unreached: AutoMergeDetail,
  auto_merge_human_off: AutoMergeDetail,
  auto_merge_human: AutoMergeDetail,
  auto_merge_left: AutoMergeDetail,
  auto_merge_refused: AutoMergeDetail,
  auto_merge_waits: AutoMergeDetail,
  auto_merge_parked: AutoMergeDetail,
  parked: ParkedDetail,
  unparked: ParkedDetail.extend({ update: z.enum(UNPARK_UPDATES) }),
  /** the head of the base branch it merged, and whether that left conflicts */
  base_merged: z.object({ head: z.string().min(1), conflict: z.boolean() }),
  /** `own` = the factory had opened it; false = a person had */
  pr_adopted: z.object({ pr: z.number().int().positive(), own: z.boolean() }),
  /** the pull request's head CI failed on */
  ci_not_sent: z.object({ head: z.string().min(1) }),
  not_imported: PackageDetail,
  now_imported: PackageDetail,
  /**
   * the lockfiles, the commands that wrote them, and the commit (abbreviated). `derived`: every
   * lockfile that is as the step makes it from the lockfile of `base` (the commit the change is
   * measured from), written or already so; `outputs`: every file of the steps that ran; absent: a build that started from the change's own
   */
  lockfile_written: LockfileStepDetail.extend({
    files: z.array(z.string()),
  }),
  /** likewise, nothing written; `commit`: the head it ran on */
  lockfile_in_step: LockfileStepDetail,
} satisfies Partial<Record<EventCause, z.ZodType>>
type DetailedCause = keyof typeof EVENT_DETAILS
type EventDetails = { [C in DetailedCause]: z.infer<(typeof EVENT_DETAILS)[C]> }
/** Also of a `review` entry without a cause that is one reader's word: which reader's. */
export type EventDetail = EventDetails[DetailedCause]

/** what the `detail` of an entry of this cause and kind must fit; undefined = it has none */
export const detailSchema = (
  cause: EventCause | null,
  kind: string,
): z.ZodType<EventDetail> | undefined => {
  if (cause === null) return kind === 'review' ? EVENT_DETAILS.reading_skipped : undefined
  return Object.hasOwn(EVENT_DETAILS, cause) ? EVENT_DETAILS[cause as DetailedCause] : undefined
}

/**
 * the detail of an entry of cause `cause`; undefined = another cause, or a detail that does not fit
 * (none does where the cause is an `auto_merge_*` this build does not know)
 */
export function detailOf<C extends DetailedCause>(
  e: { cause?: EventCause | null | undefined; detail?: unknown },
  cause: C,
): EventDetails[C] | undefined {
  if (e.cause !== cause || !Object.hasOwn(EVENT_DETAILS, cause)) return undefined
  return EVENT_DETAILS[cause].safeParse(e.detail).data as EventDetails[C] | undefined
}

/**
 * A factory's entry before it is written (`WorkItems.say`): its text with the cause and the values
 * it names, made in one place so that none is written without the others.
 */
export type Said<C extends EventCause = EventCause> = {
  [K in C]: K extends DetailedCause
    ? { text: string; cause: K; detail: EventDetails[K] }
    : { text: string; cause: K; detail?: undefined }
}[C]

/** two commits as entries name them: one may be cut to its first characters */
export const sameHead = (a: string, b: string) => a.startsWith(b) || b.startsWith(a)

/** The factory's entry `e` says what `said` does: the same cause and the same values, whatever the words. */
export function saysTheSame(
  e: { actor: string; cause: EventCause | null; detail: EventDetail | null },
  said: Said,
): boolean {
  if (e.actor !== 'factory' || e.cause !== said.cause) return false
  const a: Record<string, unknown> = { ...e.detail }
  const b: Record<string, unknown> = { ...said.detail }
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) =>
    k === 'head' ? sameHead(String(a[k]), String(b[k])) : a[k] === b[k],
  )
}

export type AgentSignal = 'done' | 'needs_human' | 'none'

const SIGNAL = /^\s*TILLER:\s*(DONE|NEEDS_HUMAN)\s*$/m
const SUBJECT = /^\s*TILLER-COMMIT:[ \t]*(.*?)\s*$/m

/**
 * Agent ends its final message with `TILLER: DONE` or `TILLER: NEEDS_HUMAN` (prompts/factory),
 * after a done one with a `TILLER-COMMIT: <subject>` line: the subject of the run's commit.
 */
export function parseSignal(finalText: string | undefined): {
  signal: AgentSignal
  text: string
  subject?: string
} {
  let text = finalText?.trim() ?? ''
  // the last subject line counts; it is the factory's, not the reviewer's, so it leaves the text
  const subjects = [...text.matchAll(new RegExp(SUBJECT, 'gm'))]
  const sub = subjects.at(-1)
  let subject: string | undefined
  if (sub && sub.index !== undefined) {
    subject = oneLine(sub[1] ?? '')
    text = (text.slice(0, sub.index) + text.slice(sub.index + sub[0].length)).trim()
  }
  const extra = subject ? { subject } : {}
  const all = [...text.matchAll(new RegExp(SIGNAL, 'gm'))]
  const last = all.at(-1)
  if (!last || last.index === undefined) return { signal: 'none', text, ...extra }
  const message = (text.slice(0, last.index) + text.slice(last.index + last[0].length)).trim()
  return { signal: last[1] === 'DONE' ? 'done' : 'needs_human', text: message, ...extra }
}

/**
 * a subject as git shows it: one line, no surrounding quotes, at most 100 characters. The forge
 * links `#123` and `@login` in commit messages and a squash merge carries them to the default
 * branch, where a closing keyword closes the issue: they are broken by a space that shows, as
 * in every title and subject (`forgeLine`).
 */
function oneLine(s: string): string | undefined {
  const t = forgeLine(s.replace(/^["'`]+|["'`]+$/g, '')).trim()
  if (!t) return undefined
  return t.length > 100 ? `${t.slice(0, 99).trimEnd()}…` : t
}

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
export const QUEUEABLE: readonly WorkState[] = [
  'IMPORTED',
  'WAITING_FOR_HUMAN',
  'REVIEW',
  'PR_OPEN',
  'FAILED',
]
export const CLOSABLE: readonly WorkState[] = [
  'IMPORTED',
  'QUEUED',
  'WAITING_FOR_HUMAN',
  'REVIEW',
  'PR_OPEN',
  'FAILED',
]
/**
 * States a human may cancel a task from: the closable ones and a running preflight (read-only;
 * its agent ends at its own limit and its result is dropped). A write run (RUNNING) cannot be
 * cancelled: it ends first.
 */
export const CANCELLABLE: readonly WorkState[] = [...CLOSABLE, 'PREFLIGHT']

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
 * (`rate-limit.ts`). Such a run is neither finished nor failed: the messages it carried stay
 * pending for its retry.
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
  /** what an `enqueued` entry sent the agent (or why a head went unread), as data; null = none of {@link EVENT_CAUSES} */
  cause: EventCause | null
  /** how a human's entry came: `mcp` = through an MCP client (`server.mcp`); null = otherwise */
  via: Via | null
}

/** how a human's action came, when not through the dashboard or the CLI: an MCP client */
export type Via = 'mcp'

/**
 * What an `enqueued` entry sent the agent, kept with it so nothing reads its text to tell:
 * `review_round` = the factory's review round (`work_review_rounds.event_id`), `findings_by_hand`
 * = a person sent the second reader's findings, `deep_findings_by_hand` = the deep reader's,
 * `ci_failed` = the pull request's failing CI checks, `base_update` = an update from the base
 * branch that conflicted or whose tests failed. On a `review` entry, `reading_skipped` = a setting left a head unread (`review.after_pr_budget_usd`,
 * `review.skip_base_update_readings`): the head and the reason are its `work_reading_skips` row.
 */
export const EVENT_CAUSES = [
  'review_round',
  'findings_by_hand',
  'deep_findings_by_hand',
  'ci_failed',
  'base_update',
  'reading_skipped',
] as const
export type EventCause = (typeof EVENT_CAUSES)[number]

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
 * branch, where a closing keyword closes the issue: they lose their `#` and `@`.
 */
function oneLine(s: string): string | undefined {
  const t = s
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/(^|[^\w&])((?:[\w.-]+\/[\w.-]+)?)#(\d+)\b/g, '$1$2$3')
    .replace(/(^|[^\w/.])@(?=[A-Za-z0-9])/g, '$1')
    .trim()
  if (!t) return undefined
  return t.length > 100 ? `${t.slice(0, 99).trimEnd()}…` : t
}

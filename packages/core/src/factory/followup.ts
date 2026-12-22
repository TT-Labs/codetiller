import { cp, rm } from 'node:fs/promises'
import { UserError } from '../util/errors.js'

/**
 * How a follow-up run of a task (a run after the first, typically after a human message) goes on:
 * `resume` = the agent's session of the run before goes on (Claude Code `--resume`) and hears only
 * what was said since; `fresh` = a new session that reads the task, the diff so far and what was
 * said since.
 */
export type FollowupMode = 'resume' | 'fresh'

export interface FollowupSettings {
  continue: FollowupMode
}

export const FOLLOWUP_DEFAULTS: FollowupSettings = { continue: 'resume' }

/** tiller.yaml `factory.followup`: `{ continue: resume | fresh }`; absent = `resume`. */
export function followupSetting(raw: unknown): FollowupSettings {
  if (raw === undefined || raw === null) return FOLLOWUP_DEFAULTS
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new UserError(
      `tiller.yaml factory.followup must be a mapping ({ continue: resume | fresh }), not ${JSON.stringify(raw)}`,
    )
  const { continue: mode, ...rest } = raw as Record<string, unknown>
  const unknown = Object.keys(rest)
  if (unknown.length)
    throw new UserError(
      `tiller.yaml factory.followup: unknown key ${unknown.map((k) => JSON.stringify(k)).join(', ')} (known: continue)`,
    )
  if (mode === undefined || mode === null) return FOLLOWUP_DEFAULTS
  if (mode !== 'resume' && mode !== 'fresh')
    throw new UserError(
      `tiller.yaml factory.followup.continue must be resume or fresh, not ${JSON.stringify(mode)}`,
    )
  return { continue: mode }
}

/** The template of each kind of write run's prompt: what the run manifest names. */
export const TEMPLATES = {
  first: 'implement.md',
  resume: 'continue.md',
  fresh: 'continue-fresh.md',
} as const

/** How much of the diff so far a fresh follow-up's prompt carries, in characters. */
export const DIFF_CAP = 60_000

/** How much of the uncommitted changes a fresh follow-up's prompt carries, in characters. */
export const UNCOMMITTED_CAP = 20_000

/** The rate-limit note of a resumed session: it goes on with the conversation above. */
export const CUT_OFF_RESUME =
  "Your last run was cut off by the model API's rate limit before it ended. Go on where it stopped: what is above still applies."

/** The same note for a fresh session, which has no conversation above to go on with. */
export const CUT_OFF_FRESH =
  'The last run was cut off by the model API\'s rate limit before it ended, so its work may be unfinished. What it did is in the diff under "The work so far" and in the files in /workspace: check where it stands and finish it.'

/** what separates the messages of a follow-up's prompt (as `continue.md` always had it) */
const SEPARATOR = '\n\n---\n\n'

/** The prompt of a resumed session: the factory's notes, then the open messages. */
export function resumePrompt(template: string, notes: string[], messages: string[]): string {
  // a replacer function: `$&`, `$'` or `$$` in a message must stay literal
  return template.replace('{{message}}', () => [...notes, ...messages].join(SEPARATOR))
}

/** the files a patch touches, in its order */
function patchFiles(patch: string): string[] {
  const files: string[] = []
  for (const m of patch.matchAll(/^diff --git a\/.* b\/(.*)$/gm)) if (m[1]) files.push(m[1])
  return files
}

/**
 * The diff so far as the fresh prompt shows it: at most `cap` characters, cut at a line end, and
 * a note when cut that names every file it changes and says where the rest is.
 */
export function cappedDiff(patch: string, cap = DIFF_CAP): string {
  if (!patch.trim()) return 'The branch has no change against its base yet.'
  const cut = patch.length > cap
  const lineEnd = cut ? patch.lastIndexOf('\n', cap) : -1
  const shown = cut ? patch.slice(0, lineEnd > 0 ? lineEnd + 1 : cap) : patch
  // a fence longer than any run of backticks in the diff
  const ticks = Math.max(3, ...[...shown.matchAll(/`+/g)].map((m) => m[0].length + 1))
  const fence = '`'.repeat(ticks)
  const block = `${fence}diff\n${shown.endsWith('\n') ? shown : `${shown}\n`}${fence}`
  if (!cut) return block
  const files = patchFiles(patch)
  return [
    block,
    `The diff is cut here: it shows ${shown.length} of its ${patch.length} characters. The whole change is in the files in /workspace. It changes these ${files.length} file(s):`,
    files.map((f) => `- ${f}`).join('\n'),
  ].join('\n\n')
}

/**
 * The work so far as the fresh prompt shows it: the branch's committed diff against its base,
 * then, when the workspace holds changes no commit has (a run cut off during an update from the
 * base branch leaves them so), those apart, capped as well, and the new files by name.
 */
export function workSoFar(
  committed: string,
  uncommitted: { diff: string; untracked: string[] } = { diff: '', untracked: [] },
  caps = { committed: DIFF_CAP, uncommitted: UNCOMMITTED_CAP },
): string {
  const parts = [cappedDiff(committed, caps.committed)]
  const { diff, untracked } = uncommitted
  if (!diff.trim() && !untracked.length) return parts[0] as string
  parts.push(
    '### Not committed yet',
    'The workspace also holds changes that are in no commit yet: the last run ended before the factory committed them. They are part of the work so far.',
  )
  if (diff.trim()) parts.push(cappedDiff(diff, caps.uncommitted))
  if (untracked.length)
    parts.push(
      `New files, not shown in a diff (${untracked.length}):`,
      untracked.map((f) => `- ${f}`).join('\n'),
    )
  return parts.join('\n\n')
}

/**
 * The prompt of a fresh follow-up session: the task as the first run read it, the diff of the
 * branch so far (capped), then the factory's notes and the open messages, as `continue.md` gets
 * them. One pass over the template: a placeholder inside the task, the diff or a message stays.
 */
export function freshPrompt(
  template: string,
  parts: { task: string; diff: string; notes: string[]; messages: string[] },
): string {
  const values: Record<string, string> = {
    issue: parts.task,
    diff: parts.diff,
    message: [...parts.notes, ...parts.messages].join(SEPARATOR) || 'Nothing new was said.',
  }
  return template.replace(/\{\{(issue|diff|message)\}\}/g, (_, k: string) => values[k] ?? '')
}

/** Where the copy of a task's agent state taken before run `runId` lives: next to the state dir. */
export function stateSnapshotDir(stateDir: string, runId: string): string {
  return `${stateDir}.before-${runId}`
}

/**
 * Copy the task's agent state (its sessions) before a follow-up run, so that round can be replayed
 * from where it started. Links are copied as links, never followed: the state dir is written by
 * the agent. Returns the copy's path.
 */
export async function snapshotState(stateDir: string, runId: string): Promise<string> {
  const to = stateSnapshotDir(stateDir, runId)
  await rm(to, { recursive: true, force: true })
  await cp(stateDir, to, { recursive: true, verbatimSymlinks: true, errorOnExist: false })
  return to
}

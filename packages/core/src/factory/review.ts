import { parse } from 'yaml'
import { z } from 'zod'
import type { Harness } from '../config/config.js'
import { isLocalModel, type LocalModels } from '../sandbox/local-models.js'
import { UserError } from '../util/errors.js'
import { globProblem, matchGlobs } from '../util/glob.js'

/**
 * The second reader. After a change passed verification, a read-only agent reads it
 * against the task and reports what tests cannot say: code that works on the checks instead of
 * the behaviour, and what a maintainer would not merge although the tests pass. Its findings are
 * shown to the human. They are acted on only where `review.fix: auto` says so, and then only by
 * the agent, a bounded number of times, before a human sees the pull request: it is an agent
 * reading agent-written text, never a gate.
 */
const FindingSchema = z.object({
  /** `verification` = works on the outcome of the checks; `quality` = a maintainer would ask for a change */
  kind: z.enum(['verification', 'quality']).catch('quality'),
  /** `change` = the reader would not approve without it; `note` = worth a look, not a blocker */
  weight: z.enum(['change', 'note']).catch('change'),
  file: z.string().default(''),
  line: z.number().int().nonnegative().optional().catch(undefined),
  title: z.string().min(1),
  detail: z.string().default(''),
})

export const ReviewReportSchema = z.object({
  summary: z.string().default(''),
  findings: z.array(FindingSchema).default([]),
})

export type ReviewFinding = z.infer<typeof FindingSchema>
export type ReviewReport = z.infer<typeof ReviewReportSchema>
/**
 * `concerns` = at least one finding the reader would not approve with; `notes` = only remarks;
 * `error` = the reader itself failed: nothing is known, and nothing is held back because of it.
 */
export type ReviewVerdict = 'ok' | 'notes' | 'concerns' | 'error'

const FENCE = /```json\s*\n([\s\S]*?)```/g

/** Who read: the second reader, or the deep reader of a change to the paths in `review.deep`. */
export type Reader = 'second' | 'deep'

/** how the timeline, the pull request and the agent's message name a reader */
export const readerName = (reader: Reader) => (reader === 'deep' ? 'deep reader' : 'second reader')

/** The report is the last fenced JSON block of the reader's final message. */
export function parseReview(
  finalText: string | undefined,
  reader: Reader = 'second',
): ReviewReport {
  const blocks = [...(finalText ?? '').matchAll(FENCE)]
  const raw = blocks.at(-1)?.[1]
  if (!raw) throw new Error(`no JSON block in the ${readerName(reader)}'s answer`)
  return ReviewReportSchema.parse(JSON.parse(raw))
}

// a finding about the checks themselves is never a mere remark, whatever the reader called it
const blocking = (f: ReviewFinding) => f.weight === 'change' || f.kind === 'verification'

export const reviewVerdict = (r: ReviewReport): ReviewVerdict =>
  r.findings.some(blocking) ? 'concerns' : r.findings.length ? 'notes' : 'ok'

const WEIGHT: Record<ReviewVerdict, number> = { ok: 0, notes: 1, error: 2, concerns: 3 }

/**
 * The verdict of the second reading and the deep one together: the weightier one. Concerns of
 * either reader are concerns of the change; a deep reading that failed leaves the change unread
 * where it mattered most, so it is not outweighed by a second reading without concerns.
 */
export const combinedVerdict = (...verdicts: ReviewVerdict[]): ReviewVerdict =>
  verdicts.reduce((a, b) => (WEIGHT[b] > WEIGHT[a] ? b : a), 'ok')

const where = (f: ReviewFinding) => (f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '')
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** For the timeline and the PR: the verdict line, then one entry per finding, concerns first. */
export function renderReview(r: ReviewReport, reader: Reader = 'second'): string {
  const who = readerName(reader)
  if (!r.findings.length) return `${who}: no concerns${r.summary ? `\n\n${r.summary}` : ''}`
  const concerns = r.findings.filter(blocking)
  const notes = r.findings.filter((f) => !blocking(f))
  const head = [
    ...(concerns.length ? [count(concerns.length, 'concern', 'concerns')] : ['no concerns']),
    ...(notes.length ? [count(notes.length, 'note', 'notes')] : []),
  ].join(', ')
  const line = (f: ReviewFinding) => {
    const at = where(f)
    const tag = blocking(f) ? f.kind : 'note'
    return `- [${tag}] ${at ? `\`${at}\` ` : ''}${f.title}${f.detail ? `: ${f.detail}` : ''}`
  }
  return [
    `${who}: ${head}`,
    ...(r.summary ? ['', r.summary] : []),
    '',
    ...concerns.map(line),
    ...notes.map(line),
  ].join('\n')
}

/** the diff goes into the prompt; past this size the reader is told to read the files instead */
export const MAX_DIFF_CHARS = 80_000

export function diffForPrompt(diff: string): string {
  if (diff.length <= MAX_DIFF_CHARS) return diff
  return `${diff.slice(0, MAX_DIFF_CHARS)}\n… (diff cut here: ${diff.length - MAX_DIFF_CHARS} more characters; read the files in /workspace for the rest)`
}

/**
 * The deep reader's diff: that of the guarded paths first and whole, then that of the other paths
 * of the change, cut where the prompt is full. `tooLarge` = the guarded paths' diff alone is
 * longer than a prompt takes: the reader would answer on a diff it never saw, so it does not read.
 */
export function deepDiffForPrompt(
  guarded: string,
  rest: string,
): { text: string } | { tooLarge: number } {
  if (guarded.length > MAX_DIFF_CHARS) return { tooLarge: guarded.length }
  const room = MAX_DIFF_CHARS - guarded.length
  if (rest.length <= room) return { text: `${guarded}${rest}` }
  return {
    text: `${guarded}${rest.slice(0, room)}\n… (diff of the paths outside review.deep cut here: ${rest.length - room} more characters; read the files in /workspace for the rest)`,
  }
}

/** A lockfile the factory's lockfile step wrote and committed onto the task branch. */
export interface LockfileWrite {
  files: string[]
  commands: string[]
  /** the commit, as the timeline names it (abbreviated) */
  commit: string
}

const LOCKFILE_WRITTEN = 'lockfile written by the factory through the registry proxy: '

/** the timeline's line for a lockfile step that committed something */
export function lockfileWrittenText(w: LockfileWrite): string {
  const ran = w.commands.map((c) => `\`${c}\``).join(', ')
  return `${LOCKFILE_WRITTEN}${w.files.join(', ')} (${ran}) → ${w.commit}`
}

/** {@link lockfileWrittenText} read back; undefined = some other line */
export function lockfileWritten(text: string): LockfileWrite | undefined {
  if (!text.startsWith(LOCKFILE_WRITTEN)) return undefined
  const m = /^(.+) \(`(.*)`\) → ([0-9a-f]+)$/s.exec(text.slice(LOCKFILE_WRITTEN.length))
  if (!m) return undefined
  const [, files = '', ran = '', commit = ''] = m
  return { files: files.split(', '), commands: ran.split('`, `'), commit }
}

/**
 * What the factory itself did to the change after the agent's run, for the second reader's
 * prompt: the lockfiles it wrote (so their hashes and resolved entries are not taken for the
 * agent's typing) and the resolved-version check's result (one that passed or failed; the caller
 * leaves out a skipped one). The heading names only what is there. Empty when there is neither.
 */
export function factorySection(input: { written: LockfileWrite[]; resolved?: string[] }): string {
  const { written, resolved } = input
  if (!written.length && !resolved?.length) return ''
  const did = [written.length ? 'wrote' : '', resolved?.length ? 'checked' : '']
    .filter(Boolean)
    .join(' and ')
  const out = [`## What the factory ${did} after the agent`, '']
  if (written.length) {
    out.push(
      "These files in the diff were written by the factory after the agent finished, not by the agent: the repository's package manager ran on the change through the registry proxy and its output was committed as it came. Their integrity hashes, resolved versions and URLs need no check by hand. Whether the manifest change that caused them is right is still yours to judge.",
      '',
    )
    for (const w of written) {
      const ran = w.commands.map((c) => `\`${c}\``).join(', ')
      out.push(`- ${w.files.map((f) => `\`${f}\``).join(', ')}: ${ran}, commit ${w.commit}`)
    }
  }
  if (resolved?.length) {
    if (written.length) out.push('')
    out.push(
      'The resolved-version check ran on the lockfile at this head. Its result, not to be worked out again:',
      '',
      ...resolved.map((l) => `- ${l}`),
    )
  }
  return `${out.join('\n')}\n`
}

/**
 * How the second reader runs: `enabled`; `model` reads in place of the task's model; `fix: auto`
 * sends its concerns back to the agent before the pull request opens, at most `max_rounds` times
 * per task; `off` keeps it advisory.
 */
export interface ReviewSettings {
  enabled: boolean
  model?: string
  fix: 'off' | 'auto'
  max_rounds: number
  /**
   * Globs of paths that guard something (`util/glob.ts`): a change touching one is read once
   * more, by the deep reader, with an adversarial brief. None or empty = no deep reading.
   */
  deep?: string[]
  /** the deep reader's model; none = the second reader's (`model`, else the task's) */
  deep_model?: string
}

export const ReviewSettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    model: z.string().min(1).optional(),
    fix: z.enum(['off', 'auto']).optional(),
    max_rounds: z.number().int().min(0).optional(),
    deep: z
      .array(
        z.string().superRefine((glob, ctx) => {
          const problem = globProblem(glob)
          if (problem)
            ctx.addIssue({
              code: 'custom',
              message: `deep entry '${glob}' ${problem}`,
            })
        }),
      )
      .optional(),
    deep_model: z.string().min(1).optional(),
  })
  .strict()

export type ReviewOverride = z.infer<typeof ReviewSettingsSchema>

/**
 * The harness the second reader runs on: with a model of its own (`review.model`), the harness
 * of that model, whatever the task's harness: OpenCode for a model of the local model server
 * (`factory.local_models`), else Claude Code. Without one, the task's harness.
 */
export function readerHarness(
  model: string | undefined,
  task: Harness,
  local: LocalModels | undefined,
): Harness {
  if (model === undefined) return task
  return isLocalModel(model, local) ? 'opencode' : 'claude-code'
}

export const REVIEW_DEFAULTS: ReviewSettings = { enabled: false, fix: 'off', max_rounds: 1 }

/** the model the deep reader reads with; undefined = the task's */
export const deepModel = (s: ReviewSettings) => s.deep_model ?? s.model

/** the line under a deep reading that says which guarded paths it read for (ten named at most) */
export function deepPathsText(paths: string[]): string {
  const named = paths.slice(0, 10).map((p) => `\`${p}\``)
  const more = paths.length > named.length ? `, and ${paths.length - named.length} more` : ''
  return `(read for the guarded paths of review.deep: ${named.join(', ')}${more})`
}

/** The changed paths the deep reader is for: those `review.deep` lists, sorted. */
export const deepPaths = (changed: string[], s: Pick<ReviewSettings, 'deep'>) =>
  matchGlobs([...new Set(changed)].sort(), s.deep ?? [])

/** tiller.yaml `factory.review` over the defaults */
export function reviewSettings(raw: unknown): ReviewSettings {
  const o = ReviewSettingsSchema.parse(raw ?? {})
  return { ...REVIEW_DEFAULTS, ...defined(o) }
}

const defined = (o: ReviewOverride) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as ReviewOverride

/**
 * The settings for one task: the repository's own `.factory/factory.yaml` (at the task's base
 * commit) wins, field by field, over the factory's.
 */
export function resolveReview(factory: ReviewSettings, repoFile?: string): ReviewSettings {
  if (repoFile === undefined) return factory
  let own: ReviewOverride
  try {
    own = ReviewSettingsSchema.parse((parse(repoFile) as { review?: unknown } | null)?.review ?? {})
  } catch (e) {
    throw new UserError(
      `.factory/factory.yaml review: ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 300)}`,
    )
  }
  return { ...factory, ...defined(own) }
}

/**
 * The concerns of a reading, as the agent's next message: the second reader's, then the deep
 * reader's (either may be absent). Notes stay with the human.
 */
export function concernsMessage(
  r: ReviewReport | null,
  round: number,
  rounds: number,
  deep?: ReviewReport | null,
): string {
  const at = (f: ReviewFinding) => (where(f) ? `\`${where(f)}\` ` : '')
  const list = (report: ReviewReport | null | undefined) =>
    (report?.findings ?? [])
      .filter(blocking)
      .map((f) => `- [${f.kind}] ${at(f)}${f.title}${f.detail ? `: ${f.detail}` : ''}`)
  const second = list(r)
  const deeper = list(deep)
  const who =
    second.length && deeper.length
      ? 'A second reader and a deep reader (separate, read-only sessions that saw only the task and your diff; the deep reader looked for inputs that get past the guards this change touches) have'
      : deeper.length
        ? 'A deep reader (a separate, read-only session that saw only the task and your diff, and looked for inputs that get past the guards this change touches) has'
        : 'A second reader (a separate, read-only session that saw only the task and your diff) has'
  return [
    `${who} concerns about this change. This is review round ${round} of ${rounds}; a human reviews the pull request after it.`,
    '',
    ...second,
    ...(second.length && deeper.length ? ['', 'The deep reader:', ''] : []),
    ...deeper,
    '',
    'Fix what is right. Where a concern is wrong, leave the code and say why in your summary.',
  ].join('\n')
}

/**
 * Does a reading go back to the agent before the pull request? Only with `fix: auto`, only
 * concerns, only for an agent run's change while there is no pull request yet, and only while
 * rounds are left. A reader that failed (`error`) never holds anything back.
 */
export function sendsBack(
  settings: ReviewSettings,
  verdict: ReviewVerdict | undefined,
  at: { agentRun: boolean; prOpen: boolean; rounds: number },
): boolean {
  return (
    settings.enabled &&
    settings.fix === 'auto' &&
    verdict === 'concerns' &&
    at.agentRun &&
    !at.prOpen &&
    at.rounds < settings.max_rounds
  )
}

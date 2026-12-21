import { parse } from 'yaml'
import { z } from 'zod'
import type { Harness } from '../config/config.js'
import { isLocalModel, type LocalModels } from '../sandbox/local-models.js'
import { UserError } from '../util/errors.js'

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
  /**
   * A round reading only (see {@link roundReport}): the commit the round's change was read from
   * (the head of the reading whose findings were sent) and the sent findings it resolved. The
   * findings above are what stays open after it.
   */
  round: z
    .object({ from: z.string(), resolved: z.array(FindingSchema).default([]) })
    .optional()
    .catch(undefined),
})

export type ReviewFinding = z.infer<typeof FindingSchema>
export type ReviewReport = z.infer<typeof ReviewReportSchema>
/**
 * `concerns` = at least one finding the reader would not approve with; `notes` = only remarks;
 * `error` = the reader itself failed: nothing is known, and nothing is held back because of it.
 */
export type ReviewVerdict = 'ok' | 'notes' | 'concerns' | 'error'
/**
 * `full`: the whole change against the task's base commit; `round`: only the change of one round,
 * against the findings that round was sent to answer (see {@link Delivery} for when).
 */
export type ReviewScope = 'full' | 'round'

const FENCE = /```json\s*\n([\s\S]*?)```/g

/** The report is the last fenced JSON block of the reader's final message. */
export function parseReview(finalText: string | undefined): ReviewReport {
  const blocks = [...(finalText ?? '').matchAll(FENCE)]
  const raw = blocks.at(-1)?.[1]
  if (!raw) throw new Error("no JSON block in the second reader's answer")
  return ReviewReportSchema.parse(JSON.parse(raw))
}

// a finding about the checks themselves is never a mere remark, whatever the reader called it
export const blocking = (f: ReviewFinding) => f.weight === 'change' || f.kind === 'verification'

/**
 * The findings in the order the timeline, the PR, the dashboard and `tiller task review
 * --findings` show them: concerns first, then notes. A finding's number (1-based) is its place here.
 */
export const orderedFindings = (r: ReviewReport): ReviewFinding[] => [
  ...r.findings.filter(blocking),
  ...r.findings.filter((f) => !blocking(f)),
]

export const reviewVerdict = (r: ReviewReport): ReviewVerdict =>
  r.findings.some(blocking) ? 'concerns' : r.findings.length ? 'notes' : 'ok'

const where = (f: ReviewFinding) => (f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '')
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * For the timeline and the PR: the verdict line, then one entry per finding, concerns first. A
 * round reading says so first, with the sent findings it resolved; its findings are those open.
 */
export function renderReview(r: ReviewReport): string {
  if (r.round) {
    const { resolved } = r.round
    const head = `second reader, this round's change since ${r.round.from.slice(0, 7)}: ${resolved.length ? `resolved ${resolved.map((f) => `[${tagOf(f)}] ${f.title}`).join('; ')}` : 'none of the sent findings resolved'}`
    const { round: _, ...open } = r
    return `${head}\n${renderReview(open)}`
  }
  if (!r.findings.length) return `second reader: no concerns${r.summary ? `\n\n${r.summary}` : ''}`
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
    `second reader: ${head}`,
    ...(r.summary ? ['', r.summary] : []),
    '',
    ...[...concerns, ...notes].map(line),
  ].join('\n')
}

/** the diff goes into the prompt; past this size the reader is told to read the files instead */
export const MAX_DIFF_CHARS = 80_000

export function diffForPrompt(diff: string): string {
  if (diff.length <= MAX_DIFF_CHARS) return diff
  return `${diff.slice(0, MAX_DIFF_CHARS)}\n… (diff cut here: ${diff.length - MAX_DIFF_CHARS} more characters; read the files in /workspace for the rest)`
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
 * sends its findings back to the agent before the pull request opens, at most `max_rounds` times
 * per task; `off` keeps it advisory. `level` says which findings `fix: auto` sends: `concerns`,
 * or `notes` (the notes as well, and a reading with only notes goes back too).
 */
export interface ReviewSettings {
  enabled: boolean
  model?: string
  fix: 'off' | 'auto'
  level: ReviewLevel
  max_rounds: number
}

export const REVIEW_LEVELS = ['concerns', 'notes'] as const
export type ReviewLevel = (typeof REVIEW_LEVELS)[number]

export const ReviewSettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    model: z.string().min(1).optional(),
    fix: z.enum(['off', 'auto']).optional(),
    level: z.enum(REVIEW_LEVELS).optional(),
    max_rounds: z.number().int().min(0).optional(),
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

export const REVIEW_DEFAULTS: ReviewSettings = {
  enabled: false,
  fix: 'off',
  level: 'concerns',
  max_rounds: 1,
}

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

const at = (f: ReviewFinding) => (where(f) ? `\`${where(f)}\` ` : '')
const tagOf = (f: ReviewFinding) => (blocking(f) ? f.kind : 'note')

/** The findings the automatic round sends at a level: the concerns, or the notes as well. */
export const findingsAt = (r: ReviewReport, level: ReviewLevel): ReviewFinding[] =>
  orderedFindings(r).filter((f) => level === 'notes' || blocking(f))

/**
 * Findings of a reading, as the agent's next message. `round`: sent by the automatic round
 * (`fix: auto`), round `n` of `of`; else a person chose them (`person`, when the sign-in proxy
 * named them).
 */
export function findingsMessage(
  findings: ReviewFinding[],
  from: { round: { n: number; of: number } } | { person?: string },
): string {
  const notesOnly = findings.every((f) => !blocking(f))
  const what = notesOnly ? 'notes on' : 'concerns about'
  const head =
    'round' in from
      ? `A second reader (a separate, read-only session that saw only the task and your diff) has ${what} this change. This is review round ${from.round.n} of ${from.round.of}; a human reviews the pull request after it.`
      : `${from.person ?? 'A human'} sends you these findings of a second reader (a separate, read-only session that saw only the task and your diff) about this change.`
  return [
    head,
    '',
    ...findings.map((f) => `- [${tagOf(f)}] ${at(f)}${f.title}${f.detail ? `: ${f.detail}` : ''}`),
    '',
    notesOnly
      ? 'Change what is worth it. Where a note is wrong or not worth a change, leave the code and say why in your summary.'
      : 'Fix what is right. Where a finding is wrong, leave the code and say why in your summary.',
  ].join('\n')
}

/** The findings of a reading, numbered as {@link pickFindings} takes them: `1. [quality] …`. */
export const numberedFindings = (r: ReviewReport): string[] =>
  orderedFindings(r).map(
    (f, i) => `${i + 1}. [${tagOf(f)}] ${at(f)}${f.title}${f.detail ? `: ${f.detail}` : ''}`,
  )

/** The timeline's words for findings sent: how many of each, and their titles. */
export function sentFindings(findings: ReviewFinding[]): string {
  const concerns = findings.filter(blocking).length
  const notes = findings.length - concerns
  const counts = [
    ...(concerns ? [count(concerns, 'concern', 'concerns')] : []),
    ...(notes ? [count(notes, 'note', 'notes')] : []),
  ].join(' and ')
  return `${counts} (${findings.map((f) => `[${tagOf(f)}] ${f.title}`).join('; ')})`
}

/**
 * Which findings of a reading a person picked, by number in {@link orderedFindings} (1-based),
 * or by `all`, `concerns`, `notes`. Refused: a number that is not there, or a choice with nothing.
 */
export function pickFindings(
  r: ReviewReport,
  which: 'all' | ReviewLevel | number[],
): ReviewFinding[] {
  const all = orderedFindings(r)
  let picked: ReviewFinding[]
  if (which === 'all') picked = all
  else if (which === 'concerns') picked = all.filter(blocking)
  else if (which === 'notes') picked = all.filter((f) => !blocking(f))
  else {
    const bad = which.filter((n) => !Number.isInteger(n) || n < 1 || n > all.length)
    if (bad.length)
      throw new UserError(
        `no finding ${bad.join(', ')}: the reading has ${count(all.length, 'finding', 'findings')}`,
      )
    picked = all.filter((_, i) => which.includes(i + 1))
  }
  if (!picked.length)
    throw new UserError(
      typeof which === 'string'
        ? `the reading has no ${which === 'all' ? 'findings' : which}`
        : 'no findings chosen',
    )
  return picked
}

/**
 * Does a reading go back to the agent before the pull request? Only with `fix: auto`, only
 * concerns (or notes too, at `level: notes`), only for an agent run's change while there is no
 * pull request yet, and only while rounds are left. A reader that failed (`error`) never holds
 * anything back.
 */
export function sendsBack(
  settings: ReviewSettings,
  verdict: ReviewVerdict | undefined,
  at: { agentRun: boolean; prOpen: boolean; rounds: number },
): boolean {
  return (
    settings.enabled &&
    settings.fix === 'auto' &&
    (verdict === 'concerns' || (verdict === 'notes' && settings.level === 'notes')) &&
    at.agentRun &&
    !at.prOpen &&
    at.rounds < settings.max_rounds
  )
}

/**
 * What a round reading answers: for each sent finding (by its number in the prompt's list,
 * 1-based) whether this round's change resolved it, and what the round's change itself brought
 * that the reader would raise (`findings`, as in a full reading).
 */
const RoundAnswerSchema = z.object({
  summary: z.string().default(''),
  answers: z
    .array(
      z.object({
        finding: z.number().int().positive(),
        resolved: z.boolean(),
        detail: z.string().default(''),
      }),
    )
    .default([]),
  findings: z.array(FindingSchema).default([]),
})

export type RoundAnswer = z.infer<typeof RoundAnswerSchema>

/** The round reader's answer: the last fenced JSON block of its final message. */
export function parseRoundAnswer(finalText: string | undefined): RoundAnswer {
  const raw = [...(finalText ?? '').matchAll(FENCE)].at(-1)?.[1]
  if (!raw) throw new Error("no JSON block in the second reader's answer")
  return RoundAnswerSchema.parse(JSON.parse(raw))
}

/**
 * The reading a round leaves on the task. Of the previous reading's findings, a sent one is
 * dropped only when the round reader said it is resolved; one it said is not, or did not answer
 * about, stays open (with the reader's word on it); one that was not sent stays as it was (the
 * round did not set out to answer it and it was not read again). After them, what the round's
 * change brought.
 */
export function roundReport(
  previous: ReviewReport,
  /** the numbers (in {@link orderedFindings} of `previous`) of the findings sent */
  sent: number[],
  answer: RoundAnswer,
  from: string,
): ReviewReport {
  const all = orderedFindings(previous)
  const resolved: ReviewFinding[] = []
  const open: ReviewFinding[] = []
  for (const [i, f] of all.entries()) {
    const asked = sent.indexOf(i + 1)
    const said = asked < 0 ? undefined : answer.answers.find((a) => a.finding === asked + 1)
    if (said?.resolved) resolved.push(f)
    else if (said?.detail) {
      const why = `still open after the round: ${said.detail}`
      open.push({ ...f, detail: f.detail ? `${f.detail} (${why})` : why })
    } else open.push(f)
  }
  return {
    summary: answer.summary,
    findings: [...open, ...answer.findings],
    round: { from, resolved },
  }
}

/** The findings a round was sent to answer, numbered for the round reader's prompt. */
export const roundFindings = (previous: ReviewReport, sent: number[]): string =>
  sent
    .flatMap((n, i) => {
      const f = orderedFindings(previous)[n - 1]
      return f
        ? [`${i + 1}. [${tagOf(f)}] ${at(f)}${f.title}${f.detail ? `: ${f.detail}` : ''}`]
        : []
    })
    .join('\n')

/** The numbers (in {@link orderedFindings}) of `picked` findings of a reading. */
export const findingNumbers = (r: ReviewReport, picked: ReviewFinding[]): number[] => {
  const all = orderedFindings(r)
  return picked.map((f) => all.indexOf(f) + 1).filter((n) => n > 0)
}

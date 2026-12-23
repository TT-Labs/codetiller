import { parse } from 'yaml'
import { z } from 'zod'
import type { Harness } from '../config/config.js'
import { isLocalModel, type LocalModels } from '../sandbox/local-models.js'
import { UserError } from '../util/errors.js'
import { globProblem, matchGlobs } from '../util/glob.js'
import type { Said } from './model.js'
import { factoryOnlyError } from './preflight.js'
import type { ProofResult } from './proof.js'
import { reportObject } from './report-json.js'

/**
 * The second reader. After a change passed verification, a read-only agent reads it
 * against the task and reports what tests cannot say: code that works on the checks instead of
 * the behaviour, and what a maintainer would not merge although the tests pass. Its findings are
 * shown to the human. They are acted on only where `review.fix: auto` says so, and then only by
 * the agent, a bounded number of times, before a human sees the pull request: it is an agent
 * reading agent-written text, never a gate.
 */
/**
 * What a reader writes for a finding without a failing case, other than JSON `null`: nothing, the
 * word `null` as a string, `none`, `n/a`, `not applicable`, `no failing case`, `no scenario`, a
 * dash, also quoted, with a full stop, or followed by a reason (`n/a (docs)`, `none: naming`).
 * `None of the files … → …` is a scenario: the word must stand alone.
 */
const NO_SCENARIO =
  /^[\s"'`]*(?:(?:null|nil|none|n\/?a|not applicable|no(?:t an?| an?)?\s+(?:failing\s+case|scenario|concrete\s+(?:input|case))|-+|—|–)[\s"'`.]*(?:[(:;,—–-].*)?)?$/is

const FindingSchema = z.object({
  /**
   * The finding's id on its task (`work_findings.id`): given by the factory when the reading is
   * recorded, never by the reader ({@link withoutIds}). The same finding keeps it across readings,
   * and proofs, the findings sent and the review loop name it by it. Absent = a reading that was
   * not recorded, read before ids were given.
   */
  id: z.number().int().positive().optional(),
  /** `verification` = works on the outcome of the checks; `quality` = a maintainer would ask for a change */
  kind: z.enum(['verification', 'quality']).catch('quality'),
  /** `change` = the reader would not approve without it; `note` = worth a look, not a blocker */
  weight: z.enum(['change', 'note']).catch('change'),
  file: z.string().default(''),
  line: z.number().int().nonnegative().optional().catch(undefined),
  title: z.string().min(1),
  detail: z.string().default(''),
  /**
   * A test the reader wrote to show the finding (`factory/proof.ts`): the repo-relative path of
   * its file, the test's name in it, and the failure message the reader expects on the branch.
   * All optional: a finding without them is a claim, as findings always were. A value that is not
   * a string is read as absent, so one bad field does not cost the reading.
   */
  test: z.string().min(1).optional().catch(undefined),
  test_name: z.string().min(1).optional().catch(undefined),
  assertion: z.string().trim().min(1).optional().catch(undefined),
  /**
   * The failing case: an input and the wrong result it gives (`input → wrong result`); null = the
   * reader said there is none. Absent = a reading that was not asked for one (`classify: weight`,
   * the deep reader, a reading from before).
   */
  scenario: z
    .string()
    .nullable()
    .optional()
    .catch(undefined)
    .transform((v) =>
      v === undefined ? undefined : v === null || NO_SCENARIO.test(v) ? null : v.trim(),
    ),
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
 * against the findings that round was sent to answer (see `Readers` for when).
 */
export type ReviewScope = 'full' | 'round'

/**
 * Which findings start a review round: `evidence` = those with a failing case or a proof;
 * `all` = every finding the level sends.
 */
export const LOOP_COUNTS = ['evidence', 'all'] as const
export type LoopCounts = (typeof LOOP_COUNTS)[number]

const FENCE = /```json\s*\n([\s\S]*?)```/g

/** Who read: the second reader, or the deep reader of a change to the paths in `review.deep`. */
export type Reader = 'second' | 'deep'

/** how the timeline, the pull request and the agent's message name a reader */
export const readerName = (reader: Reader) => (reader === 'deep' ? 'deep reader' : 'second reader')

/**
 * How the second reader tells a concern from a note (`review.classify`). `scenario`: every
 * finding carries its failing case (input → wrong result) or says it has none, and one with a
 * failing case is a concern, whatever weight the reader gave it. `weight`: the reader's `weight`
 * alone, as before failing cases were asked for.
 */
export const CLASSIFY_MODES = ['scenario', 'weight'] as const
export type Classify = (typeof CLASSIFY_MODES)[number]

/**
 * The findings classified as `classify` says: with `scenario`, a finding that names a failing case
 * weighs `change`. With `weight`, the report as the reader gave it.
 */
export function classified(r: ReviewReport, classify: Classify): ReviewReport {
  if (classify === 'weight') return r
  const up = (f: ReviewFinding): ReviewFinding =>
    f.scenario && f.weight !== 'change' ? { ...f, weight: 'change' } : f
  return {
    ...r,
    findings: r.findings.map(up),
    ...(r.round ? { round: { ...r.round, resolved: r.round.resolved.map(up) } } : {}),
  }
}

/**
 * The report is the last fenced JSON block of the reader's final message. `classify`: the second
 * reader's `review.classify` (default `scenario`). The deep reader is always asked for a failing
 * case: one that names it is a concern; its other weights stand as given.
 */
export function parseReview(
  finalText: string | undefined,
  reader: Reader = 'second',
  classify: Classify = 'scenario',
): ReviewReport {
  const blocks = [...(finalText ?? '').matchAll(FENCE)]
  const raw = blocks.at(-1)?.[1]
  if (!raw) throw new Error(`no JSON block in the ${readerName(reader)}'s answer`)
  const report = withoutIds(
    ReviewReportSchema.parse(reportObject(raw, ['findings'], `the ${readerName(reader)}'s report`)),
  )
  // the deep reader's prompt always asks for a failing case: one it names is a concern (#209)
  return classified(report, reader === 'second' ? classify : 'scenario')
}

const noId = ({ id: _, ...f }: ReviewFinding): ReviewFinding => f

/** A report as a reader wrote it: an `id` it put on a finding is not the factory's, and dropped. */
export const withoutIds = (r: ReviewReport): ReviewReport => ({
  ...r,
  findings: r.findings.map(noId),
  ...(r.round ? { round: { ...r.round, resolved: r.round.resolved.map(noId) } } : {}),
})

/**
 * A reading that is not recorded on the task (`tiller task review` of a change, a reading read
 * again to compare): its findings are numbered by their place (1-based, as the reader wrote them),
 * which keys its proofs within that reading alone. A recorded one gets the task's ids instead
 * (`factory/finding-ids.ts`).
 */
export const placeIds = (r: ReviewReport): ReviewReport => ({
  ...r,
  findings: r.findings.map((f, i) => ({ ...f, id: i + 1 })),
})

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

const WEIGHT: Record<ReviewVerdict, number> = { ok: 0, notes: 1, error: 2, concerns: 3 }

/**
 * The verdict of the second reading and the deep one together: the weightier one. Concerns of
 * either reader are concerns of the change; a deep reading that failed leaves the change unread
 * where it mattered most, so it is not outweighed by a second reading without concerns.
 */
export const combinedVerdict = (...verdicts: ReviewVerdict[]): ReviewVerdict =>
  verdicts.reduce((a, b) => (WEIGHT[b] > WEIGHT[a] ? b : a), 'ok')

/** a finding's words after its tag and place: title, detail and the failing case it names */
const wordsOf = (f: ReviewFinding) =>
  `${f.title}${f.detail ? `: ${f.detail}` : ''}${f.scenario ? ` (failing case: ${f.scenario})` : ''}`

const where = (f: ReviewFinding) => (f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '')
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * For the timeline and the PR: the verdict line, then one entry per finding, concerns first. A
 * round reading says so first, with the sent findings it resolved; its findings are those open.
 */
export function renderReview(
  r: ReviewReport,
  reader: Reader = 'second',
  /**
   * what the reader's tests showed, when it proved (`review.deep_prove`, `review.prove`): every
   * finding is then marked proven or claimed. undefined = a reading without proving.
   */
  proofs?: ProofMark[],
): string {
  const who = readerName(reader)
  if (r.round) {
    const { resolved } = r.round
    const head = `${who}, this round's change since ${r.round.from.slice(0, 7)}: ${resolved.length ? `resolved ${resolved.map((f) => `[${tagOf(f)}] ${f.title}`).join('; ')}` : 'none of the sent findings resolved'}`
    const { round: _, ...open } = r
    return `${head}\n${renderReview(open, reader)}`
  }
  if (!r.findings.length) return `${who}: no concerns${r.summary ? `\n\n${r.summary}` : ''}`
  const concerns = r.findings.filter(blocking)
  const notes = r.findings.filter((f) => !blocking(f))
  const proofOf = (f: ReviewFinding) =>
    f.id === undefined ? undefined : proofs?.find((p) => p.finding_id === f.id)
  const proven = proofs ? r.findings.filter((f) => proofOf(f)?.state === 'proven').length : 0
  const head = [
    ...(concerns.length ? [count(concerns.length, 'concern', 'concerns')] : ['no concerns']),
    ...(notes.length ? [count(notes.length, 'note', 'notes')] : []),
    ...(proofs ? [`${proven} of ${r.findings.length} proven by a test`] : []),
  ].join(', ')
  const line = (f: ReviewFinding) => {
    const at = where(f)
    const tag = blocking(f) ? f.kind : 'note'
    const p = proofOf(f)
    const state = proofs ? `, ${p?.state ?? 'claimed'}` : ''
    const text = `- [${tag}${state}] ${at ? `\`${at}\` ` : ''}${wordsOf(f)}`
    return p ? `${text}\n  ${proofLine(p)}` : text
  }
  return [
    `${who}: ${head}`,
    ...(r.summary ? ['', r.summary] : []),
    '',
    ...[...concerns, ...notes].map(line),
  ].join('\n')
}

/** What {@link renderReview} shows of one finding's proof. */
export type ProofMark = Pick<
  ProofResult,
  'finding_id' | 'state' | 'reason' | 'test' | 'test_name' | 'detail'
>

const oneLine = (s: string, max = 200) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

/** the line under a finding that names a test: what the test did on the branch */
function proofLine(p: ProofMark): string {
  const test = `test \`${p.test}\`${p.test_name ? ` › \`${p.test_name}\`` : ''}`
  if (p.state === 'proven') return `${test} fails on the branch: ${oneLine(p.detail)}`
  return `${test} proves nothing (${p.reason ?? 'not_run'}): ${oneLine(p.detail)}`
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
  /** `review.deep_max_diff_chars` */
  max = MAX_DIFF_CHARS,
): { text: string } | { tooLarge: number } {
  if (guarded.length > max) return { tooLarge: guarded.length }
  const room = max - guarded.length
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
  /** those made from the base's lockfile, the manifests and the registry (`lockfile.ts`) */
  derived?: string[]
  /** the commit whose lockfile that was */
  base?: string
  /** every file of the steps that ran */
  outputs?: string[]
}

/** A lockfile of the diff, for the second reader's prompt. */
export interface LockfileNote {
  file: string
  /** the factory's write it is as; absent = the factory did not write it last */
  by?: Pick<LockfileWrite, 'commands' | 'commit'>
  /** why its entries are to be checked; null = the factory vouches for them */
  check: string | null
}

/** the timeline's word on a lockfile step that committed something */
export const lockfileWrittenEvent = (w: LockfileWrite): Said<'lockfile_written'> => ({
  text: w.commands.length
    ? `lockfile written by the factory through the registry proxy: ${w.files.join(', ')} (${w.commands.map((c) => `\`${c}\``).join(', ')}) → ${w.commit}`
    : `lockfile put back as the base has it, what changed it is no longer in the change: ${w.files.join(', ')} → ${w.commit}`,
  cause: 'lockfile_written',
  detail: {
    files: w.files,
    commands: w.commands,
    commit: w.commit,
    ...(w.derived ? { derived: w.derived } : {}),
    ...(w.base ? { base: w.base } : {}),
    ...(w.outputs ? { outputs: w.outputs } : {}),
  },
})

/**
 * What the factory itself did to the change after the agent's run, for the second reader's
 * prompt: which lockfiles it vouches for (so their hashes and resolved entries are not taken for
 * the agent's typing), which are to be checked and why, and the resolved-version check's result
 * (one that passed or failed; the caller leaves out a skipped one). The heading names only what is
 * there. Empty when there is nothing.
 */
export function factorySection(input: { lockfiles: LockfileNote[]; resolved?: string[] }): string {
  const { lockfiles, resolved } = input
  if (!lockfiles.length && !resolved?.length) return ''
  const did = [lockfiles.some((l) => l.by) ? 'wrote' : '', resolved?.length ? 'checked' : '']
    .filter(Boolean)
    .join(' and ')
  const out = [did ? `## What the factory ${did} after the agent` : '## Lockfiles to check', '']
  const line = (l: LockfileNote) => {
    const ran = l.by?.commands.map((c) => `\`${c}\``).join(', ')
    const by = l.by ? ` ${ran || "put back as the base's"}, commit ${l.by.commit}` : ''
    return `- \`${l.file}\`:${by}${l.check ? `${by && ';'} ${l.check}` : ''}`
  }
  const vouched = lockfiles.filter((l) => l.check === null)
  const others = lockfiles.filter((l) => l.check !== null)
  if (vouched.length)
    out.push(
      "These files in the diff were written by the factory after the agent finished, not by the agent: the repository's package manager ran through the registry proxy on the lockfile of the base commit (none where it had none) and the manifests of the change, and its output was committed as it came. No entry the agent wrote into a lockfile is in them, and no code of the repository had a say: their integrity hashes, resolved versions and URLs need no check by hand. Whether the manifest change that caused them is right is still yours to judge, and so is a change to the package manager's settings.",
      '',
      ...vouched.map(line),
    )
  if (others.length)
    out.push(
      ...(vouched.length ? [''] : []),
      'The factory does not vouch for these files in the diff. Check what changed in them (versions, URLs, integrity hashes) as you do the rest:',
      '',
      ...others.map(line),
    )
  if (resolved?.length) {
    if (lockfiles.length) out.push('')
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
  /**
   * Which findings of a reading start a review round (`review-loop.ts`): `evidence`, only those
   * that name a failing case or that a reader proved with a test; `all`, every finding `level`
   * sends, as before.
   */
  counts: LoopCounts
  /**
   * The cap (USD) on what a task's readings and the runs that answered its review rounds cost
   * before the pull request opens: a round starts only when what was spent plus the round's
   * expected cost ({@link expectedRoundCost}) stays within it, and once it is spent, no deep
   * reading and no second try of a reading is made. Factory only. 0 = no round starts.
   */
  budget_usd: number
  /**
   * What a round is expected to cost (USD) while the task has no earlier round to measure it by:
   * its run and the readings of the head it delivers. Factory only. Default
   * {@link ROUND_COST_DEFAULT}.
   */
  round_cost_usd?: number
  /**
   * The cap (USD) on what a task's readings cost once its pull request is open: the costs of the
   * readings recorded since it opened (`work_reviews.cost_usd`) are summed before each head is
   * read, and once they reach the cap the head is not read, nor are its findings proven (the tests
   * of findings proven before still run again). A head left unread holds the merge decision. A
   * repository's file may only lower it. 0 = no reading after the pull request opens. Default
   * {@link AFTER_PR_BUDGET_DEFAULT}.
   */
  after_pr_budget_usd: number
  /**
   * What a reading counts toward `after_pr_budget_usd` (USD) when it ran but recorded no cost
   * (`work_reviews.cost_usd` NULL: a harness or model that reports none). A reading that never
   * ran (one recorded as failed before it started) counts 0 whatever this says. A repository's
   * file may only raise it. Default {@link AFTER_PR_UNKNOWN_COST_DEFAULT}.
   */
  after_pr_unknown_cost_usd?: number
  /**
   * `after_pr_budget_usd` is checked before each reading once the pull request is open, not only
   * before each head: the deep reading after the second reader's, and a second try of a report
   * that did not parse, are not made once the cap is reached. false = once per head (a head
   * below the cap gets all its readings). A repository's file may only switch it on. Default
   * {@link AFTER_PR_CAP_PER_READING_DEFAULT}.
   */
  after_pr_cap_per_reading?: boolean
  /**
   * A clean update from the base branch (merged without conflicts, no agent run) is not read
   * once the pull request is open; it holds the merge decision as any unread head does. A
   * repository's file may only switch it on. Default false.
   */
  skip_base_update_readings: boolean
  /**
   * Once the pull request is open, a run that only answered findings sent to it is read as a
   * round: its own change, against those findings. false = every reading reads the whole change.
   */
  round_reading: boolean
  /**
   * Globs of paths that guard something (`util/glob.ts`): a change touching one is read once
   * more, by the deep reader, with an adversarial brief. None or empty = no deep reading.
   */
  deep?: string[]
  /** the deep reader's model; none = the second reader's (`model`, else the task's) */
  deep_model?: string
  /** how the second reader tells a concern from a note: see {@link Classify} */
  classify: Classify
  /**
   * the most characters of diff the deep reader's prompt takes (default {@link MAX_DIFF_CHARS}):
   * the guarded paths' diff must fit whole, else the deep reading is an error
   */
  deep_max_diff_chars?: number
  /**
   * The deep reader may back a finding with a test that must fail on the branch for the reason it
   * names (`factory/proof.ts`). Runs only where the deep reader reads (`deep` matches).
   * Factory only: a repository's `.factory/factory.yaml` cannot set it. Default
   * {@link PROVE_DEFAULTS}, as for the two below.
   */
  deep_prove?: boolean
  /** the same for the second reader; factory only */
  prove?: boolean
  /** the most seconds one proof run (a reading's tests in a fresh container) may take; factory only */
  prove_timeout_s?: number
  /**
   * A proven finding sent to the agent carries its test; on the head that answers it the test runs
   * again (`fix-round.ts`), and one that still fails stays open and holds back the merge decision.
   * Factory only. Default {@link PROVE_DEFAULTS}.
   */
  prove_after_fix?: boolean
  /**
   * With `prove_after_fix` on: every proven finding, sent to the agent or not, stays open at each
   * later head until its test passes on that head, and its test runs again on every head the
   * factory delivers. `false`: only a proven finding sent to the agent does; one that was not sent
   * belongs to the reading it is of. Factory only. Default {@link PROVE_DEFAULTS}.
   */
  prove_every_head?: boolean
  /**
   * With `prove_after_fix` on: a finding the review loop marked fixed (`work_review_findings`)
   * whose proven test does not pass when it runs again on a later head is set back to open, with
   * the head as its reason, and an open pull request gets a comment saying so: the loop section,
   * `tiller analyze` and the merge decision agree. `false`: the row keeps saying fixed while the
   * merge decision holds the merge. Factory only. Default {@link REOPEN_DEFAULT}.
   */
  reopen_on_failed_rerun?: boolean
  /**
   * A person may send the deep reader's findings to the agent by hand (dashboard, API,
   * `tiller task review --send --deep`), as the second reader's. Default {@link DEEP_SEND_DEFAULT}.
   */
  deep_send?: boolean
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
    counts: z.enum(LOOP_COUNTS).optional(),
    budget_usd: z.number().min(0).optional(),
    round_cost_usd: z.number().min(0).optional(),
    after_pr_budget_usd: z.number().min(0).optional(),
    after_pr_unknown_cost_usd: z.number().min(0).optional(),
    after_pr_cap_per_reading: z.boolean().optional(),
    skip_base_update_readings: z.boolean().optional(),
    round_reading: z.boolean().optional(),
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
    classify: z.enum(CLASSIFY_MODES).optional(),
    deep_max_diff_chars: z.number().int().min(1_000).max(1_000_000).optional(),
    deep_prove: z.boolean().optional(),
    prove: z.boolean().optional(),
    prove_timeout_s: z.number().int().min(30).max(3_600).optional(),
    prove_after_fix: z.boolean().optional(),
    prove_every_head: z.boolean().optional(),
    reopen_on_failed_rerun: z.boolean().optional(),
    deep_send: z.boolean().optional(),
  })
  .strict()

/**
 * The settings only the factory's tiller.yaml sets: whether a reader may run tests it wrote, and
 * for how long, and what review rounds may cost. A repository's own file is written by the same
 * changes the readers read, and the spend is the operator's.
 */
export const FACTORY_ONLY_REVIEW = [
  'budget_usd',
  'round_cost_usd',
  'deep_prove',
  'prove',
  'prove_timeout_s',
  'prove_after_fix',
  'prove_every_head',
  'reopen_on_failed_rerun',
] as const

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

/**
 * Proving: on for the deep reader, which reads few changes and those where a wrong finding costs
 * most; off for the second reader, which reads every change. Five minutes per proof run. A
 * proven finding's test runs again after the fix: it costs a run only where a reader proved.
 */
export const PROVE_DEFAULTS = {
  deep_prove: true,
  prove: false,
  prove_timeout_s: 300,
  prove_after_fix: true,
  prove_every_head: true,
} as const

/** a person may send the deep reader's findings by hand, as the second reader's */
export const DEEP_SEND_DEFAULT = true

/**
 * a round's expected cost (USD) before the task has one to measure: an agent run and a reading or
 * two of its answer, on the default config's budget
 */
export const ROUND_COST_DEFAULT = 1

/**
 * what a task's readings may cost (USD) once its pull request is open: about two full readings of
 * a mid-sized change on the default model, enough for a base update and a CI fix to be read
 */
export const AFTER_PR_BUDGET_DEFAULT = 2

/**
 * what a reading that ran without a recorded cost counts toward `after_pr_budget_usd`: nothing,
 * as before the setting (recommended: 1, about one full reading)
 */
export const AFTER_PR_UNKNOWN_COST_DEFAULT = 0

/** `after_pr_budget_usd` is checked once per head, as before the setting (recommended: true) */
export const AFTER_PR_CAP_PER_READING_DEFAULT = false

/** `review.after_pr_unknown_cost_usd`, or its default */
export const afterPrUnknownCost = (s: Pick<ReviewSettings, 'after_pr_unknown_cost_usd'>) =>
  s.after_pr_unknown_cost_usd ?? AFTER_PR_UNKNOWN_COST_DEFAULT

/** `review.after_pr_cap_per_reading`, or its default */
export const afterPrCapPerReading = (s: Pick<ReviewSettings, 'after_pr_cap_per_reading'>) =>
  s.after_pr_cap_per_reading ?? AFTER_PR_CAP_PER_READING_DEFAULT

/** `review.round_cost_usd`, or its default */
export const roundCost = (s: Pick<ReviewSettings, 'round_cost_usd'>) =>
  s.round_cost_usd ?? ROUND_COST_DEFAULT

/** a fixed finding whose proven test fails again on a later head is open again */
export const REOPEN_DEFAULT = true

export const REVIEW_DEFAULTS: ReviewSettings = {
  enabled: false,
  fix: 'off',
  level: 'concerns',
  max_rounds: 2,
  counts: 'evidence',
  budget_usd: 3,
  after_pr_budget_usd: AFTER_PR_BUDGET_DEFAULT,
  after_pr_unknown_cost_usd: AFTER_PR_UNKNOWN_COST_DEFAULT,
  after_pr_cap_per_reading: AFTER_PR_CAP_PER_READING_DEFAULT,
  skip_base_update_readings: false,
  round_reading: true,
  ...PROVE_DEFAULTS,
  reopen_on_failed_rerun: REOPEN_DEFAULT,
  deep_send: DEEP_SEND_DEFAULT,
  classify: 'scenario',
}

/** `review.deep_max_diff_chars`, or its default */
export const deepMaxDiff = (s: Pick<ReviewSettings, 'deep_max_diff_chars'>) =>
  s.deep_max_diff_chars ?? MAX_DIFF_CHARS

/**
 * May `reader` back its findings with tests it wrote (`review.deep_prove`, `review.prove`)? The
 * deep reader reads only where `review.deep` matches, so its setting only counts there.
 */
export const proves = (s: Pick<ReviewSettings, 'deep_prove' | 'prove'>, reader: Reader) =>
  reader === 'deep'
    ? (s.deep_prove ?? PROVE_DEFAULTS.deep_prove)
    : (s.prove ?? PROVE_DEFAULTS.prove)

/** `review.prove_timeout_s`, or its default */
export const proveTimeout = (s: Pick<ReviewSettings, 'prove_timeout_s'>) =>
  s.prove_timeout_s ?? PROVE_DEFAULTS.prove_timeout_s

/** `review.prove_after_fix`, or its default */
export const provesAfterFix = (s: Pick<ReviewSettings, 'prove_after_fix'>) =>
  s.prove_after_fix ?? PROVE_DEFAULTS.prove_after_fix

/**
 * `review.prove_every_head`, or its default: do proven findings that were not sent outlive their
 * reading (`fix-round.ts` `openProven`)? Only with `prove_after_fix` on.
 */
export const provesEveryHead = (s: Pick<ReviewSettings, 'prove_every_head'>) =>
  s.prove_every_head ?? PROVE_DEFAULTS.prove_every_head

/** `review.reopen_on_failed_rerun`, or its default */
export const reopensOnFailedRerun = (s: Pick<ReviewSettings, 'reopen_on_failed_rerun'>) =>
  s.reopen_on_failed_rerun ?? REOPEN_DEFAULT

/** `review.deep_send`, or its default */
export const sendsDeep = (s: Pick<ReviewSettings, 'deep_send'>) => s.deep_send ?? DEEP_SEND_DEFAULT

/** the model the deep reader reads with; undefined = the task's */
export const deepModel = (s: ReviewSettings) => s.deep_model ?? s.model

/**
 * The guarded paths for the deep reader's prompt: a JSON array of strings, one per line, in the
 * prompt's material next to the diff. A path is a name the change chose and may carry text that
 * reads as an instruction; as a JSON string it stays one value, and a backtick is escaped
 * (`\u0060`) so no name can close the fence around the list.
 */
export function guardedPathsJson(paths: string[]): string {
  if (!paths.length) return '[]'
  const quoted = paths.map((p) => `  ${JSON.stringify(p).replace(/`/g, '\\u0060')}`)
  return `[\n${quoted.join(',\n')}\n]`
}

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
  const parsed = ReviewSettingsSchema.safeParse(raw ?? {})
  if (!parsed.success)
    throw new UserError(
      `tiller.yaml factory.review: ${parsed.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ` : '') + i.message).join('; ')}`,
    )
  const o = parsed.data
  return { ...REVIEW_DEFAULTS, ...defined(o) }
}

const defined = (o: ReviewOverride) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as ReviewOverride

/**
 * The settings the operator decides for one repository: tiller.yaml `factory.review`, with the
 * repository's entry `factory.repos.<owner/name>.review` over it, field by field.
 */
export function operatorReview(factory: ReviewSettings, entry?: ReviewOverride): ReviewSettings {
  return entry ? { ...factory, ...defined(entry) } : factory
}

/**
 * The settings a repository's own file may only lower, never raise, against the operator's
 * ({@link operatorReview}): for each, whether the repository's value `own` raises the spend over
 * the operator's settings `op`; null = the key is not narrow-only. A value equal to the operator's raises nothing.
 */
export const NARROW_ONLY_REVIEW: {
  [K in keyof ReviewOverride]-?:
    | ((own: NonNullable<ReviewOverride[K]>, op: ReviewSettings) => boolean)
    | null
} = {
  enabled: (own, op) => own && !op.enabled,
  fix: (own, op) => own === 'auto' && op.fix !== 'auto',
  model: (own, op) => own !== op.model,
  deep_model: (own, op) => own !== deepModel(op),
  max_rounds: (own, op) => own > op.max_rounds,
  level: (own, op) => own === 'notes' && op.level !== 'notes',
  counts: (own, op) => own === 'all' && op.counts !== 'all',
  round_reading: (own, op) => !own && op.round_reading,
  after_pr_budget_usd: (own, op) => own > op.after_pr_budget_usd,
  // a reading without a recorded cost that counts less lets more readings through
  after_pr_unknown_cost_usd: (own, op) => own < afterPrUnknownCost(op),
  after_pr_cap_per_reading: (own, op) => !own && afterPrCapPerReading(op),
  skip_base_update_readings: (own, op) => !own && op.skip_base_update_readings,
  deep_max_diff_chars: (own, op) => own > deepMaxDiff(op),
  // under `weight` every concern the reader weighs as blocking counts and starts a round
  // (`review-loop.ts` `counts`), under `scenario` only one with a failing case or a proof
  classify: (own, op) => own === 'weight' && op.classify !== 'weight',
  // a deep finding sent by hand starts an agent run
  deep_send: (own, op) => own && !sendsDeep(op),
  // free for a repository to add to: what guards something is its knowledge; the operator's list
  // is a floor (resolveReview: the union of both). It adds spend (a deep reading
  // of each matching change, proving runs with `deep_prove`): the operator caps that with
  // `enabled`, `deep_prove` and `budget_usd`
  deep: null,
  // factory only: rejected before (FACTORY_ONLY_REVIEW)
  budget_usd: null,
  round_cost_usd: null,
  deep_prove: null,
  prove: null,
  prove_timeout_s: null,
  prove_after_fix: null,
  prove_every_head: null,
  reopen_on_failed_rerun: null,
}

const shown = (v: unknown) => (v === undefined ? 'unset' : String(v))

/** what the operator's settings say for a key, for the error: a model unset is the task's */
const operatorValue = (k: keyof ReviewOverride, op: ReviewSettings) =>
  k === 'deep_model'
    ? (deepModel(op) ?? "the task's model")
    : k === 'model'
      ? (op.model ?? "the task's model")
      : k === 'deep_max_diff_chars'
        ? deepMaxDiff(op)
        : k === 'deep_send'
          ? sendsDeep(op)
          : k === 'after_pr_unknown_cost_usd'
            ? afterPrUnknownCost(op)
            : k === 'after_pr_cap_per_reading'
              ? afterPrCapPerReading(op)
              : shown(op[k])

/**
 * The settings for one task: the repository's own `.factory/factory.yaml` (at the task's base
 * commit) over the operator's (`factory`: tiller.yaml's, with the repository's entry there; see
 * {@link operatorReview}), field by field. The spend is the operator's: the file may add paths to
 * `deep` (the result is the union, the operator's first: it can drop none of them), and move every other setting toward less spend only ({@link NARROW_ONLY_REVIEW});
 * one that raises it, or a factory-only setting, is an error that names it.
 */
export function resolveReview(factory: ReviewSettings, repoFile?: string): ReviewSettings {
  if (repoFile === undefined) return factory
  let own: ReviewOverride
  try {
    const raw = (parse(repoFile) as { review?: unknown } | null)?.review ?? {}
    const set =
      raw && typeof raw === 'object' ? FACTORY_ONLY_REVIEW.filter((k) => Object.hasOwn(raw, k)) : []
    if (set.length)
      throw factoryOnlyError('review', set, 'factory.review, or factory.repos.<owner/name>.review')
    own = ReviewSettingsSchema.parse(raw)
  } catch (e) {
    if (e instanceof UserError) throw e
    throw new UserError(
      `.factory/factory.yaml review: ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 300)}`,
    )
  }
  const raised = (Object.keys(NARROW_ONLY_REVIEW) as (keyof ReviewOverride)[]).filter((k) => {
    const v = own[k]
    const raises = NARROW_ONLY_REVIEW[k] as ((own: unknown, op: ReviewSettings) => boolean) | null
    return v !== undefined && raises?.(v, factory) === true
  })
  if (raised.length)
    throw new UserError(
      `.factory/factory.yaml review: ${raised.map((k) => `${k}: ${shown(own[k])}`).join(', ')} would raise what the factory's tiller.yaml sets for this repository (${raised.map((k) => `${k}: ${operatorValue(k, factory)}`).join(', ')}); a repository may only lower the review's spend, the operator raises it in tiller.yaml (factory.review, or factory.repos.<owner/name>.review)`,
    )
  const merged = { ...factory, ...defined(own) }
  // the operator's guarded paths are a floor: a repository adds paths, never drops one
  if (own.deep !== undefined) merged.deep = [...new Set([...(factory.deep ?? []), ...own.deep])]
  return merged
}

const at = (f: ReviewFinding) => (where(f) ? `\`${where(f)}\` ` : '')
const tagOf = (f: ReviewFinding) => (blocking(f) ? f.kind : 'note')

/** The findings the automatic round sends at a level: the concerns, or the notes as well. */
export const findingsAt = (r: ReviewReport, level: ReviewLevel): ReviewFinding[] =>
  orderedFindings(r).filter((f) => level === 'notes' || blocking(f))

/**
 * Findings of a reading, as the agent's next message. `round`: sent by the automatic round
 * (`fix: auto`), round `n` of `of`; else a person chose them (`person`, when the sign-in proxy
 * named them). `deep`: the deep reader's findings of the same round, listed after the second
 * reader's (either list may be empty).
 */
export function findingsMessage(
  findings: ReviewFinding[],
  from: { round: { n: number; of: number } } | { person?: string },
  deep: ReviewFinding[] = [],
  /**
   * the tests of the findings above that a reader proved (`review.prove_after_fix`), each under
   * its finding (matched by the object); none = the message as without proofs
   */
  proven: ProvenTest[] = [],
): string {
  const all = [...findings, ...deep]
  const notesOnly = all.every((f) => !blocking(f))
  const what = notesOnly ? 'notes on' : 'concerns about'
  const who =
    findings.length && deep.length
      ? 'A second reader and a deep reader (separate, read-only sessions that saw only the task and your diff; the deep reader looked for inputs that get past the guards this change touches) have'
      : deep.length
        ? 'A deep reader (a separate, read-only session that saw only the task and your diff, and looked for inputs that get past the guards this change touches) has'
        : 'A second reader (a separate, read-only session that saw only the task and your diff) has'
  const head =
    'round' in from
      ? `${who} ${what} this change. This is review round ${from.round.n} of ${from.round.of}; a human reviews the pull request after it.`
      : `${from.person ?? 'A human'} sends you these findings of ${
          findings.length || !deep.length
            ? 'a second reader (a separate, read-only session that saw only the task and your diff)'
            : 'a deep reader (a separate, read-only session that saw only the task and your diff, and looked for inputs that get past the guards this change touches)'
        } about this change.`
  // an automatic round numbers its findings, second reader's then deep reader's: the agent
  // answers each by its number (`parseFindingAnswers`)
  const round = 'round' in from
  const line = (f: ReviewFinding) => {
    const mark = round ? `${all.indexOf(f) + 1}.` : '-'
    const text = `${mark} [${tagOf(f)}] ${at(f)}${wordsOf(f)}`
    const p = proven.find((t) => t.finding === f)
    return p ? `${text}\n\n${provenTestText(p)}\n` : text
  }
  const proved = proven.filter((p) => all.includes(p.finding))
  return [
    head,
    '',
    ...findings.map(line),
    ...(findings.length && deep.length ? ['', 'The deep reader:', ''] : []),
    ...deep.map(line),
    '',
    round
      ? ROUND_TERMS
      : notesOnly
        ? 'Change what is worth it. Where a note is wrong or not worth a change, leave the code and say why in your summary.'
        : 'Fix what is right. Where a finding is wrong, leave the code and say why in your summary.',
    ...(proved.length ? ['', PROVEN_TERMS] : []),
  ].join('\n')
}

/** how the agent answers a finding of an automatic round: one line of its summary each */
export const FIXED_LINE = 'Fixed finding <n>: <test path>'
export const REFUSE_FINDING_LINE = 'Refuse finding <n>: <reason>'

const ROUND_TERMS = [
  `Answer each finding by its number. Fix a finding that is right with a test that fails without your fix and passes with it, and write one line in your summary: \`${FIXED_LINE}\`.`,
  `Where a finding is wrong, or asks for something the task does not, leave the code and write one line in your summary: \`${REFUSE_FINDING_LINE}\`. A refused finding is not sent to you again; your reason goes to the human who reviews the pull request.`,
].join(' ')

/** A proven finding's test, as it goes to the agent with the finding (`findingsMessage`). */
export interface ProvenTest {
  /** the finding it proves: the very object of the list it is sent in */
  finding: ReviewFinding
  /** repo-relative path, as the reader wrote it */
  test: string
  test_name: string | null
  /** how it failed on the branch */
  detail: string
  content: string
}

/** how the agent refuses a proven test: one line of its summary ({@link parseRefusals}) */
export const REFUSE_LINE = 'Refuse test <path>: <reason>'

const PROVEN_TERMS = [
  'A finding marked "proven" comes with a test the reader wrote, which fails on your change for the reason the finding gives. The fix must make that test pass: the factory runs it again, unchanged, on the commit you deliver, and a proven finding whose test still fails stays open whatever your summary says.',
  "You may adopt the test as the regression test of the fix (add it to the repository's tests as it is, or adapted to their style).",
  `If a test asserts behaviour the task never asked for, you may refuse it: leave the code as the task wants it and write one line in your summary, \`${REFUSE_LINE}\`. The finding is then refused: it is not sent to you again, and your reason and the test go to the human who reviews the pull request. While its test fails it still holds back the merge decision; the human decides.`,
].join(' ')

/** A file's content in a Markdown fence that its own backticks cannot close. */
export function fenced(content: string, path = ''): string {
  const lang = /\.([A-Za-z0-9]+)$/.exec(path)?.[1] ?? ''
  // a run of three backticks in the content would end the block: broken up by a zero-width space
  const body = content.replace(/```/g, '``\u200b`').replace(/\n$/, '')
  return `\`\`\`${lang}\n${body}\n\`\`\``
}

/** a proven test as the agent's message shows it, under its finding */
export function provenTestText(p: ProvenTest): string {
  const name = p.test_name ? ` › \`${p.test_name}\`` : ''
  return [
    `  Proven: the test \`${p.test}\`${name} fails on your change: ${oneLine(p.detail, 400)}`,
    '',
    fenced(p.content, p.test),
  ].join('\n')
}

/** white space that does not end a line */
const LINE_SPACE = String.raw`[^\S\n\r\u2028\u2029]`
/**
 * What may stand before an answer line of the agent's summary (`Fixed finding …`, `Refuse …`),
 * as a pattern: a quote, a list marker (a numbered one too), emphasis, a backtick. White space
 * of the line only, never a line's end: used after `^` over many lines, a class that crossed
 * lines would read every run of blank lines once per line of it.
 */
export const ANSWER_START = String.raw`(?:${LINE_SPACE}|[>*_\`+-])*(?:\d+[.)](?:${LINE_SPACE}|[*_\`])*)?`
/** what follows the answer's subject: a colon, emphasis around it */
export const ANSWER_SEP = String.raw`[*_\`]*[ \t]*:[*_\`]*[ \t]*`
/**
 * A dash in the colon's place, with a space after it. Taken only where what stands around it
 * cannot be plain prose: before a test's path, after a path in backticks. A refusal of a finding
 * is final, so it needs its colon.
 */
export const ANSWER_DASH = String.raw`[*_\`]*[ \t]*[-–—](?=\s)[*_\`]*[ \t]*`

/** does the word name a file: a directory in it, or an extension */
export const pathLike = (word: string) => /\/|\.[A-Za-z0-9]+$/.test(word)

/** an answer's words without the closing half of the emphasis or backticks around its line */
export function answerWords(text: string): string {
  let words = text.trim()
  if ((words.match(/`/g)?.length ?? 0) % 2) words = words.replace(/`$/, '')
  if ((words.match(/\*\*/g)?.length ?? 0) % 2) words = words.replace(/\*\*$/, '')
  return words.trim()
}

/**
 * A path as the agent wrote it, as the repository has it (and as a proof names its test, by
 * file): no `./`, no `/workspace/`, no `:line`, no test name after `::`. Its own characters stay:
 * an underscore is part of a name (`__tests__/`), never emphasis.
 */
export const answerPath = (path: string) =>
  path
    .replace(/::.*$/, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .replace(/^(?:\/workspace\/|\.\/)+/, '')

/** a path written outside backticks, without the bold, the stray backtick or the full stop around it */
export const barePath = (word: string) => answerPath(word.replace(/^[*`]+|[*`.,;]+$/g, ''))

/**
 * The proven tests the agent refused in its summary: one line each, `Refuse test <path>:
 * <reason>` (the path also in backticks, the line also as a list item, numbered or not, a quote,
 * or in emphasis), by path; a later line for the same path wins. A `:line` or a test's name
 * (`::name`) after the path belongs to it, not to the reason.
 */
export function parseRefusals(summary: string): Map<string, string> {
  const out = new Map<string, string>()
  const line = new RegExp(
    String.raw`^${ANSWER_START}refuse(?:d)?\s+(?:the\s+)?test\s+\**(?:\`([^\`]+)\`(?:${ANSWER_SEP}|${ANSWER_DASH})|([^\`\s:*]+(?:::[^\`\s:*]+)*(?::\d+){0,2})${ANSWER_SEP})(\S.*)$`,
    'gim',
  )
  for (const m of summary.matchAll(line))
    out.set(answerPath((m[1] ?? m[2]) as string), answerWords(m[3] as string))
  return out
}

/** The findings of a reading, numbered as {@link pickFindings} takes them: `1. [quality] …`. */
export const numberedFindings = (r: ReviewReport): string[] =>
  orderedFindings(r).map((f, i) => `${i + 1}. [${tagOf(f)}] ${at(f)}${wordsOf(f)}`)

/**
 * Per finding of a proving reading, numbered as {@link numberedFindings} numbers them: proven or
 * claimed, and what its test did on the branch (`tiller task review --prove`).
 */
export function proofLines(r: ReviewReport, proofs: ProofResult[]): string[] {
  return orderedFindings(r).flatMap((f, i) => {
    const p = f.id === undefined ? undefined : proofs.find((x) => x.finding_id === f.id)
    const head = `${i + 1}. ${p?.state ?? 'claimed'}: [${tagOf(f)}] ${at(f)}${f.title}`
    if (!p) return [head, '   no test: a claim in words']
    const test = `\`${p.test}\`${p.test_name ? ` › \`${p.test_name}\`` : ''}`
    const why = p.reason ? ` (${p.reason})` : ''
    return [head, `   test ${test}: ${p.outcome} on the branch${why}: ${oneLine(p.detail, 400)}`]
  })
}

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
 * The findings an automatic review round sends: each reader's by the usual rules
 * ({@link sendsBack}, `level`), on that reader's own verdict. A deep reading that failed sends
 * nothing and holds back nothing of the second reader's: the weightier verdict of the two
 * (`error`) is for the pull request and the merge decision, which fail closed on it.
 */
export function roundFindings(
  settings: ReviewSettings,
  read:
    | {
        verdict: ReviewVerdict
        report: ReviewReport | null
        deep?: ReviewReport | null
        /** each reader's own verdict; absent = the second reader's is `verdict` */
        verdicts?: { second: ReviewVerdict; deep: ReviewVerdict }
      }
    | undefined,
  at: { agentRun: boolean; prOpen: boolean; rounds: number },
): { findings: ReviewFinding[]; deep: ReviewFinding[] } {
  const back = (report: ReviewReport | null | undefined, verdict: ReviewVerdict | undefined) =>
    report && verdict && sendsBack(settings, verdict, at) ? findingsAt(report, settings.level) : []
  return {
    findings: back(read?.report, read?.verdicts?.second ?? read?.verdict),
    deep: back(read?.deep, read?.verdicts?.deep),
  }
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
  // no strictness here: an answer that names nothing resolves nothing, and every sent finding stays open
  const answer = RoundAnswerSchema.parse(JSON.parse(raw))
  return { ...answer, findings: withoutIds({ summary: '', findings: answer.findings }).findings }
}

/**
 * The findings of `previous` that were sent, by their ids (`sent`), in the order the round
 * reader's prompt lists them ({@link sentFindingsList}) and its answers number them: as
 * {@link orderedFindings} has them, concerns first.
 */
const sentOf = (previous: ReviewReport, sent: number[]): ReviewFinding[] =>
  orderedFindings(previous).filter((f) => f.id !== undefined && sent.includes(f.id))

/**
 * The reading a round leaves on the task. Of the previous reading's findings, a sent one is
 * dropped only when the round reader said it is resolved; one it said is not, or did not answer
 * about, stays open (with the reader's word on it); one that was not sent stays as it was (the
 * round did not set out to answer it and it was not read again). After them, what the round's
 * change brought. Each finding of `previous` keeps its id, wherever it lands: the report lists
 * the open ones concerns first, so a finding's place differs from the one it had.
 */
export function roundReport(
  previous: ReviewReport,
  /** the ids of the findings of `previous` that were sent */
  sent: number[],
  answer: RoundAnswer,
  from: string,
): ReviewReport {
  const asked = sentOf(previous, sent)
  const resolved: ReviewFinding[] = []
  const open: ReviewFinding[] = []
  for (const f of orderedFindings(previous)) {
    const n = asked.indexOf(f)
    const said = n < 0 ? undefined : answer.answers.find((a) => a.finding === n + 1)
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

/** The findings a round was sent to answer (by id), numbered for the round reader's prompt. */
export const sentFindingsList = (previous: ReviewReport, sent: number[]): string =>
  sentOf(previous, sent)
    .map((f, i) => `${i + 1}. [${tagOf(f)}] ${at(f)}${wordsOf(f)}`)
    .join('\n')

/**
 * The ids of `picked` findings of a recorded reading (each once, in the order picked): what the
 * reading keeps as sent (`work_reviews.sent`). A finding without an id is left out.
 */
export const findingIds = (picked: ReviewFinding[]): number[] => [
  ...new Set(picked.flatMap((f) => (f.id === undefined ? [] : [f.id]))),
]

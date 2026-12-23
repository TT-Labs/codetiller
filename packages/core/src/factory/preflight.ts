import { parse } from 'yaml'
import { z } from 'zod'
import { UserError } from '../util/errors.js'
import type { ModelLimits } from './model-limits.js'
import { WORKFLOWS_DIR } from './push-text.js'
import { reportObject } from './report-json.js'

/** tiller.yaml `factory.preflight`: the gate is these numbers, not the agent's opinion. */
export const PreflightLimitsSchema = z.object({
  enabled: z.boolean().default(true),
  /** more files than this to create or change = too large */
  max_files: z.number().int().positive().default(10),
  /** more domain concepts than this = too large */
  max_concepts: z.number().int().positive().default(3),
  /**
   * How far an estimate may exceed a limit and still pass, as a share of the limit (0.2 = a limit
   * of 10 files tolerates 12). An estimate is not exact, and a task two files over is not worth
   * splitting: the split costs more than the overrun.
   */
  tolerance: z.number().min(0).max(1).default(0.2),
  /**
   * Questions that each carry a recommendation are answered with it and the task goes on, instead
   * of stopping at the human gate. A task over the size limits stops whatever this says.
   */
  accept_recommendations: z.boolean().default(false),
})

export type PreflightLimits = z.infer<typeof PreflightLimitsSchema>

/** Limits a narrower level sets for itself; what it leaves out comes from the level above. */
export const PreflightOverrideSchema = z
  .object({
    enabled: z.boolean().optional(),
    max_files: z.number().int().positive().optional(),
    max_concepts: z.number().int().positive().optional(),
    tolerance: z.number().min(0).max(1).optional(),
    accept_recommendations: z.boolean().optional(),
  })
  .strict()

export type PreflightOverride = z.infer<typeof PreflightOverrideSchema>

/** `.factory/factory.yaml` in a repository: what its maintainers set for the factory. */
export const REPO_FACTORY_FILE = '.factory/factory.yaml'
/**
 * What a repository may set for itself: the limits, not `accept_recommendations`. Write access to
 * a repository must not switch off a human gate; that stays with the factory's tiller.yaml.
 */
const RepoPreflightSchema = PreflightOverrideSchema.omit({ accept_recommendations: true }).strict()
const RepoFactorySchema = z.object({ preflight: RepoPreflightSchema.nullish() })

/**
 * The error for keys of a section of a repository's `.factory/factory.yaml` that only the
 * factory's tiller.yaml may set: the section, each key, and where in tiller.yaml the operator
 * sets them (`where`, e.g. `factory.preflight, or preflight: of the repository's entry in
 * factory.projects`). One wording for every section.
 */
export function factoryOnlyError(section: string, keys: readonly string[], where: string) {
  const one = keys.length === 1
  return new UserError(
    `${REPO_FACTORY_FILE}: ${keys.map((k) => `${section}.${k}`).join(', ')} ${one ? 'is a setting' : 'are settings'} of the factory's tiller.yaml only (${where}); a repository cannot set ${one ? 'it' : 'them'}`,
  )
}

/** the factory-only keys of `preflight:`, refused in a repository's own file */
const FACTORY_ONLY = ['accept_recommendations'] as const

/**
 * Where the limits a task was gated with came from: the most specific level that set any.
 * `model` = the entry in tiller.yaml `factory.model_limits` of the model the next run uses.
 */
export const LIMITS_SOURCES = ['repository', 'project', 'model', 'default'] as const
export type LimitsSource = (typeof LIMITS_SOURCES)[number]

type SizeKey = keyof PreflightLimits

// compat: remove in release 0.4.0: `model` and `from` (and each key of it) are then always there
export interface ResolvedLimits extends PreflightLimits {
  source: LimitsSource
  /** the model of the run the size was judged for; absent on older records */
  model?: string | null
  /** where each limit came from; absent on older records (and `accept_recommendations` on some) */
  from?: Partial<Record<SizeKey, LimitsSource>>
}

/**
 * How big a task may be differs per repository and per model: a limit that fits a small service
 * stops routine work in a monorepo, and a large model finishes in one run what a small one
 * loses track of. Most specific wins, field by field: the repository's own
 * `.factory/factory.yaml` (read from git at the task's base commit), then the project entry in
 * tiller.yaml, then the entry of the next run's model in `factory.model_limits`, then
 * `factory.preflight`.
 */
export function resolveLimits(
  base: PreflightLimits,
  project?: PreflightOverride,
  repoFile?: string,
  model?: { name: string; limits?: ModelLimits },
): ResolvedLimits {
  let repo: PreflightOverride | undefined
  if (repoFile !== undefined) {
    try {
      const raw = parse(repoFile) ?? {}
      const own = (raw as { preflight?: unknown })?.preflight
      const set =
        own && typeof own === 'object' ? FACTORY_ONLY.filter((k) => Object.hasOwn(own, k)) : []
      if (set.length)
        throw factoryOnlyError(
          'preflight',
          set,
          "factory.preflight, or preflight: of the repository's entry in factory.projects",
        )
      // an empty `preflight:` (null) sets nothing, as an absent one
      repo = RepoFactorySchema.parse(raw).preflight ?? undefined
    } catch (e) {
      if (e instanceof UserError) throw e
      throw new UserError(
        `${REPO_FACTORY_FILE}: ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 300)}`,
      )
    }
  }
  const byModel: PreflightOverride = {
    max_files: model?.limits?.max_files,
    max_concepts: model?.limits?.max_concepts,
  }
  const levels: [LimitsSource, PreflightOverride | undefined][] = [
    ['repository', repo],
    ['project', project],
    ['model', byModel],
  ]
  const from = {} as Record<SizeKey, LimitsSource>
  const pick = <K extends SizeKey>(k: K): PreflightLimits[K] => {
    for (const [source, o] of levels) {
      const v = o?.[k]
      if (v !== undefined) {
        from[k] = source
        return v as PreflightLimits[K]
      }
    }
    from[k] = 'default'
    return base[k]
  }
  const limits = {
    enabled: pick('enabled'),
    max_files: pick('max_files'),
    max_concepts: pick('max_concepts'),
    tolerance: pick('tolerance'),
    accept_recommendations: pick('accept_recommendations'),
  }
  const set = (o?: PreflightOverride) =>
    o !== undefined && Object.values(o).some((v) => v !== undefined)
  const source = levels.find(([, o]) => set(o))?.[0] ?? 'default'
  return { ...limits, source, model: model?.name ?? null, from }
}

/** flatten whatever shape the agent gave one list entry into its text */
const text = (v: unknown): string =>
  typeof v === 'string'
    ? v
    : Array.isArray(v)
      ? v.map(text).filter(Boolean).join('; ')
      : v && typeof v === 'object'
        ? Object.values(v).map(text).filter(Boolean).join(' — ')
        : v == null
          ? ''
          : String(v)

/**
 * An entry of the questions list. A structured one's `recommendation` (or `recommended`) key
 * becomes the trailing `Recommended: …` the prompt asks for.
 */
const question = (v: unknown): string => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return text(v)
  const entries = Object.entries(v)
  const isKey = (k: string) => RECOMMENDATION_KEY.test(k)
  const rest = entries.filter(([k]) => !isKey(k)).map(([, x]) => text(x))
  const picked = entries.filter(([k]) => isKey(k)).map(([, x]) => text(x))
  return [...rest, ...picked.filter(Boolean).map((x) => `Recommended: ${x}`)]
    .filter(Boolean)
    .join(' — ')
}

const RECOMMENDATION_KEY = /^recommend(ed|ation)$/i

// agents structure list entries on their own (`{question, options}`, `{path, reason}`): a shape
// slip in one entry must not cost the whole assessment
const listOf = (f: (v: unknown) => string) =>
  z
    .array(z.unknown())
    .default([])
    .transform((xs) => xs.map(f).filter(Boolean))
const texts = listOf(text)

/**
 * `Recommended: <option>` as its own part of the question: at the start, or after the end of a
 * sentence or a separator. Capitalised, so "not recommended: …" or "the not-recommended API" is
 * not one.
 */
const RECOMMENDS = /(?:^|[.?!;:)—–]\s*|\n\s*|\s-\s)Recommended:\s*\S/

/**
 * A question carries a recommendation only in the form prompts/factory/preflight.md asks for:
 * a trailing `Recommended: <option>` (a structured entry's recommendation key becomes one). A
 * question that merely mentions the word does not: answering it would pick an option no one chose.
 */
export const hasRecommendation = (q: string) => RECOMMENDS.test(q)

/** Every question of the report carries a recommendation, and there is at least one. */
export const recommendsAll = (questions: string[]) =>
  questions.length > 0 && questions.every(hasRecommendation)

/**
 * The message a run gets when the questions are answered with their recommendations, by a human
 * (Accept recommendations) or by `accept_recommendations` in tiller.yaml. The questions
 * themselves are in the task text the run gets (`issueText`).
 */
export const ACCEPTED_RECOMMENDATIONS =
  'Each question raised before the run is answered with the option it recommends: implement that.'

/** What the read-only agent reports (prompts/factory/preflight.md); estimates, never a verdict. */
export const PreflightReportSchema = z.object({
  summary: z.string().default(''),
  files: texts,
  concepts: texts,
  dependencies: texts,
  risks: texts,
  questions: listOf(question),
  subtasks: z.array(z.object({ title: z.string().min(1), body: z.string() })).default([]),
})

export type PreflightReport = z.infer<typeof PreflightReportSchema>

/**
 * `pass` lets the write run start, and so does `answered`: the questions were answered with their
 * recommendations, as `accept_recommendations` in tiller.yaml says. `too_large`, `unclear` and
 * `error` (the assessment itself failed: a gate that cannot answer stays closed) stop at the human
 * gate; enqueueing again runs the task anyway. `skipped` = the human queued it without the assessment. `cancelled` = the task
 * was cancelled while it ran: its answer is not read, what it spent is kept. `rate_limited` = the
 * model API's rate limit cut it off: the task went back to the queue, the assessment runs again
 * after the back-off (what it spent is kept, and added to the next assessment's).
 */
export type PreflightVerdict =
  | 'pass'
  | 'answered'
  | 'too_large'
  | 'unclear'
  | 'error'
  | 'skipped'
  | 'cancelled'
  | 'rate_limited'

const FENCE = /```json\s*\n([\s\S]*?)```/g

/** The report is the last fenced JSON block of the agent's final message. */
export function parsePreflight(finalText: string | undefined): PreflightReport {
  const blocks = [...(finalText ?? '').matchAll(FENCE)]
  const raw = blocks.at(-1)?.[1]
  if (!raw) throw new Error('no JSON block in the preflight answer')
  return PreflightReportSchema.parse(
    reportObject(raw, ['files', 'concepts'], 'the preflight report'),
  )
}

/**
 * The factory decides from the estimates, so the threshold can later be calibrated
 * against real outcomes. Size wins over questions: a decomposition changes what there is to ask.
 */
export function gate(r: PreflightReport, l: PreflightLimits): GateVerdict {
  const most = tolerated(l)
  // over the size limits nothing goes on by itself, whatever the questions recommend
  if (r.files.length > most.files || r.concepts.length > most.concepts) return 'too_large'
  if (r.questions.length === 0) return 'pass'
  return l.accept_recommendations && recommendsAll(r.questions) ? 'answered' : 'unclear'
}

export type GateVerdict = 'pass' | 'answered' | 'too_large' | 'unclear'

/** The largest estimates that still pass: each limit plus its tolerance, rounded down. */
export function tolerated(l: Pick<PreflightLimits, 'max_files' | 'max_concepts' | 'tolerance'>) {
  const up = (limit: number) => Math.floor(limit * (1 + l.tolerance) + 1e-9)
  return { files: up(l.max_files), concepts: up(l.max_concepts) }
}

const HEAD: Record<GateVerdict, string> = {
  pass: 'Preflight passed',
  answered: 'Preflight passed: questions answered with their recommendations',
  too_large: 'Preflight: too large for one run',
  unclear: 'Preflight: needs answers first',
}

const numbered = (xs: string[]) => xs.map((x, i) => `${i + 1}. ${x}`).join('\n')

// the count is in the headline; a 45-line list would bury the proposed split below it
const MAX_LISTED = 12
const listed = (files: string[]) =>
  [
    ...files.slice(0, MAX_LISTED).map((f) => `- ${f}`),
    ...(files.length > MAX_LISTED ? [`- … and ${files.length - MAX_LISTED} more`] : []),
  ].join('\n')

/** Timeline text: the verdict with its numbers, then what the human needs to decide. */
export function renderPreflight(
  r: PreflightReport,
  verdict: GateVerdict,
  l: PreflightLimits & Partial<Pick<ResolvedLimits, 'source' | 'model' | 'from'>>,
): string {
  const from =
    (l.source === 'repository'
      ? ` · limits set by the repository (${REPO_FACTORY_FILE})`
      : l.source === 'project'
        ? ' · limits set for this project (tiller.yaml)'
        : '') + modelPart(l)
  const most = tolerated(l)
  // say it when a limit was exceeded and let through, so the pass is not mistaken for "under the limit"
  const limit = (n: number, max: number, top: number) =>
    n > max && n <= top ? `limit ${max}, within tolerance up to ${top}` : `limit ${max}`
  const parts = [
    `${HEAD[verdict]} · ${r.files.length} files (${limit(r.files.length, l.max_files, most.files)}) · ${r.concepts.length} concepts (${limit(r.concepts.length, l.max_concepts, most.concepts)})${from}`,
    r.summary,
  ]
  if (r.concepts.length) parts.push(`Concepts: ${r.concepts.join(', ')}`)
  if (r.files.length) parts.push(`Files:\n${listed(r.files)}`)
  if (r.dependencies.length) parts.push(`New dependencies: ${r.dependencies.join(', ')}`)
  if (r.risks.length) parts.push(`Risks:\n${r.risks.map((x) => `- ${x}`).join('\n')}`)
  const workflows = workflowFiles(r.files)
  if (workflows.length) parts.push(workflowWarning(workflows))
  if (r.questions.length) parts.push(`Questions:\n${numbered(r.questions)}`)
  if (verdict === 'too_large' && r.subtasks.length)
    parts.push(`Proposed split:\n${numbered(r.subtasks.map((s) => s.title))}`)
  if (verdict === 'too_large')
    parts.push(
      r.subtasks.length
        ? 'Next: split into these tasks, run it as one task anyway, or cancel.'
        : 'Next: run it as one task anyway, or cancel.',
    )
  if (verdict === 'unclear')
    parts.push(
      recommendsAll(r.questions)
        ? 'Next: accept the recommendations, enqueue with your answers, or cancel.'
        : 'Next: enqueue with your answers, or cancel.',
    )
  if (verdict === 'answered')
    parts.push(
      `Each question is answered with its recommendation (accept_recommendations${l.from?.accept_recommendations ? `, ${settingAt(l.from.accept_recommendations)}` : ''}). The run starts.`,
    )
  return parts.filter(Boolean).join('\n\n')
}

/** where a setting of the gate was read from, in words */
const settingAt = (s: LimitsSource) =>
  s === 'repository'
    ? REPO_FACTORY_FILE
    : s === 'project'
      ? 'the project in tiller.yaml'
      : s === 'default'
        ? 'factory.preflight'
        : `factory.model_limits`

/**
 * One line for `tiller task show`: the size limits a task was judged by, each with where it came
 * from (`model` named with the model), when the record says.
 */
export function describeSizeLimits(l: ResolvedLimits): string {
  const at = (k: SizeKey) => {
    const s = l.from?.[k]
    if (!s) return ''
    return s === 'model' && l.model ? ` (model ${l.model})` : ` (${s})`
  }
  if (!l.enabled) return `off${at('enabled')}`
  const judged = l.model ? ` · judged for ${l.model}` : ''
  // said only when on: older records have no such key
  const accepts = l.accept_recommendations
    ? ` · accepts recommendations${at('accept_recommendations')}`
    : ''
  return `${l.max_files} files${at('max_files')} · ${l.max_concepts} concepts${at('max_concepts')} · tolerance ${l.tolerance}${at('tolerance')}${accepts}${judged}`
}

/**
 * Which model's limits applied: said when its entry in `factory.model_limits` set a limit the
 * task was judged by, so a pass or a stop reads against the model that will run it.
 */
function modelPart(l: { model?: string | null; from?: Partial<Record<SizeKey, LimitsSource>> }) {
  if (!l.model || !l.from) return ''
  const used = (['max_files', 'max_concepts'] as const).filter((k) => l.from?.[k] === 'model')
  return used.length ? ` · limits of ${l.model} (factory.model_limits)` : ''
}

/**
 * The estimated files under `.github/workflows/`. An entry is the agent's text (`path — why`), so
 * the path is found in it rather than taken as the whole entry.
 */
export function workflowFiles(files: string[]): string[] {
  return files.filter((f) => f.includes(WORKFLOWS_DIR))
}

/** said up front: a push of these is refused unless the factory's credential may change workflows */
const workflowWarning = (files: string[]) =>
  [
    `Workflows: the change is expected to touch ${WORKFLOWS_DIR} (${files.length === 1 ? files[0] : `${files.length} files`}).`,
    "GitHub refuses that push unless the factory's GitHub App has the Workflows permission (a token: the `workflow` scope), which it lacks by default on purpose: a changed workflow runs on its pull request with the repository's secrets before anyone reviewed it.",
    'The run can go ahead; the branch then stays unpushed and you apply the patch yourself (`tiller task diff <id>`).',
  ].join(' ')

type Spent = { cost_usd: number | null; turns: number | null; duration_s: number | null }

/**
 * What an assessment spent, plus what the one stored before it spent when the model API's rate
 * limit cut that one off (`rate_limited`): the stored record is replaced, its cost must not be lost.
 */
export function withCutOff<T extends Spent>(
  spent: T,
  earlier: (Spent & { verdict: PreflightVerdict }) | undefined,
): T {
  if (earlier?.verdict !== 'rate_limited') return spent
  const add = (a: number | null, b: number | null) =>
    a === null && b === null ? null : (a ?? 0) + (b ?? 0)
  return {
    ...spent,
    cost_usd: add(spent.cost_usd, earlier.cost_usd),
    turns: add(spent.turns, earlier.turns),
    duration_s: add(spent.duration_s, earlier.duration_s),
  }
}

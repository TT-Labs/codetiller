import { parse } from 'yaml'
import { z } from 'zod'
import { UserError } from '../util/errors.js'
import { type RepoApproach, RepoApproachSchema } from './approach.js'
import { OVERLAP_MODES, type OverlapMode } from './overlap.js'
import { type ReviewOverride, ReviewSettingsSchema } from './review.js'

/**
 * tiller.yaml `factory.repos.<owner/name>.security`: how much the factory may do on a repository
 * of its own accord (security work, #84). Everything is off by default, and only the factory's
 * operator grants it: a repository's own `.factory/factory.yaml` may not set any of it.
 * `sources: [dependabot]` imports Dependabot alerts (`dependabot.ts`), `sources: [code-scanning]`
 * code scanning alerts of `code_scanning_tools` at `min_severity` or above (`code-scanning.ts`);
 * `queue: auto` queues those tasks within `max_per_day` and `max_cost_usd_per_day`
 * (`auto-queue.ts`). `merge: auto` and `merge_only` decide whether a pull request may merge
 * without a human (`merge-decision.ts`); one that may gets GitHub's auto-merge (`auto-merge.ts`),
 * the factory never merges itself.
 */
export const SECURITY_SOURCES = ['dependabot', 'code-scanning', 'issues'] as const
export const SEMVER_RANGES = ['patch', 'minor', 'major'] as const
/** severities of an alert, lowest first */
export const ALERT_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number]

export const SecuritySettingsSchema = z
  .object({
    /** where security work may come from; none = none */
    sources: z
      .array(z.enum(SECURITY_SOURCES))
      .default([])
      .refine((s) => new Set(s).size === s.length, 'a source is listed twice'),
    /** `auto` = such work is queued without a human; `manual` = a human queues it */
    queue: z.enum(['manual', 'auto']).default('manual'),
    /** `auto` = its pull requests are merged without a human; `manual` = a human merges */
    merge: z.enum(['manual', 'auto']).default('manual'),
    /** dependency bumps that may merge alone, by semver range */
    merge_only: z
      .array(z.enum(SEMVER_RANGES))
      .default([])
      .refine((s) => new Set(s).size === s.length, 'a range is listed twice'),
    /** at most this many tasks a day; none = no cap of its own */
    max_per_day: z.number().int().positive().optional(),
    /** at most this much spent a day, in USD; none = no cap of its own */
    max_cost_usd_per_day: z.number().positive().optional(),
    /** `sources: [code-scanning]`: only alerts raised by these tools (`tool.name`) are imported */
    code_scanning_tools: z
      .array(z.string().min(1))
      .min(1)
      .default(['CodeQL'])
      .refine((s) => new Set(s).size === s.length, 'a tool is listed twice'),
    /**
     * `sources: [code-scanning]`: only alerts at this `rule.security_severity_level` or above are
     * imported; an alert without one counts as `low`
     */
    min_severity: z.enum(ALERT_SEVERITIES).default('medium'),
  })
  .strict()

export type SecuritySettings = z.infer<typeof SecuritySettingsSchema>

export const SECURITY_OFF: SecuritySettings = SecuritySettingsSchema.parse({})

/**
 * A branch name the factory accepts from tiller.yaml: what `git check-ref-format --branch` takes,
 * narrowed to the characters a task's `--ref` may have. No `..`, `//`, `@{`, leading `-` or `.`
 * of a part, `.lock` or `/` or `.` at the end; `HEAD` is not a branch.
 */
export function isBranchName(name: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(name)) return false
  if (name === 'HEAD' || name.includes('..') || name.endsWith('/') || name.endsWith('.'))
    return false
  return name
    .split('/')
    .every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
}

const RepoSettingsSchema = z
  .object({
    security: SecuritySettingsSchema.optional(),
    /** the branch tasks start from and pull requests target; none = the default branch */
    base: z
      .string()
      .refine(isBranchName, {
        error: (i) => `${JSON.stringify(i.input)} is not a valid branch name`,
      })
      .optional(),
    /** the review settings the operator sets for this repository, over `factory.review` */
    review: ReviewSettingsSchema.optional(),
    /** overrides `factory.queue` for this repository */
    queue: z
      .object({
        overlap: z.enum(OVERLAP_MODES).optional(),
        overlap_stale_days: z
          .number()
          .int('a whole number of days (0 = never stale)')
          .min(0, 'a whole number of days (0 = never stale)')
          .optional(),
      })
      .strict()
      .optional(),
    /** paths (globs) whose change wants an approach a person approves before the first run */
    approach: RepoApproachSchema.optional(),
  })
  .strict()

/** tiller.yaml `factory.repos.<owner/name>`: what the operator sets for one repository. */
export interface RepoSettings {
  security: SecuritySettings
  /**
   * the branch the repository's new tasks start from and their pull requests target;
   * undefined = the repository's default branch
   */
  base?: string
  /**
   * `factory.review` for this repository, field by field (`operatorReview`): the operator's, so
   * the repository's own file may only lower it; undefined = `factory.review` as it is
   */
  review?: ReviewOverride
  /**
   * overrides `factory.queue.overlap` and `factory.queue.overlap_stale_days` for this
   * repository; undefined = the factory's
   */
  queue?: { overlap?: OverlapMode; overlap_stale_days?: number }
  /**
   * `factory.approach` for this repository: a task whose preflight estimate changes a file
   * `paths` matches (or that has no estimate) waits for an approved approach before its first
   * run, while `factory.approach.enabled` is on; undefined = only tasks queued asking for one
   */
  approach?: RepoApproach
}

/** the repository's `queue`, the keys it sets; undefined = none */
function queueOf(q: { overlap?: OverlapMode; overlap_stale_days?: number } | undefined) {
  const queue = {
    ...(q?.overlap === undefined ? {} : { overlap: q.overlap }),
    ...(q?.overlap_stale_days === undefined ? {} : { overlap_stale_days: q.overlap_stale_days }),
  }
  return Object.keys(queue).length ? { queue } : undefined
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** the issues in words; an unknown value is quoted, so the line says what to fix */
const why = (e: z.ZodError, value: unknown) =>
  e.issues
    .map((i) => {
      const at = i.path.join('.')
      const msg =
        i.code === 'invalid_value'
          ? `${JSON.stringify(valueAt(value, i.path))} is not one of ${i.values.join(', ')}`
          : i.code === 'unrecognized_keys'
            ? `unknown key ${i.keys.join(', ')}`
            : i.message
      return at ? `${at}: ${msg}` : msg
    })
    .join('; ')

const valueAt = (o: unknown, path: PropertyKey[]) =>
  path.reduce<unknown>(
    (v, k) => (v && typeof v === 'object' ? (v as Record<PropertyKey, unknown>)[k] : undefined),
    o,
  )

/**
 * tiller.yaml `factory.repos`, checked: a map of `owner/name` to its settings. A broken value is
 * an error that names the repository. An entry for a repository the factory does not know is
 * not: it applies once the repository is onboarded or listed (`unknownRepos` names them for a
 * warning).
 */
export function repoSettings(raw: unknown): Record<string, RepoSettings> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new UserError('tiller.yaml factory.repos: a map of owner/name to its settings')
  const out: Record<string, RepoSettings> = {}
  for (const [repo, value] of Object.entries(raw)) {
    const where = `tiller.yaml factory.repos.${repo}`
    if (!REPO.test(repo)) throw new UserError(`${where}: the key must be owner/name`)
    const r = RepoSettingsSchema.safeParse(value ?? {})
    if (!r.success) throw new UserError(`${where}: ${why(r.error, value)}`)
    out[repo] = {
      security: r.data.security ?? SECURITY_OFF,
      ...(r.data.base === undefined ? {} : { base: r.data.base }),
      ...(r.data.review === undefined ? {} : { review: r.data.review }),
      ...(queueOf(r.data.queue) ?? {}),
      ...(r.data.approach === undefined ? {} : { approach: r.data.approach }),
    }
  }
  return out
}

/** the repositories in `factory.repos` the factory does not know yet (neither onboarded nor a project) */
export const unknownRepos = (settings: Record<string, RepoSettings>, known: Iterable<string>) => {
  const k = new Set(known)
  return Object.keys(settings).filter((r) => !k.has(r))
}

/** what `tiller repo list` and `tiller doctor` say about such an entry */
export const pendingRepoWarning = (repo: string) =>
  `tiller.yaml factory.repos.${repo}: not a repository of the factory yet; its settings apply once it is onboarded (tiller repo add) or listed in factory.projects`

/**
 * A repository cannot grant itself autonomy: a `security:` block in its own
 * `.factory/factory.yaml` is an error, not ignored, so no one thinks it took effect.
 */
export function rejectRepoSecurity(file: string | undefined, where: string) {
  if (file === undefined) return
  let raw: unknown
  try {
    raw = parse(file)
  } catch {
    // a broken file is reported by whoever reads it for what it needs
    return
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'security' in raw)
    throw new UserError(
      `${where}: \`security:\` is not allowed in a repository; the factory's operator sets it in tiller.yaml factory.repos`,
    )
}

/** What is switched on, one phrase each; empty = everything off. */
export function securitySummary(s: SecuritySettings): string[] {
  const on: string[] = []
  if (s.sources.length) on.push(`sources ${s.sources.join(', ')}`)
  if (s.queue === 'auto') on.push('queue auto')
  if (s.merge === 'auto') on.push('merge auto')
  if (s.merge_only.length) on.push(`merge only ${s.merge_only.join(', ')}`)
  if (s.max_per_day !== undefined) on.push(`max ${s.max_per_day}/day`)
  if (s.max_cost_usd_per_day !== undefined) on.push(`max $${s.max_cost_usd_per_day}/day`)
  return on
}

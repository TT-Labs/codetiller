import { posix } from 'node:path'
import type { AlertRow } from './dependabot.js'
import type { CiStatus } from './forge.js'
import type { ResolvedStep } from './resolved-check.js'
import type { ReviewVerdict } from './review.js'
import type { SecuritySettings } from './security.js'
import type { Verdict } from './verdict.js'

/*
 * Whether a security task's pull request may merge without a human (#89, #84): pure, from what
 * the factory already stores. Nothing here merges; #164 acts on the decision. Every rule must
 * hold, else the pull request stays a draft for a human and the decision names each rule that
 * failed. CI that has not finished on the head is no failure: the decision is `not_yet`.
 */

/** the rules, in the order the decision names them */
export const MERGE_RULES = [
  'merge',
  'source',
  'verification',
  'proof',
  'sensitive',
  'removed',
  'gone',
  'base_checks',
  'ci',
  'review',
  'diff',
  'version_changed',
  'semver',
] as const
export type MergeRule = (typeof MERGE_RULES)[number]

export interface MergeInput {
  /** owner/name, for the setting's name in the text */
  repo: string
  settings: Pick<SecuritySettings, 'merge' | 'merge_only'>
  /** the task's source (`dependabot`, `code-scanning`, `github`, …) */
  source: string
  /** the factory's latest verdict on the change; null = none */
  verdict: Verdict | null
  /** the repository's CI on the pull request's head; null = not read */
  ci: { state: CiStatus['state']; failing: string[] } | null
  /** the second reader's word on the pull request's head; null = no reading of that commit */
  review: ReviewVerdict | null
  /** the files the change touches, base to head; null = could not be read */
  changed: string[] | null
  /** the task's alerts: the files they name */
  alerts: Pick<AlertRow, 'ecosystem' | 'manifest'>[]
}

export interface MergeDecision {
  /**
   * `merge` = may merge without a human; `human` = stays a draft for a human (`failed` says why);
   * `not_yet` = nothing failed, but CI on the head has not finished (or was not read)
   */
  decision: 'merge' | 'human' | 'not_yet'
  /** each rule that does not hold, with why; for `not_yet` the CI rule that is still open */
  failed: { rule: MergeRule; why: string }[]
  /** the resolved versions that changed, base → head, as the verdict recorded them */
  steps: ResolvedStep[]
}

const MANIFESTS: Record<string, string[]> = {
  npm: ['package.json'],
  go: ['go.mod'],
  pip: ['pyproject.toml'],
}
const LOCKFILES: Record<string, string[]> = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock'],
  go: ['go.sum'],
  pip: ['uv.lock', 'poetry.lock'],
}

const dirOf = (path: string) => {
  const d = posix.dirname(path)
  return d === '.' ? '' : d
}
const ancestors = (dir: string) => {
  const out = [dir]
  for (let d = dir; d !== ''; ) {
    d = dirOf(d)
    out.push(d)
  }
  return out
}

/**
 * The files the task's alerts name, and with them the manifest and lockfile they come with: each
 * alert's own file; beside it the ecosystem's manifest and lockfiles (package.json, go.mod and
 * go.sum, pyproject.toml); in a directory above it the ecosystem's lockfiles only (a workspace's
 * lockfile at its root). A requirements file comes alone. Anything else is not the bump.
 */
export function namedFiles(alerts: MergeInput['alerts']) {
  return (path: string) =>
    alerts.some((a) => {
      if (path === a.manifest) return true
      const dir = dirOf(a.manifest)
      const name = posix.basename(path)
      const own = [...(MANIFESTS[a.ecosystem] ?? []), ...(LOCKFILES[a.ecosystem] ?? [])]
      const pairs = own.includes(posix.basename(a.manifest))
      if (!pairs) return false
      if (dirOf(path) === dir && own.includes(name)) return true
      return ancestors(dir).includes(dirOf(path)) && (LOCKFILES[a.ecosystem] ?? []).includes(name)
    })
}

/** at most five names, and how many more */
const list = (names: string[], more = 0) => {
  const shown = names.slice(0, 5)
  const rest = names.length - shown.length + more
  if (!shown.length) return rest ? `${rest} of them` : ''
  return `${shown.join(', ')}${rest ? ` and ${rest} more` : ''}`
}

export const stepText = (s: ResolvedStep) =>
  `${s.package} ${s.from ?? '(none at base)'} → ${s.to} (${s.step})`

/** The decision. Pure: the caller reads what the factory stored. */
export function mergeDecision(input: MergeInput): MergeDecision {
  const { settings, verdict } = input
  const failed: MergeDecision['failed'] = []
  const fail = (rule: MergeRule, why: string) => failed.push({ rule, why })
  const steps = verdict?.steps ?? []

  if (settings.merge !== 'auto')
    fail('merge', `tiller.yaml factory.repos.${input.repo}.security.merge is ${settings.merge}`)
  if (input.source !== 'dependabot')
    fail(
      'source',
      `the task comes from ${input.source}: only a task from Dependabot alerts may merge without a human`,
    )
  if (!verdict) fail('verification', 'the change has no verification verdict')
  else {
    if (verdict.status !== 'pass')
      fail('verification', `verification did not pass (${verdict.status})`)
    if (verdict.proof !== 'proven')
      fail(
        'proof',
        verdict.proof
          ? `the fix is not proven (${verdict.proof}): the resolved-version check did not pass`
          : 'the verdict records no proof of the fix',
      )
    for (const key of ['sensitive', 'removed', 'gone'] as const) {
      const names = verdict[key]
      const more = verdict.more[key] ?? 0
      if (!names.length && !more) continue
      const what = {
        sensitive: 'the change touches files that decide how it is checked',
        removed: 'tests that passed at base no longer run',
        gone: 'tests that passed at base no longer run (renamed, rewritten or accepted)',
      }[key]
      fail(key, `${what}: ${list(names, more)}`)
    }
    if (verdict.baseChecks.length || verdict.more.baseChecks)
      fail(
        'base_checks',
        `the change fails with the base commit's checks: ${list(verdict.baseChecks, verdict.more.baseChecks ?? 0)}`,
      )
  }
  if (input.ci?.state === 'failed')
    fail('ci', `CI fails on the head: ${list(input.ci.failing) || 'a check'}`)
  if (input.review === null) fail('review', 'the second reader has not read the head')
  else if (input.review === 'concerns') fail('review', 'the second reader raised concerns')
  else if (input.review === 'error') fail('review', 'the second reader could not read the change')
  if (input.changed === null) fail('diff', 'the files the change touches could not be read')
  else {
    const named = namedFiles(input.alerts)
    const others = input.changed.filter((f) => !named(f))
    if (others.length)
      fail('diff', `the change touches files the alerts do not name: ${list(others)}`)
  }
  if (verdict && !steps.length)
    fail(
      'version_changed',
      verdict.steps
        ? 'no resolved version changed from base to head (a stale alert, or the package removed)'
        : 'the verdict records no resolved version from base to head',
    )
  const allowed = new Set(settings.merge_only)
  const over = steps.filter((s) => !allowed.has(s.step))
  if (over.length)
    fail(
      'semver',
      `${over.map(stepText).join(', ')}: merge_only allows ${settings.merge_only.length ? settings.merge_only.join(', ') : 'none'}`,
    )

  if (failed.length) return { decision: 'human', failed, steps }
  const ci = input.ci?.state
  if (ci !== 'passed')
    return {
      decision: 'not_yet',
      failed: [
        {
          rule: 'ci',
          why:
            ci === 'pending'
              ? 'CI is still running on the head'
              : 'CI on the head is not known yet',
        },
      ],
      steps,
    }
  return { decision: 'merge', failed: [], steps }
}

/** what the timeline says of a decision */
export function mergeDecisionText(d: MergeDecision): string {
  if (d.decision === 'merge')
    return `merge decision: may merge without a human (${d.steps.map(stepText).join(', ')})`
  const why = d.failed.map((f) => `- ${f.rule}: ${f.why}`).join('\n')
  if (d.decision === 'not_yet') return `merge decision: not yet\n${why}`
  return `merge decision: a human merges, the pull request stays a draft\n${why}`
}

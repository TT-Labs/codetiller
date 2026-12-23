import { bumpProblems, type FileChange } from './bump-diff.js'
import type { AlertRow } from './dependabot.js'
import type { CiStatus } from './forge.js'
import type { ResolvedStep } from './resolved-check.js'
import type { ReviewVerdict } from './review.js'
import type { SecuritySettings } from './security.js'
import type { Verdict } from './verdict.js'

/*
 * Whether a security task's pull request may merge without a human (#89, #84): pure, from what
 * the factory already stores. Nothing here merges; `auto-merge.ts` acts on the decision. Every rule must
 * hold, else the pull request stays a draft for a human and the decision names each rule that
 * failed. CI that has not finished on the head is no failure: the decision is `not_yet`.
 *
 * The factory records a decision only when CI on the head changes (`pr-sync.ts`), so the timeline
 * may be behind what is stored now: whoever acts on it (`merge-switch.ts` → `auto-merge.ts`)
 * computes the decision again, from a fresh CI reading, rather than reading the timeline. Nor does
 * `passed` here say the checks the branch protection requires ran: an early status (a CLA bot) can
 * be all there is; `auto-merge.ts` also requires the protected branch's required checks.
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
  'unstable',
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
  /** the pull request's head: the commit the verdict, CI and the reading must all speak of */
  head: string
  /**
   * the repository's CI on the pull request's head; null = not read, or read in part
   * (`CiStatus.partial`): a partial `passed` proves nothing
   */
  ci: { state: CiStatus['state']; failing: string[] } | null
  /** the second reader's word on the pull request's head; null = no reading of that commit */
  review: ReviewVerdict | null
  /**
   * the deep reader's word on the head, where the head touches a path of `review.deep`; null = no
   * deep reading of that commit; `unknown` = whether the head touches one could not be told;
   * `off` = it touches one, but the second reader is switched off (`review.enabled: false`), so
   * the deep reader never reads it; absent = none needed
   */
  deep?: ReviewVerdict | null | 'unknown' | 'off'
  /**
   * why no reader read the head, when a setting left it unread after the pull request opened
   * (`review.after_pr_budget_usd`, `review.skip_base_update_readings`): a missing reading of the
   * head names it; absent = not left unread by a setting
   */
  unread?: string
  /**
   * the titles of the readers' proven findings open at the head (`fix-round.ts` `openProven`): a
   * test that failed on the branch and was not seen passing since (with `review.prove_after_fix`
   * off, only those a reading of the head itself proved); absent = not looked at
   */
  proven?: string[]
  /** each file the change touches, base to head, with its text on both sides; null = could not be read */
  changes: FileChange[] | null
  /** the task's alerts: the package and the files they name */
  alerts: Pick<AlertRow, 'ecosystem' | 'manifest' | 'package'>[]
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

/** at most five names, and how many more */
const list = (names: string[], more = 0) => {
  const shown = names.slice(0, 5)
  const rest = names.length - shown.length + more
  if (!shown.length) return rest ? `${rest} of them` : ''
  return `${shown.join(', ')}${rest ? ` and ${rest} more` : ''}`
}

export const stepText = (s: ResolvedStep) =>
  `${s.package} ${s.from ?? '(none at base)'} → ${s.to ?? '(none at head)'} (${s.step})`

/**
 * A CI reading as the decision takes it: a partial reading (`CiStatus.partial`) is not read, as
 * its `passed` or `none` proves nothing; a failure it shows is real.
 */
export const ciForDecision = (ci: CiStatus): MergeInput['ci'] =>
  ci.partial && ci.state !== 'failed'
    ? null
    : { state: ci.state, failing: ci.failing.map((c) => c.name) }

/** The decision. Pure: the caller reads what the factory stored. */
export function mergeDecision(input: MergeInput): MergeDecision {
  const { settings, verdict } = input
  const failed: MergeDecision['failed'] = []
  const fail = (rule: MergeRule, why: string) => failed.push({ rule, why })
  // a verdict of another commit says nothing of this one: its steps and lockfiles neither
  const current = verdict && verdict.head === input.head ? verdict : null
  const steps = current?.steps ?? []

  if (settings.merge !== 'auto')
    fail('merge', `tiller.yaml factory.repos.${input.repo}.security.merge is ${settings.merge}`)
  if (input.source !== 'dependabot')
    fail(
      'source',
      `the task comes from ${input.source}: only a task from Dependabot alerts may merge without a human`,
    )
  if (!verdict) fail('verification', 'the change has no verification verdict')
  else if (verdict.head !== input.head)
    fail(
      'verification',
      verdict.head
        ? `the latest verdict is of ${verdict.head.slice(0, 8)}, not of the head ${input.head.slice(0, 8)}`
        : 'the latest verdict does not say which commit it verified',
    )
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
    // with `unstable: report` verification passes although a known-unstable test failed once:
    // a test that failed is for a human to weigh, never a merge without one
    const unstable = verdict.unstable ?? []
    if (unstable.length || verdict.more.unstable)
      fail(
        'unstable',
        `tests known to be unstable failed in verification: ${list(unstable, verdict.more.unstable ?? 0)}`,
      )
    if (verdict.baseChecks.length || verdict.more.baseChecks)
      fail(
        'base_checks',
        `the change fails with the base commit's checks: ${list(verdict.baseChecks, verdict.more.baseChecks ?? 0)}`,
      )
  }
  if (input.ci?.state === 'failed')
    fail('ci', `CI fails on the head: ${list(input.ci.failing) || 'a check'}`)
  const unread = input.unread ? `: ${input.unread}` : ''
  if (input.review === null)
    fail(
      'review',
      unread
        ? `the second reader did not read the head${unread}`
        : 'the second reader has not read the head',
    )
  else if (input.review === 'concerns') fail('review', 'the second reader raised concerns')
  else if (input.review === 'error') fail('review', 'the second reader could not read the change')
  if (input.deep === 'unknown')
    fail('review', 'whether the change touches a path of review.deep could not be told')
  else if (input.deep === 'off')
    fail(
      'review',
      'the head touches a path of review.deep, but the second reader is off (review.enabled: false), so the deep reader never reads it',
    )
  else if (input.deep === null)
    fail(
      'review',
      unread
        ? `the deep reader did not read the head${unread}`
        : 'the deep reader has not read the head',
    )
  else if (input.deep === 'concerns') fail('review', 'the deep reader raised concerns')
  else if (input.deep === 'error') fail('review', 'the deep reader could not read the change')
  if (input.proven?.length)
    fail(
      'review',
      `${input.proven.length === 1 ? 'a finding proven by a test is' : `${input.proven.length} findings proven by a test are`} open at the head (the test does not pass there): ${list(input.proven)}`,
    )
  if (input.changes === null) fail('diff', 'the files the change touches could not be read')
  else {
    const packages = [...new Set(input.alerts.map((a) => `${a.ecosystem}:${a.package}`))]
    const [first] = input.alerts
    if (!first || packages.length > 1)
      fail('diff', 'the alerts of the task are not of exactly one package')
    else if (!current) {
      // verification already failed: no lockfiles of this commit to hold the change against
    } else if (!current.lockfiles)
      fail('diff', 'the verdict records no lockfiles the resolved-version check read')
    else {
      const problems = bumpProblems({
        ecosystem: first.ecosystem,
        package: first.package,
        manifests: [...new Set(input.alerts.map((a) => a.manifest))],
        lockfiles: current.lockfiles,
        changes: input.changes,
      })
      if (problems.length)
        fail('diff', `the change does more than bump ${first.package}: ${problems.join('; ')}`)
    }
  }
  if (current && !steps.some((st) => st.to !== null))
    fail(
      'version_changed',
      current.steps
        ? 'no resolved version moved to another one from base to head (a stale alert, or the package removed)'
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

import type { AutoMergeGate, CiStatus } from './forge.js'
import { type MergeDecision, stepText } from './merge-decision.js'
import type { SecuritySettings } from './security.js'

/*
 * Acting on a merge decision (#164, #89): when `mergeDecision` says a security task's pull request
 * may merge without a human, the factory marks the draft ready for review and enables GitHub's
 * auto-merge (squash) on it, for the head the decision is of. It never merges itself: branch
 * protection and its required checks stay the last gate. Pure: what to do, and what the timeline
 * says; `sync.ts` reads and calls the forge.
 *
 * Before enabling, the repository must allow auto-merge, and the branch the pull request merges
 * into must require at least one status check (classic protection or a ruleset). A CI reading of
 * `passed` can come before the required checks exist (an early CLA status), so each required
 * check must also have passed on the head; until then the factory waits.
 */

export type AutoMergeStep =
  /** a setting is missing: the pull request stays with a human */
  | { action: 'refuse'; why: string }
  /** the required checks have not all passed on the head yet */
  | { action: 'wait'; why: string }
  | { action: 'enable'; required: string[] }

/** What to do with a pull request whose decision is `merge`, given the repository's settings and CI on its head. */
export function autoMergeStep(gate: AutoMergeGate, ci: CiStatus): AutoMergeStep {
  if (gate.allowed !== true) return { action: 'refuse', why: gate.allowed }
  if (typeof gate.required === 'string') return { action: 'refuse', why: gate.required }
  if (!ci.passed || ci.partial)
    return { action: 'refuse', why: 'the CI reading does not name the checks that passed' }
  const passed = new Set(ci.passed)
  const open = gate.required.filter((c) => !passed.has(c))
  if (open.length)
    return {
      action: 'wait',
      why: `required checks of ${gate.branch} have not passed on the head yet: ${open.join(', ')}`,
    }
  return { action: 'enable', required: gate.required }
}

const at = (number: number, head: string) => `on PR #${number} at ${head.slice(0, 7)}`

export const ENABLED = 'auto-merge enabled'
export const DISABLED = 'auto-merge disabled'

/** the timeline once auto-merge is on: what allowed it, and what GitHub still waits for */
export function enabledText(o: {
  repo: string
  number: number
  head: string
  settings: Pick<SecuritySettings, 'merge_only'>
  decision: MergeDecision
  branch: string
  required: string[]
  readied: boolean
}): string {
  const setting = `tiller.yaml factory.repos.${o.repo}.security.merge is auto, merge_only allows ${o.settings.merge_only.join(', ')}`
  return [
    `${ENABLED} ${at(o.number, o.head)} (squash): ${setting}`,
    `- merge decision: may merge without a human (${o.decision.steps.map(stepText).join(', ')})`,
    ...(o.readied ? ['- marked ready for review'] : []),
    `- GitHub merges it once the branch protection of ${o.branch} is satisfied; required checks: ${o.required.join(', ')}`,
  ].join('\n')
}

export const refusedText = (number: number, head: string, why: string) =>
  `auto-merge refused ${at(number, head)}: ${why}; the pull request stays a draft, a human merges`

export const waitText = (number: number, head: string, why: string) =>
  `auto-merge waits ${at(number, head)}: ${why}`

export const NOT_ENABLED = 'auto-merge not enabled'
export const notEnabledText = (number: number, head: string, why: string) =>
  `${NOT_ENABLED} ${at(number, head)}: GitHub refused (${why}); a human merges`

export const notEnabledPrefix = (number: number, head: string) =>
  `${NOT_ENABLED} ${at(number, head)}:`

/** `head` = the commit auto-merge was enabled for */
export const disabledText = (number: number, head: string, why: string) =>
  `${DISABLED} ${at(number, head)}: ${why}`

export const disabledPrefix = (number: number, head: string) => `${DISABLED} ${at(number, head)}:`

/**
 * The head at which the factory enabled auto-merge on pull request `number` and has not
 * turned it off since, from its own timeline entries; undefined = none. Auto-merge a human
 * enabled is not the factory's to turn off.
 */
export function enabledAt(
  events: { actor: string; text: string | null | undefined }[],
  number: number,
): string | undefined {
  const mine = new RegExp(`^(${ENABLED}|${DISABLED}) on PR #${number} at (\\w+)`)
  for (const e of [...events].reverse()) {
    if (e.actor !== 'factory' || !e.text) continue
    const m = mine.exec(e.text)
    if (m) return m[1] === ENABLED ? m[2] : undefined
  }
  return undefined
}

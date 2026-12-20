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
 * Before enabling, the repository must allow auto-merge and squash merges, and the branch the
 * pull request merges into must require at least one status check (classic protection or a
 * ruleset). A CI reading of `passed` can come before the required checks exist (an early CLA
 * status), so each required check must also have passed on the head; until then the factory
 * waits. A pull request GitHub could merge at once (merge state CLEAN or UNSTABLE) gets no
 * auto-merge (GitHub refuses it): it is marked ready and left to a human with one comment.
 *
 * What the factory did is on its timeline, and that is how it knows auto-merge is its own: an
 * `enabling` entry before GitHub is asked, so a crash in between never leaves the factory's
 * auto-merge looking like a human's. Auto-merge a human turned off on GitHub is never turned on
 * again on that pull request.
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
  if (gate.squash !== true) return { action: 'refuse', why: gate.squash }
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
const setting = (repo: string, s: Pick<SecuritySettings, 'merge_only'>) =>
  `tiller.yaml factory.repos.${repo}.security.merge is auto, merge_only allows ${s.merge_only.join(', ')}`
const humanMerges = (draft: boolean) =>
  draft ? 'the pull request stays a draft, a human merges' : 'a human merges'

const ENABLING = 'enabling auto-merge'
const ENABLED = 'auto-merge enabled'
const DISABLED = 'auto-merge disabled'
const NOT_ENABLED = 'auto-merge not enabled'
const INTERRUPTED = 'auto-merge not confirmed'
const UNREACHED = 'auto-merge could not reach GitHub'

/** times GitHub may not be reached while asking for auto-merge at one head before a human takes it */
export const MAX_UNREACHED = 3
const HUMAN_OFF = 'auto-merge turned off on GitHub'
const LEFT = 'merge decision: merge; GitHub has nothing to wait for, left to a human'

/** written before GitHub is asked: from here on a crash leaves the factory's auto-merge known as its own */
export const enablingText = (number: number, head: string) =>
  `${ENABLING} ${at(number, head)}: asking GitHub`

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
  return [
    `${ENABLED} ${at(o.number, o.head)} (squash): ${setting(o.repo, o.settings)}`,
    `- merge decision: may merge without a human (${o.decision.steps.map(stepText).join(', ')})`,
    ...(o.readied ? ['- marked ready for review'] : []),
    `- GitHub merges it once the branch protection of ${o.branch} is satisfied; required checks: ${o.required.join(', ')}`,
  ].join('\n')
}

/**
 * The factory stopped after asking, and GitHub shows auto-merge on: recorded as on, so that a
 * later switch-off on GitHub is someone's, not an interruption (an `enabled` entry)
 */
export const confirmedText = (number: number, head: string) =>
  `${ENABLED} ${at(number, head)}: GitHub shows it on; the factory had stopped before its answer was recorded`

/** `draft`: the pull request is still a draft */
export const refusedText = (number: number, head: string, why: string, draft: boolean) =>
  `auto-merge refused ${at(number, head)}: ${why}; ${humanMerges(draft)}`

export const waitText = (number: number, head: string, why: string) =>
  `auto-merge waits ${at(number, head)}: ${why}`

/** `draft`: the pull request is still a draft (it was not marked ready before GitHub refused) */
export const notEnabledText = (number: number, head: string, why: string, draft: boolean) =>
  `${NOT_ENABLED} ${at(number, head)}: GitHub refused (${why}); ${humanMerges(draft)}`

/**
 * GitHub was not reached before auto-merge was asked for (reading the pull request, marking it
 * ready): nothing changed, tried again on the next sync. `n` = how often at this head.
 */
export const unreachedText = (number: number, head: string, why: string, n: number) =>
  `${UNREACHED} ${at(number, head)}: ${why}; tried again on the next sync (${n} of ${MAX_UNREACHED})`

/** GitHub could not be reached {@link MAX_UNREACHED} times at this head: a human takes it */
export const unreachableText = (number: number, head: string, why: string, draft: boolean) =>
  `${NOT_ENABLED} ${at(number, head)}: could not reach GitHub ${MAX_UNREACHED} times (last: ${why}); ${humanMerges(draft)}`

/**
 * the factory asked, and no answer was recorded (it stopped, or GitHub did not answer); GitHub
 * shows auto-merge off: decided again, up to {@link MAX_UNREACHED} times at a head
 */
export const interruptedText = (number: number, head: string) =>
  `${INTERRUPTED} ${at(number, head)}: no answer from GitHub was recorded (the factory stopped, or the request failed), and auto-merge is off; decided again`

/** `head` = the commit auto-merge was enabled for */
export const disabledText = (number: number, head: string, why: string) =>
  `${DISABLED} ${at(number, head)}: ${why}`

/** auto-merge the factory enabled is off on GitHub, and the factory did not turn it off */
export const humanOffText = (number: number, head: string) =>
  `${HUMAN_OFF} ${at(number, head)}: someone turned it off; the factory does not turn auto-merge on again for this pull request, a human merges`

/** GitHub could merge the pull request at once: no auto-merge to wait with, a human merges */
export const leftText = (number: number, head: string, state: string) =>
  `${LEFT} (PR #${number} at ${head.slice(0, 7)}, merge state ${state})`

/** the comment on such a pull request, once per head */
export function leftComment(o: {
  repo: string
  head: string
  settings: Pick<SecuritySettings, 'merge_only'>
  decision: MergeDecision
  state: string
}): string {
  return [
    `Every rule of the factory's merge decision passed for ${o.head.slice(0, 8)} (${setting(o.repo, o.settings)}): ${o.decision.steps.map(stepText).join(', ')}.`,
    '',
    `GitHub has nothing left to wait for on this pull request (merge state ${o.state}), so it does not take auto-merge, and the factory never merges. A human may merge it.`,
  ].join('\n')
}

type Entry = {
  kind:
    | 'enabling'
    | 'enabled'
    | 'disabled'
    | 'not_enabled'
    | 'interrupted'
    | 'unreached'
    | 'human_off'
    | 'left'
  head: string
}

/** the factory's own auto-merge entries about pull request `number`, oldest first */
function entries(
  events: { actor: string; text?: string | null | undefined }[],
  number: number,
): Entry[] {
  const kinds: [Entry['kind'], string][] = [
    ['enabling', ENABLING],
    ['enabled', ENABLED],
    ['disabled', DISABLED],
    ['not_enabled', NOT_ENABLED],
    ['interrupted', INTERRUPTED],
    ['unreached', UNREACHED],
    ['human_off', HUMAN_OFF],
  ]
  const out: Entry[] = []
  for (const e of events) {
    if (e.actor !== 'factory' || !e.text) continue
    const left = new RegExp(`^${escapeRe(LEFT)} \\(PR #${number} at (\\w+)`).exec(e.text)
    if (left?.[1]) {
      out.push({ kind: 'left', head: left[1] })
      continue
    }
    for (const [kind, prefix] of kinds) {
      const m = new RegExp(`^${prefix} on PR #${number} at (\\w+)`).exec(e.text)
      if (m?.[1]) out.push({ kind, head: m[1] })
    }
  }
  return out
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The head at which the factory turned auto-merge on for pull request `number` and has not
 * turned it off since, from its own timeline entries; undefined = none. `confirmed` = GitHub's
 * answer was recorded (else the factory stopped while asking). Auto-merge a human enabled is not
 * the factory's to turn off.
 */
export function enabledAt(
  events: { actor: string; text?: string | null | undefined }[],
  number: number,
): { head: string; confirmed: boolean } | undefined {
  const last = entries(events, number).at(-1)
  if (last?.kind === 'enabling') return { head: last.head, confirmed: false }
  if (last?.kind === 'enabled') return { head: last.head, confirmed: true }
  return undefined
}

/**
 * How often asking for auto-merge at `head` ended without an answer from GitHub: not reached
 * before asking, or no answer to the request itself (GitHub then showed auto-merge off)
 */
export function unreachedAt(
  events: { actor: string; text?: string | null | undefined }[],
  number: number,
  head: string,
): number {
  return entries(events, number).filter(
    (e) => (e.kind === 'unreached' || e.kind === 'interrupted') && head.startsWith(e.head),
  ).length
}

/**
 * Why the factory does not turn auto-merge on at `head`: someone turned the factory's auto-merge
 * off on GitHub (never again on this pull request), or this head was already left to a human
 * (GitHub refused, nothing to wait for, or auto-merge turned off for it); undefined = it may.
 */
export function settled(
  events: { actor: string; text?: string | null | undefined }[],
  number: number,
  head: string,
): 'pull request' | 'head' | undefined {
  const all = entries(events, number)
  if (all.some((e) => e.kind === 'human_off')) return 'pull request'
  const final = new Set<Entry['kind']>(['disabled', 'not_enabled', 'left'])
  if (all.some((e) => final.has(e.kind) && head.startsWith(e.head))) return 'head'
  return undefined
}

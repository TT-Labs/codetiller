import { autoMergeOfText } from './event-cause.js'
import type { AutoMergeEvent, AutoMergeGate, CiStatus, PrComment, PrReview } from './forge.js'
import { type MergeDecision, stepText } from './merge-decision.js'
import {
  type AutoMergeCause,
  detailOf,
  type EventCause,
  type EventDetail,
  isAutoMergeCause,
  knownCause,
  type Said,
  sameHead,
} from './model.js'
import type { SecuritySettings } from './security.js'

/*
 * Acting on a merge decision (#164, #89): when `mergeDecision` says a security task's pull request
 * may merge without a human, the factory marks the draft ready for review and enables GitHub's
 * auto-merge (squash) on it, for the head the decision is of. It never merges itself: branch
 * protection and its required checks stay the last gate. Pure: what to do, and what the timeline
 * says; `merge-switch.ts` reads and calls the forge.
 *
 * Before enabling, the repository must allow auto-merge and squash merges, and the branch the
 * pull request merges into must require at least one status check (classic protection or a
 * ruleset). A CI reading of `passed` can come before the required checks exist (an early CLA
 * status), so each required check must also have passed on the head; until then the factory
 * waits. A pull request GitHub could merge at once (merge state CLEAN or UNSTABLE) gets no
 * auto-merge (GitHub refuses it): it is marked ready and left to a human with one comment.
 *
 * What the factory did is on its timeline, and that is how it knows auto-merge is its own (by the
 * cause and detail of each entry, `auto_merge_*`, never its words): an `enabling` entry before GitHub is asked, so a crash in between never leaves the factory's
 * auto-merge looking like a human's. Auto-merge a human turned off on GitHub is never turned on
 * again on that pull request.
 *
 * A human on the pull request takes it over (#89): a comment or review by an account that is not
 * a bot and not the factory's, or a head the factory did not push. The factory then turns its
 * auto-merge off, says so on the timeline, and never turns auto-merge on again for that task. The
 * one comment that takes nothing over is the command `/tiller park` or `/tiller unpark` (`parkingOf`).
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

type Kind = AutoMergeCause extends `auto_merge_${infer K}` ? K : never

/**
 * One entry about the factory's auto-merge: `<words> on PR #<n> at <head>` and what follows, with
 * its cause, the pull request and the head. `more`: the values `rest` names, where it names any.
 */
function autoMergeEvent(
  kind: Kind,
  number: number,
  head: string,
  rest: string,
  more: { reason?: string; draft?: boolean } = {},
): Said<AutoMergeCause> {
  const text = `${WORDS[kind]}${at(number, head)}${rest}`
  return { text, cause: `auto_merge_${kind}`, detail: { pr: number, head, ...more } }
}

const at = (number: number, head: string) => `PR #${number} at ${head.slice(0, 7)}`
const setting = (repo: string, s: Pick<SecuritySettings, 'merge_only'>) =>
  `tiller.yaml factory.repos.${repo}.security.merge is auto, merge_only allows ${s.merge_only.join(', ')}`
const humanMerges = (draft: boolean) =>
  draft ? 'the pull request stays a draft, a human merges' : 'a human merges'

/** how the entry of each kind begins, up to `PR #<n> at <head>` */
const WORDS: Record<Kind, string> = {
  enabling: 'enabling auto-merge on ',
  enabled: 'auto-merge enabled on ',
  disabled: 'auto-merge disabled on ',
  not_enabled: 'auto-merge not enabled on ',
  interrupted: 'auto-merge not confirmed on ',
  unreached: 'auto-merge could not reach GitHub on ',
  human_off: 'auto-merge turned off on GitHub on ',
  human: 'auto-merge stays off on ',
  left: 'merge decision: merge; GitHub has nothing to wait for, left to a human (',
  refused: 'auto-merge refused on ',
  waits: 'auto-merge waits on ',
  parked: 'auto-merge off while parked on ',
}

/** times GitHub may not be reached while asking for auto-merge at one head before a human takes it */
export const MAX_UNREACHED = 3

/** written before GitHub is asked: from here on a crash leaves the factory's auto-merge known as its own */
export const enablingEvent = (number: number, head: string) =>
  autoMergeEvent('enabling', number, head, ': asking GitHub')

/** the timeline once auto-merge is on: what allowed it, and what GitHub still waits for */
export function enabledEvent(o: {
  repo: string
  number: number
  head: string
  settings: Pick<SecuritySettings, 'merge_only'>
  decision: MergeDecision
  branch: string
  required: string[]
  readied: boolean
}) {
  const rest = [
    ` (squash): ${setting(o.repo, o.settings)}`,
    `- merge decision: may merge without a human (${o.decision.steps.map(stepText).join(', ')})`,
    ...(o.readied ? ['- marked ready for review'] : []),
    `- GitHub merges it once the branch protection of ${o.branch} is satisfied; required checks: ${o.required.join(', ')}`,
  ].join('\n')
  return autoMergeEvent('enabled', o.number, o.head, rest)
}

/**
 * The factory stopped after asking, and GitHub shows auto-merge on: recorded as on, so that a
 * later switch-off on GitHub is someone's, not an interruption (an `enabled` entry)
 */
export const confirmedEvent = (number: number, head: string) =>
  autoMergeEvent(
    'enabled',
    number,
    head,
    ': GitHub shows it on; the factory had stopped before its answer was recorded',
  )

/** `draft`: the pull request is still a draft */
export const refusedEvent = (number: number, head: string, why: string, draft: boolean) =>
  autoMergeEvent('refused', number, head, `: ${why}; ${humanMerges(draft)}`, { reason: why, draft })

export const waitEvent = (number: number, head: string, why: string) =>
  autoMergeEvent('waits', number, head, `: ${why}`, { reason: why })

/** `draft`: the pull request is still a draft (it was not marked ready before GitHub refused) */
export const notEnabledEvent = (number: number, head: string, why: string, draft: boolean) =>
  autoMergeEvent('not_enabled', number, head, `: GitHub refused (${why}); ${humanMerges(draft)}`, {
    reason: why,
    draft,
  })

/**
 * GitHub was not reached before auto-merge was asked for (reading the pull request, marking it
 * ready): nothing changed, tried again on the next sync. `n` = how often at this head.
 */
export const unreachedEvent = (number: number, head: string, why: string, n: number) =>
  autoMergeEvent(
    'unreached',
    number,
    head,
    `: ${why}; tried again on the next sync (${n} of ${MAX_UNREACHED})`,
    { reason: why },
  )

/** GitHub could not be reached {@link MAX_UNREACHED} times at this head: a human takes it */
export const unreachableEvent = (number: number, head: string, why: string, draft: boolean) =>
  autoMergeEvent(
    'not_enabled',
    number,
    head,
    `: could not reach GitHub ${MAX_UNREACHED} times (last: ${why}); ${humanMerges(draft)}`,
    { reason: why, draft },
  )

/**
 * the factory asked, and no answer was recorded (it stopped, or GitHub did not answer); GitHub
 * shows auto-merge off: decided again, up to {@link MAX_UNREACHED} times at a head
 */
export const interruptedEvent = (number: number, head: string) =>
  autoMergeEvent(
    'interrupted',
    number,
    head,
    ': no answer from GitHub was recorded (the factory stopped, or the request failed), and auto-merge is off; decided again',
  )

/** `head` = the commit auto-merge was enabled for */
export const disabledEvent = (number: number, head: string, why: string) =>
  autoMergeEvent('disabled', number, head, `: ${why}`, { reason: why })

/**
 * A person parked the task: the factory turned its auto-merge off. Not a `disabled` entry, which
 * settles the head for good: once unparked, the same head is decided anew.
 */
export const parkedOffEvent = (number: number, head: string) =>
  autoMergeEvent(
    'parked',
    number,
    head,
    ': a person parked the task and the factory turned its auto-merge off; decided anew once the task is unparked',
  )

/** auto-merge the factory enabled is off on GitHub, and the factory did not turn it off */
export const humanOffEvent = (number: number, head: string, who = 'someone') =>
  autoMergeEvent(
    'human_off',
    number,
    head,
    `: ${who} turned it off; the factory does not turn auto-merge on again for this pull request, a human merges`,
  )

/**
 * A human is on the pull request (`why`: who commented or reviewed, or the head the factory did not
 * push): `turnedOff` = the factory's auto-merge was on and the factory turned it off
 */
export const humanEvent = (number: number, head: string, why: string, turnedOff: boolean) =>
  autoMergeEvent(
    'human',
    number,
    head,
    `: ${why}; ${turnedOff ? 'the factory turned its auto-merge off and does not turn it on again' : 'the factory does not turn auto-merge on'} for this task, a human merges`,
    { reason: why },
  )

/**
 * The factory asked for auto-merge at `head`, no answer was recorded, GitHub shows it off, and
 * whether someone turned it off could not be told (`why`): not asked again for this head
 */
export const unsureEvent = (number: number, head: string, why: string, draft: boolean) =>
  autoMergeEvent(
    'not_enabled',
    number,
    head,
    `: no answer from GitHub was recorded and auto-merge is off; ${why}, so the factory does not ask again; ${humanMerges(draft)}`,
    { reason: why, draft },
  )

/** GitHub could merge the pull request at once: no auto-merge to wait with, a human merges */
export const leftEvent = (number: number, head: string, state: string) =>
  autoMergeEvent('left', number, head, `, merge state ${state})`)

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
  kind: Exclude<Kind, 'refused' | 'waits'>
  /** undefined = not known, on an entry that cannot be read (its kind is `human`) */
  pr?: number
  head: string
  /** when the entry was written (ISO) */
  at?: string | undefined
}

type Event = {
  actor: string
  text?: string | null | undefined
  cause?: EventCause | null | undefined
  detail?: EventDetail | null | undefined
  at?: string | undefined
}

/**
 * The factory's own auto-merge entries, oldest first, each read on its own: by its cause, else (an
 * entry without one, from a build before causes) by its text. It fails closed: an entry whose
 * detail is missing or does not fit, or whose `auto_merge_*` cause this build does not know, counts
 * as a human's takeover. A refusal and a wait decide nothing and are left out.
 */
function entries(events: Event[]): Entry[] {
  return events.flatMap((e): Entry[] => {
    if (e.actor !== 'factory') return []
    const said = knownCause(e.cause) ? e : autoMergeOfText(e.text)
    if (!isAutoMergeCause(said?.cause)) return []
    const detail = detailOf(said, said.cause)
    if (!detail) return [{ kind: 'human', head: '', at: e.at }]
    const kind = said.cause.slice('auto_merge_'.length) as Kind
    if (kind === 'refused' || kind === 'waits') return []
    return [{ kind, pr: detail.pr, head: detail.head, at: e.at }]
  })
}

/** those about pull request `number`, and those that do not say which */
const entriesOf = (events: Event[], number: number) =>
  entries(events).filter((e) => e.pr === undefined || e.pr === number)

/**
 * The head at which the factory turned auto-merge on for pull request `number` and has not
 * turned it off since, from its own timeline entries; undefined = none. `confirmed` = GitHub's
 * answer was recorded (else the factory stopped while asking). Auto-merge a human enabled is not
 * the factory's to turn off. An entry that cannot be read says nothing here: it keeps auto-merge
 * from being turned on again ({@link tookOver}), but what the factory turned on before it is still
 * the factory's to turn off.
 */
export function enabledAt(
  events: Event[],
  number: number,
): { head: string; confirmed: boolean; since?: string | undefined } | undefined {
  const all = entries(events).filter((e) => e.pr === number)
  const last = all.at(-1)
  // the `enabling` entry this auto-merge began with: GitHub's events about it come after it
  const since = all.findLast((e) => e.kind === 'enabling')?.at
  if (last?.kind === 'enabling') return { head: last.head, confirmed: false, since }
  if (last?.kind === 'enabled') return { head: last.head, confirmed: true, since }
  return undefined
}

/**
 * How often asking for auto-merge at `head` ended without an answer from GitHub: not reached
 * before asking, or no answer to the request itself (GitHub then showed auto-merge off)
 */
export function unreachedAt(events: Event[], number: number, head: string): number {
  return entriesOf(events, number).filter(
    (e) => (e.kind === 'unreached' || e.kind === 'interrupted') && sameHead(head, e.head),
  ).length
}

/** a human on a pull request of this task took it over: auto-merge is never turned on again for the task */
export const tookOver = (events: Event[]) => entries(events).some((e) => e.kind === 'human')

/**
 * Why the factory does not turn auto-merge on at `head`: a human took the task over, or someone
 * turned the factory's auto-merge off on GitHub (never again on this pull request), or this head
 * was already left to a human (GitHub refused, nothing to wait for, or auto-merge turned off for
 * it; not when it was turned off because the task was parked); undefined = it may.
 */
export function settled(
  events: Event[],
  number: number,
  head: string,
): 'pull request' | 'head' | undefined {
  if (tookOver(events)) return 'pull request'
  const all = entriesOf(events, number)
  if (all.some((e) => e.kind === 'human_off')) return 'pull request'
  const final = new Set<Entry['kind']>(['disabled', 'not_enabled', 'left'])
  if (all.some((e) => final.has(e.kind) && sameHead(head, e.head))) return 'head'
  return undefined
}

/** Whether a comment or review is a person's: not a bot's, not by `self` (the factory's account). */
export const byPerson =
  (self: string | undefined) =>
  (v: { author: string; bot?: boolean }): boolean =>
    v.author !== '' && v.bot !== true && !v.author.endsWith('[bot]') && v.author !== self

/**
 * A human on the pull request, in words, or undefined: a comment or review by an account that is
 * neither a bot nor `self` (the account that opened the pull request: the factory's), else a head
 * the factory did not push (`pushed` false; undefined = could not be told, not taken as a push).
 * A head someone else pushed comes first, then the oldest comment, then the oldest review.
 */
export function humanOnPr(o: {
  head: string
  pushed: boolean | undefined
  self: string | undefined
  comments: PrComment[]
  reviews: PrReview[]
}): string | undefined {
  if (o.pushed === false) return `the head ${o.head.slice(0, 7)} was not pushed by the factory`
  const person = byPerson(o.self)
  const c = o.comments.find(person)
  if (c)
    return c.source === 'review'
      ? `${c.author} commented on the diff (comment ${c.id})`
      : `${c.author} commented on the pull request (comment ${c.id})`
  const r = o.reviews.find(person)
  if (r)
    return `${r.author} reviewed the pull request (${r.state.toLowerCase().replace(/_/g, ' ')})`
  return undefined
}

/** how far GitHub's clock may be behind the factory's when its events are matched to an entry */
const SKEW_MS = 2 * 60 * 1000

/**
 * The factory asked for auto-merge (its `enabling` entry written at `since`), no answer was
 * recorded, and GitHub shows auto-merge off. From GitHub's auto-merge events on the pull request
 * (undefined = not read):
 * - `human`: after the entry, a person (not a bot, not `self`) turned auto-merge off;
 * - `retry`: GitHub shows no auto-merge event after the entry: it never turned it on, asked again;
 * - `unsure`: anything else (events not read, turned on and off by no person anyone can name):
 *   the head is left to a human, never asked again, so that no one's switch-off is undone.
 */
export function unconfirmedOff(
  events: AutoMergeEvent[] | undefined,
  since: string | undefined,
  self: string | undefined,
): { verdict: 'human'; actor: string } | { verdict: 'retry' } | { verdict: 'unsure'; why: string } {
  if (!events) return { verdict: 'unsure', why: "GitHub's auto-merge events could not be read" }
  if (!events.length) return { verdict: 'retry' }
  const from = since ? Date.parse(since) - SKEW_MS : Number.NaN
  if (Number.isNaN(from))
    return { verdict: 'unsure', why: 'when the factory asked is not on the timeline' }
  const after = events.filter((e) => Date.parse(e.at) >= from)
  const person = after.find(
    (e) => e.kind === 'disabled' && e.actor !== null && !e.bot && e.actor !== self,
  )
  if (person?.actor) return { verdict: 'human', actor: person.actor }
  if (!after.length) return { verdict: 'retry' }
  const seen = after.map((e) => `${e.kind} by ${e.actor ?? 'nobody GitHub names'}`).join(', ')
  return { verdict: 'unsure', why: `GitHub shows auto-merge ${seen} since the factory asked` }
}

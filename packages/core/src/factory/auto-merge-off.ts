import {
  confirmedEvent,
  disabledEvent,
  enabledAt,
  humanOffEvent,
  interruptedEvent,
  unconfirmedOff,
  unsureEvent,
} from './auto-merge.js'
import type { FactoryBase } from './base.js'
import type { PrStatus } from './forge.js'
import type { WorkItem } from './model.js'

/*
 * Turning off the auto-merge the factory turned on (`auto-merge.ts` has the rules and the words):
 * before delivery pushes another commit, as a run starts, and where a sync finds it off on GitHub.
 */

/**
 * Auto-merge the factory enabled was for the commit it was enabled at (`auto-merge.ts`): before
 * another commit is pushed it is turned off, else GitHub could merge a commit no decision is
 * of. If it cannot be turned off, nothing is pushed. Also when a run is queued or starts on the
 * task (`why`): the run may push a commit, and the head is the agent's again until then.
 */
export async function autoMergeOff(
  base: FactoryBase,
  item: WorkItem,
  runId: string | undefined,
  why = 'a new commit is pushed; the new head is decided anew',
) {
  const { forge } = base.deps
  const pr = base.items.pulls.pr(item.id)
  const mine = pr && enabledAt(base.items.events(item.id), pr.number)
  if (!pr || !mine || !forge?.disableAutoMerge) return
  const status = await forge.status(item.repo, pr.number)
  // the factory stopped while asking, and GitHub turned it on: recorded as on before it is off
  if (!mine.confirmed && status.autoMerge === true) {
    base.items.say(item.id, 'pr', confirmedEvent(pr.number, mine.head), runId)
    mine.confirmed = true
  }
  // already off on GitHub: someone turned it off (recorded, never on again for this PR), or the
  // factory stopped while asking (and whether someone turned it off is read from GitHub)
  if (status.autoMerge === false) {
    if (mine.confirmed) base.items.say(item.id, 'pr', humanOffEvent(pr.number, mine.head), runId)
    else await settleUnconfirmed(base, item, pr.number, mine, status, runId)
    return
  }
  await forge.disableAutoMerge(item.repo, pr.number)
  base.items.say(item.id, 'pr', disabledEvent(pr.number, mine.head, why), runId)
}

/**
 * The factory asked for auto-merge at `mine.head`, no answer was recorded, and GitHub shows it
 * off. GitHub's auto-merge events since the `enabling` entry tell what happened
 * (`unconfirmedOff`): a person turned it off (recorded as a switch-off on GitHub: never on again
 * for this pull request), GitHub never turned it on (`auto-merge not confirmed`: decided again),
 * or it cannot be told (the head is left to a human rather than undo someone's switch-off).
 */
export async function settleUnconfirmed(
  base: FactoryBase,
  item: WorkItem,
  number: number,
  mine: { head: string; since?: string | undefined },
  status: PrStatus,
  runId?: string,
): Promise<'human' | 'retry' | 'unsure'> {
  const { forge } = base.deps
  const events = forge?.autoMergeEvents
    ? await forge.autoMergeEvents(item.repo, number).catch((e: Error) => {
        base.log(`${item.id}: auto-merge events of PR #${number} not read: ${e.message}`)
        return undefined
      })
    : undefined
  const v = unconfirmedOff(events, mine.since, status.author)
  const said =
    v.verdict === 'human'
      ? humanOffEvent(number, mine.head, v.actor)
      : v.verdict === 'unsure'
        ? unsureEvent(number, mine.head, v.why, status.draft !== false)
        : interruptedEvent(number, mine.head)
  base.items.say(item.id, 'pr', said, runId)
  if (v.verdict !== 'retry') base.log(`${item.id}: ${said.text}`)
  return v.verdict
}

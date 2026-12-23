import { UserError } from '../util/errors.js'
import type { FactoryBase } from './base.js'
import { UpdateRefused } from './base-merge.js'
import type { BranchOps } from './branch-ops.js'
import type { ParkedRecord, WorkItems } from './items.js'
import { autoMergeOffParked } from './merge-switch.js'
import type { ParkedHow, Said, UnparkUpdate, WorkItem } from './model.js'

/** Who parks or unparks a task, and where they asked for it. */
export interface ParkedFrom {
  how: ParkedHow
  /** who: as the authenticating proxy named them, or the comment's GitHub account */
  person?: string | undefined
}

/** What parking did. */
export interface Parked {
  /** in words, for whoever asked */
  text: string
  /** the factory's own auto-merge could not be turned off now: why, and what happens */
  warning?: string
}

/** the factory's auto-merge is still on after a park, in words fit for a pull request */
export const STILL_ON =
  "GitHub's auto-merge is still on: it could not be turned off. Every sync tries again; until then GitHub may merge the pull request"

/**
 * The update an unpark needs failed: the task is still parked. `why` is git's or GitHub's own words,
 * which may name paths of the host: for the timeline and whoever runs the factory, not for a pull
 * request.
 */
export class StaysParkedError extends UserError {
  constructor(id: string, why: string) {
    super(`${id} stays parked, its update failed: ${why}`)
  }
}

/** What unparking did. */
export interface Unparked {
  /**
   * `current` = nothing to bring in; `merged`, `conflict` = the update it made
   * (`BranchOps.update`); `needed` = no update ran: a person updates the task later
   */
  update: UnparkUpdate
  /** in words, for whoever asked; with `needed`, how and when to update */
  text: string
  /** settles when the factory's part of the update (verify and push of a clean merge) is over */
  done: Promise<void>
}

/** by whom a task was parked, in words; without a name, from where */
export const parkedBy = ({ person, how }: Pick<ParkedRecord, 'person' | 'how'>): string => {
  if (how === 'pr') return `by ${person ? `${person} in ` : ''}a comment on the pull request`
  if (person) return `by ${person}`
  return how === 'cli' ? 'from the command line' : 'from the dashboard'
}

/** the person of a comment is in the words, as for every command on the pull request */
const from = ({ how, person }: ParkedFrom) =>
  how === 'pr' ? ` (PR comment by ${person || 'someone'})` : ''

/** the timeline entry of a task a person parked */
export const parkedEvent = (by: ParkedFrom): Said<'parked'> => ({
  text: `parked${from(by)}: overlapping tasks do not wait for it, and the factory keeps its auto-merge off`,
  cause: 'parked',
  detail: { how: by.how, person: by.person || null },
})

/** the timeline entry of a task a person unparked; `what` = the update, or what is left to do */
export const unparkedEvent = (
  by: ParkedFrom,
  update: UnparkUpdate,
  what: string,
): Said<'unparked'> => ({
  text: `unparked${from(by)}: ${what}`,
  cause: 'unparked',
  detail: { how: by.how, person: by.person || null, update },
})

const UPDATED = {
  current: 'nothing to update, it is on the current base branch',
  merged:
    'the base branch is merged in without conflicts; the result is verified, and pushed when it passes',
  conflict: 'the base branch is merged in with conflicts, which the agent resolves in its next run',
} as const

/**
 * A person parks a task: a switch on it, not a state. While parked it holds no overlapping task back
 * and is not named by one (`overlap.ts`), and the factory keeps its own auto-merge off
 * (`merge-switch.ts`). Nothing else changes: runs, updates and CI go on, and a merge on GitHub
 * completes the task. Not offered through MCP: like the overlap wait, it is a person's to lift.
 */
export class Parking {
  private readonly items: WorkItems
  /** tasks whose unparking is under way in this process */
  private readonly unparking = new Set<string>()

  constructor(
    private readonly base: FactoryBase,
    private readonly branchOps: BranchOps,
  ) {
    this.items = base.items
  }

  /** Why the task cannot be parked: it holds no one; undefined = it can. */
  private refusal(item: WorkItem): string | undefined {
    if (done(item))
      return `${item.id} is ${item.state}: it holds no other task back, there is nothing to park`
    const worked =
      item.state === 'RUNNING' ||
      item.state === 'PREFLIGHT' ||
      this.base.active.has(item.id) ||
      this.items.runs(item.id).length > 0 ||
      this.items.pulls.pr(item.id) !== undefined
    return worked
      ? undefined
      : `${item.id} has not run yet: it holds no other task back, there is nothing to park`
  }

  /** the task may be parked, and is not */
  parkable(item: WorkItem): boolean {
    return this.refusal(item) === undefined && !this.items.parked(item.id)
  }

  /**
   * Recorded first, then the factory's own auto-merge is turned off: a sync at the same time sees
   * the task parked and turns nothing on. When GitHub does not take the switch-off the task is
   * parked all the same, the `warning` says so and every sync tries again. A task that is parked
   * already stays as it was (since when, by whom); its auto-merge is looked at again.
   */
  async park(id: string, by: ParkedFrom): Promise<Parked> {
    const item = this.base.mustGet(id)
    // the state read under the write lock: another process that ends the task takes the row with it
    const fresh = this.items.store.db
      .transaction(() => {
        const why = this.refusal(this.base.mustGet(id))
        if (why) throw new UserError(why)
        if (!this.items.setParked(id, by.how, by.person)) return false
        this.say(id, by, parkedEvent(by))
        return true
      })
      .immediate()
    if (fresh) {
      this.base.log(`${id}: parked`)
      // what it held back may start now
      this.base.kick()
    }
    const text = fresh
      ? `${id} is parked: overlapping tasks do not wait for it`
      : `${id} is parked already: ${since(this.items.parked(id))}`
    try {
      await autoMergeOffParked(this.base, item)
      return { text }
    } catch (e) {
      const message = (e as Error).message.slice(0, 300)
      this.base.log(`${id}: parked, auto-merge not turned off: ${message}`)
      return {
        text,
        warning: `${STILL_ON} (${message})`,
      }
    }
  }

  /**
   * Tasks that ran past the parked one moved the base under it: the update a person asks for with
   * **Update** (`BranchOps.update`) runs first, and the task stays parked until that update has
   * started or found the base current. An update that fails leaves it parked, with the error. A task
   * that takes no update as it stands (it waits for a person, is queued or running, an earlier merge
   * is open) is unparked, and `text` says when and how to update it.
   */
  async unpark(id: string, by: ParkedFrom): Promise<Unparked> {
    this.base.mustGet(id)
    if (!this.items.parked(id)) throw new UserError(`${id} is not parked`)
    if (this.unparking.has(id)) throw new UserError(`${id} is being unparked already`)
    this.unparking.add(id)
    try {
      // the comment's account is no identity of the proxy: the update names none, as `/tiller update`
      const { result, done } = await this.branchOps.update(
        id,
        by.how === 'pr' ? undefined : by.person,
      )
      return this.unparked(id, by, result, UPDATED[result], done)
    } catch (e) {
      if (e instanceof UpdateRefused) return this.unparked(id, by, ...(await this.later(id, e)))
      const message = (e as Error).message.slice(0, 500)
      this.base.log(`${id}: not unparked: ${message}`)
      throw new StaysParkedError(id, message)
    } finally {
      this.unparking.delete(id)
    }
  }

  /** What is left to a person when the task as it stands takes no update. */
  private async later(id: string, e: UpdateRefused): Promise<['current' | 'needed', string]> {
    const how = `update it: \`tiller task update ${id}\`, Update on the task page, or \`/tiller update\` on the pull request`
    if (e.reason === 'unrun')
      return this.items.pulls.pr(id)
        ? [
            'needed',
            `no update ran: the factory has no workspace of it on this host. If its base branch moved on, merge that into the pull request's branch by hand, or run \`tiller task update ${id}\` where the workspace is`,
          ]
        : ['current', 'it has no work of its own to update yet']
    if (e.reason === 'elsewhere') return ['needed', `the factory cannot update it: ${e.message}`]
    if (e.reason === 'open')
      return [
        'needed',
        `it needs an update: an earlier one is still open. Queue the task (\`/tiller\` on the pull request) so that the agent finishes it, then ${how}`,
      ]
    const behind = await this.branchOps.behind(id)
    if (behind === false) return ['current', UPDATED.current]
    const when =
      e.reason === 'waits'
        ? 'It waits for a person: queue its run first (with the answer, if it asked a question), and after that run'
        : 'Once its run is over,'
    const why = behind
      ? 'it needs an update: its base branch moved on'
      : 'it may need an update: whether its base branch moved on could not be read'
    return ['needed', `${why}. ${when} ${how}`]
  }

  private unparked(
    id: string,
    by: ParkedFrom,
    update: Unparked['update'],
    what: string,
    done: Promise<void> = Promise.resolve(),
  ): Unparked {
    this.items.store.db.transaction(() => {
      if (this.items.clearParked(id)) this.say(id, by, unparkedEvent(by, update, what))
    })()
    this.base.log(`${id}: unparked (${update})`)
    return { update, text: `${id} is unparked: ${what}`, done }
  }

  /** The person's entry; `person` of an entry is the proxy's word, so a comment's author is not in it. */
  private say(id: string, by: ParkedFrom, { text, cause, detail }: Said<'parked' | 'unparked'>) {
    const person = by.how === 'pr' ? undefined : by.person
    this.items.event(id, 'human', 'state', text, { person, cause, detail })
  }
}

const done = (item: WorkItem) => item.state === 'COMPLETED' || item.state === 'CANCELLED'

const since = (p: ParkedRecord | undefined) => (p ? `since ${p.at} ${parkedBy(p)}` : 'just now')

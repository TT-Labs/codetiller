import { UserError } from '../util/errors.js'
import { byPerson } from './auto-merge.js'
import type { FactoryBase } from './base.js'
import { OpenUpdateError } from './base-merge.js'
import type { BranchOps } from './branch-ops.js'
import { branchWords } from './branches.js'
import type { FactoryDeps, PrSync } from './deps.js'
import { feedbackMessage, mayCommand, parkingOf } from './feedback.js'
import type { CiStatus, PrComment, PrReview } from './forge.js'
import type { WorkItems } from './items.js'
import type { MergeSwitch } from './merge-switch.js'
import { ciMessage } from './messages.js'
import { CLOSABLE, detailOf, QUEUEABLE, saysTheSame, type WorkItem } from './model.js'
import { type Parking, STILL_ON, StaysParkedError } from './parking.js'
import { replyOnPr } from './pr-reply.js'
import type { PrSyncState } from './pulls.js'

/** the reply to a comment that starts like the parking command and is not it (`parkingOf`) */
const HOW_TO_PARK =
  '**Not parked or unparked:** the comment has more in it than the command, so it counts as any comment by a person, and the agent does not get it. To park or unpark the task, write a new comment whose first line is exactly `/tiller park` or `/tiller unpark`. Below it there may be blank lines and one signature line that starts with `—` and has at most 80 characters.'

/** how long the CI of a repository the credential may not read is left alone */
const CI_ASK_AGAIN_MS = 60 * 60_000

/** The forge: what happens on the pull requests of the tasks (state, comments, CI) in. */
export class PullSync {
  private readonly deps: FactoryDeps
  private readonly items: WorkItems

  private syncing: Promise<PrSync> | undefined
  /** when the forge was last polled and what went wrong (for the status view) */
  lastSync: { at: string; errors: string[] } | undefined

  constructor(
    private readonly base: FactoryBase,
    private readonly mergeSwitch: MergeSwitch,
    private readonly branchOps: BranchOps,
    private readonly parking: Parking,
  ) {
    this.deps = base.deps
    this.items = base.items
  }

  /**
   * PR feedback. A `/tiller …` comment from a maintainer on a task's PR is the human
   * queuing a run with that message, each comment once. A merged PR completes the task, a closed
   * one cancels it. One failing PR doesn't block the others.
   */
  syncPrs(): Promise<PrSync> {
    this.syncing ??= this.doSync().finally(() => {
      this.syncing = undefined
    })
    return this.syncing
  }

  private async doSync(): Promise<PrSync> {
    const { forge } = this.deps
    if (!forge) throw new UserError('no forge configured (TILLER_GITHUB_TOKEN)')
    const out: PrSync = { queued: [], closed: [], errors: [] }
    const heads = new Map<string, string>()
    // asked once per pass, also when it fails: the opener's account is still known then
    let asked: Promise<string | undefined> | undefined
    let unknown = false
    const account = () => {
      asked ??= Promise.resolve(forge.account?.()).catch((e: Error) => {
        unknown = true
        this.base.log(`the factory's account not read: ${e.message}`)
        return undefined
      })
      return asked
    }
    for (const { item: listed, pr } of this.items.pulls.open()) {
      // as it is now: the list was read before the tasks ahead of this one took their time
      const item = this.items.get(listed.id) ?? listed
      // a running item is picked up on the next pass: its comments stay unseen until then
      if (item.state === 'RUNNING') continue
      try {
        const live = await forge.status(item.repo, pr.number)
        // whose words are the factory's: the account it acts as now, and the one that opened the
        // pull request (another one before the credential changed), unless a person had opened it
        const me = await account()
        const status = this.personOpened(item.id, pr.number) ? { ...live, author: me } : live
        if (status.state === 'closed') {
          const what = status.merged ? 'merged' : 'closed without merge'
          const text = `PR #${pr.number} ${what}`
          const { moves } = this.items
          const closed = status.merged
            ? moves.complete(item.id, {
                moved: () => {
                  const said = { text: `${text} → COMPLETED`, cause: 'completed' } as const
                  this.items.say(item.id, 'pr', said)
                },
                missed: () => {},
              })
            : moves.cancel(item.id, CLOSABLE, {
                moved: () => {
                  this.items.event(item.id, 'factory', 'pr', `${text} → CANCELLED`)
                },
                missed: () => {},
              })
          if (closed) {
            this.base.log(`${item.id}: PR #${pr.number} ${what}`)
            out.closed.push(item.id)
            // a part queued behind this one may start now
            this.base.kick()
          }
          continue
        }
        // behind = the branch the PR targets is no longer the commit this branch started from or
        // last merged; conflict = the forge can no longer merge it
        // a failed fetch must not keep the human's comments from being read
        const branch = this.base.branches.branchOf(item)
        const head = await this.branchOps
          .targetHead(item.repo, branch, heads)
          .catch(() => undefined)
        const before = this.items.pulls.state(item.id)?.sync
        const sync: PrSyncState | undefined = status.conflict
          ? 'conflict'
          : head === undefined
            ? undefined
            : head !== item.base_commit
              ? 'behind'
              : 'current'
        if (sync) this.items.pulls.setState(item.id, sync)
        if (sync === 'conflict' && before !== 'conflict') {
          // an update is refused while the task waits for a person (`BranchOps.update`)
          const waits = this.items.get(item.id)?.state === 'WAITING_FOR_HUMAN'
          const next = waits
            ? 'the task waits for a person: answer first, then update it to resolve the conflict'
            : 'update the task to resolve it'
          this.items.say(item.id, 'pr', {
            text: `PR #${pr.number} conflicts with ${branchWords(branch)}: ${next}`,
            cause: 'pr_conflict',
          })
        }
        // what the repository's own CI says about the commit on the PR; a failure can go back
        // to the agent (on its own with `ci.fix: auto`, else when a human asks)
        const { failed, ci } = await this.syncCi(item, pr.number, status.head)
        // security.merge: auto: a decision to merge becomes GitHub's auto-merge, never a merge;
        // without a reading only what needs none (a moved head, a switch-off on GitHub)
        let read: Promise<PrComment[]> | undefined
        const comments = () => {
          read ??= forge.comments(item.repo, pr.number)
          return read
        }
        let readReviews: Promise<PrReview[]> | undefined
        const reviews = () => {
          readReviews ??= Promise.resolve(forge.reviews?.(item.repo, pr.number) ?? [])
          return readReviews
        }
        // before auto-merge is decided: a task parked in a comment must not get it turned on first.
        // Comments that cannot be read stop the pass below, after auto-merge was looked at
        const unparked = await this.takeParking(item, pr.number, await comments().catch(() => []))
        if (unparked && !out.queued.includes(item.id)) out.queued.push(item.id)
        // unparked, and its update is under way: the rest waits for the next pass, as for a run
        if (this.items.get(item.id)?.state === 'RUNNING') continue
        // without the words of the factory's present account; the opener's are told by `status`
        const others = async () => (await comments()).filter((c) => !me || c.author !== me)
        const othersReviews = async () => (await reviews()).filter((r) => !me || r.author !== me)
        // a takeover is for good: while the factory's account is not known, a comment that may be
        // its own is no reading (nothing is recorded, nothing turned on) rather than a person's
        const sure =
          <T extends { author: string; bot?: boolean }>(read: () => Promise<T[]>) =>
          async () => {
            const all = await read()
            if (unknown && all.some(byPerson(status.author)))
              throw new Error("the factory's account is not known")
            return all
          }
        await this.mergeSwitch.autoMerge(
          item,
          pr.number,
          status,
          ci,
          sure(others),
          sure(othersReviews),
        )
        if (failed && (this.deps.ci?.fix ?? 'ask') === 'auto') {
          const sent = await this.fixCi(item.id, 'factory').catch((e: Error) => {
            this.base.log(`${item.id}: CI failure not sent to the agent: ${e.message}`)
            return false
          })
          if (sent) {
            if (!out.queued.includes(item.id)) out.queued.push(item.id)
            continue
          }
        }
        await this.noteActivity(item, status.author, await others(), othersReviews)
        for (const comment of await comments()) {
          const message = feedbackMessage(comment)
          if (!message || this.items.pulls.feedbackSeen(item.id, comment.source, comment.id))
            continue
          const ciCommand = /^(fix\s+)?ci\b[.!]?\s*(—.*)?$/is.test(message)
          const updateCommand = /^update\b[.!]?\s*(—.*)?$/is.test(message)
          // A queued task (waiting for its run, or held back by the model API's rate limit) cannot
          // take these: the command stays unseen, and so do the comments after it, until a pass
          // finds the task out of the queue. Its state now, not as the pass found it: it may have
          // been queued, or its run started, while the forge was asked.
          const now = this.items.get(item.id)?.state
          if ((ciCommand || updateCommand) && (now === 'QUEUED' || now === 'RUNNING')) break
          // `/tiller ci`: hand the failing CI checks to the agent
          if (ciCommand) {
            this.items.pulls.recordFeedback(item.id, comment.source, comment.id)
            await forge.acknowledge(item.repo, comment).catch(() => {})
            const sent = await this.fixCi(item.id, 'human').catch(async (e: Error) => {
              // a refusal is the commenter's to hear, on the PR, not a sync error
              if (!(e instanceof UserError)) throw e
              // on the pull request there is no sync to run first
              const why =
                e instanceof CiNotFailedError
                  ? "CI has not failed on this pull request's latest commit"
                  : e.message
              await replyOnPr(
                this.base,
                item,
                pr.number,
                `**CI not sent to the agent:** ${why}.\n\n— codetiller · ${item.id}`,
                undefined,
              )
              this.items.event(item.id, 'factory', 'state', `/tiller ci refused: ${why}`)
              return false
            })
            this.base.log(
              `${item.id}: /tiller ci from ${comment.author}${sent ? '' : ' → refused'}`,
            )
            if (sent && !out.queued.includes(item.id)) out.queued.push(item.id)
            break
          }
          // `/tiller update`: bring the base branch in, resolve what collides
          if (updateCommand) {
            this.items.pulls.recordFeedback(item.id, comment.source, comment.id)
            await forge.acknowledge(item.repo, comment).catch(() => {})
            const updated = await this.branchOps.update(item.id).catch(async (e: Error) => {
              // a refusal is the commenter's to hear, on the PR, not a sync error
              if (!(e instanceof UserError)) throw e
              const why =
                e instanceof OpenUpdateError
                  ? 'an earlier update is still open: its conflicts are not resolved yet. Comment `/tiller` to have the agent finish it, then `/tiller update` again for what the base branch got since.'
                  : `${e.message}.`
              await replyOnPr(
                this.base,
                item,
                pr.number,
                `**Update refused:** ${why}\n\n— codetiller · ${item.id}`,
                undefined,
              )
              this.items.event(item.id, 'factory', 'state', `update refused: ${e.message}`)
              return undefined
            })
            const result = updated?.result ?? 'refused'
            this.base.log(`${item.id}: /tiller update from ${comment.author} → ${result}`)
            if (updated && result !== 'current' && !out.queued.includes(item.id))
              out.queued.push(item.id)
            break
          }
          if (!this.takeFeedback(item.id, comment, message)) break
          this.base.log(`${item.id}: /tiller from ${comment.author} on PR #${pr.number}`)
          if (!out.queued.includes(item.id)) out.queued.push(item.id)
          // best effort: the run is queued whether or not the reaction lands
          await forge.acknowledge(item.repo, comment).catch(() => {})
        }
      } catch (e) {
        out.errors.push(`${item.id}: ${(e as Error).message}`)
        this.base.log(`pr sync ${item.id}: ${(e as Error).message}`)
      }
    }
    if (out.queued.length) this.base.kick()
    this.lastSync = { at: new Date().toISOString(), errors: out.errors }
    return out
  }

  /**
   * `/tiller park` and `/tiller unpark`, in the order they were written. Taken in any state the
   * sync looks at, also from a queued task: they queue nothing for the agent. 👀 says that one was
   * taken; what it could not do, and an update left to a person, is a reply. So is how to write the
   * command, to a comment that starts like it and has more in it. A bot's comment does nothing, also
   * when the bot may push: parking is a person's. True = an unparked
   * task's update started, or its conflicts went to the agent.
   */
  private async takeParking(
    item: WorkItem,
    number: number,
    comments: readonly PrComment[],
  ): Promise<boolean> {
    const { forge } = this.deps
    let updated = false
    for (const comment of comments) {
      const command = parkingOf(comment.body)
      if (!command || !mayCommand(comment)) continue
      if (this.items.pulls.feedbackSeen(item.id, comment.source, comment.id)) continue
      this.items.pulls.recordFeedback(item.id, comment.source, comment.id)
      if (!byPerson(undefined)(comment)) {
        this.base.log(`${item.id}: /tiller park or unpark by the bot ${comment.author}: ignored`)
        continue
      }
      const by = { how: 'pr', person: comment.author } as const
      const reply = (text: string) =>
        replyOnPr(this.base, item, number, `${text}\n\n— codetiller · ${item.id}`, undefined)
      if (command === 'unclear') {
        await reply(HOW_TO_PARK)
        this.base.log(`${item.id}: unclear /tiller park or unpark from ${comment.author}`)
        continue
      }
      await forge?.acknowledge(item.repo, comment).catch(() => {})
      try {
        if (command === 'park') {
          const { warning } = await this.parking.park(item.id, by)
          if (warning) await reply(`**Parked,** but ${STILL_ON}.`)
        } else {
          const { update, text } = await this.parking.unpark(item.id, by)
          if (update === 'needed') await reply(`**Unparked, not updated:** ${text}.`)
          else if (update !== 'current') updated = true
        }
        this.base.log(`${item.id}: /tiller ${command} from ${comment.author}`)
      } catch (e) {
        // a refusal, or an update that failed, is the commenter's to hear, not a sync error
        if (!(e instanceof UserError)) throw e
        const why =
          e instanceof StaysParkedError
            ? 'the update from the base branch failed, so the task stays parked (its timeline says why). Comment `/tiller unpark` to try again'
            : e.message
        await reply(`**Not ${command}ed:** ${why}.`)
        this.items.event(
          item.id,
          'factory',
          'state',
          `/tiller ${command} refused: ${e.message}`.slice(0, 600),
        )
      }
    }
    return updated
  }

  /** the factory adopted pull request `number`, which a person had opened */
  private personOpened(id: string, number: number): boolean {
    return this.items.events(id).some((e) => {
      const adopted = detailOf(e, 'pr_adopted')
      return adopted?.pr === number && !adopted.own
    })
  }

  /**
   * Remember when a person last wrote on the pull request of a PR_OPEN task: a comment or review by
   * an account that is neither a bot nor `self` (the factory's). It is what keeps a pull request
   * under slow review from going stale (`WorkItems.lastActivity`); the timeline gets no entry of
   * it. With nobody's word on it, that it was read is recorded all the same: only then can it go
   * stale (`overlap.ts`). Reviews are asked for only where `queue.overlap_stale_days` decides
   * something.
   */
  private async noteActivity(
    item: WorkItem,
    self: string | undefined,
    comments: readonly PrComment[],
    reviews: () => Promise<PrReview[]>,
  ) {
    const { repos } = this.base
    if (this.items.get(item.id)?.state !== 'PR_OPEN') return
    if (repos.overlapMode(item.repo) === 'off' || repos.overlapStaleDays(item.repo) === 0) return
    let whole = true
    const reviewed = await reviews().catch((e: Error) => {
      // what the comments say still counts; the next pass reads the reviews again
      this.base.log(`${item.id}: reviews not read: ${e.message}`)
      whole = false
      return []
    })
    const times = [...comments, ...reviewed]
      .filter(byPerson(self))
      .map((v) => Date.parse(v.at ?? ''))
      .filter((t) => !Number.isNaN(t))
    // half a reading does not make the pull request read for the first time
    if (!whole && !this.items.pulls.activityRead().has(item.id)) return
    const latest = times.length ? new Date(Math.max(...times)).toISOString() : null
    this.items.pulls.setActivity(item.id, latest)
  }

  /**
   * the repositories whose CI the credential may not read, and when (ms) each is asked again: a
   * permission granted meanwhile is taken up without a restart
   */
  private readonly ciUnreadable = new Map<string, number>()

  /**
   * Read the repository's CI for the commit on the PR and remember it; a change goes on the
   * timeline. `failed` when CI failed on a commit whose failure has not been handed to the
   * agent (never with `ci.fix: off`); `ci` = the reading, when there is one. With `ci.fix: off`
   * CI is read only for a task whose merge `security.merge: auto` decides.
   */
  private async syncCi(
    item: WorkItem,
    number: number,
    head: string | undefined,
  ): Promise<{ failed: boolean; ci?: CiStatus }> {
    const { forge } = this.deps
    // `ci.fix: off` sends nothing to the agent; CI is still read where it decides a merge
    const off = this.deps.ci?.fix === 'off'
    if (!forge?.ci || !head || (off && !this.mergeSwitch.decidesMerge(item)))
      return { failed: false }
    if (Date.now() < (this.ciUnreadable.get(item.repo) ?? 0)) return { failed: false }
    let ci: CiStatus
    try {
      ci = await forge.ci(item.repo, head)
      if (this.ciUnreadable.delete(item.repo)) this.base.log(`CI of ${item.repo} is followed again`)
    } catch (e) {
      // A credential without permission to read CI must not stop the rest of the sync (the PR's
      // comments are read right after this): said once, then the repository's CI is left alone
      // for a while.
      if (/not readable with this token/.test((e as Error).message)) {
        if (!this.ciUnreadable.has(item.repo))
          this.base.log(
            `CI of ${item.repo} is not followed: the GitHub credential may not read its check runs or commit statuses (it needs Checks: read and Commit statuses: read; Actions: read for job logs); asked again every hour`,
          )
        this.ciUnreadable.set(item.repo, Date.now() + CI_ASK_AGAIN_MS)
      } else this.base.log(`${item.id}: CI not read: ${(e as Error).message}`)
      return { failed: false }
    }
    const before = this.items.pulls.ci(item.id)
    this.items.pulls.setCi(item.id, { head, state: ci.state, failing: ci.failing, total: ci.total })
    if (before?.head !== head || before.state !== ci.state) {
      const at = head.slice(0, 7)
      if (ci.state === 'failed')
        this.items.event(
          item.id,
          'factory',
          'pr',
          `CI failed on PR #${number} at ${at}: ${ci.failing.map((c) => c.name).join(', ')}`,
        )
      else if (ci.state === 'passed')
        this.items.event(item.id, 'factory', 'pr', `CI passed on PR #${number} at ${at}`)
      if (ci.state === 'failed' || ci.state === 'passed')
        await this.mergeSwitch.decideMerge(item, head, ci)
    }
    return {
      failed: !off && ci.state === 'failed' && this.items.pulls.ci(item.id)?.sent_head !== head,
      ci,
    }
  }

  /**
   * Hand the failing CI checks of the task's PR to the agent: their names and the end of their
   * logs become its next message, and a run is queued. The factory's own verification passed on
   * that commit, so CI checks something verification does not (lint, types, build). Asked for by
   * a human (button, CLI, `/tiller ci`), or by the factory itself with `ci.fix: auto`, which is
   * capped: a loop of agent and CI must end with a human. Returns false when there is nothing to send.
   */
  async fixCi(id: string, by: 'human' | 'factory', person?: string): Promise<boolean> {
    const item = this.base.mustGet(id)
    const { forge } = this.deps
    const ci = this.items.pulls.ci(id)
    if (ci?.state !== 'failed') {
      if (by === 'human') throw new CiNotFailedError()
      return false
    }
    const max = this.deps.ci?.max_attempts ?? 2
    if (by === 'factory' && ci.attempts >= max) {
      if (ci.sent_head !== ci.head) {
        // said once per commit: the cap was reached, a human decides from here
        this.items.pulls.ciSent(id, ci.head)
        this.items.event(
          id,
          'factory',
          'state',
          `CI still fails after ${ci.attempts} automatic attempt(s): not sent to the agent again`,
        )
      }
      return false
    }
    // only what the factory pushed: commits someone else added are not the agent's to guess at.
    // Told from the heads it recorded pushing: its repository may have been made again from a new
    // base since.
    if (!this.items.pulls.pushed(id, ci.head)) {
      const why = 'the pull request is at a commit the factory did not push'
      if (by === 'human') throw new UserError(why)
      // said once per commit, and not marked as sent: once a push of it is recorded, it is sent
      const said = {
        text: `CI failure at ${ci.head.slice(0, 7)} not sent to the agent: ${why}`,
        cause: 'ci_not_sent',
        detail: { head: ci.head },
      } as const
      if (!this.items.events(id).some((e) => saysTheSame(e, said))) {
        this.items.say(id, 'state', said)
        this.base.log(`${id}: ${said.text}`)
      }
      return false
    }
    const logs = await Promise.all(
      ci.failing.slice(0, 5).map(async (check) => ({
        check,
        log: (await forge?.ciLog?.(item.repo, check).catch(() => null)) ?? null,
      })),
    )
    this.items.moves.queue(
      id,
      ['PR_OPEN', 'REVIEW'],
      { by, text: 'CI failed on the pull request', person, cause: 'ci_failed' },
      {
        moved: () => {
          this.items.pulls.ciSent(id, ci.head)
          this.items.event(id, 'factory', 'message', ciMessage(ci.head, logs))
        },
        missed: () => {
          throw new UserError(`can't queue a ${item.state} task`)
        },
      },
    )
    this.base.kick()
    return true
  }

  /**
   * Record one PR comment as the human's message and queue the item, atomically. false when the
   * item can't take it now (a run started meanwhile): the comment stays unseen for the next pass.
   */
  private takeFeedback(id: string, comment: PrComment, message: string): boolean {
    return this.items.store.db.transaction(() => {
      const take = () => {
        this.items.pulls.recordFeedback(id, comment.source, comment.id)
        this.items.event(id, 'human', 'message', message)
      }
      // an already queued run simply gets one more message
      if (this.base.mustGet(id).state === 'QUEUED') {
        take()
        return true
      }
      const entry = { by: 'human', text: `PR comment by ${comment.author}` } as const
      return this.items.moves.queue(id, QUEUEABLE, entry, { moved: take, missed: () => {} })
    })()
  }
}

/** a human asked for a CI failure to go to the agent, and none is recorded */
class CiNotFailedError extends UserError {
  constructor() {
    super('CI has not failed on this task (sync first?)')
  }
}

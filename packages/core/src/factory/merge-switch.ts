import {
  autoMergeStep,
  confirmedEvent,
  disabledEvent,
  enabledAt,
  enabledEvent,
  enablingEvent,
  humanEvent,
  humanOffEvent,
  humanOnPr,
  interruptedEvent,
  leftComment,
  leftEvent,
  MAX_UNREACHED,
  notEnabledEvent,
  parkedOffEvent,
  refusedEvent,
  settled,
  unconfirmedOff,
  unreachableEvent,
  unreachedAt,
  unreachedEvent,
  unsureEvent,
  waitEvent,
} from './auto-merge.js'
import type { FactoryBase } from './base.js'
import type { FileChange } from './bump-diff.js'
import type { FactoryDeps } from './deps.js'
import { mayCommand, parkingOf } from './feedback.js'
import {
  AutoMergeRefused,
  type AutoMergeResult,
  AutoMergeUnreached,
  type CiStatus,
  type PrComment,
  type PrReview,
  type PrStatus,
} from './forge.js'
import { fileAt, hasCommit, isAncestor } from './git-read.js'
import type { WorkItems } from './items.js'
import {
  ciForDecision,
  type MergeDecision,
  type MergeInput,
  mergeDecision,
  mergeDecisionText,
} from './merge-decision.js'
import { type AutoMergeCause, type Said, saysTheSame, type WorkItem } from './model.js'
import type { Readers } from './readers.js'

/** why the factory's auto-merge is turned off when a run is queued: the run may push another head */
const RUN_QUEUED = 'a run of the task is queued; the head it pushes is decided anew'

/**
 * How long after a task was parked its auto-merge found off on GitHub is not yet taken for a
 * person's: the park (this process's, or `tiller task park`'s) may have turned it off and be about
 * to record it.
 */
const PARK_SETTLES_MS = 2 * 60_000

/**
 * `security.merge: auto`: the merge decision on a pull request, and the auto-merge the factory turns
 * on and off by it (`auto-merge.ts` has the rules and the words).
 */
export class MergeSwitch {
  private readonly deps: FactoryDeps
  private readonly items: WorkItems

  constructor(
    private readonly base: FactoryBase,
    private readonly readers: Readers,
  ) {
    this.deps = base.deps
    this.items = base.items
  }

  /** `security.merge: auto` decides on this task's pull request */
  decidesMerge(item: WorkItem): boolean {
    return (
      this.base.repos.security(item.repo).merge === 'auto' &&
      (item.source === 'dependabot' || item.source === 'code-scanning')
    )
  }

  /**
   * With `security.merge: auto`, once CI settled on the PR's head: whether a security task's PR
   * may merge without a human (`merge-decision.ts`), on the timeline; with `merge: manual`
   * nothing is written. A decision that cannot be made is a log line, never a stop of the sync.
   * Written only when CI on the head changes: the timeline is a record, not the state to act on;
   * {@link autoMerge} computes the decision again.
   */
  async decideMerge(item: WorkItem, head: string, live: CiStatus) {
    try {
      const d = await this.decisionFor(item, head, live)
      if (d) this.items.event(item.id, 'factory', 'pr', mergeDecisionText(d))
    } catch (e) {
      this.base.log(`${item.id}: merge decision not made: ${(e as Error).message}`)
    }
  }

  /** the merge decision on `head` from what is stored now and CI as read; undefined = none to make */
  private async decisionFor(
    item: WorkItem,
    head: string,
    live: CiStatus,
  ): Promise<MergeDecision | undefined> {
    if (!this.decidesMerge(item)) return undefined
    const settings = this.base.repos.security(item.repo)
    const verdict =
      this.items.events(item.id).findLast((e) => e.kind === 'verification' && e.actor === 'factory')
        ?.verdict ?? null
    const review = this.items.pulls.review(item.id)
    return mergeDecision({
      repo: item.repo,
      settings,
      source: item.source,
      head,
      verdict,
      ci: ciForDecision(live),
      review: review?.head === head ? review.verdict : null,
      ...this.unreadFor(item, head),
      ...(await this.deepFor(item, head)),
      ...(await this.provenFor(item, head)),
      changes: await this.changesOf(item, head).catch(() => null),
      alerts: this.items.alerts.forItem(item.id),
    })
  }

  /**
   * The proven findings open at `head` (`Readers.provenOpen`): a reader's test that failed on
   * the branch and has not passed since holds the merge back, whatever the agent said of it; with
   * `review.prove_after_fix` off, only one a reading of `head` itself proved.
   */
  private async provenFor(item: WorkItem, head: string): Promise<Pick<MergeInput, 'proven'>> {
    const proven = await this.readers.provenOpen(item, head)
    return proven ? { proven } : {}
  }

  /**
   * Why no reader read `head`, when a setting left it unread after the pull request opened
   * (`review.after_pr_budget_usd`, `review.skip_base_update_readings`; `Readers.unreadBy`): the
   * decision's `review` step names the setting instead of a reading that is merely missing.
   */
  private unreadFor(item: WorkItem, head: string): Pick<MergeInput, 'unread'> {
    const unread = this.readers.unreadBy(item, head)
    return unread ? { unread } : {}
  }

  /**
   * The deep reader's part of the merge decision, worked out again from the change at `head`: a
   * head that touches a path of `review.deep` needs the deep reader's reading of that head; one
   * that does not, none. With the reader switched off (`review.enabled: false`) no deep reading
   * will come: `off`, and a human decides. When it cannot be told, a human decides (fails closed).
   */
  private async deepFor(item: WorkItem, head: string): Promise<Pick<MergeInput, 'deep'>> {
    let needed: { paths: string[]; off: boolean }
    try {
      needed = await this.readers.deepNeeded(item, head)
    } catch {
      return { deep: 'unknown' }
    }
    if (!needed.paths.length) return {}
    if (needed.off) return { deep: 'off' }
    const read = this.items.pulls.review(item.id, 'deep')
    return { deep: read?.head === head ? read.verdict : null }
  }

  /**
   * Act on the merge decision (`auto-merge.ts`). Every pass, with or without a CI reading and
   * whatever `security.merge` says now: auto-merge the factory turned on is turned off once the
   * head moved, a run is queued, or the setting is no longer `auto`, and auto-merge someone
   * turned off on GitHub is recorded, after which the factory never turns it on again on that pull
   * request. A human on the pull request (a comment or review by a person, a head the factory did
   * not push) takes the task over: the factory's auto-merge is turned off, once, and never turned
   * on again for the task. With `security.merge: auto` and this pass's CI reading
   * (`live`), the decision is computed again: auto-merge the factory turned on is turned off when
   * it no longer says `merge`; on a PR_OPEN task where it says `merge`, once the repository allows
   * auto-merge and squash merges and the PR's base branch requires status checks that all passed
   * on the head, the draft is marked ready and GitHub's auto-merge is turned on for that head, or,
   * when GitHub could merge it at once, left to a human with one comment. The factory never
   * merges. Auto-merge a human turned on is left alone. Errors are log lines, never a stop of
   * the sync. While a person has the task parked, the factory's auto-merge is turned off (tried
   * again on every pass until GitHub took it) and never turned on; once unparked the head is
   * decided anew. `comments` and `reviews` read the PR's (once per pass).
   */
  async autoMerge(
    item: WorkItem,
    number: number,
    status: PrStatus,
    live: CiStatus | undefined,
    comments: () => Promise<PrComment[]>,
    reviews: () => Promise<PrReview[]>,
  ) {
    const { forge } = this.deps
    const head = status.head
    if (!forge?.autoMergeGate || !forge.enableAutoMerge || !forge.disableAutoMerge || !head) return
    // what the factory turned on is kept up whatever the setting says now; only turning it on needs `auto`
    const auto = this.base.repos.security(item.repo).merge === 'auto'
    try {
      let mine = enabledAt(this.items.events(item.id), number)
      if (mine) {
        if (!mine.confirmed && status.autoMerge === true) {
          // the factory stopped while asking, and GitHub turned it on: on, from here
          this.items.say(item.id, 'pr', confirmedEvent(number, mine.head))
          mine.confirmed = true
        }
        if (status.autoMerge === false && mine.confirmed) {
          const parked = this.items.parked(item.id)
          if (parked && Date.now() - Date.parse(parked.at) < PARK_SETTLES_MS) return
          const said = humanOffEvent(number, mine.head)
          this.items.say(item.id, 'pr', said)
          this.base.log(`${item.id}: ${said.text}`)
          return
        }
        if (status.autoMerge === false) {
          // never confirmed (the factory stopped, or GitHub did not answer the request), and
          // GitHub shows it off: someone turned it off, GitHub never turned it on (decided again
          // below, up to the cap), or it cannot be told (the head left to a human)
          const was = mine.head
          const verdict = await settleUnconfirmed(this.base, item, number, mine, status)
          if (verdict === 'human') return
          if (
            verdict === 'retry' &&
            unreachedAt(this.items.events(item.id), number, was) >= MAX_UNREACHED
          ) {
            const said = unreachableEvent(
              number,
              was,
              'no answer to the request for auto-merge',
              status.draft !== false,
            )
            this.items.say(item.id, 'pr', said)
            this.base.log(`${item.id}: ${said.text}`)
          }
          mine = undefined
        }
      }
      // a human on the pull request: the task is theirs from here (asked only where it matters)
      let unread = false
      if (
        (mine || this.decidesMerge(item)) &&
        settled(this.items.events(item.id), number, head) !== 'pull request'
      ) {
        let why: string | undefined
        try {
          why = await this.humanOn(item, status, head, comments, reviews)
        } catch (e) {
          // not known: nothing is turned on, and the factory's own auto-merge is kept up below
          unread = true
          this.base.log(`${item.id}: who is on PR #${number} not read: ${(e as Error).message}`)
        }
        if (why) {
          const off = mine !== undefined && status.autoMerge !== false
          if (off) await forge.disableAutoMerge(item.repo, number)
          const said = humanEvent(number, head, why, off)
          this.items.say(item.id, 'pr', said)
          this.base.log(`${item.id}: ${said.text}`)
          return
        }
      }
      // parked: off, and nothing turned on; a switch-off GitHub did not take is tried again here
      if (this.items.parked(item.id)) {
        if (mine) await autoMergeOffParked(this.base, item)
        return
      }
      if (mine) return this.keepOrDisable(item, number, head, mine.head, live, auto)
      if (unread || !auto || !live || status.autoMerge) return
      if (this.items.get(item.id)?.state !== 'PR_OPEN') return
      // turned off on GitHub once (never again on this PR), or this head already left to a human
      if (settled(this.items.events(item.id), number, head)) return
      return this.enable(item, number, status, head, live)
    } catch (e) {
      this.base.log(`${item.id}: auto-merge not acted on: ${(e as Error).message}`)
    }
  }

  /**
   * Who is on the pull request besides the factory, in words (`humanOnPr`); undefined = nobody.
   * A head the factory did not record pushing was pushed by someone else ({@link factoryPushed}).
   * A `/tiller park` or `/tiller unpark` comment (`parkingOf`) from someone who may push is a switch,
   * not a person on the pull request: else parking by comment would end auto-merge for the task. Throws when
   * GitHub could not be read.
   */
  private async humanOn(
    item: WorkItem,
    status: PrStatus,
    head: string,
    comments: () => Promise<PrComment[]>,
    reviews: () => Promise<PrReview[]>,
  ): Promise<string | undefined> {
    const pushed = await this.factoryPushed(item, head)
    if (pushed === false)
      return humanOnPr({ head, pushed, self: status.author, comments: [], reviews: [] })
    return humanOnPr({
      head,
      pushed,
      self: status.author,
      comments: (await comments()).filter((c) => !this.switchesParking(item, c)),
      reviews: await reviews(),
    })
  }

  /**
   * The command to park or unpark, by someone who may push; one the sync acted on already was,
   * whatever GitHub answers about its author now. One with more in it (`unclear`) is a comment.
   */
  private switchesParking(item: WorkItem, c: PrComment): boolean {
    const command = parkingOf(c.body)
    return (
      (command === 'park' || command === 'unpark') &&
      (mayCommand(c) || this.items.pulls.feedbackSeen(item.id, c.source, c.id))
    )
  }

  /**
   * `head` is a commit the factory pushed: one of the heads it recorded pushing to the task's
   * branch. The task's repository is no witness: a task that moves to its branch's head is made
   * again from a new base, and a run that then pushes nothing leaves the pull request at a commit
   * of the factory's that repository no longer holds. A task with no push recorded (a pull
   * request from before pushes were recorded) is told from its repository: a commit of its task
   * branch there (the branch may be ahead, with commits not pushed yet). false = not pushed by the
   * factory; undefined = cannot be told (nothing recorded, and no repository).
   */
  private async factoryPushed(item: WorkItem, head: string): Promise<boolean | undefined> {
    const recorded = this.items.pulls.pushed(item.id, head)
    if (recorded !== undefined) return recorded
    // compat: remove in release 0.4.0: the rest, for a pull request from before pushes were recorded
    const repo = this.base.paths.repo(item.id)
    if (!(await repo.exists())) return undefined
    if (!(await hasCommit(repo, head))) return false
    return isAncestor(repo, head, 'HEAD').catch(() => undefined)
  }

  /**
   * Auto-merge the factory turned on for `mine`: turned off once the head moved, once a run of the
   * task is queued, once `security.merge` is no longer `auto`, or when the decision on the head,
   * with this pass's CI reading, no longer says `merge`
   */
  private async keepOrDisable(
    item: WorkItem,
    number: number,
    head: string,
    mine: string,
    live: CiStatus | undefined,
    auto: boolean,
  ) {
    const { forge } = this.deps
    if (!forge?.disableAutoMerge) return
    const state = this.items.get(item.id)?.state
    let why: string | undefined
    if (!head.startsWith(mine))
      why = `the pull request moved to ${head.slice(0, 7)}; the new head is decided anew`
    else if (state === 'QUEUED' || state === 'PREFLIGHT') why = RUN_QUEUED
    else if (!auto)
      why = `tiller.yaml factory.repos.${item.repo}.security.merge is no longer auto; a human merges`
    else if (live) {
      const d = await this.decisionFor(item, head, live)
      if (d?.decision === 'human')
        why = `the merge decision no longer holds; a human merges\n${d.failed.map((f) => `- ${f.rule}: ${f.why}`).join('\n')}`
    }
    if (!why) return
    await forge.disableAutoMerge(item.repo, number)
    this.items.say(item.id, 'pr', disabledEvent(number, mine, why))
    this.base.log(`${item.id}: auto-merge disabled on PR #${number}`)
  }

  /**
   * The decision on `head` says merge and the repository allows auto-merge: mark the draft ready
   * and turn auto-merge on, or leave a pull request GitHub could merge at once to a human. Only
   * GitHub's refusal closes the `enabling` entry as not enabled; not reaching GitHub before
   * asking is tried again (at most {@link MAX_UNREACHED} times at a head); any other failure
   * leaves the entry open, and the next pass reads whether GitHub turned it on.
   */
  private async enable(
    item: WorkItem,
    number: number,
    status: PrStatus,
    head: string,
    live: CiStatus,
  ) {
    const { forge } = this.deps
    if (!forge?.autoMergeGate || !forge.enableAutoMerge) return
    const d = await this.decisionFor(item, head, live)
    if (d?.decision !== 'merge') return
    const gate = await forge.autoMergeGate(
      item.repo,
      status.base ?? this.base.branches.branchOf(item),
    )
    const step = autoMergeStep(gate, live)
    const draft = status.draft !== false
    if (step.action === 'refuse')
      return this.sayOnce(item.id, refusedEvent(number, head, step.why, draft))
    if (step.action === 'wait') return this.sayOnce(item.id, waitEvent(number, head, step.why))
    const settings = this.base.repos.security(item.repo)
    // parked while the decision was made: nothing is asked (no await from here to the request)
    if (this.items.parked(item.id)) return
    // before GitHub is asked: a crash after it must not leave the factory's auto-merge looking
    // like a human's
    this.items.say(item.id, 'pr', enablingEvent(number, head))
    let result: AutoMergeResult
    try {
      result = await forge.enableAutoMerge(item.repo, number, head)
    } catch (e) {
      const message = (e as Error).message.slice(0, 300)
      if (e instanceof AutoMergeRefused) {
        this.items.say(item.id, 'pr', notEnabledEvent(number, head, message, draft && !e.readied))
        this.base.log(`${item.id}: auto-merge not enabled on PR #${number}: ${message}`)
      } else if (e instanceof AutoMergeUnreached) {
        // nothing changed: tried again on the next sync, a human takes it after the cap
        const n = unreachedAt(this.items.events(item.id), number, head) + 1
        this.items.say(item.id, 'pr', unreachedEvent(number, head, message, n))
        if (n >= MAX_UNREACHED)
          this.items.say(item.id, 'pr', unreachableEvent(number, head, message, draft))
        this.base.log(`${item.id}: auto-merge: could not reach GitHub (${n}): ${message}`)
      }
      // GitHub may have turned it on: the `enabling` entry stays open, the next pass reads it
      else this.base.log(`${item.id}: auto-merge asked for, no answer: ${message}`)
      return
    }
    if (!result.enabled) {
      // GitHub could merge it at once: no auto-merge; the timeline first, so never two comments
      this.items.say(item.id, 'pr', leftEvent(number, head, result.state))
      const body = leftComment({
        repo: item.repo,
        head,
        settings,
        decision: d,
        state: result.state,
      })
      await forge
        .comment(item.repo, number, body)
        .catch((e: Error) => this.base.log(`${item.id}: comment not posted: ${e.message}`))
      this.base.log(`${item.id}: PR #${number} may merge, left to a human (${result.state})`)
      return
    }
    this.items.say(
      item.id,
      'pr',
      enabledEvent({
        repo: item.repo,
        number,
        head,
        settings,
        decision: d,
        branch: gate.branch,
        required: step.required,
        readied: result.readied,
      }),
    )
    this.base.log(`${item.id}: auto-merge enabled on PR #${number}`)
    // parked while GitHub was asked: off again now, not on the next pass
    if (this.items.parked(item.id)) await autoMergeOffParked(this.base, item)
  }

  /** a factory entry on the timeline, unless one that says the same is already there */
  private sayOnce(id: string, said: Said<AutoMergeCause>) {
    if (this.items.events(id).some((e) => saysTheSame(e, said))) return
    this.items.say(id, 'pr', said)
    this.base.log(`${id}: ${said.text.split('\n')[0]}`)
  }

  /**
   * each file the task's change touches, from where `head` left the base branch
   * (`Branches.diffBase`, as the readings diff) to `head`, with its text on both sides; throws
   * when that base cannot be told
   */
  private async changesOf(item: WorkItem, head: string): Promise<FileChange[]> {
    const repo = this.base.paths.repo(item.id)
    const from = await this.base.branches.mustDiffBase(item, head, 'the change')
    const paths = (await repo.git(['diff', '--name-only', '--no-renames', '-z', from, head]))
      .split('\0')
      .filter(Boolean)
    // a file that is there and cannot be read fails the whole reading
    return Promise.all(
      paths.map(async (path) => ({
        path,
        base: await fileAt(repo, from, path),
        head: await fileAt(repo, head, path),
      })),
    )
  }
}

/*
 * Turning off the auto-merge the factory turned on: before delivery pushes another commit, as a run
 * starts, and where a sync finds it off on GitHub.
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
  const on = await ownAutoMerge(base, item, runId)
  if (!on) return
  const { forge, number, mine, status } = on
  // already off on GitHub: someone turned it off (recorded, never on again for this PR), or the
  // factory stopped while asking (and whether someone turned it off is read from GitHub)
  if (status.autoMerge === false) {
    if (mine.confirmed) base.items.say(item.id, 'pr', humanOffEvent(number, mine.head), runId)
    else await settleUnconfirmed(base, item, number, mine, status, runId)
    return
  }
  await forge.disableAutoMerge(item.repo, number)
  base.items.say(item.id, 'pr', disabledEvent(number, mine.head, why), runId)
}

/**
 * The same because a person parked the task, with an entry that does not settle the head
 * (`parkedOffEvent`). Found off on GitHub, nothing is recorded here: a sync may be asking for it, or
 * turning it off, at this moment, and the next pass settles whose it was. Throws when GitHub could
 * not be reached: every sync tries again while the task is parked.
 */
export async function autoMergeOffParked(base: FactoryBase, item: WorkItem) {
  const on = await ownAutoMerge(base, item)
  if (!on || on.status.autoMerge === false) return
  await on.forge.disableAutoMerge(item.repo, on.number)
  base.items.say(item.id, 'pr', parkedOffEvent(on.number, on.mine.head))
  base.log(`${item.id}: auto-merge disabled on PR #${on.number}: the task is parked`)
}

/** The auto-merge the factory turned on and has not turned off, with the pull request as it is now. */
async function ownAutoMerge(base: FactoryBase, item: WorkItem, runId?: string) {
  const { forge } = base.deps
  const pr = base.items.pulls.pr(item.id)
  const mine = pr && enabledAt(base.items.events(item.id), pr.number)
  if (!pr || !mine || !forge?.disableAutoMerge) return undefined
  const disableAutoMerge = forge.disableAutoMerge.bind(forge)
  const status = await forge.status(item.repo, pr.number)
  // the factory stopped while asking, and GitHub turned it on: recorded as on before it is off
  if (!mine.confirmed && status.autoMerge === true) {
    base.items.say(item.id, 'pr', confirmedEvent(pr.number, mine.head), runId)
    mine.confirmed = true
  }
  return { forge: { disableAutoMerge }, number: pr.number, mine, status }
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

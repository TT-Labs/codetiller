import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { humanEvent } from './auto-merge.js'
import type { FactoryBase } from './base.js'
import { importsDelivered, lockfiles, resolvedCheck } from './dependency-checks.js'
import type { FactoryDeps } from './deps.js'
import { provenSection } from './fix-round.js'
import type { NewPullRequest, OpenPullRequest, PullRequest } from './forge.js'
import type { WorkItems } from './items.js'
import type { LoopStep } from './loop-step.js'
import { autoMergeOff } from './merge-switch.js'
import { attemptNote, markersRemain, openedFor, prBody } from './messages.js'
import type { WorkItem, WorkRun } from './model.js'
import { prTitle } from './naming.js'
import { replyOnPr } from './pr-reply.js'
import { PushFailed, pushFailedText } from './push-text.js'
import { provenRules, type Readers } from './readers.js'
import {
  findingIds,
  findingsMessage,
  provesAfterFix,
  type ReviewSettings,
  sentFindings,
} from './review.js'
import { unstableFor } from './unstable.js'
import { bareVerdict, proof, type Verdict, type Verification, verdictOf } from './verdict.js'
import { verifyCommit } from './verify.js'
import { verificationSummary } from './verify-text.js'

/** What a delivery did: see {@link Delivery.deliver}. */
export interface Delivered {
  pushed: boolean
  note: string
  status: Verdict['status'] | 'none'
  reading?: string
  requeued?: boolean
  /** no pull request can be opened, and what to do instead: the task started from another branch */
  refused?: string
}

/**
 * After the agent says done: verification on a clean export, the second reader, push and draft PR.
 * The order of the steps, which the timeline shows, is here; each step's work is in its own file:
 * `dependency-checks.ts`, `readers.ts`, `loop-step.ts`, `merge-switch.ts`.
 */
export class Delivery {
  private readonly deps: FactoryDeps
  private readonly items: WorkItems

  constructor(
    private readonly base: FactoryBase,
    private readonly readers: Readers,
    private readonly loopStep: LoopStep,
  ) {
    this.deps = base.deps
    this.items = base.items
  }

  /**
   * After the agent says done: verify the branch head on a clean export, then push + draft PR.
   * Nothing is pushed unless verification passed; either way a human reviews next. `pushed` = the
   * PR now shows the verified head; `note` = the verification verdict in words (or why there is
   * none), `status` = the verdict itself (`none`: nothing to verify).
   */
  async deliver(
    item: WorkItem,
    /**
     * what is being delivered: an agent run, or a factory update of the branch; `baseUpdate` = a
     * clean merge of the base branch and nothing else (`review.skip_base_update_readings`)
     */
    of: { run?: WorkRun; label: string; dir: string; baseUpdate?: boolean },
    summary: string,
    log: (m: string) => void,
  ): Promise<Delivered> {
    const d = await this.deliverChange(item, of, summary, log)
    // a review round whose answer did not pass verification ends the loop: a human takes over
    if (of.run && (d.status === 'fail' || d.status === 'error'))
      await this.loopStep.roundEnded(item, of.run, 'verification_failed', log)
    // an answer that left the branch at the base commit changed nothing the round asked for
    if (of.run && d.status === 'none')
      await this.loopStep.roundEnded(item, of.run, 'no_change', log)
    return d
  }

  private async deliverChange(
    item: WorkItem,
    of: { run?: WorkRun; label: string; dir: string; baseUpdate?: boolean },
    summary: string,
    log: (m: string) => void,
  ): Promise<Delivered> {
    const { items, sandbox, forge } = this.deps
    const run = { id: of.run?.id }
    const dir = of.dir
    const repo = this.base.paths.repo(item.id)
    // the lockfile step writes into the workspace, the import scan reads it
    await repo.free()
    let head = await repo.head()
    if (head === item.base_commit) {
      const note = 'skipped: no changes on the branch'
      items.verified(item.id, note, null, run.id)
      return { pushed: false, note, status: 'none' }
    }
    // what the change is measured from: where `head` left the base branch, as the readings diff
    const from = await this.base.branches
      .diffBase(item, head)
      .catch((e: Error) => ({ why: e.message }))
    if ('why' in from) {
      const note = `verification error: the base of the change cannot be told: ${from.why.trim().slice(0, 300)}`
      items.verified(item.id, note, bareVerdict('error', item.source), run.id)
      return { pushed: false, note, status: 'error' }
    }
    if (from.base === head) {
      const note = 'skipped: no changes on the branch'
      items.verified(item.id, note, null, run.id)
      return { pushed: false, note, status: 'none' }
    }
    // a merge committed with its conflict markers is not something to run tests on, let alone push
    const unresolved = await repo.markers(head)
    if (unresolved.length) {
      const note = markersRemain(unresolved)
      items.verified(item.id, note, bareVerdict('fail', item.source), run.id)
      return { pushed: false, note, status: 'fail' }
    }
    // a manifest the change edited: the factory writes the lockfile, the agent cannot (no network)
    const locked = await lockfiles(this.base, item, repo, of, from.base, head, log)
    if ('fail' in locked) {
      items.verified(item.id, locked.fail, bareVerdict('fail', item.source), run.id)
      return { pushed: false, note: locked.fail, status: 'fail' }
    }
    head = locked.head
    // a dependency task: the version the lockfile resolves the package to must be allowed
    const resolved = await resolvedCheck(this.base, item, repo, from.base, head, log)
    if (resolved?.status === 'fail') {
      const note = resolved.message ?? 'verification failed: resolved version not allowed'
      items.verified(item.id, note, bareVerdict('fail', item.source), run.id)
      return { pushed: false, note, status: 'fail' }
    }
    let v: Verification
    let clearAfter: number | undefined
    try {
      const profile = await this.base.profiles.forTask(item)
      const unstable = await unstableFor(this.base, item)
      v = await verifyCommit(
        { sandbox, profile, repo, repoName: item.repo, log, ...(unstable ? { unstable } : {}) },
        from.base,
        head,
      )
      clearAfter = unstable?.clearAfter
    } catch (e) {
      const message = `verification error: ${(e as Error).message.slice(0, 500)}`
      items.verified(item.id, message, bareVerdict('error', item.source), run.id)
      return { pushed: false, note: message, status: 'error' }
    }
    if (clearAfter !== undefined) this.countCleanRuns(item, v, clearAfter, log)
    if (resolved)
      v = {
        ...v,
        resolved: resolved.lines,
        ...(resolved.steps ? { steps: resolved.steps } : {}),
        ...(resolved.lockfiles ? { lockfiles: resolved.lockfiles } : {}),
      }
    // a security task: does the change prove its fix (the base run `verifyCommit` made, reused)
    v = { ...v, proof: proof(v, resolved, item.source) }
    await writeFile(join(dir, 'verify.log'), v.log)
    const note = verificationSummary(v, item.source)
    // the commit it speaks of: the merge decision holds it against the pull request's head
    items.verified(item.id, note, { ...verdictOf(v), head }, run.id)
    log(`verification ${v.status}`)
    const status = v.status
    if (status !== 'pass') return { pushed: false, note, status }
    // the proven findings the agent was sent: their tests run again on this head, whatever its
    // summary says of them. A failure here is a note: the findings stay open (fails closed).
    await this.readers
      .recheckProven(item, head, of.run ? summary : '', log, run.id, dir)
      .catch((e: Error) => {
        const text = `proven findings not checked again: ${e.message.slice(0, 300)}`
        items.event(item.id, 'factory', 'review', text, { runId: run.id })
        log(text)
      })
    // the tests pass: a second reader says what they cannot. Its word goes to the human with
    // the change, and a reader that fails is a note, not a stop. With `fix: auto` its concerns
    // go back to the agent first, a bounded number of times, before there is a pull request.
    let settings: ReviewSettings = this.readers.operatorReviewFor(item)
    const read = await this.readers
      .reviewFor(item)
      .then((s) => {
        settings = s
        // a skipped check said nothing about the change: the reader is not told of it
        const checked = resolved && resolved.status !== 'skipped' ? resolved.lines : undefined
        return this.readers.secondRead(item, head, log, s, checked, of.run, of.baseUpdate)
      })
      .catch((e: Error) => {
        const text = `second reader failed: ${e.message.slice(0, 300)}`
        this.readers.readerSays(item, 'second', text, run.id)
        return { text, verdict: 'error' as const, report: null, deep: null, verdicts: undefined }
      })
    const rounds = this.loopStep.reviewRounds(item.id)
    const at = { agentRun: Boolean(of.run), prOpen: Boolean(items.pulls.pr(item.id)), rounds }
    // the round this run answered: what became of each finding sent in it
    const halted = of.run
      ? await this.loopStep.answerRound(item, of.run, head, summary, settings)
      : undefined
    // the budget spent within the reading (a reading left out): the loop stops at `budget`
    const stopped = halted ?? (read && 'budget' in read && read.budget ? 'budget' : undefined)
    const { findings, deep, send } = this.loopStep.loop(
      item,
      head,
      settings,
      read,
      at,
      stopped,
      log,
    )
    if (read && (findings.length || deep.length)) {
      const round = { n: rounds + 1, of: settings.max_rounds }
      // which of the second reading's findings went back (by id): the run that answers them is
      // read against them (a round reading, once the pull request is open)
      const latest = findings.length ? items.pulls.review(item.id) : undefined
      if (latest?.report) items.pulls.setSent(latest.run_id, findingIds(findings))
      // the deep reader's too: a proven one among them is checked again after the run
      const latestDeep = deep.length ? items.pulls.review(item.id, 'deep') : undefined
      if (latestDeep?.report) items.pulls.setSent(latestDeep.run_id, findingIds(deep))
      // a proven finding goes with its test: the fix must make it pass
      const proven = provesAfterFix(settings)
        ? [...this.readers.provenOf(latest, findings), ...this.readers.provenOf(latestDeep, deep)]
        : []
      // the deep reader's findings go the way the second reader's do, after them
      const message = findingsMessage(findings, { round }, deep, proven)
      // the round as data, tied to its `enqueued` entry: its findings by their number in the
      // message, second reader's first. The message is written with the round or not at all: a
      // delivery that died in between and runs again does not send it twice
      const sent = `${sentFindings([...findings, ...deep])} sent to the agent (round ${round.n} of ${round.of})`
      items.store.db.transaction(() => {
        items.event(item.id, 'factory', 'message', message)
        const event = items.moves.announceRound(item.id, `second reader: ${sent}`, run.id)
        items.loops.addRound(item.id, round.n, head, event)
        // numbered as the message numbers them: the second reader's, then the deep reader's
        for (const [i, c] of send.entries())
          items.loops.setFinding(
            item.id,
            c,
            { counts: true, outcome: 'sent', round: round.n, number: i + 1 },
            c.row?.id,
          )
      })()
      log(`second reader: ${sent}`)
      return { pushed: false, note, status, reading: read.text, requeued: true }
    }
    const reading =
      read && rounds > 0
        ? `${read.text}\n\n(${rounds} review round${rounds === 1 ? '' : 's'} with the agent before this pull request)`
        : read?.text
    // what the delivered change imports: the facts, the timeline and the pull request agree
    const importNote = await importsDelivered(this.base, item, run.id)
    if (!forge) return { pushed: false, note, status, reading }
    // the first PR: the branch it targets must be the one the task started from
    const opening = items.pulls.pr(item.id)
      ? undefined
      : await this.base.branches.prTarget(item, repo, head)
    if (opening && 'refused' in opening) {
      const text = `no pull request: ${opening.refused}`
      items.say(item.id, 'pr', { text, cause: 'no_pull_request' }, run.id)
      log(text)
      return { pushed: false, note, status, reading, refused: opening.refused }
    }
    try {
      await autoMergeOff(this.base, item, run.id)
      // what tells the factory's own heads on the pull request from anyone else's later; before
      // the push: GitHub shows the new head before git returns, and a sync reading it then must
      // know it (a head recorded but never pushed is still the factory's own commit)
      items.pulls.addPush(item.id, head)
      await repo.push(forge.remoteUrl(item.repo), item.branch, await forge.gitAuth(item.repo))
      const existing = items.pulls.pr(item.id)
      if (existing) {
        items.event(item.id, 'factory', 'pr', `pushed ${of.label} to ${existing.url}`, {
          runId: run.id,
        })
        // a push does not bring the branch the PR targets in: the PR is current only if the
        // task's base is where that branch was last seen (no network here; the next sync looks
        // properly)
        const seen = await this.base.branches
          .branchHead(item.repo, this.base.branches.branchOf(item))
          .catch(() => undefined)
        if (seen === item.base_commit) items.pulls.setState(item.id, 'current')
        return { pushed: true, note, status, reading }
      }
      // the repository's `base` as it is now (or the default branch, where the task started from
      // there): the PR keeps targeting it if `base` changes later
      const target = opening?.target
      // proven findings still open whose test ran again: the body's section says them
      const stillOpen = this.readers
        .openProvenFindings(item.id, head, provenRules(settings))
        .filter((f) => f.proof.after_fix_head !== null)
      const wanted: NewPullRequest = {
        repo: item.repo,
        head: item.branch,
        ...(target ? { base: target } : {}),
        title: prTitle(await this.base.naming(item.repo, item.base_commit), item),
        body: prBody(
          item,
          summary,
          v,
          reading,
          this.attemptOf(item.id),
          importNote,
          provenSection(stillOpen),
          this.loopStep.loopText(item.id),
        ),
      }
      const pr: PullRequest | OpenPullRequest = await forge
        .openDraft(wanted)
        .catch((e: Error) => this.alreadyOpen(item, wanted, e))
      const found = 'head' in pr ? pr : undefined
      if (!found) items.pulls.setPr(item.id, pr, target ?? null)
      const said =
        !found || (await this.adopt(item, found, target ?? null, wanted.body, head, run.id))
      // a refusal in the body is said: a later run that repeats it gets no comment
      for (const f of stillOpen)
        if (said && f.proof.refusal)
          items.pulls.setRefusalSaid(f.proof.run_id, f.proof.finding_id, f.proof.refusal)
      if (found) {
        log(`adopted PR ${pr.url}`)
        return { pushed: true, note, status, reading }
      }
      items.event(item.id, 'factory', 'pr', `draft PR #${pr.number}: ${pr.url}`, { runId: run.id })
      log(`draft PR ${pr.url}`)
      return { pushed: true, note, status, reading }
    } catch (e) {
      // a failed push keeps git's reason whole: it is the part a human needs
      const message =
        e instanceof PushFailed
          ? pushFailedText(e, item.id)
          : `push / PR failed: ${(e as Error).message.slice(0, 500)}`
      items.event(item.id, 'factory', 'pr', message, { runId: run.id })
      return { pushed: false, note: `${note}\n\n${message}`, status, reading }
    }
  }

  /**
   * Opening the pull request failed (`e`): the one that is open for the branch already, into the
   * branch the task targets. The factory opened it and stopped before it recorded it, GitHub's
   * answer was lost, or a person opened it by hand. None, or one at a commit the factory did not
   * push: the failure stands.
   */
  private async alreadyOpen(
    item: WorkItem,
    wanted: NewPullRequest,
    e: Error,
  ): Promise<OpenPullRequest> {
    const found = await this.deps.forge?.findOpen?.(wanted).catch((why: Error) => {
      this.base.log(`${item.id}: open pull requests of the branch not read: ${why.message}`)
      return undefined
    })
    if (!found) throw e
    // any head it pushed, not only this one: GitHub may show the pull request a moment behind
    if (!this.items.pulls.pushed(item.id, found.head))
      throw new Error(
        `PR #${found.number} is open for the branch at ${found.head.slice(0, 7)}, a commit the factory did not push: not adopted (${e.message})`,
      )
    return found
  }

  /**
   * Go on with a pull request the factory did not record opening. Its title, description and draft
   * state stay as they are; what the factory would have written in it is a comment, unless it is
   * there. The factory's own is one its account opened with its line in the description: either
   * alone can be a person's (a personal token is a person's account, and anyone can write the
   * line). A person's is a pull request a human is on: the factory never turns auto-merge on for it. Returns whether the pull request has the text.
   */
  private async adopt(
    item: WorkItem,
    pr: OpenPullRequest,
    target: string | null,
    body: string,
    head: string,
    runId: string | undefined,
  ): Promise<boolean> {
    const { items } = this.deps
    const account = await Promise.resolve(this.deps.forge?.account?.()).catch((e: Error) => {
      this.base.log(`${item.id}: the factory's account not read: ${e.message}`)
      return undefined
    })
    const own =
      account !== undefined && pr.author === account && pr.body.includes(openedFor(item.id))
    const by = own ? 'by the factory' : `by ${pr.author ?? 'someone else'}`
    // together: a person's pull request on record without its entries would pass for the factory's
    items.store.db.transaction(() => {
      items.pulls.setPr(item.id, pr, target)
      items.say(
        item.id,
        'pr',
        {
          text: `adopted PR #${pr.number}: ${pr.url} (already open for the branch, opened ${by}; its title, description and draft state stay as they are)`,
          cause: 'pr_adopted',
          detail: { pr: pr.number, own },
        },
        runId,
      )
      if (!own)
        items.say(
          item.id,
          'pr',
          humanEvent(pr.number, head, `the pull request was opened ${by}`, false),
          runId,
        )
    })()
    const plain = (text: string) => text.replaceAll('\r\n', '\n').trim()
    if (plain(pr.body) === plain(body)) return true
    // without the closing line: the factory did not open this one with this text
    const text = body.slice(0, body.lastIndexOf(openedFor(item.id))).trim()
    return replyOnPr(
      this.base,
      item,
      pr.number,
      `**${item.id} goes on in this pull request:** it was already open for the branch.\n\n${text}\n\n— codetiller · ${item.id}`,
      runId,
    )
  }

  /** which attempt at the same work the task is, for its pull request; undefined = the only one */
  private attemptOf(id: string): string | undefined {
    const { items } = this.base
    const group = items.attempts(id).map((a) => ({
      id: a.item_id,
      position: a.position,
      model: items.model(a.item_id) ?? null,
      pr: items.pulls.pr(a.item_id)?.number ?? null,
    }))
    return attemptNote(id, group)
  }

  /**
   * The repository's unstable tests as this verification saw them: one that passed at the base
   * commit and with the change counts a clean run, once per task and base commit (and is taken
   * off the list at `clearAfter`),
   * one that failed and passed when run once more starts counting again.
   */
  private countCleanRuns(
    item: WorkItem,
    v: Verification,
    clearAfter: number,
    log: (m: string) => void,
  ) {
    const differ = (v.unstable ?? []).filter((u) => u.runs === 2 && u.failed === 1)
    const cleared = this.items.repos.recordCleanRuns(
      item.repo,
      { task: item.id, base: item.base_commit },
      { clean: v.clean ?? [], differ },
      clearAfter,
    )
    for (const t of cleared)
      log(
        `verify: ${t.suite === 'main' ? '' : `${t.suite}: `}${t.id} no longer listed as unstable (${clearAfter} clean runs)`,
      )
  }
}

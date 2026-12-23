import { UserError } from '../util/errors.js'
import { runIdFor } from '../util/ids.js'
import type { FactoryBase } from './base.js'
import { mergeBase, OpenUpdateError, UpdateRefused } from './base-merge.js'
import { branchWords } from './branches.js'
import type { Delivery } from './delivery.js'
import type { FactoryDeps } from './deps.js'
import type { WorkItems } from './items.js'
import { brokenMergeMessage, checks, conflictMessage } from './messages.js'
import { isOneOf, UPDATABLE, VERIFIABLE, type WorkItem } from './model.js'
import { exists } from './paths.js'
import { replyOnPr } from './pr-reply.js'
import type { TaskRepo } from './repo.js'
import { acceptChecks, acceptRemoved } from './verify.js'

/** What the factory does to a task's branch without an agent: the base branch in, verified again. */
export class BranchOps {
  private readonly deps: FactoryDeps
  private readonly items: WorkItems

  constructor(
    private readonly base: FactoryBase,
    private readonly delivery: Delivery,
  ) {
    this.deps = base.deps
    this.items = base.items
  }

  /**
   * Head of the branch a task's PR targets (`Branches.branchOf`; undefined = the repo's
   * default branch), fetched once per pass. Uses the repo cache a task's first run created;
   * without one there is nothing to compare, and this is not the place to clone.
   */
  async targetHead(
    repo: string,
    branch: string | undefined,
    seen = new Map<string, string>(),
  ): Promise<string> {
    const key = `${repo}\n${branch ?? ''}`
    const known = seen.get(key)
    if (known) return known
    const cache = this.deps.workspaces.repoCache(repo)
    if (!(await exists(cache))) throw new UserError(`no local copy of ${repo} yet`)
    // one fetch per repository and pass, whichever branches its tasks target
    if (![...seen.keys()].some((k) => k.startsWith(`${repo}\n`)))
      await this.deps.workspaces.fetch(repo)
    const head = await this.base.branches.branchHead(repo, branch)
    seen.set(key, head)
    return head
  }

  /**
   * Bring the task's branch (the one its PR targets: the repository's `base`, else the default
   * branch) into a task whose base moved (a human asks for it: button, CLI or
   * `/tiller update`). The factory merges with its own git. No collision: verify and push, no
   * agent involved. Collision: the files keep their conflict markers and the agent resolves them
   * in its next run, which then goes through verification like any other. `done` settles when
   * the factory's own part (verify and push of a clean merge) is over. Refused while the task
   * waits for a person: its question stays, and the work it was asked about is not published.
   */
  async update(
    id: string,
    /** who asked, when the authenticating proxy said */
    person?: string,
  ): Promise<{ result: 'current' | 'merged' | 'conflict'; done: Promise<void> }> {
    const repo = this.base.paths.repo(id)
    if (await this.unrun(this.base.mustGet(id), repo))
      throw new UpdateRefused('the task has not run yet: there is nothing to update', 'unrun')
    let item = this.notWaiting(id)
    // An earlier update's merge is still open: its agent run was cut off by the model API's rate
    // limit until the retries ran out, or a worker restart ended it. Committing the work in
    // progress below would conclude that merge with the conflict markers in the history; the
    // agent's next run finishes it instead. (A queued or running task is on its way to that run:
    // the checks below answer for it as before.)
    if (isOneOf(UPDATABLE, item.state) && (await repo.merging())) throw new OpenUpdateError()
    // before the pull request, the branch it will target: merging `base` into a task that started
    // elsewhere would bring that branch's commits along, and the update would hide where it began
    let branch = this.base.branches.branchOf(item)
    if (!this.items.pulls.pr(id)) {
      const started = await this.base.branches.startedOn(item)
      if ('refused' in started)
        throw new UpdateRefused(`can't update: ${started.refused}`, 'elsewhere')
      branch = started.branch
    }
    const head = await this.targetHead(item.repo, branch)
    // read again after the awaits, with no other before the move: a run may have ended meanwhile
    // with a question, or another update moved the base
    item = this.notWaiting(id)
    if (head === item.base_commit) {
      this.items.pulls.setState(id, 'current')
      return { result: 'current', done: Promise.resolve() }
    }
    this.items.moves.update(id, {
      missed: () => {
        // another process may have moved it since
        const { state } = this.notWaiting(id)
        throw new UpdateRefused(`can't update a ${state} task`, 'state')
      },
    })
    // in flight from here, as a run is: a shutdown waits for the merge, and nothing else takes
    // the task meanwhile
    this.base.active.add(id)
    const from = `${item.base_commit.slice(0, 8)} → ${head.slice(0, 8)}`
    try {
      const merged = await mergeBase(this.base, item, repo, head, branch)
      if ('conflicts' in merged) {
        const files = merged.conflicts
        this.queueUpdate(id, branch, person, (queued) => {
          const next = queued ? 'queued for the agent' : 'the agent resolves them in its next run'
          this.items.say(id, 'state', {
            text: `update ${from}: ${files.length} file(s) conflict; ${next}`,
            cause: 'base_merged',
            detail: { head, conflict: true },
          })
          this.items.event(id, 'factory', 'message', conflictMessage(head, files, branch))
        })
        this.base.active.delete(id)
        this.base.kick()
        return { result: 'conflict', done: Promise.resolve() }
      }
      this.items.say(id, 'state', {
        text: `update ${from}: merged without conflicts`,
        cause: 'base_merged',
        detail: { head, conflict: false },
      })
    } catch (e) {
      this.base.active.delete(id)
      this.ended(id, `update failed: ${(e as Error).message.slice(0, 500)}`)
      throw e
    }
    // verify and push in the background of this process; the task shows as running meanwhile
    const done = this.publishUpdate(this.base.mustGet(id), head, branch, person)
      .catch((e: Error) => {
        this.ended(id, `update failed: ${e.message.slice(0, 500)}`)
        this.base.log(`${id}: update failed: ${e.message}`)
      })
      .finally(() => this.base.active.delete(id))
    return { result: 'merged', done }
  }

  /** The task as it is now, for an update: refused while it waits for a person. */
  private notWaiting(id: string): WorkItem {
    const item = this.base.mustGet(id)
    if (item.state === 'WAITING_FOR_HUMAN')
      throw new UpdateRefused(
        "can't update a task that waits for a person: queue its run first (with the answer, if it asked a question), then update",
        'waits',
      )
    return item
  }

  /**
   * Whether the branch an update would bring in has commits the task lacks; undefined = could not
   * be told (the fetch failed). Changes nothing.
   */
  async behind(id: string): Promise<boolean | undefined> {
    const item = this.base.mustGet(id)
    try {
      let branch = this.base.branches.branchOf(item)
      if (!this.items.pulls.pr(id)) {
        const started = await this.base.branches.startedOn(item)
        if ('branch' in started) branch = started.branch
      }
      return (await this.targetHead(item.repo, branch)) !== item.base_commit
    } catch (e) {
      this.base.log(`${id}: not compared with its base branch: ${(e as Error).message}`)
      return undefined
    }
  }

  /**
   * An update the factory cannot finish goes to the agent: `writes` (its message), then `enqueued`,
   * under the name of the person who asked for the update. When the task has left RUNNING meanwhile
   * (a restarted worker failed it) nothing is queued and nothing says so; `writes` is still called,
   * with false: the merge is in the workspace, and the next run must know. Returns whether the run
   * is queued.
   */
  private queueUpdate(
    id: string,
    branch: string | undefined,
    person: string | undefined,
    writes: (queued: boolean) => void,
  ): boolean {
    const text = `update from ${branchWords(branch)}`
    return this.items.moves.queue(
      id,
      ['RUNNING'],
      { by: 'human', text, person, cause: 'base_update' },
      { moved: () => writes(true), missed: () => writes(false) },
    )
  }

  /** An update or a verification that broke off: FAILED, and `why`, said whether or not it moved. */
  private ended(id: string, why: string) {
    const note = () => {
      this.items.event(id, 'factory', 'state', why)
    }
    this.items.moves.fail(id, ['RUNNING'], { moved: note, missed: note })
  }

  /**
   * Nothing of the task to update or verify: no workspace, or one that only its preflight or
   * approach made (no run, no commit on the branch). Such a task is still at its gate, or before it.
   */
  private async unrun(item: WorkItem, repo: TaskRepo) {
    if (!(await repo.exists())) return true
    return this.items.runs(item.id).length === 0 && (await repo.head()) === item.base_commit
  }

  /** A clean merge of the task's branch: verify the result, push it, tell the PR. No agent run. */
  private async publishUpdate(
    item: WorkItem,
    base: string,
    branch: string | undefined,
    person?: string,
  ) {
    const from = branchWords(branch)
    const dir = await this.items.store.runDir(runIdFor(`${item.id}-update`))
    const what = `update to ${base.slice(0, 8)}`
    // a clean merge and nothing else: with `review.skip_base_update_readings` it is not read
    const d = await this.delivery.deliver(item, { label: what, dir, baseUpdate: true }, '', (m) =>
      this.base.log(`${item.id}: ${m}`),
    )
    // merged cleanly as text but the tests say otherwise: that is a conflict too, and the human
    // asked for an updated task, so it goes to the agent like one
    const broken = !d.pushed && d.status === 'fail'
    let queued = false
    if (broken) {
      queued = this.queueUpdate(item.id, branch, person, () => {
        this.items.event(item.id, 'factory', 'message', brokenMergeMessage(base, d.note, branch))
      })
      this.base.kick()
    } else {
      const current = () => {
        if (d.pushed) this.items.pulls.setState(item.id, 'current')
      }
      const to = d.pushed ? 'PR_OPEN' : 'REVIEW'
      this.items.moves.finish(item.id, to, { moved: current, missed: current })
    }
    const pr = this.items.pulls.pr(item.id)
    const work = `make the change work on the new ${from.slice('the '.length)}`
    const next = queued
      ? `The agent is queued to ${work}.`
      : broken
        ? `Comment \`/tiller\` to have the agent ${work}.`
        : 'Comment `/tiller <instructions>` to have the agent look at it.'
    if (pr && this.deps.forge) {
      const body = d.pushed
        ? `**Updated from ${from}** (${base.slice(0, 7)}): merged without conflicts.\n\n${checks(d)}`
        : `**Update from ${from} (${base.slice(0, 7)}) merged without conflicts but was not pushed.**\n\n${checks(d)}\n\n${next}`
      await this.deps.forge
        .comment(item.repo, pr.number, `${body}\n\n— codetiller · ${item.id}`)
        .catch((e: Error) =>
          this.items.event(
            item.id,
            'factory',
            'pr',
            `PR comment failed: ${e.message.slice(0, 300)}`,
          ),
        )
    }
    this.base.log(`${item.id}: ${what} → ${this.base.mustGet(item.id).state}`)
  }

  /**
   * A human asks for the branch to be verified again, without an agent run: after a flaky suite,
   * or to accept tests the change removed. With `acceptRemoved` the tests the last verification
   * found removed stop failing this task's verification; that is a human's call, never the
   * agent's. A verified branch is pushed as after a run. `done` settles when that is over.
   */
  async verifyAgain(
    id: string,
    /** `person`: who decided, when the authenticating proxy said */
    opts: { acceptRemoved?: boolean; acceptChecks?: boolean; person?: string } = {},
  ): Promise<{ accepted: string[]; done: Promise<void> }> {
    const repo = this.base.paths.repo(id)
    if (await this.unrun(this.base.mustGet(id), repo))
      throw new UserError('the task has not run yet: nothing to verify')
    // read again with the move, after the await: a run may have ended meanwhile, and a refusal
    // below goes back to the state the move left (`immediate`: no other process writes in between)
    const { item, left } = this.items.store.db
      .transaction(() => {
        const item = this.base.mustGet(id)
        const refuse = (): never => {
          throw new UserError(`can't verify a ${item.state} task`)
        }
        const left = VERIFIABLE.find((s) => s === item.state) ?? refuse()
        this.items.moves.verify(id, { missed: refuse })
        return { item, left }
      })
      .immediate()
    let accepted: string[] = []
    // what was accepted, in words for the pull request
    const said: string[] = []
    try {
      if (opts.acceptRemoved) {
        accepted = await acceptRemoved(repo.holder)
        if (!accepted.length) throw new UserError('the last verification found no removed tests')
        said.push(`${accepted.length} removed test(s)`)
        const names = accepted.slice(0, 10).map((t) => `- ${t}`)
        const more = accepted.length > 10 ? [`- … ${accepted.length - 10} more`] : []
        const head = `accepted: ${accepted.length} test(s) that no longer run may go`
        this.items.event(id, 'human', 'verification', [head, ...names, ...more].join('\n'), {
          person: opts.person,
        })
      }
      if (opts.acceptChecks) {
        // the changed test configuration is fine by a human: no second run with the old one
        const files = await acceptChecks(repo.holder)
        if (!files.length) throw new UserError('the last verification named no changed check files')
        accepted = [...accepted, ...files]
        said.push(`${files.length} changed check file(s)`)
        const head = `accepted: ${files.length} changed file(s) that decide how the change is checked`
        this.items.event(
          id,
          'human',
          'verification',
          [head, ...files.slice(0, 20).map((f) => `- ${f}`)].join('\n'),
          { person: opts.person },
        )
      }
    } catch (e) {
      this.items.moves.restore(id, left, { missed: () => {} })
      throw e
    }
    this.base.active.add(id)
    const done = (async () => {
      const dir = await this.items.store.runDir(runIdFor(`${id}-verify`))
      const d = await this.delivery.deliver(item, { label: 'verified branch', dir }, '', (m) =>
        this.base.log(`${id}: ${m}`),
      )
      this.items.moves.finish(id, d.pushed ? 'PR_OPEN' : 'REVIEW', { missed: () => {} })
      const pr = this.items.pulls.pr(id)
      if (pr)
        await replyOnPr(
          this.base,
          item,
          pr.number,
          `**Verified again${said.length ? `, ${said.join(' and ')} accepted by a human` : ''}.**${d.pushed ? '' : ' Nothing pushed.'}\n\n${checks(d)}\n\n— codetiller · ${id}`,
          undefined,
        )
      this.base.log(`${id}: verified again → ${this.base.mustGet(id).state}`)
    })()
      .catch((e: Error) => {
        this.ended(id, `verification failed to run: ${e.message.slice(0, 500)}`)
      })
      .finally(() => this.base.active.delete(id))
    return { accepted, done }
  }
}

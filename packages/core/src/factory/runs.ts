import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type AgentResult,
  agentFailure,
  KEY_REFUSED_PUBLIC,
  limitHit,
  stderrTail,
} from '../agents/agent.js'
import { type Config, configHash } from '../config/config.js'
import { renderContext } from '../context/context.js'
import { overlayContext, restoreContext } from '../context/overlay.js'
import { repoMapFor } from '../context/repo-map.js'
import { REPO_SKILLS_DIR, type ResolvedSkill, resolveSkills } from '../context/resolve.js'
import { contextFileFor } from '../context/skills.js'
import { ensureDeps } from '../sandbox/deps.js'
import type { GatewayUsage } from '../sandbox/gateway.js'
import { missingCommands } from '../transcript/missing.js'
import { runIdFor } from '../util/ids.js'
import { diffStats } from '../workspace/git.js'
import { approachNext, parseApproach, renderApproach } from './approach.js'
import { notStartedEvent, waitsForBudgetEvent } from './auto-queue.js'
import {
  DailyBudgetReservedError,
  DailyBudgetSpentError,
  type FactoryBase,
  NO_PREFLIGHT,
  PREFLIGHT_RUN,
  readOnlyLimitsFrom,
} from './base.js'
import { mergeBase, OpenUpdateError } from './base-merge.js'
import { branchWords, StartedElsewhereError } from './branches.js'
import type { Delivery } from './delivery.js'
import { registryFactsSection, withoutRegistryFacts, withRegistryFacts } from './dependabot.js'
import type { FactoryDeps } from './deps.js'
import {
  CUT_OFF_FRESH,
  CUT_OFF_RESUME,
  ENDED_EARLY_RESUME,
  endedEarly,
  freshPrompt,
  INTERRUPTED_FRESH,
  INTERRUPTED_RESUME,
  resumePrompt,
  snapshotState,
  stateSnapshotDir,
  TEMPLATES,
  workSoFar,
} from './followup.js'
import { forgeSafe } from './forge-text.js'
import { repoFactoryFile } from './git-read.js'
import { notImportedEvent, scanImports } from './import-scan.js'
import type { ApproachWritten, WorkItems } from './items.js'
import { type FactoryRun, spentOver } from './launcher.js'
import type { RunManifest } from './manifest.js'
import { autoMergeOff } from './merge-switch.js'
import { checks, issueText, openMergeMessage } from './messages.js'
import {
  type AgentSignal,
  detailOf,
  parseSignal,
  type Said,
  saysTheSame,
  type WorkItem,
  type WorkRun,
} from './model.js'
import type { RunLimitSources } from './model-limits.js'
import { commitMessage } from './naming.js'
import { wasHeld } from './overlap.js'
import { replyOnPr } from './pr-reply.js'
import {
  ACCEPTED_RECOMMENDATIONS,
  gate,
  type PreflightLimits,
  parsePreflight,
  REPO_FACTORY_FILE,
  type ResolvedLimits,
  renderPreflight,
  resolveLimits,
  tolerated,
  withCutOff,
} from './preflight.js'
import {
  backoffSeconds,
  cutOffStreak,
  exhaustedEvent,
  notRetriedEvent,
  preflightCutOffStreak,
  RATE_LIMIT_RETRIES,
  rateLimited,
  retryEvent,
} from './rate-limit.js'
import { readTwice } from './read-twice.js'
import {
  blocked,
  describeFacts,
  type RegistryFactsResult,
  taskRegistryFacts,
} from './registry-facts.js'
import type { TaskRepo } from './repo.js'
import type { From } from './transitions.js'
import { unstableSection } from './unstable.js'

/**
 * Tasks whose first run starts from the task's branch (the repository's `base`, else its default
 * branch) as it is then, not as it was at creation.
 */
const MOVES_TO_HEAD = ['github', 'split', 'dependabot', 'code-scanning']

/** why the factory's auto-merge is turned off as a run starts: the run may push another head */
const RUN_STARTS = 'a run of the task starts; the head it pushes is decided anew'

/** Is the work tree exactly its commit: no changed file, no new one the repository does not ignore? */
export async function isClean(repo: Pick<TaskRepo, 'uncommitted'>): Promise<boolean> {
  try {
    const { diff, untracked } = await repo.uncommitted()
    return !diff.trim() && untracked.length === 0
  } catch {
    // not known to be clean
    return false
  }
}

/** One run of a task: its workspace, the read-only assessment before the first write run, the agent run itself. */
export class Runs {
  private readonly deps: FactoryDeps
  private readonly items: WorkItems

  constructor(
    private readonly base: FactoryBase,
    private readonly delivery: Delivery,
  ) {
    this.deps = base.deps
    this.items = base.items
  }

  async execute(id: string) {
    // the model API's rate limit holds runs on this model back: the task stays queued
    if (await this.heldBack(id)) return
    // who started this run decides its cap, once, as it leaves the queue
    const dailyCap = this.base.securityDay.startedByFactory(this.base.mustGet(id))
    if (!dailyCap) return this.start(id, false)
    if (!(await this.reserveDaily(id))) return
    try {
      await this.start(id, true)
    } finally {
      // whatever it spent is recorded by now: it holds nothing of the day any more
      this.base.securityDay.release(id)
    }
  }

  /** {@link execute} once the run's cap is decided (and, with a cap, its share of the day held). */
  private async start(id: string, dailyCap: boolean) {
    const limits = this.deps.preflight
    const { moves } = this.items
    // said even when the task has left the run meanwhile (cancelled)
    const failed = (why: string) => {
      const note = () => {
        this.items.event(id, 'factory', 'state', why)
      }
      moves.fail(id, ['PREFLIGHT', 'RUNNING'], { moved: note, missed: note })
    }
    const fail = (e: unknown) => {
      // the rest of the day is held by other runs in flight: back to the queue, behind them
      if (e instanceof DailyBudgetReservedError)
        return this.waitsForDay(id, ['PREFLIGHT', 'RUNNING'])
      // the day's limit was spent by a run of the same repository that finished after this one
      // left the queue: not a failure, the run does not start (as if checked at the queue)
      if (e instanceof DailyBudgetSpentError) return this.notStarted(id, ['PREFLIGHT', 'RUNNING'])
      // nothing ran, and nothing will: the next step is the human's, outside the task
      if (e instanceof StartedElsewhereError) {
        failed(`not started: ${e.message}`)
        return true
      }
      failed(`run error: ${(e as Error).message.slice(0, 500)}`)
      return false
    }
    // the run may push another head: the factory's own auto-merge is not left on meanwhile (best
    // effort: nothing is pushed while it cannot be turned off)
    await autoMergeOff(this.base, this.base.mustGet(id), undefined, RUN_STARTS).catch((e: Error) =>
      this.base.log(`${id}: auto-merge not turned off: ${e.message}`),
    )
    /** where the task stands as the write run is about to start */
    let from: 'QUEUED' | 'PREFLIGHT' = 'QUEUED'
    if (limits && this.base.gates.wantsPreflight(id)) {
      if (!moves.assess(id, { missed: () => {} })) return
      let go: boolean | 'cut_off'
      try {
        go = await this.preflight(this.base.mustGet(id), limits, dailyCap)
      } catch (e) {
        // cancelled meanwhile: what the preflight ran into no longer matters
        if (this.cancelled(id)) return this.endedAfterCancel(id)
        // not the assessment's answer but its plumbing (image, workspace): the run would hit it too
        if (fail(e)) return
        throw e
      }
      // the model API's rate limit cut the assessment off: the task is back in the queue (or
      // FAILED, its retries used up), the assessment runs again after the back-off
      if (go === 'cut_off') return
      if (go && dailyCap && this.dailyBudgetSpent(id, 'PREFLIGHT')) return
      // the estimate it just got overlaps with work in flight: back to the queue, behind that
      // work (the assessment stays: it is not run again when the task's turn comes)
      if (
        go &&
        this.base.holds.fileHold(id) &&
        moves.requeue(id, ['PREFLIGHT'], { missed: () => {} })
      ) {
        // after the move: what the task was last said to wait for is kept in memory
        this.base.holds.fileHold(id, { note: true })
        return
      }
      // the human gate: enqueue again (with answers / to run anyway), split, or cancel
      if (!go) {
        if (moves.gate(id, ['PREFLIGHT'], { missed: () => {} }))
          this.base.log(`${id}: preflight → WAITING_FOR_HUMAN`)
        return
      }
      from = 'PREFLIGHT'
    }
    // the approach: written read-only while the task shows PREFLIGHT, then a person approves or
    // replaces it (`Factory.approveApproach`, `correctApproach`); the write run waits for that
    if (this.base.gates.wantsApproach(id)) {
      if (from === 'QUEUED' && !moves.assess(id, { missed: () => {} })) return
      let out: Awaited<ReturnType<Runs['approach']>>
      try {
        out = await this.approach(this.base.mustGet(id), dailyCap)
      } catch (e) {
        if (this.cancelled(id)) return void this.endedAfterCancel(id, undefined, 'approach')
        if (fail(e)) return
        throw e
      }
      // cut off by the rate limit: back in the queue (or FAILED); cancelled: stays so
      if (out === 'cut_off' || out === 'cancelled') return
      if (moves.gate(id, ['PREFLIGHT'], { missed: () => {} }))
        this.base.log(`${id}: approach ${out} → WAITING_FOR_HUMAN`)
      return
    }
    if (!moves.startRun(id, [from], { missed: () => {} })) return
    try {
      await this.runAgent(this.base.mustGet(id), dailyCap)
    } catch (e) {
      if (fail(e)) return
      throw e
    }
  }

  /**
   * The model the task's next run uses is held back by the model API's rate limit (a run on it
   * was cut off, `rate-limit.ts`): the task stays QUEUED, and the worker does not try it again
   * before the back-off ends. True = held.
   */
  private async heldBack(id: string): Promise<boolean> {
    const limits = this.base.rateLimits
    let model: string
    try {
      model = (await this.base.modelOf(id)).model
    } catch {
      // a config that does not load fails the run below, as it always did
      return false
    }
    const until = limits.until(model)
    if (until === undefined) {
      limits.release(id)
      return false
    }
    limits.holdTask(id, model, until)
    this.base.log(
      `${id}: ${model} held back by its rate limit until ${new Date(until).toISOString()}`,
    )
    return true
  }

  /**
   * A run the factory started on its own (the caller asked `startedByFactory`) whose repository has spent its
   * `security.max_cost_usd_per_day` for today does not start. A task that has not run yet goes
   * back to IMPORTED, where the factory queues it again on a later day; one that has run waits
   * for a human. True = it did not start.
   */
  private dailyBudgetSpent(id: string, from: 'QUEUED' | 'PREFLIGHT'): boolean {
    const item = this.base.mustGet(id)
    const unspent = this.base.securityDay.unspent(item.repo, this.base.repos.security(item.repo))
    if (unspent === undefined || unspent > 0) return false
    return this.notStarted(id, [from])
  }

  /**
   * A run the factory started on its own, as it leaves the queue: it is given its budget out of
   * what is left of the repository's `security.max_cost_usd_per_day` today, and that share is
   * held until the run ends (`SecurityDay.reserve`), so runs at the same time are never given
   * the same money. False = it did not start: too little of the day is left unspent for a run
   * to be of use (`SecurityDay.share`; as when the day is spent, `notStarted`), or enough is
   * left but held by runs in flight, and the task stays QUEUED until one of them ends.
   */
  private async reserveDaily(id: string): Promise<boolean> {
    const item = this.base.mustGet(id)
    const security = this.base.repos.security(item.repo)
    if (security.max_cost_usd_per_day === undefined) return true
    // what the run could spend at most; a config that does not load fails the run when it starts
    const budget = await this.base
      .configFor(item)
      .then((c) => c.limits.budget_usd)
      .catch(() => Number.POSITIVE_INFINITY)
    // (no await from here to `reserve`: two runs must not be given the same money)
    const day = this.base.securityDay
    const share = day.share(item.repo, security, id, budget)
    if (share === 'spent') return !this.notStarted(id, ['QUEUED'])
    if (share === 'held') return !this.waitsForDay(id, [])
    day.reserve(id, item.repo, share)
    return true
  }

  /**
   * What is left of the day is not spent but held by other runs in flight: the task waits in
   * the queue (an assessment it has stays) and is tried again when one of them ends or the day
   * does. `from`: the states it goes back to the queue from; one still queued makes no move. True.
   */
  private waitsForDay(id: string, from: readonly From<'requeue'>[]): true {
    const item = this.base.mustGet(id)
    const said = waitsForBudgetEvent(item.repo)
    // said once per wait, not each time it is looked at again
    const last = this.items.events(id).at(-1)
    const again = last !== undefined && saysTheSame(last, said)
    const note = () => {
      if (!again) this.items.say(id, 'state', said)
    }
    if (item.state === 'QUEUED') note()
    else if (!this.items.moves.requeue(id, from, { moved: note, missed: () => {} })) return true
    this.base.securityDay.wait(id)
    if (!again) this.base.log(`${id}: ${said.text}`)
    return true
  }

  /** The daily cost limit is spent: the run does not start (see `dailyBudgetSpent`). True. */
  private notStarted(id: string, from: readonly (From<'unstart'> & From<'gate'>)[]): true {
    const item = this.base.mustGet(id)
    const { moves } = this.items
    const note = (to: 'IMPORTED' | 'WAITING_FOR_HUMAN') => () => {
      this.items.say(id, 'state', notStartedEvent(item.repo, to))
    }
    moves.unstart(id, from, {
      moved: note('IMPORTED'),
      // it has run: a human decides
      missed: () => {
        moves.gate(id, from, { moved: note('WAITING_FOR_HUMAN'), missed: () => {} })
      },
    })
    this.base.log(`${id}: daily cost limit of ${item.repo} spent: not started`)
    return true
  }

  /**
   * Registry facts of a dependency task, read at the base the run is about to use: call it once
   * the workspace is set up (that may have moved the base). Read before the first run (and its
   * preflight), again when the base moved before that run, and again before any later run while
   * the last attempt failed in a way that may pass. False = the task waits for a human: a
   * vulnerable version has no allowed version to go to. Whatever goes wrong here is "no registry
   * facts", never a failed run.
   */
  private async registryGate(
    item: WorkItem,
    repo: TaskRepo,
    image: string,
    ws: string,
  ): Promise<boolean> {
    if (item.source !== 'dependabot') return true
    const id = item.id
    const last = this.items.registry.get(id)
    const first = this.items.runs(id).length === 0
    // a human was asked and queued the task again: it runs as it is
    if (last?.status === 'none' || last?.status === 'waiting') return true
    if (last?.status === 'facts' && (last.base === item.base_commit || !first)) return true
    // a task that ran before there were registry facts goes on without them
    if (!last && !first) return true
    let result: RegistryFactsResult
    try {
      result = await taskRegistryFacts(this.deps, item, {
        repo,
        image,
        log: (m) => this.base.log(`${id}: ${m}`),
      })
    } catch (e) {
      result = { none: (e as Error).message.replace(/\s+/g, ' ').slice(0, 300), permanent: false }
    }
    const moved =
      last?.status === 'facts'
        ? ` (base moved: ${last.base.slice(0, 8)} → ${item.base_commit.slice(0, 8)})`
        : ''
    this.items.event(id, 'factory', 'registry', `${describeFacts(result)}${moved}`)
    // a package nothing imports: the tests say nothing about its new version (a note, never a stop)
    // (a scan that could not run says nothing)
    const scan = await scanImports(ws, this.items.alerts.forItem(id))
    if (scan && !scan.imported) {
      this.items.say(id, 'registry', notImportedEvent(scan))
      if ('facts' in result) result = { facts: { ...result.facts, notImported: scan.dirs } }
    }
    if ('none' in result) {
      this.items.registry.set(id, item.base_commit, result.permanent ? 'none' : 'retry', result)
      // facts of an earlier base are no facts of this one
      if (last?.status === 'facts') this.items.setBody(id, withoutRegistryFacts(item.body))
      return true
    }
    const { facts } = result
    const stuck = blocked(facts)
    if (stuck.length) {
      this.items.registry.set(id, item.base_commit, 'waiting', result)
      this.items.setBody(id, withoutRegistryFacts(item.body))
      const versions = stuck.map((t) => t.current).join(', ')
      this.items.event(
        id,
        'factory',
        'state',
        `no allowed version of ${facts.package} above ${versions}: every released version above it is deprecated, a prerelease or inside a vulnerable range of the alerts. The agent did not run.\n\nNext: enqueue again to run the agent anyway (without a target), or cancel.`,
      )
      this.base.log(`${id}: no allowed version → WAITING_FOR_HUMAN`)
      return false
    }
    this.items.registry.set(id, item.base_commit, 'facts', result)
    this.items.setBody(id, withRegistryFacts(item.body, facts))
    // a resumed session does not read the task again: the facts reach it as a message (a fresh
    // session reads them in the task)
    if (item.session_id && this.deps.followup?.continue !== 'fresh')
      this.items.event(id, 'factory', 'message', registryFactsSection(facts))
    return true
  }

  /**
   * Persistent workspace: the first use clones + branches, later ones reuse it. A task that came
   * from the tracker (an issue, a Dependabot alert) or from a split starts from where its branch
   * (`Branches.branchOf`: the repository's `base`, else the default branch) is now, not where
   * it was at import: weeks may have passed, and the earlier parts of a split have been merged.
   * So does any task the queue held back behind work its files overlap with (`overlap.ts`).
   * A task that waited for the part before it is brought up to the base that has that part merged
   * once, at its first run after the merge, even when it ran before (`catchUp`).
   */
  private async workspace(item: WorkItem) {
    const repo = this.base.paths.repo(item.id)
    let current = item
    const made = await repo.exists()
    // before anything looks at the tree: a run killed with the factory left its overlay there
    if (made) await restoreContext(repo)
    const waited = waitedFor(this.items, item.id)
    // A workspace only the read-only assessment has seen holds nothing of the agent's: when the
    // run starts later (a part of a split waited for the one before it), it starts from the
    // task's branch as it is then.
    const untouched =
      made && this.items.runs(item.id).length === 0 && (await repo.head()) === item.base_commit
    if (!made || untouched) {
      const cache = await this.deps.workspaces.ensureRepo(item.repo, [item.base_commit])
      // a task that started where its pull request cannot go would run for nothing
      if (!MOVES_TO_HEAD.includes(item.source) && !this.items.pulls.pr(item.id))
        await this.mayStart(item)
      // a dependency bump on an old base would update a stale lockfile; a task the queue held
      // back behind overlapping work starts from the base that has that work, else it waited
      // for nothing
      const moves = MOVES_TO_HEAD.includes(item.source)
      const held = !moves && wasHeld(this.items, item.id)
      if (moves || held || waited) {
        await this.deps.workspaces.fetch(item.repo)
        // a held task stays on the branch it started on (`mayStart` checked it is one it may)
        const branch = moves ? this.base.branches.branchOf(item) : await this.startBranch(item)
        const head = await this.base.branches.branchHead(item.repo, branch)
        const why = waited ? waitedWords(waited) : held ? ' (it waited for overlapping work)' : ''
        if (head !== item.base_commit) {
          this.items.setBase(item.id, head)
          const moved = `base moved to the current ${branchWords(branch).slice('the '.length)}: ${item.base_commit.slice(0, 8)} → ${head.slice(0, 8)}${why}`
          if (waited) this.items.say(item.id, 'state', waitedEvent(moved, waited))
          else this.items.event(item.id, 'factory', 'state', moved)
          current = this.base.mustGet(item.id)
        } else if (waited) this.items.say(item.id, 'state', currentEvent(branch, head, waited))
      }
      if (made && current.base_commit !== item.base_commit) await repo.dispose()
      if (!made || current.base_commit !== item.base_commit)
        await repo.init(cache, current.base_commit, current.branch)
    } else if (waited) current = await this.catchUp(item, repo, waited)
    // made here at the base commit, or seen by the read-only assessment alone: no run wrote in it
    // and nothing is in it that the commit does not have: a run that was dropped before it said
    // a word may have written all the same
    const fresh = (!made || untouched) && (await isClean(repo))
    return { ws: this.base.paths.workspaceDir(item.id), repo, item: current, fresh }
  }

  /**
   * A task that has run already and waited for the part before it (`waitedFor`), now merged: it
   * starts from the base branch that has that part, as a new task would. Nothing of its own yet
   * (no commit, nothing left in the work tree, no pull request): its workspace is made again at
   * the branch's head. Its own work: the branch is merged into it, as `tiller task update` does
   * (`mergeBase`); conflicts stay open for this run's agent (the prompt names them,
   * `openMergeMessage`). With an earlier merge still open nothing is merged and the catch-up is
   * not tried again: the timeline says `base not brought up to date (it waited for T-x): an
   * earlier update is still open; after it is resolved run tiller task update`, and the run
   * resolves the open merge as any run does.
   */
  private async catchUp(item: WorkItem, repo: TaskRepo, waited: string): Promise<WorkItem> {
    await this.deps.workspaces.fetch(item.repo)
    const pr = this.items.pulls.pr(item.id)
    const branch = pr ? this.base.branches.branchOf(item) : await this.startBranch(item)
    const head = await this.base.branches.branchHead(item.repo, branch)
    if (head === item.base_commit) {
      this.items.say(item.id, 'state', currentEvent(branch, head, waited))
      return item
    }
    const from = `${item.base_commit.slice(0, 8)} → ${head.slice(0, 8)}`
    const left = await repo.uncommitted()
    const own =
      Boolean(pr) ||
      (await repo.head()) !== item.base_commit ||
      left.diff.trim() !== '' ||
      left.untracked.length > 0
    if (!own) {
      const cache = await this.deps.workspaces.ensureRepo(item.repo, [head])
      await repo.dispose()
      this.items.setBase(item.id, head)
      await repo.init(cache, head, item.branch)
      this.items.say(
        item.id,
        'state',
        waitedEvent(
          `base moved to the current ${branchWords(branch).slice('the '.length)}: ${from}${waitedWords(waited)}`,
          waited,
        ),
      )
      return this.base.mustGet(item.id)
    }
    let merged: Awaited<ReturnType<typeof mergeBase>>
    try {
      merged = await mergeBase(this.base, item, repo, head, branch)
    } catch (e) {
      // an earlier merge is still open: this run resolves it, as any run does (`openMergeMessage`).
      // The catch-up is not tried again; a person updates the task once that merge is resolved
      if (!(e instanceof OpenUpdateError)) throw e
      this.items.say(
        item.id,
        'state',
        waitedEvent(
          `base not brought up to date${waitedWords(waited)}: an earlier update is still open; after it is resolved run tiller task update`,
          waited,
        ),
      )
      return item
    }
    const result =
      'conflicts' in merged
        ? `${merged.conflicts.length} file(s) conflict; the agent resolves them in this run`
        : 'merged without conflicts'
    this.items.say(
      item.id,
      'state',
      waitedEvent(`update ${from}${waitedWords(waited)}: ${result}`, waited),
    )
    return this.base.mustGet(item.id)
  }

  /** The branch a task that has no pull request yet started on (see `Branches.startedOn`). */
  private async startBranch(item: WorkItem): Promise<string | undefined> {
    const started = await this.base.branches.startedOn(item)
    return 'refused' in started ? this.base.branches.branchOf(item) : started.branch
  }

  /**
   * Before the first run of a task that does not move to its branch's head: its base commit must
   * be on the branch its pull request will target, or on the default branch. The cache is
   * fetched again before a refusal: the branch may have taken the commit in since.
   */
  private async mayStart(item: WorkItem) {
    let started = await this.base.branches.startedOn(item)
    if (!('refused' in started)) return
    await this.deps.workspaces.fetch(item.repo).catch(() => {})
    started = await this.base.branches.startedOn(item)
    if ('refused' in started) throw new StartedElsewhereError(started.refused)
  }

  /**
   * Skills of a run: factory built-ins, the repository's own, the config's. The
   * repository's are read from the git dir at the base commit: what the agent writes into
   * `.factory/skills` in its workspace never instructs its own next run.
   */
  private async skillsFor(item: WorkItem, config: Config, repo: TaskRepo) {
    return resolveSkills({
      skillsDir: this.base.paths.skillDirs(),
      builtin: this.deps.skills ?? [],
      repo: (await repo.files(item.base_commit, REPO_SKILLS_DIR)).filter((f) =>
        f.path.endsWith('.md'),
      ),
      config: config.skills,
    })
  }

  /**
   * The preflight limits for one task: the repository's `.factory/factory.yaml` at the base
   * commit (from git, like its skills), over the project entry in tiller.yaml, over the entry of
   * `model` (the one the task's next run uses) in `factory.model_limits`, over the default.
   */
  private async limitsFor(
    item: WorkItem,
    repo: TaskRepo,
    defaults: PreflightLimits,
    model: string,
  ): Promise<ResolvedLimits> {
    const file = await repoFactoryFile(repo, item.base_commit)
    const project = this.base.repos.projects().find((p) => p.repo === item.repo)?.preflight
    return resolveLimits(defaults, project, file, {
      name: model,
      limits: this.deps.modelLimits?.[model],
    })
  }

  /**
   * Read-only assessment before the first write run; true = go on to the run, `cut_off` = the
   * model API's rate limit cut it off and the task is back in the queue (as a write run's, see
   * `cutOff`). The agent reports estimates, the gate is the factory's limits over them. An assessment that
   * itself fails (agent error, unreadable answer) stops at the human gate like a failed one: let
   * through, the first such task was a 32-file change the limits exist to catch.
   */
  private async preflight(
    queued: WorkItem,
    defaults: PreflightLimits,
    dailyCap = false,
  ): Promise<boolean | 'cut_off'> {
    this.base.launcher.modelEnv()
    const { items } = this.deps
    const profile = await this.base.profiles.forTask(queued)
    const config = await this.base.configFor(queued, undefined, { dailyCap })
    const prepared = await this.workspace(queued)
    const { ws, repo } = prepared
    if (!(await this.registryGate(prepared.item, repo, profile.image, ws))) return false
    // the facts may have gone into the task's text
    const item = this.base.mustGet(queued.id)
    // judged against the model the write run will use: the assessment runs on it too
    const limits = await this.limitsFor(item, repo, defaults, config.model)
    if (this.cancelled(item.id)) return this.endedAfterCancel(item.id)
    if (!limits.enabled) {
      items.setPreflight(item.id, { ...NO_PREFLIGHT, verdict: 'skipped', limits })
      const where = limits.source === 'repository' ? REPO_FACTORY_FILE : 'tiller.yaml'
      items.event(
        item.id,
        'factory',
        'preflight',
        `skipped: turned off for this repository (${where})`,
      )
      return true
    }
    const skills = await this.skillsFor(item, config, repo)
    const messages = items.pendingMessageEvents(item.id)
    const issue = issueText(
      item,
      messages.filter((m) => m.actor !== 'factory').map((m) => m.text),
      [],
      messages.filter((m) => m.actor === 'factory').map((m) => m.text),
    )
    const prompt = (await this.base.paths.prompt('preflight.md'))
      // the sizes that actually stop a task: limit plus tolerance
      .replaceAll('{{max_files}}', String(tolerated(limits).files))
      .replaceAll('{{max_concepts}}', String(tolerated(limits).concepts))
      .replace('{{issue}}', () => issue)
    this.base.log(`${item.id}: preflight (${config.harness} ${config.model})`)

    const assess = { ...config, limits: { ...config.limits, ...PREFLIGHT_RUN } }
    const assessFrom = readOnlyLimitsFrom(this.base.limitsFrom(config.model, config))
    const assessOnce = () =>
      this.readOnlyOnce(item, {
        kind: 'preflight',
        config: assess,
        limitsFrom: assessFrom,
        prompt,
        skills,
        image: profile.image,
        ws,
        repo,
        messages: messages.map((m) => m.id),
      })
    const {
      report: assessed,
      failed,
      limited,
      run: { runId },
      agents,
    } = await readTwice({
      read: assessOnce,
      parse: ({ agent }) => {
        const report = parsePreflight(agent.finalText)
        const verdict = gate(report, limits)
        return { report, verdict, text: renderPreflight(report, verdict, limits) }
      },
      // what the agent left on stderr is the cause (a full disk, a sandbox that did not start)
      failure: ({ agent }) =>
        agentFailure(agent, assess.limits, { from: assessFrom, model: config.model }),
      again: (why, run) => {
        const again = `Preflight report could not be read: ${why}\n\nAssessing once more.`
        items.event(item.id, 'factory', 'preflight', again, { runId: run.runId })
        this.base.log(`${item.id}: preflight report unreadable, assessing once more`)
      },
      // a cancelled task's answer is not read; what it spent is stored below
      stopped: () => this.cancelled(item.id),
      settle: (run) => run.record(),
      now: () => this.base.rateLimits.now(),
    })
    // what an assessment the rate limit cut off before this one spent counts as well
    const earlier = items.preflight(item.id)
    // cancelled while it ran: no verdict, but what it spent counts (the daily cost limit reads it)
    if (this.cancelled(item.id)) {
      const spent = withCutOff(spentOver(agents), earlier)
      items.setPreflight(item.id, {
        verdict: 'cancelled',
        report: null,
        limits,
        run_id: runId,
        ...spent,
      })
      return this.endedAfterCancel(item.id, runId)
    }
    if (limited) {
      // no verdict: kept as `rate_limited`, so the next kick assesses again (`wantsPreflight`)
      items.setPreflight(item.id, {
        verdict: 'rate_limited',
        report: null,
        limits,
        run_id: runId,
        ...withCutOff(spentOver(agents), earlier),
      })
      const n = preflightCutOffStreak(items.events(item.id))
      this.cutOff(item.id, runId, config.model, n, 'PREFLIGHT', limited.retryAfterS)
      this.base.log(
        `${item.id}: preflight cut off by the rate limit → ${this.base.mustGet(item.id).state}`,
      )
      return 'cut_off'
    }
    const { report, verdict, text } = assessed ?? {
      report: null,
      verdict: 'error' as const,
      text: `Preflight failed: ${failed}\n\nNext: enqueue again to run without it, or cancel.`,
    }
    // every attempt counts: the stored run is the one whose report decided
    items.setPreflight(item.id, {
      verdict,
      report,
      limits,
      run_id: runId,
      ...withCutOff(spentOver(agents), earlier),
    })
    items.event(item.id, 'factory', 'preflight', text, { runId })
    // the repository's setting answered the questions: the write run hears it as a message
    if (verdict === 'answered')
      items.event(item.id, 'factory', 'message', ACCEPTED_RECOMMENDATIONS, { runId })
    this.base.log(`${item.id}: preflight ${verdict}`)
    return verdict === 'pass' || verdict === 'answered'
  }

  /**
   * A human cancelled the task while its preflight ran (`tiller task cancel`, from another
   * process). CANCELLED is final: once seen, it stays.
   */
  private cancelled(id: string): boolean {
    return this.base.mustGet(id).state === 'CANCELLED'
  }

  /**
   * The preflight (or the approach) of a cancelled task ends: its answer is dropped, an event says
   * so. False.
   */
  private endedAfterCancel(
    id: string,
    runId?: string,
    kind: 'preflight' | 'approach' = 'preflight',
  ): false {
    this.items.event(id, 'factory', kind, `${kind} ended after cancel`, { runId })
    this.base.log(`${id}: ${kind} ended after cancel`)
    return false
  }

  /**
   * One read-only agent run before the first write run (the preflight, the approach): the tree as
   * it is, the limits of `PREFLIGHT_RUN` (in `r.config`), the skills in the context file.
   * `record` completes its manifest.
   */
  private async readOnlyOnce(
    item: WorkItem,
    r: {
      kind: Extract<RunManifest['run']['kind'], 'preflight' | 'approach'>
      config: Config
      limitsFrom: RunLimitSources
      prompt: string
      skills: ResolvedSkill[]
      image: string
      ws: string
      repo: TaskRepo
      messages: number[]
    },
  ) {
    const runId = runIdFor(`${item.id}-${r.kind}`)
    const dir = await this.items.store.runDir(runId)
    const overlay = await overlayContext(
      r.ws,
      contextFileFor(r.config.harness),
      r.skills,
      undefined,
      r.repo,
    )
    const context = r.skills.length ? renderContext(undefined, r.skills) : ''
    const { agent, usage, record } = await this.base.launcher.launch(item, {
      id: runId,
      dir,
      kind: r.kind,
      seq: null,
      head: await r.repo.head(),
      label: `${item.id} ${r.kind}`,
      config: r.config,
      limitsFrom: r.limitsFrom,
      configId: configHash(r.config, r.prompt, context),
      skills: r.skills,
      image: r.image,
      workspace: r.ws,
      template: `${r.kind}.md`,
      prompt: r.prompt,
      context: overlay.rendered,
      resumed: null,
      messages: r.messages,
      cleanup: overlay.restore,
    })
    this.noteGateway(item.id, runId, usage)
    return {
      runId,
      agent,
      usage,
      record: () => record({ signal: null, commit: null, verification: null }),
    }
  }

  /**
   * The approach (`approach.ts`): a read-only agent writes how the task will be done (the rule,
   * what it leaves out, how it is tested), run like the preflight (`PREFLIGHT_RUN` limits, a
   * manifest of kind `approach`). Its text, or why there is none, goes on the timeline; the
   * caller moves the task to WAITING_FOR_HUMAN. An answer that does not read is asked for once
   * more. `cut_off`: the model API's rate limit cut it off and the task is back in the queue.
   */
  private async approach(
    queued: WorkItem,
    dailyCap = false,
  ): Promise<'written' | 'failed' | 'cut_off' | 'cancelled'> {
    this.base.launcher.modelEnv()
    const { items } = this.deps
    const id = queued.id
    const decision = this.base.gates.approachDecision(id)
    const profile = await this.base.profiles.forTask(queued)
    const config = await this.base.configFor(queued, undefined, { dailyCap })
    const { ws, repo, item } = await this.workspace(queued)
    if (this.cancelled(id)) {
      this.endedAfterCancel(id, undefined, 'approach')
      return 'cancelled'
    }
    const skills = await this.skillsFor(item, config, repo)
    const messages = items.pendingMessageEvents(id)
    const issue = issueText(
      item,
      messages.filter((m) => m.actor !== 'factory').map((m) => m.text),
      items.preflight(id)?.report?.questions,
      messages.filter((m) => m.actor === 'factory').map((m) => m.text),
    )
    const prompt = (await this.base.paths.prompt('approach.md')).replace('{{issue}}', () => issue)
    this.base.log(`${id}: approach (${config.harness} ${config.model}; ${decision.why})`)
    const run = { ...config, limits: { ...config.limits, ...PREFLIGHT_RUN } }
    const limitsFrom = readOnlyLimitsFrom(this.base.limitsFrom(config.model, config))
    const {
      report: text,
      failed,
      limited,
      run: { runId },
      agents,
    } = await readTwice({
      read: () =>
        this.readOnlyOnce(item, {
          kind: 'approach',
          config: run,
          limitsFrom,
          prompt,
          skills,
          image: profile.image,
          ws,
          repo,
          messages: messages.map((m) => m.id),
        }),
      parse: ({ agent }) => renderApproach(parseApproach(agent.finalText)),
      failure: ({ agent }) =>
        agentFailure(agent, run.limits, { from: limitsFrom, model: config.model }),
      again: (why, once) => {
        const again = `Approach could not be read: ${why}\n\nAsking once more.`
        items.event(id, 'factory', 'approach', again, { runId: once.runId })
      },
      stopped: () => this.cancelled(id),
      settle: (once) => once.record(),
      now: () => this.base.rateLimits.now(),
    })
    // what every attempt spent counts, whatever came of it
    const written: ApproachWritten = { agent_text: text, run_id: runId, ...spentOver(agents) }
    items.setApproachWritten(id, written)
    if (this.cancelled(id)) {
      this.endedAfterCancel(id, runId, 'approach')
      return 'cancelled'
    }
    if (limited) {
      const n = preflightCutOffStreak(items.events(id))
      this.cutOff(id, runId, config.model, n, 'PREFLIGHT', limited.retryAfterS)
      this.base.log(`${id}: approach cut off by the rate limit → ${this.base.mustGet(id).state}`)
      return 'cut_off'
    }
    if (text === null) {
      items.event(
        id,
        'factory',
        'approach',
        `Approach failed: ${failed}\n\nNext: enqueue again to have it written again, write it yourself (\`tiller task approach ${id} --correct <file|->\`), or cancel.`,
        { runId },
      )
      return 'failed'
    }
    items.event(
      id,
      'factory',
      'approach',
      `Approach written; the first run waits for a person (${decision.why}).\n\n${text}\n\nNext: ${approachNext(id)}.`,
      { runId },
    )
    return 'written'
  }

  /**
   * What the next run of a task is told: the issue for a first run, what was said since for a
   * resumed one, and for a follow-up in a fresh session (`factory.followup.continue: fresh`) the
   * issue, the diff so far and what was said since (`followup.ts`). A task that has run but has no
   * session to resume goes on in a fresh one whatever the setting. What a run that ended early was
   * told is told again (`endedEarly`). `told` = the messages the prompt carries, for the manifest.
   */
  private async promptFor(item: WorkItem, repo: TaskRepo) {
    const { items } = this.deps
    const implement = await this.base.paths.prompt('implement.md')
    const pending = items.pendingMessageEvents(item.id)
    // what the factory adds itself: on a first run under its own heading, not the human's
    const notes: string[] = []
    // a run the rate limit cut off said nothing: the one before it is the last
    const cutOff = items.cutOffRuns(item.id)
    const runs = items.runs(item.id)
    const done = runs.filter((r) => !cutOff.has(r.id))
    // a follow-up: there is a session to go on from, or a run that left none (it was killed, it
    // never got to one); `fresh` starts a new one all the same
    const followup = item.session_id != null || done.length > 0
    const fresh = followup && (item.session_id == null || this.deps.followup?.continue === 'fresh')
    const resume = fresh ? undefined : (item.session_id ?? undefined)
    // what runs that ended early were told: nobody has acted on it yet
    const early = endedEarly(runs, cutOff, fresh)
    const events = early.length || fresh ? items.events(item.id) : []
    const startOf = (runId: string | undefined) =>
      events.find((e) => e.kind === 'run_started' && e.run_id === runId)?.id ?? 0
    const heard = done.at(-1 - early.length)
    const open = new Set(pending.map((m) => m.id))
    const again = early.length
      ? events.flatMap((e) =>
          e.kind === 'message' && e.text && e.id > startOf(heard?.id) && !open.has(e.id)
            ? [{ id: e.id, text: e.text, actor: e.actor }]
            : [],
        )
      : []
    const told = [...again, ...pending]
    // The agent's last commit did not pass verification and a human sends it back: it has to
    // know what failed, whatever the human wrote. (An update or a CI failure says so itself, in
    // the factory's own message.)
    // (a run that ended early without a commit left the commit before it the last)
    const lastRun = early.every((r) => !r.commit_sha) ? heard : done.at(-1)
    const verdict = items.lastVerified(item.id)
    const failedLast =
      verdict?.text &&
      verdict.run_id === lastRun?.id &&
      (verdict.verdict?.status === 'fail' || verdict.verdict?.status === 'error')
    const said = told.some((m) => m.actor === 'factory' && m.text.includes('verification'))
    if (followup && failedLast && !said)
      notes.push(
        `The factory's verification of your last commit did not pass, and nothing was pushed:\n\n${verdict.text}`,
      )
    // the same session goes on: it has to know why it stopped (a fresh one: that the work may be
    // unfinished)
    const last = runs.at(-1)
    if (followup && last && cutOff.has(last.id))
      notes.unshift(fresh ? CUT_OFF_FRESH : CUT_OFF_RESUME)
    else if (early.length || (resume && last && last.agent_exit !== 'ok'))
      notes.unshift(
        fresh ? INTERRUPTED_FRESH : again.length ? INTERRUPTED_RESUME : ENDED_EARLY_RESUME,
      )
    // An open merge is concluded by this run's commit, markers and all: the agent hears of it
    // even when the update's own message is no longer pending (a worker restarted mid-run, an
    // update that died before it queued the task).
    const unmerged = (await repo.merging()) ? await repo.conflicts() : []
    if (unmerged.length) notes.unshift(openMergeMessage(unmerged))
    // the approach a person approved: the run that reads the issue reads it too
    const record = resume ? undefined : items.approach(item.id)
    const approach =
      record?.approved_text != null
        ? {
            text: record.approved_text,
            approved_by: record.approved_by,
            corrected: record.corrected,
          }
        : undefined
    // the task as the run that reads the issue gets it
    const taskText = (humans: string[], fromFactory: string[]) =>
      [
        issueText(
          item,
          humans,
          items.preflight(item.id)?.report?.questions,
          fromFactory,
          approach?.text,
        ),
        // the repository's known-unstable tests: a failure of one is not the run's to chase
        unstableSection(items.repos.unstable(item.repo)),
      ]
        .filter(Boolean)
        .join('\n\n')
    if (resume) {
      const template = TEMPLATES.resume
      const messages = told.map((m) => m.text)
      const prompt = resumePrompt(await this.base.paths.prompt(template), notes, messages)
      return { prompt, implement, told, resume, approach, template }
    }
    if (fresh) {
      const firstRun = events.find((e) => e.kind === 'run_started')?.id ?? Number.POSITIVE_INFINITY
      // told again: with the open messages, but what was said before the first run stays with the
      // task (an answer under the preflight's questions)
      const since = [...again.filter((m) => m.id > firstRun), ...pending]
      const now = new Set(since.map((m) => m.id))
      // what a human said before this round: the new session has not heard it
      const said = events.filter((e) => e.kind === 'message' && !now.has(e.id) && e.text)
      const earlier = said.filter((e) => e.actor !== 'factory').map((e) => e.text as string)
      // what the factory said with the task, as the first run read it (the setting's answer to
      // the preflight's questions); its later messages (CI, findings, conflicts) are in the diff
      const withTask = said
        .filter((e) => e.actor === 'factory' && e.id < firstRun)
        .map((e) => e.text as string)
      const template = TEMPLATES.fresh
      const prompt = freshPrompt(await this.base.paths.prompt(template), {
        task: taskText(earlier, withTask),
        diff: workSoFar(await repo.branchDiff(item.base_commit), await repo.uncommitted()),
        notes,
        messages: since.map((m) => m.text),
      })
      return { prompt, implement, told, resume, approach, template }
    }
    // replacer function: `$&`, `$'` or `$$` in an issue or a message must stay literal
    const prompt = implement.replace('{{issue}}', () =>
      taskText(
        pending.filter((m) => m.actor !== 'factory').map((m) => m.text),
        [...notes, ...pending.filter((m) => m.actor === 'factory').map((m) => m.text)],
      ),
    )
    return { prompt, implement, told, resume, approach, template: TEMPLATES.first }
  }

  /** The task's config runs another harness now: it cannot resume the session of the one before. */
  private dropForeignSession(id: string, harness: Config['harness']) {
    const { items } = this.deps
    const session = items.get(id)?.session_id
    const of = session && items.runs(id).findLast((r) => r.session_id === session)
    const ran = of && items.store.getConfig(of.config_id)?.harness
    if (ran && ran !== harness) items.setSession(id, null)
  }

  /**
   * Copy the task's agent state before a follow-up run (`followup.ts`). A copy that cannot be made
   * costs a replay of this round, not the run: it is logged and the run goes on.
   */
  private async snapshotState(id: string, stateDir: string, runId: string) {
    try {
      await snapshotState(stateDir, runId)
    } catch (e) {
      this.base.log(`${id}: no copy of the agent state before ${runId}: ${(e as Error).message}`)
    }
  }

  private async runAgent(queued: WorkItem, dailyCap = false) {
    this.base.launcher.modelEnv()
    const { sandbox, items } = this.deps
    const store = items.store
    const profile = await this.base.profiles.forTask(queued)
    const config = await this.base.configFor(queued, undefined, { dailyCap })

    const prepared = await this.workspace(queued)
    const { ws, repo } = prepared
    if (!(await this.registryGate(prepared.item, repo, profile.image, ws))) {
      items.moves.gate(queued.id, ['RUNNING'], { missed: () => {} })
      return
    }
    this.dropForeignSession(queued.id, config.harness)
    // the facts may have gone into the task's text
    const item = this.base.mustGet(queued.id)
    const skills = await this.skillsFor(item, config, repo)
    const stateDir = this.base.paths.stateDir(item.id)
    await mkdir(stateDir, { recursive: true })
    const nm = await ensureDeps(
      sandbox,
      profile,
      ws,
      item.repo,
      (m) => this.base.log(`${item.id}: ${m}`),
      { base: prepared.fresh },
    )

    const { prompt, implement, told, resume, approach, template } = await this.promptFor(item, repo)
    const limitsFrom = this.base.limitsFrom(config.model, config)
    // the repository map: the config's own setting, else tiller.yaml's. On from tiller.yaml, it
    // goes into the config the run records, so its config id differs from a run without it
    const mapOn = config.repo_map ?? this.deps.repoMap ?? false
    const runConfig: Config =
      mapOn && config.repo_map === undefined ? { ...config, repo_map: true } : config
    const repoMap = mapOn
      ? await repoMapFor({
          cacheDir: this.deps.workspaces.cacheDir,
          repo: item.repo,
          paths: await repo.paths(item.base_commit),
          profile,
        })
      : undefined
    const context = skills.length ? renderContext(undefined, skills) : ''
    const configId = configHash(runConfig, implement, context)
    store.upsertConfig(configId, runConfig, implement)

    const runId = runIdFor(item.id)
    const dir = await store.runDir(runId)
    const before = await repo.head()
    // a follow-up round can be replayed from where it started, whichever way it goes on
    if (items.runs(item.id).length) await this.snapshotState(item.id, stateDir, runId)
    // a PR that exists before the run hears about its outcome; the run that opens it does not
    const openPr = items.pulls.pr(item.id)
    // context pack (skills) as untracked overlay, taken back before committing. Symlink-safe: a
    // `CLAUDE.md -> AGENTS.md` link is kept, an agent-planted one is never followed. Written
    // before the run is recorded: a run that could not be set up leaves no run behind, and the
    // messages it would have carried stay pending
    const overlay = await overlayContext(
      ws,
      contextFileFor(config.harness),
      skills,
      repoMap?.text,
      repo,
    )
    const rendered = overlay.rendered
    let run: WorkRun
    try {
      if (rendered) await writeFile(join(dir, 'context.md'), rendered)
      run = items.startRun({
        id: runId,
        item_id: item.id,
        config_id: configId,
        session_id: resume ?? null,
      })
    } catch (e) {
      await overlay.restore()
      throw e
    }
    items.event(item.id, 'factory', 'run_started', `run ${run.seq}`, { runId })
    this.base.log(
      `${item.id}: run ${run.seq} (${config.harness} ${config.model}${resume ? ', resumed' : template === TEMPLATES.fresh ? ', fresh session' : ''})`,
    )

    const { agent, usage, record } = await this.launched(item, overlay.restore, {
      id: runId,
      dir,
      kind: 'run',
      seq: run.seq,
      head: before,
      label: `${item.id} run ${run.seq}`,
      config: runConfig,
      limitsFrom,
      configId,
      skills,
      image: profile.image,
      workspace: ws,
      template,
      prompt,
      context: rendered,
      repoMap,
      resumed: resume ?? null,
      messages: told.map((m) => m.id),
      approach,
      volumes: nm.volumes,
      tmpfs: nm.scratch,
      stateDir,
      cleanup: overlay.restore,
    })
    this.noteGateway(item.id, runId, usage)
    // the model API's rate limit ended the run: not the task's failure, it is retried
    const cut = rateLimited(agent, usage, this.base.rateLimits.now())
    // a tool the image lacks costs the agent turns: surface it as a sandbox defect
    const missing = missingCommands(agent.transcript)
    if (missing.length) {
      const list = missing.map((m) => `${m.command} ×${m.count}`).join(', ')
      items.event(item.id, 'factory', 'state', `sandbox image lacks: ${list}`, { runId })
    }

    // factory commits from the trusted git dir; push happens from here too
    const { signal, text, subject } = parseSignal(agent.finalText)
    const naming = await this.base.naming(item.repo, item.base_commit)
    // A run cut off during an update from the base branch leaves the merge open (MERGE_HEAD and
    // the work tree as they are): committing would conclude it with the conflict markers in the
    // history. Its retry goes on with the same merge, and its commit concludes it.
    const leaveMergeOpen = cut !== undefined && (await repo.merging())
    const after = leaveMergeOpen
      ? undefined
      : await repo.commitAll(commitMessage(naming, item, subject, run.seq))
    const patch = after ? await repo.diff(before, after) : ''
    await writeFile(join(dir, 'diff.patch'), patch)
    const stats = diffStats(patch)

    // A run that failed before its first turn, or without a word, may not have got its prompt
    // into the session: on record without one, so the next run is told the same (`endedEarly`).
    // The session itself is not to blame (a container that did not start, a model server that is
    // down) and stays the task's, unless the harness says it is gone or a second run in a row
    // failed so on it: whatever a harness makes of a session it cannot resume, a task does not
    // fail on it forever. Without a session the next run starts fresh.
    const unheard = (exit: string | null, id: string | null | undefined) => exit !== 'ok' && !id
    const deaf =
      !cut &&
      unheard(agent.exit, agent.exit === 'error' && agent.turns === 0 ? null : agent.session_id)
    const session = deaf ? null : (agent.session_id ?? resume ?? null)
    const cutOff = items.cutOffRuns(item.id)
    const previous = items.runs(item.id).findLast((r) => r.id !== runId && !cutOff.has(r.id))
    const again = previous?.finished_at && unheard(previous.agent_exit, previous.session_id)
    if (!deaf) items.setSession(item.id, session)
    else if (agent.session_lost || (resume && again)) items.setSession(item.id, null)
    items.finishRun(runId, {
      session_id: session,
      duration_s: agent.duration_s,
      cost_usd: agent.cost_usd,
      turns: agent.turns ?? null,
      agent_exit: agent.exit,
      signal,
      commit_sha: after ?? null,
      diff_files: stats.files,
      diff_lines: stats.lines,
    })
    // its cost counts as spent from here on: the checks and readings that follow hold nothing
    this.base.securityDay.release(item.id)
    const cost = agent.cost_usd === null ? '?' : `$${agent.cost_usd.toFixed(2)}`
    items.event(
      item.id,
      'factory',
      'run_finished',
      `run ${run.seq}: ${agent.exit} · ${cost} · ${agent.turns ?? '?'} turns · ${stats.files} files`,
      { runId },
    )

    // Neither finished nor failed: no delivery, no PR comment, no outcome of an update from the
    // base branch. What it cost counts (above); its messages stay pending for the retry.
    if (cut) {
      const n = cutOffStreak(items.events(item.id), new Set([...items.cutOffRuns(item.id), run.id]))
      const retried = this.cutOff(item.id, run.id, config.model, n, 'RUNNING', cut.retryAfterS)
      await record({ signal, commit: after ?? null, verification: null })
      if (!retried && openPr)
        await replyOnPr(
          this.base,
          item,
          openPr.number,
          `**Run ${run.seq} failed** (the model API's rate limit cut off ${RATE_LIMIT_RETRIES + 1} runs in a row). Comment \`/tiller\` to retry.\n\n— codetiller · ${item.id}`,
          runId,
        )
      this.base.log(
        `${item.id}: run ${run.seq} cut off by the rate limit → ${this.base.mustGet(item.id).state}`,
      )
      return
    }

    const reply = await this.settle(item, {
      run,
      dir,
      exit: agent.exit,
      stderr: agent.stderr,
      limit: agent.limit,
      key_refused: agent.key_refused,
      limits: config.limits,
      limitsFrom,
      model: config.model,
      signal,
      text,
      head: after ?? before,
    })
    await record({
      signal,
      commit: after ?? null,
      verification:
        items.events(item.id).findLast((e) => e.kind === 'verification' && e.run_id === runId)
          ?.text ?? null,
    })
    if (openPr)
      await replyOnPr(
        this.base,
        item,
        openPr.number,
        `${reply}\n\n— codetiller · ${item.id}`,
        runId,
      )
    this.base.log(`${item.id}: run ${run.seq} → ${this.base.mustGet(item.id).state}`)
  }

  /**
   * Start the agent of a write run. When it does not start (the gateway or the sandbox is down,
   * the harness cannot run) the run is taken back: the context overlay leaves the work tree, the
   * run's directory and its copy of the agent state go, and the messages stay pending for the
   * next run. A failure after the agent ran (it wrote output, or ended) is not that: the agent
   * may have read the messages and changed the work tree, so the run stays on record.
   */
  private async launched(item: WorkItem, restore: () => Promise<unknown>, run: FactoryRun) {
    let ran = false
    const onOutput = () => {
      ran = true
    }
    try {
      return await this.base.launcher.launch(item, { ...run, onOutput })
    } catch (e) {
      await restore()
      if (!ran) {
        this.items.dropRun(run.id)
        await rm(run.dir, { recursive: true, force: true }).catch(() => {})
        if (run.stateDir)
          await rm(stateSnapshotDir(run.stateDir, run.id), { recursive: true, force: true }).catch(
            () => {},
          )
      }
      throw e
    }
  }

  /**
   * A run (a write run from RUNNING, an assessment from PREFLIGHT) the model API's rate limit cut
   * off, the `n`-th of the task in a row: the task goes back to QUEUED and no run on `model`
   * starts before the back-off (doubling with each cut-off run of the task in a row, at least the
   * `retry-after` the API asked for). After `RATE_LIMIT_RETRIES` retries in a row it is FAILED.
   * The timeline entry, on the run, is what marks it cut off. True = queued for a retry.
   */
  private cutOff(
    id: string,
    runId: string,
    model: string,
    n: number,
    from: 'RUNNING' | 'PREFLIGHT',
    retryAfterS?: number,
  ): boolean {
    const { items } = this.deps
    const limits = this.base.rateLimits
    const until = new Date(limits.now() + backoffSeconds(n, retryAfterS) * 1000)
    limits.hold(model, until.getTime())
    // on the timeline whether or not the task moves: the mark is the run's, and what it carried
    // stays pending, the retries are counted and the model is held back by reading it
    const mark = (said: Said) => () => {
      items.say(id, 'state', said, runId)
    }
    if (n > RATE_LIMIT_RETRIES) {
      const note = mark(exhaustedEvent(model, until, n))
      items.moves.fail(id, [from], { moved: note, missed: note })
      return false
    }
    items.moves.requeue(id, [from], {
      moved: mark(retryEvent(model, until, n)),
      // moved elsewhere meanwhile (a restarted worker failed it): no retry to promise
      missed: mark(notRetriedEvent(model, until)),
    })
    limits.holdTask(id, model, until.getTime())
    return true
  }

  /**
   * A finished run moves its task on: failed, waiting for an answer, or delivered (verified,
   * read, pushed). Returns what the task's PR is told about it.
   */
  private async settle(
    item: WorkItem,
    r: {
      run: WorkRun
      dir: string
      exit: AgentResult['exit']
      /** what the agent wrote to stderr (`agent.stderr.log`) */
      stderr?: string
      /** set when the run ended at its turn limit */
      limit?: AgentResult['limit']
      /** the model key that was refused, when the run ended on that */
      key_refused?: AgentResult['key_refused']
      limits: Config['limits']
      /** where each of `limits` came from, and the model whose entry that is */
      limitsFrom: RunLimitSources
      model: string
      signal: AgentSignal
      text: string
      /** the branch head after the run */
      head: string
    },
  ): Promise<string> {
    const { items } = this.deps
    const { run, dir, signal, text } = r
    const runId = run.id
    if (r.exit !== 'ok') {
      // a limit that ended the run is named with its value, a refused key as such; else the exit
      const limit = limitHit(r, r.limits, { from: r.limitsFrom, model: r.model })
      const why = limit ?? `agent ${r.exit}`
      const tail = !limit && r.exit === 'error' ? stderrTail(r.stderr) : ''
      const note = () => {
        items.event(
          item.id,
          'factory',
          'state',
          `${why}; enqueue again to retry${tail ? `\nagent.stderr.log ends with:\n${tail}` : ''}`,
          { runId },
        )
      }
      items.moves.fail(item.id, ['RUNNING'], { moved: note, missed: note })
      // the pull request may be public, and another run would end the same way
      if (r.key_refused) return `**Run ${run.seq} failed**: ${KEY_REFUSED_PUBLIC}.`
      return `**Run ${run.seq} failed** (${why}). Comment \`/tiller\` to retry.`
    }
    if (signal === 'needs_human') {
      const question = text || '(no question text)'
      // said even when the task has left RUNNING meanwhile: nothing else keeps what the run asked
      const ask = () => {
        items.event(item.id, 'agent', 'question', question, { runId })
      }
      items.moves.gate(item.id, ['RUNNING'], { moved: ask, missed: ask })
      return `**Run ${run.seq}: the agent needs an answer.**\n\n${forgeSafe(question)}\n\nAnswer with a comment starting with \`/tiller\`.`
    }
    const note = signal === 'none' ? '\n\n(agent ended without a TILLER: status line)' : ''
    items.event(item.id, 'agent', 'summary', `${text || '(no summary)'}${note}`, { runId })
    const d = await this.delivery.deliver(item, { run, label: `run ${run.seq}`, dir }, text, (m) =>
      this.base.log(`${item.id}: ${m}`),
    )
    // a review round sent back: the next run starts once this one is done (the worker's
    // `active` set keeps the two apart)
    if (d.requeued) items.moves.startRound(item.id, { missed: () => {} })
    else items.moves.finish(item.id, d.pushed ? 'PR_OPEN' : 'REVIEW', { missed: () => {} })
    // what was pushed: the factory may have committed a lockfile on top of the run's commit
    const pushed = d.pushed ? await this.base.paths.repo(item.id).head() : r.head
    return [
      d.pushed
        ? `**Run ${run.seq} pushed** ${pushed.slice(0, 7)}.`
        : d.requeued
          ? `**Run ${run.seq} finished; the second reader's concerns went back to the agent.**`
          : `**Run ${run.seq} finished, nothing pushed.**`,
      forgeSafe(text) || '(agent gave no summary)',
      checks(d),
      // another run would be refused the same way: the next step is the human's, outside the task
      ...(d.refused
        ? [`**No pull request:** ${forgeSafe(d.refused)}`]
        : d.pushed || d.requeued
          ? []
          : ['Comment `/tiller <instructions>` to continue.']),
    ].join('\n\n')
  }

  /**
   * What the gateway refused of a run goes on the timeline: a refusal is either the budget doing
   * its work or the agent trying something a run has no business doing.
   */
  private noteGateway(itemId: string, runId: string, usage: GatewayUsage | undefined) {
    if (!usage?.refused) return
    const reasons = Object.entries(usage.reasons)
      .map(([why, n]) => `${why}${n > 1 ? ` ×${n}` : ''}`)
      .join('; ')
    this.items.event(
      itemId,
      'factory',
      'state',
      `model gateway refused ${usage.refused} call(s): ${reasons.slice(0, 600)}`,
      { runId },
    )
  }
}

/** how the timeline says a task was brought up to the base after waiting for `before` */
const waitedWords = (before: string) => ` (it waited for ${before})`

/** the entry that says so: the catch-up after waiting for `before` is done, or not tried again */
const waitedEvent = (text: string, before: string): Said<'waited'> => ({
  text,
  cause: 'waited',
  detail: { task: before },
})

const currentEvent = (branch: string | undefined, head: string, before: string) =>
  waitedEvent(
    `starts from the current ${branchWords(branch).slice('the '.length)} at ${head.slice(0, 8)}${waitedWords(before)}`,
    before,
  )

/**
 * The part before it the task waited for, now merged, when the task has not been brought up to
 * the base that has it yet; undefined = nothing to do. Brought up = a run of it started after the
 * merge (so a task whose runs all came after the merge, such as one from before the catch-up was
 * kept with its pull request long open, is never touched), or the timeline has an entry of cause
 * `waited` that names the part: the catch-up was done (its run may not have started), or it was
 * skipped because an earlier update was still open. Either way it is not tried again. The merge is
 * when the part became COMPLETED, a state nothing leaves: its `updated_at`. A task sent out of
 * order waited for nothing.
 */
function waitedFor(items: WorkItems, id: string): string | undefined {
  const before = items.predecessor(id)
  const part = before ? items.get(before) : undefined
  if (!before || part?.state !== 'COMPLETED') return undefined
  const last = items.runs(id).at(-1)
  if (last && last.started_at > part.updated_at) return undefined
  const done = items
    .events(id)
    .some((e) => e.actor === 'factory' && detailOf(e, 'waited')?.task === before)
  return done ? undefined : before
}

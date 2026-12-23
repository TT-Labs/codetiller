import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type Harness, loadConfig } from '../config/config.js'
import { repoSkill } from '../context/resolve.js'
import { loadSkill } from '../context/skills.js'
import type { Store } from '../store/store.js'
import { UserError } from '../util/errors.js'
import { git } from '../workspace/git.js'
import { awaitingApprovalError } from './approach.js'
import { FactoryBase, NO_PREFLIGHT } from './base.js'
import { BranchOps } from './branch-ops.js'
import { originRef } from './branches.js'
import { Delivery } from './delivery.js'
import { type CreateWorkItem, type FactoryDeps, MAX_CONCURRENT, NotCreated } from './deps.js'
import { type ProofStatus, proofStatus } from './fix-round.js'
import { type FollowupFilter, FollowupReplay, type FollowupRound } from './followup-replay.js'
import { hasCommit } from './git-read.js'
import { IssueIntake } from './intake.js'
import { WorkItems } from './items.js'
import { LoopStep } from './loop-step.js'
import { checkManifest, type ManifestCheck, type RunManifest, readManifest } from './manifest.js'
import { MergeSwitch } from './merge-switch.js'
import { type FactoryMetrics, factoryMetrics } from './metrics.js'
import {
  CANCELLABLE,
  CLOSABLE,
  type EventCause,
  isOneOf,
  QUEUEABLE,
  type Via,
  type WorkItem,
} from './model.js'
import { branchName } from './naming.js'
import { onboardRepo } from './onboarding.js'
import { describeHold, type InFlight, idleOverlap } from './overlap.js'
import { type ParkedFrom, Parking, parkedBy } from './parking.js'
import { exists } from './paths.js'
import { PullSync } from './pr-sync.js'
import { ACCEPTED_RECOMMENDATIONS, recommendsAll, withCutOff } from './preflight.js'
import type { StoredReview } from './pulls.js'
import { provenRules, type ReadChangeOptions, Readers } from './readers.js'
import {
  type RereadCandidate,
  type RereadFilter,
  type RereadSpend,
  reread,
  rereadCandidates,
} from './reread.js'
import {
  type Classify,
  REVIEW_DEFAULTS,
  type Reader,
  type ReviewLevel,
  sendsDeep,
} from './review.js'
import { Runs } from './runs.js'
import { unknownRepos } from './security.js'
import {
  type TaskAttempt,
  type TaskHold,
  type TaskItem,
  type TaskListEntry,
  type TaskOrder,
  type TaskView,
  taskApproach,
  taskCi,
  taskEvent,
  taskItem,
  taskListEntry,
  taskLoop,
  taskParked,
  taskPreflight,
  taskReading,
  taskRun,
  taskVerification,
} from './task-view.js'
import type { From } from './transitions.js'
import { WorkerLock } from './worker-lock.js'

const NAME = /^[a-z0-9][a-z0-9._-]{0,80}$/
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/

/** What `createFactory` takes: the deps of a factory, with the open store its tasks are in. */
export type CreateFactory = Omit<FactoryDeps, 'items'> & { store: Store }

/**
 * A factory over the tasks of `store`: the one way to make one outside this package, whose storage
 * classes stay inside. It only builds: no worker, no lock, no timer, nothing written until a
 * method is called.
 */
export const createFactory = ({ store, ...deps }: CreateFactory): Factory =>
  new Factory({ ...deps, items: new WorkItems(store) })

/** What a person may ask for with a run ({@link Factory.enqueue}). */
export interface EnqueueOptions {
  /** start the first run without the assessment */
  skipPreflight?: boolean
  /**
   * before its first write run, the task waits for an approach a person approves
   * (`factory.approach`), whatever the repository's `approach.paths` say
   */
  approach?: boolean
  /** run on this model from now on (null = back to the default); omitted = no change */
  model?: string | null
  /**
   * the task starts without waiting: neither for the part before it in a split nor for running
   * work and open pull requests its files overlap with. A task already queued and held back may be
   * sent out of order too
   */
  outOfOrder?: boolean
  /** at the preflight's gate, run a task it found too large as one task, not split */
  asOne?: boolean
  /** at the preflight's gate, answer each of its questions with the option the question recommends */
  acceptRecommendations?: boolean
  /** who, when the authenticating proxy said (here and in the other calls a human makes) */
  person?: string
  /** what the timeline's `enqueued` line says (findings a person sent), before any wait */
  note?: string
  /** what that line sent the agent, as data (findings a person sent) */
  cause?: EventCause
  /** `mcp`: the person acted through an MCP client; its entries say so */
  via?: Via
}

/** What `tiller repo list` says of an onboarded repository besides `Factory.repositories`. */
export interface OnboardedRepo {
  /** its sandbox profile is the one onboarding proposed; false = it carries its own */
  proposed: boolean
  /** the last baseline check; null = not checked */
  checked: { head: string; ok: boolean; summary: string } | null
}

/**
 * Control plane, local: work items, human-built queue, one ephemeral container per run,
 * persistent workspace + agent session per item. The agent never gets tracker/forge credentials;
 * the factory commits its changes after each run (from a git dir the agent can't reach), verifies
 * the commit in a fresh container, opens the draft PR and carries review feedback from the PR back
 * to the agent.
 *
 * This class is the queue and what a human does with a task; the work is in its parts: `Runs`
 * (one run), `Delivery` (verify, push), `Readers` (second and deep reader), `LoopStep` (the
 * review loop), `IssueIntake` (tracker), `PullSync` (forge), `MergeSwitch` (auto-merge),
 * `BranchOps` (update and verify without an agent), `Parking` (a task that holds no one).
 */
export class Factory {
  private timer: NodeJS.Timeout | undefined
  private intakeTimer: NodeJS.Timeout | undefined
  /** only a started worker (ui server, `tiller task run`) executes; other processes just queue */
  private working = false
  private workerLock: WorkerLock | undefined
  private readonly items: WorkItems
  private readonly base: FactoryBase
  private readonly runs: Runs
  private readonly intake: IssueIntake
  private readonly mergeSwitch: MergeSwitch
  private readonly branchOps: BranchOps
  private readonly parking: Parking
  private readonly pullSync: PullSync
  private readonly readers: Readers
  private readonly loopStep: LoopStep
  private readonly delivery: Delivery
  private readonly followups: FollowupReplay

  constructor(private readonly deps: FactoryDeps) {
    this.items = deps.items
    this.base = new FactoryBase(deps, () => this.kick())
    this.readers = new Readers(this.base)
    this.loopStep = new LoopStep(this.base, this.readers)
    this.delivery = new Delivery(this.base, this.readers, this.loopStep)
    this.runs = new Runs(this.base, this.delivery)
    this.followups = new FollowupReplay(this.base, this.readers)
    this.intake = new IssueIntake(this.base, (input) => this.create(input))
    this.mergeSwitch = new MergeSwitch(this.base, this.readers)
    this.branchOps = new BranchOps(this.base, this.delivery)
    this.parking = new Parking(this.base, this.branchOps)
    this.pullSync = new PullSync(this.base, this.mergeSwitch, this.branchOps, this.parking)
  }

  get canRun() {
    return Boolean(this.deps.env)
  }

  get canImport() {
    const { tracker } = this.deps
    return Boolean(
      tracker &&
        (this.base.repos.projects().length ||
          (tracker.dependabot && this.base.repos.sourceProjects('dependabot').length) ||
          (tracker.codeScanning && this.base.repos.sourceProjects('code-scanning').length)),
    )
  }

  get canSync() {
    return Boolean(this.deps.forge)
  }

  /** Is this process doing the work, and can it reach the model and GitHub? */
  status() {
    const states = this.items.list().map((i) => i.state)
    const count = (s: WorkItem['state']) => states.filter((x) => x === s).length
    return {
      /** a worker in this process executes queued runs */
      worker: this.working,
      canRun: this.canRun,
      canImport: this.canImport,
      canSync: this.canSync,
      queued: count('QUEUED'),
      running: count('RUNNING') + count('PREFLIGHT'),
      intake: this.intake.lastIntake ?? null,
      sync: this.pullSync.lastSync ?? null,
      projects: this.base.repos.projects().map((p) => ({ repo: p.repo, label: p.label })),
      /**
       * every repository the factory knows and the label intake imports its issues by; null = no
       * label, no issue intake (MCP's `import_issues` finds nothing there)
       */
      repos: this.base.repos.repositories().map((r) => ({
        repo: r.repo,
        label: this.base.repos.projects().find((p) => p.repo === r.repo)?.label ?? null,
      })),
    }
  }

  /**
   * The manifest of a run (or preflight) and whether its inputs can still be
   * rebuilt unchanged: commits in the repo cache, skill files, the image, the stored prompt.
   */
  async checkRun(runId: string): Promise<{ manifest: RunManifest; checks: ManifestCheck[] }> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) throw new UserError('bad run id')
    const dir = join(this.items.store.artifactsDir, runId)
    const manifest = await readManifest(dir).catch(() => {
      throw new UserError(`no manifest for ${runId} (older runs have none)`)
    })
    const { workspaces, sandbox } = this.deps
    const nothing = () => null
    const checks = await checkManifest(manifest, {
      hasCommit: (repo, commit) => hasCommit(workspaces.repoCache(repo), commit),
      factorySkill: (ref) =>
        loadSkill(this.base.paths.skillDirs(), ref).then((s) => s.body, nothing),
      repoSkill: (repo, commit, path) =>
        git(workspaces.repoCache(repo), 'show', `${commit}:${path}`).then(
          (text) => repoSkill({ path, text }).body,
          nothing,
        ),
      imageId: async (image) => (await sandbox.imageId?.(image)) ?? null,
      prompt: () => readFile(join(dir, 'prompt.md'), 'utf8').catch(nothing),
    })
    return { manifest, checks }
  }

  // ---- what a task is, for the API and the CLI (`task-view.ts`) --------------------------------

  /** The task alone: is it there, and in which state; undefined = no such task. */
  task(id: string): TaskItem | undefined {
    const item = this.items.get(id)
    return item && taskItem(item)
  }

  /** Every task, newest first, with its runs and what it cost. */
  taskList(): TaskListEntry[] {
    const totals = this.items.totals()
    const experiments = this.items.experiments()
    return this.items.list().map((i) => taskListEntry(i, experiments.has(i.id), totals.get(i.id)))
  }

  /** Everything there is to show of a task; undefined = no such task. */
  async taskView(id: string): Promise<TaskView | undefined> {
    const item = this.items.get(id)
    if (!item) return undefined
    const { pulls, store } = this.items
    const events = this.items.events(id)
    const runs = this.items.runs(id)
    const review = pulls.review(id)
    const deepReview = pulls.review(id, 'deep')
    const [proofs = [], deepProofs = []] = await this.readingProofs(id, review, deepReview)
    const deepSend = deepReview ? await this.deepSendable(id).catch(() => false) : false
    // a config file that is gone must not take the page down
    const model = await this.modelOf(id).catch(() => null)
    const ci = pulls.ci(id)
    const loop = this.items.loops.summary(id)
    const preflight = this.items.preflight(id)
    const approach = this.items.approach(id)
    const parked = this.items.parked(id)
    return {
      item: taskItem(item),
      runs: runs.map((r) => taskRun(r, store.getConfig(r.config_id)?.model ?? null)),
      events: events.map(taskEvent),
      pr: pulls.pr(id) ?? null,
      prState: pulls.state(id) ?? null,
      prTarget: pulls.target(id) ?? null,
      verification: taskVerification(events),
      ci: ci ? taskCi(ci) : null,
      review: review ? taskReading(review, proofs) : null,
      deepReview: deepReview ? taskReading(deepReview, deepProofs) : null,
      deepSend,
      reviewCost: pulls.reviewCost(id),
      reviewLoop: loop ? taskLoop(loop) : null,
      preflight: preflight ? taskPreflight(preflight) : null,
      approach: approach ? taskApproach(approach) : null,
      preflightRecommends: recommendsAll(preflight?.report?.questions ?? []),
      order: this.orderOf(id),
      hold: this.heldBy(id),
      parked: parked ? taskParked(parked, parkedBy(parked)) : null,
      parkable: this.parking.parkable(item),
      attempts: this.attemptsOf(id),
      experiment: this.items.experiments().has(id),
      model,
    }
  }

  /**
   * A run of task `id`, or the run of its preflight or its approach (these record no config of
   * their own: they ran on the task's); undefined = `runId` is not one of this task.
   */
  taskRun(id: string, runId: string): { id: string; config_id: string | null } | undefined {
    const run = this.items.run(runId)
    if (run) return run.item_id === id ? { id: run.id, config_id: run.config_id } : undefined
    return this.items.preflight(id)?.run_id === runId || this.items.approach(id)?.run_id === runId
      ? { id: runId, config_id: null }
      : undefined
  }

  /** Delivery, interventions and cost over every task the factory has seen. */
  metrics(): FactoryMetrics {
    const store = this.items.store
    const experiments = this.items.experiments()
    const all = this.items.list()
    return factoryMetrics(
      all
        .filter((item) => !experiments.has(item.id))
        .map((item) => {
          const runs = this.items.runs(item.id)
          return {
            item,
            runs,
            // a task counts under the model of its last run
            model: store.getConfig(runs.at(-1)?.config_id ?? null)?.model,
            events: this.items.events(item.id),
            preflight: this.items.preflight(item.id),
            approachCost: this.items.approach(item.id)?.cost_usd ?? 0,
            reviewCost: this.items.pulls.reviewCost(item.id),
            pr: this.items.pulls.pr(item.id),
          }
        }),
      // tasks marked as experiments are in no figure; how many there are is said
      all.length - all.filter((item) => !experiments.has(item.id)).length,
    )
  }

  /** the gate's limits, for showing an assessment against them; undefined = preflight off */
  get preflightLimits() {
    return this.deps.preflight?.enabled ? this.deps.preflight : undefined
  }

  /** the factory writes approaches when asked (tiller.yaml `factory.approach.enabled`) */
  get approachEnabled() {
    return this.deps.approach?.enabled === true
  }

  /**
   * Options for a "new task" form: datasets with a sandbox profile, configs with the harness each
   * runs (a config that does not load has none), and the models on offer per harness.
   */
  async options() {
    const { readdir } = await import('node:fs/promises')
    const datasets: string[] = []
    for (const d of await readdir(join(this.deps.root, 'datasets')).catch(() => [])) {
      if (await exists(join(this.deps.root, 'datasets', d, 'profile.yaml'))) datasets.push(d)
    }
    const dirs = [this.deps.root, ...(this.deps.defaults ? [this.deps.defaults] : [])]
    const found = await Promise.all(dirs.map((d) => readdir(join(d, 'configs')).catch(() => [])))
    const configs = [
      ...new Set(
        found
          .flat()
          .filter((f) => f.endsWith('.yaml'))
          .map((f) => f.replace(/\.yaml$/, '')),
      ),
    ]
    const harnesses: Record<string, Harness> = {}
    for (const name of configs) {
      const config = await this.base.paths
        .configPath(name)
        .then(loadConfig)
        .catch(() => undefined)
      if (config) harnesses[name] = config.harness
    }
    return {
      datasets: datasets.sort(),
      configs: configs.sort(),
      harnesses,
      ...this.base.models.settings(),
      canRun: this.canRun,
      canImport: this.canImport,
      projects: this.base.repos.projects().map((p) => ({ repo: p.repo, label: p.label })),
    }
  }

  async create(input: CreateWorkItem): Promise<WorkItem> {
    const title = input.title.trim()
    if (!title) throw new UserError('title is required')
    if (!REPO.test(input.repo)) throw new UserError('repo must be owner/name')
    // no dataset: the profile comes from the repository itself or from its onboarding
    if ((input.dataset && !NAME.test(input.dataset)) || !NAME.test(input.config))
      throw new UserError('bad dataset/config')
    if (input.ref && !REF.test(input.ref)) throw new UserError('bad ref')
    // a config, repository or branch that is not there is the caller's to put right
    const mistake = (what: string) => (e: unknown) => {
      const why = e instanceof Error ? e.message.replace(/\s+/g, ' ').slice(0, 300) : String(e)
      throw new UserError(`${what}: ${why}`)
    }
    const config = await loadConfig(await this.base.paths.configPath(input.config)).catch(
      mistake(`config ${input.config}`),
    )
    if (input.model) this.base.models.check(input.model, config.harness)
    const cache = await this.deps.workspaces
      .ensureRepo(input.repo, [])
      .catch(mistake(`repository ${input.repo}`))
    await this.deps.workspaces.fetch(input.repo).catch(mistake(`repository ${input.repo}`))
    // an explicit ref wins; else the repository's `base` (tiller.yaml), else its default branch
    const branch = input.ref ?? this.base.repos.baseBranch(input.repo)
    const base = (
      await git(cache, 'rev-parse', '--verify', `${originRef(branch)}^{commit}`).catch(
        mistake(`no branch ${branch ?? '(default)'} in ${input.repo}`),
      )
    ).trim()
    const refused = await input.check?.(cache, base)
    if (refused !== undefined) throw new NotCreated(refused)
    // a task without a sandbox to run in is refused here, not when its first run starts
    await this.base.profiles.of(input.repo, base, input.dataset)
    // a mask the repository got wrong is said here, before there is a task
    const naming = await this.base.naming(input.repo, base, true)
    const external_url = input.external_url ?? null
    return this.items.store.db.transaction(() => {
      const item = this.items.create(
        {
          title,
          body: input.body.trim(),
          repo: input.repo,
          dataset: input.dataset,
          config: input.config,
          base_commit: base,
          source: input.source ?? 'manual',
          external_url,
        },
        (id) => branchName(naming, { id, title, repo: input.repo, external_url }),
        input.person,
        input.via,
      )
      if (input.model) this.items.setModel(item.id, input.model)
      input.record?.(item)
      return item
    })()
  }

  /**
   * Human queues a run, optionally with a message (answer, review feedback, extra instructions).
   */
  async enqueue(id: string, message?: string, opts: EnqueueOptions = {}) {
    const { person, via } = opts
    const item = this.base.mustGet(id)
    // queued and held back: sending it out of order is the one thing left to do with it
    const held = item.state === 'QUEUED' && opts.outOfOrder
    if (!isOneOf(QUEUEABLE, item.state) && !held)
      throw new UserError(`can't enqueue a ${item.state} task`)
    // at the approach's gate only a person's approval or correction starts the run
    if (this.base.gates.awaitsApproval(id)) throw awaitingApprovalError(id)
    if (opts.approach) this.checkApproachRequest(id)
    this.checkGateAnswer(id, opts)
    const gateAnswer = Boolean(opts.asOne || opts.acceptRecommendations)
    // a model is checked here, before anything changes; with an answer to the gate it is kept
    // only with that answer (`answerGate`), so an answer refused after the awaits leaves it unchanged
    const harness = opts.model === undefined ? undefined : await this.base.harnessOf(item)
    const setModel = () => {
      if (opts.model !== undefined && harness)
        this.base.models.set(item, opts.model, harness, person)
    }
    if (opts.model && harness) this.base.models.check(opts.model, harness)
    if (!gateAnswer) setModel()
    if (opts.outOfOrder) this.sendOutOfOrder(id, opts)
    const text = message?.trim()
    const say = () => {
      if (text) this.items.event(id, 'human', 'message', text, { person, via })
    }
    if (gateAnswer) this.answerGate(id, opts, setModel, say)
    else {
      // checked again after the awaits above: the approach may have been written meanwhile
      if (this.base.gates.awaitsApproval(id)) throw awaitingApprovalError(id)
      // in the queue already: no move, and no second `enqueued`
      if (held) say()
      // the message with the move or not at all: a retry does not say it twice
      else this.queueRun(id, QUEUEABLE, opts, say)
    }
    this.kick()
    return this.base.mustGet(id)
  }

  /** {@link enqueue} with `outOfOrder`: the task waits neither for its split's order nor for files. */
  private sendOutOfOrder(id: string, { person, via }: EnqueueOptions) {
    if (this.waitsFor(id)) {
      const before = this.items.order(id)?.after_id
      this.items.clearAfter(id)
      this.items.event(id, 'human', 'state', `starts without waiting for ${before}`, {
        person,
        via,
      })
    }
    if (this.items.runs(id).length === 0 && !this.items.outOfOrder(id)) {
      const hold = this.base.holds.fileHold(id)
      this.items.setOutOfOrder(id)
      const text = hold
        ? `starts without waiting for ${hold.id}, though both are expected to change ${hold.files.join(', ')}`
        : 'sent out of order: does not wait for work its files overlap with'
      this.items.event(id, 'human', 'state', text, { person, via })
    }
  }

  /**
   * {@link enqueue} with an answer to the preflight's gate. It is given once, to the gate: from
   * WAITING_FOR_HUMAN only, checked again after the awaits of `enqueue`, its words and the model
   * chosen with it written with the transition or not at all. A second click, or a task that moved
   * on meanwhile, gets nothing twice.
   */
  private answerGate(id: string, opts: EnqueueOptions, setModel: () => void, say: () => void) {
    const { person, via } = opts
    this.items.store.db.transaction(() => {
      this.checkGateAnswer(id, opts)
      setModel()
      this.queueRun(id, ['WAITING_FOR_HUMAN'], opts, () => {
        if (opts.asOne) {
          const text = 'run as one task: the proposed split is not taken'
          this.items.event(id, 'human', 'preflight', text, { person, via })
        }
        if (opts.acceptRecommendations)
          this.items.event(id, 'human', 'message', ACCEPTED_RECOMMENDATIONS, { person, via })
        say()
      })
    })()
  }

  /** The move with everything said in it: `words`, what was asked for, `enqueued` last. */
  private queueRun(
    id: string,
    from: readonly From<'queue'>[],
    opts: EnqueueOptions,
    words: () => void,
  ) {
    const { person, via, cause } = opts
    const waits = this.waitsFor(id)
    const text = [opts.note, waits ? describeWait(waits) : ''].filter(Boolean).join('; ') || null
    this.items.moves.queue(
      id,
      from,
      { by: 'human', text, person, cause, via },
      {
        moved: () => {
          words()
          if (opts.approach) this.askForApproach(id, opts)
          if (opts.skipPreflight && this.base.gates.wantsPreflight(id)) this.skipPreflight(id, opts)
        },
        missed: () => {
          throw new UserError('task changed, retry')
        },
      },
    )
  }

  private askForApproach(id: string, { person, via }: EnqueueOptions) {
    this.items.requestApproach(id)
    const text = 'asked for an approach: the first run waits until a person approves it'
    this.items.event(id, 'human', 'approach', text, { person, via })
  }

  private skipPreflight(id: string, { person, via }: EnqueueOptions) {
    // what an assessment the rate limit cut off spent is kept
    const cut = this.items.preflight(id)
    this.items.setPreflight(id, {
      ...NO_PREFLIGHT,
      verdict: 'skipped',
      ...withCutOff({ cost_usd: null, turns: null, duration_s: null }, cut),
    })
    const text = 'skipped: run without the assessment'
    this.items.event(id, 'human', 'preflight', text, { person, via })
  }

  /** An approach is asked for only while the factory writes them and before the first run. */
  private checkApproachRequest(id: string) {
    if (!this.deps.approach?.enabled)
      throw new UserError(
        'the factory writes no approaches: tiller.yaml factory.approach.enabled is off',
      )
    if (this.items.runs(id).length > 0)
      throw new UserError('the task has run already: an approach comes before its first run')
  }

  /**
   * A person approves the approach the agent wrote: the task is queued and its first run is told
   * it. From the approach's gate only (WAITING_FOR_HUMAN, the text written and not approved), in
   * one transaction with the move to QUEUED. Not offered through MCP: approving is a person's.
   */
  approveApproach(id: string, person?: string) {
    return this.settleApproach(id, undefined, person)
  }

  /**
   * A person replaces the approach with their own `text`: the task is queued and its first run is
   * told that text. At the approach's gate, or after the agent failed to write one; in one
   * transaction with the move to QUEUED. Not offered through MCP: approving is a person's.
   */
  correctApproach(id: string, text: string, person?: string) {
    const own = text.trim()
    if (!own) throw new UserError('the corrected approach is empty')
    return this.settleApproach(id, own, person)
  }

  private settleApproach(id: string, own: string | undefined, person?: string) {
    this.items.store.db.transaction(() => {
      const item = this.base.mustGet(id)
      const a = this.items.approach(id)
      // a failed approach has no text to approve, but may be replaced
      const written = a?.agent_text != null || (own !== undefined && a?.run_id != null)
      if (
        !this.deps.approach?.enabled ||
        item.state !== 'WAITING_FOR_HUMAN' ||
        !a ||
        !written ||
        a.approved_text !== null ||
        this.items.runs(id).length > 0
      )
        throw new UserError(`${id} has no approach waiting for a person`)
      const text = own ?? (a.agent_text as string)
      if (!this.items.approveApproach(id, text, own !== undefined, person))
        throw new UserError('task changed, retry')
      this.items.moves.queue(
        id,
        ['WAITING_FOR_HUMAN'],
        { by: 'human', text: null, person },
        {
          moved: () => {
            this.items.event(
              id,
              'human',
              'approach',
              own === undefined
                ? 'approach approved: the first run follows it'
                : `approach corrected: the first run follows this text\n\n${own}`,
              { person },
            )
          },
          missed: () => {
            throw new UserError('task changed, retry')
          },
        },
      )
    })()
    this.kick()
    return this.base.mustGet(id)
  }

  /**
   * The answers to the preflight's gate make sense only at that gate: before any run, stopped by
   * a preflight that found the task too large (`asOne`) or asked questions that each carry a
   * recommendation (`acceptRecommendations`).
   */
  private checkGateAnswer(id: string, opts: { asOne?: boolean; acceptRecommendations?: boolean }) {
    if (!opts.asOne && !opts.acceptRecommendations) return
    const p = this.items.preflight(id)
    const gated =
      this.base.mustGet(id).state === 'WAITING_FOR_HUMAN' &&
      this.items.runs(id).length === 0 &&
      (p?.verdict === 'too_large' || p?.verdict === 'unclear')
    if (!gated) throw new UserError('the task is not stopped by its preflight')
    if (opts.asOne && p?.verdict !== 'too_large')
      throw new UserError('the preflight did not find the task too large')
    // a task too large runs unsplit only when that is said, so the timeline always records it
    if (p?.verdict === 'too_large' && !opts.asOne)
      throw new UserError(
        'the preflight found the task too large: run it as one task (--as-one) to accept the recommendations',
      )
    if (opts.acceptRecommendations && !recommendsAll(p?.report?.questions ?? []))
      throw new UserError(
        p?.report?.questions.length
          ? 'not every question of the preflight carries a recommendation: answer them instead'
          : 'the preflight asked no questions',
      )
  }

  /**
   * Human approves the split the preflight proposed (the factory never creates tasks
   * on its own). The parts become tasks, not queued; the original is cancelled.
   */
  async split(id: string, person?: string): Promise<WorkItem[]> {
    const item = this.base.mustGet(id)
    const parts = this.items.preflight(id)?.report?.subtasks ?? []
    if (parts.length === 0) throw new UserError('the preflight proposed no split for this task')
    if (this.items.runs(id).length > 0) throw new UserError("can't split a task that already ran")
    const naming = await this.base.naming(item.repo, item.base_commit)
    return this.items.store.db.transaction(() => {
      // what the original waited for (read before anything changes): its first part waits for it
      const waited = this.items.order(id)?.after_id ?? null
      this.items.moves.cancel(id, CLOSABLE, {
        missed: () => {
          throw new UserError(`can't split a ${item.state} task`)
        },
      })
      const created = parts.map((part, i) => {
        const context = [
          `Context: part ${i + 1} of ${parts.length} of "${item.title}" (${item.id}).`,
          i > 0 ? 'The earlier parts are expected to be merged before this one starts.' : '',
          item.external_url ? `Original issue: ${item.external_url}` : '',
        ]
        const child = this.items.create(
          {
            title: part.title,
            body: `${part.body.trim()}\n\n${context.filter(Boolean).join(' ')}`,
            repo: item.repo,
            dataset: item.dataset,
            config: item.config,
            base_commit: item.base_commit,
            source: 'split',
            // the parts must not each close the original issue with their PR
            external_url: null,
          },
          (cid) =>
            branchName(naming, { id: cid, title: part.title, repo: item.repo, external_url: null }),
        )
        this.items.event(child.id, 'factory', 'state', `part ${i + 1} of ${item.id}`)
        return child
      })
      // each part builds on the one before it: it starts only when that one is merged. The first
      // part takes over what the original waited for, so a chain it was part of stays intact
      created.forEach((child, i) => {
        this.items.setOrder(child.id, {
          after_id: i === 0 ? waited : (created[i - 1]?.id ?? null),
          parent_id: item.id,
          position: i + 1,
          total: created.length,
        })
      })
      this.items.event(id, 'human', 'state', `split into ${created.map((c) => c.id).join(', ')}`, {
        person,
      })
      // a task that waited for the original builds on all of it: it waits for the last part
      const last = created.at(-1) as WorkItem
      this.moveWaits(id, last.id, `${id} was split: waits for ${last.id}, its last part`, person)
      return created
    })()
  }

  /**
   * Try the task more than once, side by side: it gets siblings with the same work, each a task
   * of its own (workspace, branch, verification, pull request). `models`: one attempt per model,
   * the task itself takes the first; `count`: that many attempts on the task's model. All of them
   * are experiments, nothing is queued, and a human picks one ({@link pick}).
   */
  async attempts(
    id: string,
    opts: { models?: string[]; count?: number; person?: string },
  ): Promise<WorkItem[]> {
    const max = this.deps.attempts?.max ?? 1
    if (max < 2)
      throw new UserError(
        'factory.attempts.max is 1: set it higher in tiller.yaml to try a task more than once',
      )
    const item = this.base.mustGet(id)
    if (this.items.runs(id).length > 0 || this.base.active.has(id))
      throw new UserError('only a task that has not run yet can be tried more than once')
    if (this.items.attempts(id).length)
      throw new UserError(`${id} is already one of a group of attempts`)
    const models = opts.models?.length ? opts.models : undefined
    const total = models ? models.length : (opts.count ?? 0)
    if (!Number.isInteger(total) || total < 2)
      throw new UserError('say how: --models with two or more, or --count of two or more')
    if (total > max) throw new UserError(`${total} attempts: factory.attempts.max is ${max}`)
    if (models) {
      const harness = await this.base.harnessOf(item)
      for (const m of models) this.base.models.check(m, harness)
    }
    const naming = await this.base.naming(item.repo, item.base_commit)
    const own = this.items.model(id) ?? null
    return this.items.store.db.transaction(() => {
      const group = [item]
      for (let i = 1; i < total; i++)
        group.push(
          this.items.create(
            {
              title: item.title,
              body: item.body,
              repo: item.repo,
              dataset: item.dataset,
              config: item.config,
              base_commit: item.base_commit,
              source: 'attempt',
              external_url: item.external_url,
            },
            (cid) => branchName(naming, { ...item, id: cid }),
          ),
        )
      group.forEach((t, i) => {
        this.items.addAttempt(t.id, id, i + 1)
        this.items.setExperiment(t.id, true)
        this.items.setModel(t.id, models ? (models[i] as string) : own)
        const others = group.filter((o) => o.id !== t.id).map((o) => o.id)
        this.items.event(
          t.id,
          'human',
          'state',
          `attempt ${i + 1} of ${total}${models ? ` on ${models[i]}` : ''}; the others: ${others.join(', ')}`,
          { person: opts.person },
        )
      })
      return group.map((t) => this.base.mustGet(t.id))
    })()
  }

  /**
   * This attempt is the one: the other attempts of its group are cancelled and their open pull
   * requests closed with a comment that names the chosen one.
   */
  async pick(id: string, person?: string): Promise<WorkItem> {
    const group = this.items.attempts(id)
    if (!group.length) throw new UserError(`${id} is not one of a group of attempts`)
    const chosen = this.base.mustGet(id)
    if (chosen.state === 'CANCELLED') throw new UserError(`${id} is cancelled: pick another`)
    const pr = this.items.pulls.pr(id)
    const named = pr ? `${id} (#${pr.number})` : id
    // checked for all of them before any is cancelled; by state too: a run may be another
    // process's (`tiller task run` beside the server)
    for (const { item_id } of group) {
      if (item_id === id) continue
      const running = ['PREFLIGHT', 'RUNNING'].includes(this.base.mustGet(item_id).state)
      if (this.base.active.has(item_id) || running)
        throw new UserError(`${item_id} is running: wait for it, then pick`)
    }
    for (const { item_id } of group) {
      if (item_id === id) continue
      const other = this.base.mustGet(item_id)
      if (isOneOf(CLOSABLE, other.state)) {
        const text = `CANCELLED: attempt ${named} was picked`
        const note = () => {
          this.items.event(item_id, 'human', 'state', text, { person })
        }
        this.items.moves.cancel(item_id, CLOSABLE, { moved: note, missed: note })
      }
      const open = this.items.pulls.pr(item_id)
      const forge = this.deps.forge
      if (open && forge?.close)
        await forge
          .comment(
            other.repo,
            open.number,
            `Another attempt was picked: ${named}. Closing this one.`,
          )
          .then(() => forge.close?.(other.repo, open.number))
          .catch((e: Error) =>
            this.items.event(
              item_id,
              'factory',
              'pr',
              `could not close #${open.number}: ${e.message.slice(0, 200)}`,
            ),
          )
    }
    // the picked one replaces the others: tasks that waited for another attempt wait for it
    for (const { item_id } of group)
      if (item_id !== id && this.base.mustGet(item_id).state !== 'COMPLETED')
        this.moveWaits(item_id, id, `attempt ${id} of ${item_id} was picked: waits for it`, person)
    // the picked one delivers the work: it counts again
    this.items.setExperiment(id, false)
    this.items.event(id, 'human', 'state', 'picked from its attempts', { person })
    this.kick()
    return this.base.mustGet(id)
  }

  /** The attempts of the group this task belongs to, for the task page. */
  attemptsOf(id: string): TaskAttempt[] | null {
    const group = this.items.attempts(id)
    if (!group.length) return null
    return group.map((a) => {
      const t = this.base.mustGet(a.item_id)
      return {
        id: t.id,
        position: a.position,
        state: t.state,
        model: this.items.model(t.id) ?? null,
        pr: this.items.pulls.pr(t.id)?.number ?? null,
      }
    })
  }

  complete(id: string, person?: string) {
    return this.close(id, 'COMPLETED', person)
  }

  /** `via`: `mcp` = the person cancelled through an MCP client; the timeline says so */
  cancel(id: string, person?: string, via?: Via) {
    return this.close(id, 'CANCELLED', person, via)
  }

  private close(id: string, to: 'COMPLETED' | 'CANCELLED', person?: string, via?: Via) {
    const { moves } = this.items
    const cause = to === 'COMPLETED' ? 'completed' : undefined
    const outcome = {
      moved: () => {
        this.items.event(id, 'human', 'state', to, { person, cause, via })
      },
      missed: () => {
        const state = this.base.mustGet(id).state
        if (state === 'RUNNING')
          throw new UserError(
            `can't move a RUNNING task to ${to}: wait for its run to end, then retry`,
          )
        throw new UserError(`can't move ${state} task to ${to}`)
      },
    }
    if (to === 'CANCELLED') moves.cancel(id, CANCELLABLE, outcome)
    else moves.complete(id, outcome)
    this.base.securityDay.forget(id)
    // a part queued behind this one may start now
    this.kick()
    return this.base.mustGet(id)
  }

  /**
   * The task this one waits for: the part before it in a split, until that part is merged. A
   * cancelled one holds it too: it is released when a person sends it out of order, or when that
   * part is replaced (split: it waits for the last part; another attempt picked: for that one).
   * Only the start waits; once a task has run, its follow-up runs are its own.
   */
  waitsFor(id: string): WorkItem | undefined {
    if (this.items.runs(id).length > 0) return undefined
    const after = this.items.predecessor(id)
    const before = after ? this.items.get(after) : undefined
    return before && before.state !== 'COMPLETED' ? before : undefined
  }

  /** The tasks that waited for `from` wait for `to`; the timeline of each says `why`. */
  private moveWaits(from: string, to: string, why: string, person?: string) {
    for (const waiting of this.items.moveWaits(from, to))
      this.items.event(waiting, 'human', 'state', why, { person })
  }

  /**
   * What the task waits for by its files before its first run: running work or an open pull
   * request of the factory, or a task that has run and is not done, its preflight estimate
   * overlaps with; null = nothing (no estimate, or `queue.overlap: off`). `waits: false`: it
   * overlaps with a task it does not wait for, a FAILED one or one that waits for a person
   * without activity for `queue.overlap_stale_days` (`stale`), named all the same. A parked task is
   * never named.
   */
  heldBy(id: string): TaskHold | null {
    const item = this.items.get(id)
    if (!item || !['IMPORTED', 'QUEUED'].includes(item.state)) return null
    // `queue.overlap: off`: nothing waits, and nothing is named
    if (this.base.repos.overlapMode(item.repo) === 'off') return null
    const flight = this.base.holds.inFlight()
    const hold = this.base.holds.fileHold(id, { flight })
    if (hold) return { ...hold, waits: true, text: describeHold(hold) }
    // a failed task, or one without activity for `queue.overlap_stale_days`, does not hold, but
    // the page names it: the conflict may still come
    const idle = idleOverlap(this.items, flight, id, {
      staleDays: this.base.repos.overlapStaleDays(item.repo),
    })
    return idle ? { ...idle, waits: false, text: describeHold(idle) } : null
  }

  /** What the task page shows of a split: place in the series, and what it waits for. */
  orderOf(id: string): TaskOrder | null {
    const order = this.items.order(id)
    if (!order) return null
    const waits = this.waitsFor(id)
    return {
      parent: order.parent_id,
      position: order.position,
      total: order.total,
      after: order.after_id,
      waitsFor: waits ? { id: waits.id, state: waits.state, text: describeWait(waits) } : null,
    }
  }

  /** Tasks run to try the factory itself are left out of the metrics. */
  setExperiment(id: string, on: boolean, person?: string) {
    const item = this.base.mustGet(id)
    if (this.items.experiments().has(id) === on) return item
    this.items.setExperiment(id, on)
    this.items.event(
      id,
      'human',
      'state',
      on ? 'marked as an experiment: left out of the metrics' : 'no longer an experiment',
      { person },
    )
    return item
  }

  /**
   * Whole change so far: from where the branch head left the base branch
   * (`Branches.diffBase`, as the readings and verification diff) to the branch head.
   */
  async diff(id: string): Promise<string> {
    const item = this.base.mustGet(id)
    const repo = this.base.paths.repo(id)
    if (!(await repo.exists())) return ''
    const head = await repo.head()
    return repo.diff(await this.base.branches.mustDiffBase(item, head, 'the change'), head)
  }

  /**
   * Daemon mode: drain the human-built queue in the background (polls for items queued by other
   * processes), poll the tracker for newly labelled issues and the forge for PR feedback.
   */
  start(pollMs = 2000, intakeMs = 60_000) {
    this.claimWorker()
    for (const id of this.items.recoverInterrupted())
      this.base.log(`${id}: interrupted run → FAILED`)
    this.working = true
    this.timer = setInterval(() => this.kick(), pollMs)
    this.kick()
    // tracker and forge polling share one timer: new labelled issues in, PR feedback in
    const poll = () => {
      if (this.canImport) void this.importIssues().catch((e: Error) => this.base.log(e.message))
      if (this.canSync) void this.syncPrs().catch((e: Error) => this.base.log(e.message))
    }
    if (this.canImport || this.canSync) {
      this.intakeTimer = setInterval(poll, intakeMs)
      poll()
    }
  }

  stop() {
    this.working = false
    clearInterval(this.timer)
    clearInterval(this.intakeTimer)
  }

  /**
   * Stop being the worker of this working directory. Last, once nothing runs any more
   * (`idle`): a worker that starts fails what it takes for left behind.
   */
  releaseWorker() {
    this.workerLock?.release()
  }

  /**
   * Become the worker of this working directory, or throw when another process is: a worker that
   * starts fails every RUNNING task and removes the sandbox containers, which next to a live worker
   * are that worker's runs. `start` and `drain` call it; a caller that cleans up before them (the
   * CLI removes left-over containers) calls it first.
   */
  claimWorker() {
    this.workerLock ??= new WorkerLock(join(this.base.deps.workspaces.cacheDir, 'worker.lock'))
    this.workerLock.claim()
  }

  /**
   * Resolves when no run is in flight, or after `timeout_ms`. A factory that is shutting down
   * ends its containers and then waits here, so each run records how it ended before the
   * database is closed.
   */
  async idle(timeout_ms = 15_000) {
    const end = Date.now() + timeout_ms
    while (this.base.active.size && Date.now() < end) await new Promise((r) => setTimeout(r, 50))
    return this.base.active.size === 0
  }

  /**
   * Start queued runs up to maxConcurrent. Never creates work: only executes what was queued (by
   * a human, or by intake under `security.queue: auto`).
   */
  kick() {
    if (!this.canRun || !this.working) return
    const max = this.deps.maxConcurrent ?? MAX_CONCURRENT
    // the work in flight queued tasks are compared with: read once per pass, again only after a
    // task was taken off the queue (it is in flight from then on)
    let flight: InFlight[] | undefined
    for (const item of this.items.queued()) {
      if (this.base.active.size >= max) return
      if (this.base.active.has(item.id)) continue
      // queued behind the part before it: stays queued until that one is merged
      if (this.waitsFor(item.id)) continue
      // its files overlap with work in flight (running, an open pull request of the factory, run
      // and not done): started now, one of the two would meet the other as a moved base, often a
      // conflict. Not under `queue.overlap: off`
      flight ??= this.base.holds.inFlight()
      if (this.base.holds.fileHold(item.id, { note: true, flight })) continue
      // its model is held back by the model API's rate limit: tried again after the back-off,
      // or as soon as the task is moved to another model
      if (this.base.rateLimits.heldUntil(item.id)) {
        this.recheckHold(item.id)
        continue
      }
      // what is left of its repository's daily cost limit is held by runs in flight: tried
      // again when one of them ends, or on the next day
      if (this.base.securityDay.holdsBack(item)) continue
      this.base.active.add(item.id)
      flight = undefined
      this.execute(item.id)
        .catch((e: Error) => this.base.log(`${item.id}: ${e.message}`))
        .finally(() => {
          this.base.active.delete(item.id)
          this.kick()
        })
    }
  }

  /**
   * Run until the queue is empty (CLI foreground mode). One worker process at a time. A task
   * held back by the model API's rate limit is waited for: it runs after its back-off. Tasks
   * that wait for other work (the part before them, overlapping files) are not: they are
   * returned, each with what it waits for, and start in a later run of the queue.
   */
  async drain(pollMs = 500): Promise<{ id: string; waits: string }[]> {
    this.claimWorker()
    try {
      for (const id of this.items.recoverInterrupted())
        this.base.log(`${id}: interrupted run → FAILED`)
      this.working = true
      this.kick()
      while (this.base.active.size > 0 || this.heldQueued()) {
        await new Promise((r) => setTimeout(r, pollMs))
        this.kick()
      }
      this.working = false
      return this.stillQueued()
    } finally {
      this.working = false
      this.workerLock?.release()
    }
  }

  /** The queued tasks and what each one waits for, in words. */
  stillQueued(): { id: string; waits: string }[] {
    const flight = this.base.holds.inFlight()
    return this.items.queued().map((item) => {
      const before = this.waitsFor(item.id)
      const hold = before ? undefined : this.base.holds.fileHold(item.id, { flight })
      return {
        id: item.id,
        waits: before ? describeWait(before) : hold ? describeHold(hold) : 'not started',
      }
    })
  }

  /** held tasks whose model is being looked up (`recheckHold`) */
  private readonly rechecking = new Set<string>()

  /** A held task whose next run is no longer on the model it was held for starts now. */
  private recheckHold(id: string) {
    if (this.rechecking.has(id)) return
    this.rechecking.add(id)
    this.base.rateLimits
      .taskHeld(id, async (i) => (await this.base.modelOf(i)).model)
      .then((held) => {
        if (!held) this.kick()
      })
      .catch((e: Error) => this.base.log(`${id}: ${e.message}`))
      .finally(() => this.rechecking.delete(id))
  }

  /** a queued task waits for the back-off of the rate limit of its model */
  private heldQueued(): boolean {
    const limits = this.base.rateLimits
    let held = false
    for (const id of limits.heldTasks())
      if (this.items.get(id)?.state === 'QUEUED') held = true
      else limits.release(id)
    return held
  }

  /** Head of the task's branch in its trusted git dir. */
  async head(id: string): Promise<string> {
    const repo = this.base.paths.repo(id)
    if (!(await repo.exists())) throw new UserError('the task has not run yet: there is no branch')
    return repo.head()
  }

  /**
   * The proofs of each of `readings` (readings of task `id`), by finding, each proven one marked
   * open or not at the branch's head as the merge decision counts it (`fix-round.ts`); without a
   * branch, at the reading's own head. An absent reading has none.
   */
  private async readingProofs(
    id: string,
    ...readings: (StoredReview | undefined)[]
  ): Promise<ProofStatus[][]> {
    if (!readings.some(Boolean)) return readings.map(() => [])
    const { pulls } = this.items
    const proofs = pulls.itemProofs(id)
    if (!proofs.length) return readings.map(() => [])
    const head = await this.head(id).catch(() => undefined)
    const all = [...pulls.reviews(id, 'second'), ...pulls.reviews(id, 'deep')]
    const checks = pulls.proofChecks(id)
    const item = this.items.get(id)
    const rules = item
      ? await this.readers.proofRules(item)
      : provenRules(this.deps.review ?? REVIEW_DEFAULTS)
    return readings.map((r) =>
      r ? proofStatus(r, all, proofs, checks, head ?? r.head, rules) : [],
    )
  }

  /** may a person send the deep reader's findings of task `id` by hand (`review.deep_send`)? */
  async deepSendable(id: string): Promise<boolean> {
    const item = this.items.get(id)
    if (item) return this.readers.deepSendable(item)
    return sendsDeep(this.deps.review ?? REVIEW_DEFAULTS)
  }

  // ---- parts: what the API, the CLI and the UI call, done elsewhere ---------------------------

  modelSettings() {
    return this.base.models.settings()
  }

  /** `harness`: whose default; without it, the harness that offers the model */
  setDefaultModel(model: string | null, harness?: Harness, person?: string) {
    return this.base.models.setDefault(model, harness, person)
  }

  /** A model of another harness than the task's config runs is refused. */
  async setModel(id: string, model: string | null, person?: string) {
    const item = this.base.mustGet(id)
    return this.base.models.set(item, model, await this.base.harnessOf(item), person)
  }

  modelChoice(itemId: string, config: { model: string; harness: Harness }) {
    return this.base.models.choice(itemId, config)
  }

  modelOf(id: string) {
    return this.base.modelOf(id)
  }

  workspaceDir(id: string) {
    return this.base.paths.workspaceDir(id)
  }

  profileOf(repo: string, commit: string, dataset: string) {
    return this.base.profiles.of(repo, commit, dataset)
  }

  projects() {
    return this.base.repos.projects()
  }

  /** the profile and config of repository `repo`'s tasks when nobody says; undefined = not known */
  repoDefaults(repo: string) {
    return this.base.repos.repoDefaults(repo)
  }

  /** every repository the factory knows, with what is switched on for it */
  repositories() {
    return this.base.repos.repositories()
  }

  /** what onboarding found of `repo`; undefined = not onboarded (it may be a tiller.yaml project) */
  onboardedRepo(repo: string): OnboardedRepo | undefined {
    const r = this.items.repos.get(repo)
    if (!r) return undefined
    const { checked } = r
    return {
      proposed: r.profile !== null,
      checked: checked && { head: checked.head, ok: checked.ok, summary: checked.summary },
    }
  }

  /** forget an onboarded repository, its tasks stay; false = it was not onboarded */
  forgetRepo(repo: string): boolean {
    if (!this.items.repos.get(repo)) return false
    this.items.repos.remove(repo)
    return true
  }

  /**
   * tiller.yaml `factory.repos` entries for repositories the factory does not know (yet): not an
   * error, their settings apply once the repository is onboarded or listed in `factory.projects`.
   */
  pendingRepoSettings() {
    return unknownRepos(
      this.deps.repos ?? {},
      this.base.repos.repositories().map((r) => r.repo),
    )
  }

  /** `via`: `mcp` = an MCP client asked; the tasks it creates say so on their timeline */
  importIssues(via?: Via) {
    return this.intake.importIssues(via)
  }

  /**
   * `create_task` of an MCP client with `server.mcp.create_task: issue`: an issue with the
   * repository's label, imported at once (see `IssueIntake.openIssue`)
   */
  openIssue(input: { title: string; body: string; repo: string; person?: string; via?: Via }) {
    return this.intake.openIssue(input)
  }

  syncPrs() {
    return this.pullSync.syncPrs()
  }

  fixCi(id: string, by: 'human' | 'factory', person?: string) {
    return this.pullSync.fixCi(id, by, person)
  }

  update(id: string, person?: string) {
    return this.branchOps.update(id, person)
  }

  /** A person parks the task: it holds no other task back (`parking.ts`). */
  park(id: string, by: ParkedFrom) {
    return this.parking.park(id, by)
  }

  /** ... and takes it back up: the base branch is brought in, or the answer says how to. */
  unpark(id: string, by: ParkedFrom) {
    return this.parking.unpark(id, by)
  }

  verifyAgain(
    id: string,
    opts: { acceptRemoved?: boolean; acceptChecks?: boolean; person?: string } = {},
  ) {
    return this.branchOps.verifyAgain(id, opts)
  }

  execute(id: string) {
    return this.runs.execute(id)
  }

  readChange(item: WorkItem, base: string, head: string, opts: ReadChangeOptions = {}) {
    return this.readers.readChange(item, base, head, opts)
  }

  /**
   * what a reading of `head` diffs against when no base is given (`tiller task review`): where
   * `head` left the task's base branch, never a later base commit `head` does not contain
   */
  readingBase(item: WorkItem, head: string) {
    return this.readers.mustReadingBase(item, head)
  }

  /** the second reader's recorded readings to read again (`tiller task review --reread`) */
  rereadCandidates(filter: RereadFilter) {
    return rereadCandidates(this.items, filter)
  }

  /** one recorded reading read again with today's reader; nothing is recorded on the task */
  reread(c: RereadCandidate, classify?: Classify) {
    return reread(this.readers, c, classify)
  }

  /**
   * What a `--reread` batch has spent so far (`factory_costs`): started with no `id` (the id is
   * returned), recorded again after each reading so an interrupted batch still counts. Counted by
   * no budget; `tiller analyze` shows it apart from the tasks' spend.
   */
  recordReread(spend: RereadSpend): number {
    const id = spend.id ?? this.items.costs.start('reread', spend.artifact, spend.started_at)
    this.items.costs.update(id, spend)
    return id
  }

  /** the recorded follow-up rounds of a period (`tiller task followups`) */
  followupRounds(filter: FollowupFilter) {
    return this.followups.rounds(filter)
  }

  /** what `factory.followup.cache_ttl: 1h` would have changed on the rounds, from their manifests */
  followupCacheTtl(rounds: FollowupRound[]) {
    return this.followups.cacheTtl(rounds)
  }

  /** one recorded round replayed in both arms; nothing is recorded on the task */
  replayFollowup(round: FollowupRound) {
    return this.followups.replay(round)
  }

  /**
   * What a `followups --replay` batch has spent so far (`factory_costs`, kind `followups`), as
   * {@link recordReread} does for `--reread`.
   */
  recordFollowups(spend: RereadSpend): number {
    const id = spend.id ?? this.items.costs.start('followups', spend.artifact, spend.started_at)
    this.items.costs.update(id, spend)
    return id
  }

  /** what the deep reader reads for `base..head` of a task (`tiller task review --deep`) */
  deepScope(item: WorkItem, base: string, head: string) {
    return this.readers.deepScope(item, base, head)
  }

  /**
   * A person sends findings of the task's latest reading to the agent, the second reader's or,
   * with `reader: 'deep'`, the deep reader's (which ones: `LoopStep.findingsToSend`): their message and a run queued, as with `enqueue`, under the
   * person's name. Not a review round: `max_rounds` caps the automatic round only, as with
   * `/tiller` comments. `reading` (required): the run id of the reading the person saw, so no
   * caller sends findings of a newer reading unseen.
   */
  async sendReview(
    id: string,
    which: 'all' | ReviewLevel | number[],
    opts: { reading: string; person?: string; reader?: Reader },
  ) {
    if (!opts.reading)
      throw new UserError('which reading the findings are from is required (its run id)')
    const item = this.base.mustGet(id)
    if (!isOneOf(QUEUEABLE, item.state)) throw new UserError(`can't enqueue a ${item.state} task`)
    const head = await this.head(id)
    const { message, note, cause, reading, sent } = await this.loopStep.findingsToSend(id, which, {
      ...opts,
      head,
    })
    const queued = await this.enqueue(id, message, { person: opts.person, note, cause })
    // what the run that answers them is read against (a round reading, while the PR is open)
    this.items.pulls.setSent(reading, sent)
    return queued
  }

  onboard(repo: string, opts: Parameters<typeof onboardRepo>[2]) {
    return onboardRepo(this.base, repo, opts)
  }
}

/**
 * What a task waiting for the part before it waits for, in words: the part to be merged, or,
 * when that part was cancelled and not replaced, why it is held and what releases it.
 */
function describeWait(before: Pick<WorkItem, 'id' | 'state'>): string {
  return before.state === 'CANCELLED'
    ? `held: ${before.id}, the part before it, was cancelled and not replaced. It starts when a person queues it with --out-of-order, or when ${before.id} is replaced (split, or another attempt of it picked)`
    : `starts when ${before.id} (the part before it) is merged`
}

import { type Config, type Harness, loadConfig } from '../config/config.js'
import { UserError } from '../util/errors.js'
import { git } from '../workspace/git.js'
import { type ApproachDecision, decideApproach } from './approach.js'
import { SecurityDay, securitySetting } from './auto-queue.js'
import type { FactoryDeps, ModelChoice } from './deps.js'
import type { WorkItems } from './items.js'
import { Launcher } from './launcher.js'
import type { WorkItem } from './model.js'
import { type RunLimitSources, runLimitSources, runLimits } from './model-limits.js'
import { Models } from './models.js'
import { NAMING_DEFAULTS, type NamingSettings, resolveNaming } from './naming.js'
import {
  describeHold,
  type FileHold,
  fileHold as findFileHold,
  type InFlight,
  inFlight,
  OVERLAP_DEFAULT,
  OVERLAP_STALE_DEFAULT,
  type OverlapMode,
} from './overlap.js'
import { Paths } from './paths.js'
import { REPO_FACTORY_FILE } from './preflight.js'
import { Profiles } from './profiles.js'
import { RateLimits } from './rate-limit.js'
import { FACTORY_IDENTITY, type GitIdentity, type TaskRepo } from './repo.js'
import {
  SECURITY_OFF,
  type SECURITY_SOURCES,
  type SecuritySettings,
  securitySummary,
} from './security.js'
import type { Project } from './tracker.js'

// the assessment reads, it does not build: a fraction of a write run's budget
export const PREFLIGHT_RUN = { max_turns: 30, timeout_s: 600 }
/** where the limits of a read-only run come from: turns and time are `PREFLIGHT_RUN`'s */
export const readOnlyLimitsFrom = (from: RunLimitSources): RunLimitSources => ({
  ...from,
  max_turns: 'factory',
  timeout_s: 'factory',
})

/**
 * `configFor` of a run the factory started on its own found the day's cost limit spent: a run of
 * the same repository finished between the check as the run left the queue and this one. The
 * run does not start; `Runs.execute` returns the task as it would have from the queue.
 */
export class DailyBudgetSpentError extends UserError {
  override name = 'DailyBudgetSpentError'
}

/**
 * `configFor` of a run the factory started on its own found the rest of the day not spent but
 * held by other runs in flight (`SecurityDay.reserve`). The run does not start now;
 * `Runs.execute` puts the task back in the queue, where it waits for one of them to end.
 */
export class DailyBudgetReservedError extends UserError {
  override name = 'DailyBudgetReservedError'
}

/**
 * A task whose base commit is on neither the branch its pull request would target nor the
 * default branch: its run does not start (`FactoryBase.startedOn`).
 */
export class StartedElsewhereError extends UserError {
  override name = 'StartedElsewhereError'
}

/** The remote-tracking ref of `branch` in a repo cache; undefined = the default branch. */
export const originRef = (branch: string | undefined) =>
  branch ? `origin/${branch}` : 'origin/HEAD'

/**
 * `git merge-base --is-ancestor a b` through `run`: exit 1 is "no"; any other failure (a missing
 * object, say) is an error, not an answer.
 */
async function isAncestor(
  run: (args: string[]) => Promise<string>,
  a: string,
  b: string,
): Promise<boolean> {
  return run(['merge-base', '--is-ancestor', a, b]).then(
    () => true,
    (e: { code?: unknown }) => {
      if (e.code === 1) return false
      throw e
    },
  )
}

/** A task that started from `from` cannot have its pull request against `target`: what to do. */
const startedElsewhere = (from: string, target: string) =>
  `the task started from ${from}, not from ${target}; a pull request into ${target} would carry ` +
  `every commit of ${from} that ${target} lacks. Recreate the task from ${target} with ` +
  `\`--ref ${target}\`, or open the pull request by hand.`

/** `branch` in words, for the timeline, the agent and the pull request. */
export const branchWords = (branch: string | undefined) =>
  branch ? `the base branch ${branch}` : 'the default branch'

/** A repository the factory knows, and what the operator switched on for it. */
export interface KnownRepo {
  repo: string
  /** `onboarded` = `tiller repo add`; `tiller.yaml` = listed in `factory.projects` only */
  source: 'onboarded' | 'tiller.yaml'
  /** issues with this label are imported; null = no intake */
  label: string | null
  /** tiller.yaml `factory.repos.<repo>.security`; all off without it */
  security: SecuritySettings
  /** what of `security` is on, one phrase each; empty = all off */
  on: string[]
  /** its tests known to be unstable, with their clean runs since last seen differ */
  unstable: {
    suite: string
    test_id: string
    /** what the runs saw when it was last seen differ, in order */
    outcomes: ('pass' | 'fail')[]
    seen_at: string
    clean_runs: number
  }[]
}

/**
 * What the parts of the factory share: its dependencies and the tasks, and by name the things
 * each of them needs: `paths` (where files are), `profiles` (which sandbox), `models` (which
 * model), `launcher` (starting an agent and recording what it ran on).
 */
export class FactoryBase {
  readonly items: WorkItems
  /** tasks with a run, an update or a verification in flight in this process */
  readonly active = new Set<string>()

  readonly models: Models
  readonly paths: Paths
  readonly profiles: Profiles
  readonly launcher: Launcher
  /** what each repository's security tasks did today (`security.queue: auto` and its limits) */
  readonly securityDay: SecurityDay
  /** models the model API's rate limit holds back, and the queued tasks waiting for them */
  readonly rateLimits: RateLimits
  /** queued tasks held back by overlapping files, and what the timeline last said holds them */
  private readonly fileHolds = new Map<string, string>()
  /** configs whose budget `configFor` cut to what is left of the daily cost limit */
  private readonly capped = new WeakSet<Config>()

  constructor(
    readonly deps: FactoryDeps,
    /** start what is queued: the `Factory` that owns the queue does it */
    readonly kick: () => void,
  ) {
    this.items = deps.items
    this.models = new Models(deps)
    this.paths = new Paths(deps)
    this.profiles = new Profiles(deps)
    this.launcher = new Launcher(deps)
    this.securityDay = new SecurityDay(deps.items, kick)
    this.rateLimits = new RateLimits(deps.items)
  }

  /** tiller.yaml `factory.repos.<repo>.security`; all off without an entry */
  security(repo: string): SecuritySettings {
    return this.deps.repos?.[repo]?.security ?? SECURITY_OFF
  }

  /**
   * tiller.yaml `factory.repos.<repo>.base`: the branch the repository's new tasks start from and
   * their pull requests target; undefined = the repository's default branch.
   */
  baseBranch(repo: string): string | undefined {
    return this.deps.repos?.[repo]?.base
  }

  /**
   * The branch a task is measured against and brings in on an update: the one its pull request
   * targets, as recorded when it was opened (a later change of `base` does not move it); before
   * there is a pull request, the repository's `base`. undefined = the default branch.
   */
  branchOf(item: Pick<WorkItem, 'id' | 'repo'>): string | undefined {
    const target = this.items.pulls.target(item.id)
    return target === undefined ? this.baseBranch(item.repo) : (target ?? undefined)
  }

  /**
   * Where a task that has no pull request yet stands against the branch it would target
   * (`branchOf`), judged by where it started (its base commit, in the repo cache as last
   * fetched). A task that started elsewhere (created before `base` was set, or with
   * `--ref <other>`) would bring every commit of that branch into a pull request against `base`.
   * On the target: `branch` is the target. On the default branch only: `branch` undefined (its
   * pull request goes there). Neither: `refused`, in words for the timeline. A git error is
   * logged and the answer is `branchOf`'s.
   */
  async startedOn(item: WorkItem): Promise<{ branch: string | undefined } | { refused: string }> {
    const target = this.branchOf(item)
    if (!target) return { branch: undefined }
    const cache = this.deps.workspaces.repoCache(item.repo)
    const run = (args: string[]) => git(cache, ...args)
    try {
      // a target the cache does not know: the forge says what is wrong with it
      if (!(await this.branchHead(item.repo, target).then(Boolean, () => false)))
        return { branch: target }
      if (await isAncestor(run, item.base_commit, originRef(target))) return { branch: target }
      if (await isAncestor(run, item.base_commit, originRef(undefined)))
        return { branch: undefined }
      return { refused: startedElsewhere(await this.startedFrom(item), target) }
    } catch (e) {
      this.log(`${item.id}: where the task started: ${(e as Error).message.trim().slice(0, 300)}`)
      return { branch: target }
    }
  }

  /**
   * The branch a task's first pull request is opened against, judged by what the task branch
   * (`head` of `repo`) would bring into it: every commit of `<target>..head` must be one of the
   * task's own (its `Tiller-Task` trailer) or a merge of the target. Not so for `branchOf`'s
   * target, but so for the default branch: `target` undefined, and the timeline says why.
   * Neither: `refused`. A git error is logged and the answer is `branchOf`'s.
   */
  async prTarget(
    item: WorkItem,
    repo: TaskRepo,
    head: string,
  ): Promise<{ target: string | undefined } | { refused: string }> {
    const target = this.branchOf(item)
    if (!target) return { target }
    try {
      if (await this.bringsOnlyOwn(item, repo, head, target)) return { target }
      if (await this.bringsOnlyOwn(item, repo, head, undefined)) {
        this.items.event(
          item.id,
          'factory',
          'pr',
          `the task started from the default branch, not from ${target}: its pull request targets the default branch`,
        )
        return { target: undefined }
      }
      return { refused: startedElsewhere(await this.startedFrom(item), target) }
    } catch (e) {
      this.log(
        `${item.id}: what the pull request brings: ${(e as Error).message.trim().slice(0, 300)}`,
      )
      return { target }
    }
  }

  /** Every commit of `<branch>..head` is the task's own or a merge of `branch`. */
  private async bringsOnlyOwn(
    item: WorkItem,
    repo: TaskRepo,
    head: string,
    branch: string | undefined,
  ): Promise<boolean> {
    const at = await this.branchHead(item.repo, branch)
    await repo.fetch(this.deps.workspaces.repoCache(item.repo), at)
    const run = (args: string[]) => repo.git(args)
    const log = await repo.git([
      'log',
      '--format=%H %P%x09%(trailers:key=Tiller-Task,valueonly,separator=%x2C)',
      `${at}..${head}`,
    ])
    for (const line of log.split('\n').filter(Boolean)) {
      const [shas = '', tasks = ''] = line.split('\t')
      if (tasks.split(',').some((t) => t.trim() === item.id)) continue
      const [, , ...merged] = shas.trim().split(' ')
      let ofBranch = false
      for (const p of merged) if (await isAncestor(run, p, at)) ofBranch = true
      if (!ofBranch) return false
    }
    return true
  }

  /** The remote branches a task's base commit is on, in words; its short hash when on none. */
  private async startedFrom(item: WorkItem): Promise<string> {
    const cache = this.deps.workspaces.repoCache(item.repo)
    const out = await git(
      cache,
      'branch',
      '-r',
      '--contains',
      item.base_commit,
      '--format=%(refname:short)',
    ).catch(() => '')
    const names = out
      .split('\n')
      .map((b) => b.trim())
      .filter((b) => b.startsWith('origin/') && b !== 'origin/HEAD')
      .map((b) => b.slice('origin/'.length))
    return names.length ? names.join(', ') : item.base_commit.slice(0, 8)
  }

  /**
   * The commit the task's change up to `head` is measured from, wherever the factory diffs it:
   * the readings, verification (and its baseline), the lockfile step, the merge decision's
   * `changes` and `tiller task diff`. It is where `head` left the task's base branch: the
   * merge-base of the task's base commit and `head`, in the task's repository. That is the base
   * commit itself while `head` contains it; after an update (`tiller task update`,
   * `/tiller update`) moved the base commit to a later commit of the base branch, a head from
   * before the update does not contain it, and `base_commit..head` would show the base branch's
   * later changes as undone by the change. `why` = there is none: the base commit is not in the
   * task's repository, or the two share no history. Throws when `head` cannot be read.
   */
  async diffBase(item: WorkItem, head: string): Promise<{ base: string } | { why: string }> {
    const repo = this.paths.repo(item.id)
    await repo.git(['cat-file', '-e', `${head}^{commit}`])
    const at = item.base_commit.slice(0, 8)
    const present = await repo.git(['cat-file', '-e', `${item.base_commit}^{commit}`]).then(
      () => true,
      () => false,
    )
    if (!present) return { why: `the task's base commit ${at} is not in the task's repository` }
    const base = await repo
      .git(['merge-base', item.base_commit, head])
      .then((out) => out.trim())
      .catch(() => '')
    return base
      ? { base }
      : { why: `${head.slice(0, 7)} shares no history with the task's base commit ${at}` }
  }

  /** {@link diffBase}, or a `UserError` that says why there is none (`what`: of what, in words) */
  async mustDiffBase(item: WorkItem, head: string, what: string): Promise<string> {
    const r = await this.diffBase(item, head)
    if ('why' in r)
      throw new UserError(`the base of ${what} of ${head.slice(0, 7)} cannot be told: ${r.why}`)
    return r.base
  }

  /** The commit `branch` (undefined = the default branch) is at in the repo cache, as last fetched. */
  async branchHead(repo: string, branch: string | undefined): Promise<string> {
    const cache = this.deps.workspaces.repoCache(repo)
    return (await git(cache, 'rev-parse', '--verify', `${originRef(branch)}^{commit}`)).trim()
  }

  log(m: string) {
    this.deps.log?.(m)
  }

  /**
   * How a task's branch, commits and pull request are named: tiller.yaml `factory.git`, and the
   * repository's `.factory/factory.yaml` `git:` over it, read from git at the task's base commit.
   * `strict` (creating a task): a mask the repository got wrong is an error. Otherwise (a run is
   * being committed) the factory's masks are used and the problem is logged.
   */
  async naming(repo: string, base: string, strict = false): Promise<NamingSettings> {
    const factory = this.deps.naming ?? NAMING_DEFAULTS
    const file = await git(
      this.deps.workspaces.repoCache(repo),
      'show',
      `${base}:${REPO_FACTORY_FILE}`,
    ).then(
      (text) => text,
      () => undefined,
    )
    try {
      return resolveNaming(factory, file)
    } catch (e) {
      if (strict) throw e
      this.log(`${repo}: ${(e as Error).message}; the factory's naming is used`)
      return factory
    }
  }

  /** who the factory's commits are by: the GitHub App's bot when there is one, else `tiller` */
  async author(): Promise<GitIdentity> {
    const who = await this.deps.forge?.identity?.().catch((e: Error) => {
      this.log(`commit author: ${e.message}; committing as ${FACTORY_IDENTITY.name}`)
      return undefined
    })
    return who ?? FACTORY_IDENTITY
  }

  /**
   * tiller.yaml `factory.repos.<repo>.queue.overlap`, else `factory.queue.overlap`, else `hold`:
   * whether the repository's tasks wait for work in flight their files overlap with
   */
  overlapMode(repo: string): OverlapMode {
    return this.deps.repos?.[repo]?.queue?.overlap ?? this.deps.queue?.overlap ?? OVERLAP_DEFAULT
  }

  /**
   * tiller.yaml `factory.repos.<repo>.queue.overlap_stale_days`, else
   * `factory.queue.overlap_stale_days`, else 3: after how many days without activity a task in
   * REVIEW or WAITING_FOR_HUMAN no longer holds the repository's overlapping tasks; 0 = never
   */
  overlapStaleDays(repo: string): number {
    return (
      this.deps.repos?.[repo]?.queue?.overlap_stale_days ??
      this.deps.queue?.overlap_stale_days ??
      OVERLAP_STALE_DEFAULT
    )
  }

  /** the work in flight queued tasks are compared with (`overlap.ts`): read once per pass */
  inFlight(): InFlight[] {
    return inFlight(this.items, this.active)
  }

  /**
   * What the task waits for by its files (`overlap.ts`); undefined = nothing. `flight`: the work
   * in flight as read for this pass of the queue (default: read now). `note` (the queue holds it
   * back): said on the timeline when the hold begins or changes, not on every pass. Nothing under
   * `queue.overlap: off` for the task's repository.
   */
  fileHold(
    id: string,
    { note = false, flight }: { note?: boolean; flight?: readonly InFlight[] } = {},
  ): FileHold | undefined {
    const repo = this.items.get(id)?.repo
    const hold =
      repo && this.overlapMode(repo) === 'off'
        ? undefined
        : findFileHold(this.items, flight ?? this.inFlight(), id, {
            staleDays: this.overlapStaleDays(repo ?? ''),
          })
    if (!note) return hold
    const said = hold ? `${hold.id}:${hold.why}:${hold.files.join(',')}` : undefined
    if (said === this.fileHolds.get(id)) return hold
    if (said && hold) {
      this.fileHolds.set(id, said)
      this.items.event(id, 'factory', 'state', describeHold(hold))
      this.log(`${id}: ${describeHold(hold)}`)
    } else this.fileHolds.delete(id)
    return hold
  }

  mustGet(id: string): WorkItem {
    const item = this.items.get(id)
    if (!item) throw new UserError(`no task ${id}`)
    return item
  }

  /**
   * Repositories the factory takes issues from: the ones onboarded (`tiller repo add`) and the
   * ones listed in tiller.yaml; an onboarded entry wins.
   */
  projects(): Project[] {
    const onboarded = this.items.repos
      .list()
      .filter((r) => r.label)
      .map((r) => ({ repo: r.repo, profile: '', config: r.config, label: r.label as string }))
    const listed = (this.deps.projects ?? []).filter(
      (p) => !onboarded.some((o) => o.repo === p.repo),
    )
    return [...onboarded, ...listed]
  }

  /**
   * What a task of repository `repo` runs with when nobody says: the profile and config of its
   * onboarded entry (`tiller repo add`), else of its tiller.yaml project; undefined = a repository
   * the factory does not know. An onboarded entry wins, as in {@link projects}.
   */
  repoDefaults(repo: string): Pick<Project, 'profile' | 'config'> | undefined {
    const onboarded = this.items.repos.list().find((r) => r.repo === repo)
    if (onboarded) return { profile: '', config: onboarded.config }
    const listed = (this.deps.projects ?? []).find((p) => p.repo === repo)
    return listed && { profile: listed.profile, config: listed.config }
  }

  /**
   * Repositories whose operator switched `source` on (tiller.yaml
   * `factory.repos.<repo>.security.sources`), with what their tasks run with. The issue label has
   * no say: a repository without one still gets its alerts.
   */
  sourceProjects(
    source: (typeof SECURITY_SOURCES)[number],
  ): Pick<Project, 'repo' | 'profile' | 'config'>[] {
    const settings = this.deps.repos ?? {}
    const onboarded = this.items.repos
      .list()
      .map((r) => ({ repo: r.repo, profile: '', config: r.config }))
    const listed = (this.deps.projects ?? [])
      .filter((p) => !onboarded.some((o) => o.repo === p.repo))
      .map((p) => ({ repo: p.repo, profile: p.profile, config: p.config }))
    return [...onboarded, ...listed].filter((p) =>
      settings[p.repo]?.security.sources.includes(source),
    )
  }

  /** Every repository the factory knows (onboarded or a tiller.yaml project), by name. */
  repositories(): KnownRepo[] {
    const settings = this.deps.repos ?? {}
    const entry = (repo: string, source: KnownRepo['source'], label: string | null) => {
      const security = settings[repo]?.security ?? SECURITY_OFF
      const unstable = this.items.repos.unstable(repo).map(({ repo: _, ...t }) => t)
      return { repo, source, label, security, on: securitySummary(security), unstable }
    }
    const onboarded = this.items.repos.list().map((r) => entry(r.repo, 'onboarded', r.label))
    const listed = (this.deps.projects ?? [])
      .filter((p) => !onboarded.some((o) => o.repo === p.repo))
      .map((p) => entry(p.repo, 'tiller.yaml', p.label))
    return [...onboarded, ...listed].sort((a, b) => a.repo.localeCompare(b.repo))
  }

  /** The harness the task's config runs: what decides which models it may choose. */
  async harnessOf(item: WorkItem): Promise<Harness> {
    return (await loadConfig(await this.paths.configPath(item.config))).harness
  }

  /**
   * What the task page shows: the model of the next run, what it is without an own choice, and
   * the harness of the task's config, whose models are the ones on offer for it.
   */
  async modelOf(
    id: string,
  ): Promise<ModelChoice & { chosen: string | null; fallback: string; harness: Harness }> {
    const item = this.mustGet(id)
    const config = await loadConfig(await this.paths.configPath(item.config))
    return {
      ...this.models.choice(id, config),
      chosen: this.items.model(id) ?? null,
      fallback: this.models.standard(config.harness) ?? config.model,
      harness: config.harness,
    }
  }

  /**
   * The task's config with the model its next run uses, and that model's run limits
   * (tiller.yaml `factory.model_limits`) over the config's, field by field. The config file keeps
   * harness and skills; the result is what gets hashed and recorded. `override` = run on this
   * model in place of the task's (the second reader's own model), with that model's limits.
   */
  async configFor(
    item: WorkItem,
    override?: string,
    /**
     * `dailyCap`: the run is one the factory started on its own (decided when it left the queue,
     * `SecurityDay.startedByFactory`): its budget is at most what is left of the repository's
     * `max_cost_usd_per_day` today, less what the other such runs in flight were given, and
     * none left is an error. What it is given is held for the task (`SecurityDay.reserve`) until
     * the caller releases it. Never for the second reader.
     */
    opts: { dailyCap?: boolean } = {},
  ): Promise<Config> {
    const config = await loadConfig(await this.paths.configPath(item.config))
    const { model, source } = override
      ? { model: override, source: 'config' as const }
      : this.models.choice(item.id, config)
    // a choice made earlier must still be on offer, for this harness, when the run starts
    if (source !== 'config') this.models.check(model, config.harness)
    const limits = runLimits(config, this.deps.modelLimits?.[model])
    // a run the factory started on its own may spend no more than is left of the day's limit
    // (no await from here to `reserve`: two runs must not be given the same money)
    const security = this.security(item.repo)
    const left = opts.dailyCap ? this.securityDay.left(item.repo, security, item.id) : undefined
    if (left !== undefined && left <= 0) {
      const setting = securitySetting(item.repo, 'max_cost_usd_per_day')
      if ((this.securityDay.unspent(item.repo, security) ?? 0) <= 0)
        throw new DailyBudgetSpentError(`${setting} is spent for today (UTC)`)
      throw new DailyBudgetReservedError(
        `what is left today (UTC) of ${setting} is held by runs in flight`,
      )
    }
    const out = { ...config, model, limits }
    if (left !== undefined && left < limits.budget_usd) {
      out.limits = { ...limits, budget_usd: left }
      this.capped.add(out)
    }
    if (left !== undefined) this.securityDay.reserve(item.id, item.repo, out.limits.budget_usd)
    return out
  }

  /**
   * Where each run limit of a run on `model` comes from: its `factory.model_limits` entry or the
   * config; `config` (from `configFor`) whose budget is what is left of the daily cost limit:
   * `daily`.
   */
  limitsFrom(model: string, config?: Config): RunLimitSources {
    const from = runLimitSources(this.deps.modelLimits?.[model])
    return config && this.capped.has(config) ? { ...from, budget_usd: 'daily' } : from
  }

  /** A task is assessed once, before its first write run. */
  wantsPreflight(id: string) {
    // an assessment the model API's rate limit cut off runs again
    const done = this.items.preflight(id)
    return Boolean(
      this.deps.preflight?.enabled &&
        (!done || done.verdict === 'rate_limited') &&
        this.items.runs(id).length === 0,
    )
  }

  /**
   * Whether the task waits for an approved approach before its first write run (`approach.ts`):
   * `factory.approach.enabled`, no write run yet, none approved, and the task was queued asking
   * for one or the repository's `approach.paths` match its preflight estimate (or it has none).
   * Asked after the preflight: its estimate decides.
   */
  wantsApproach(id: string): boolean {
    if (!this.deps.approach?.enabled || this.items.runs(id).length > 0) return false
    if (this.items.approach(id)?.approved_text != null) return false
    return this.approachDecision(id).wanted
  }

  /** {@link wantsApproach}'s decision from the flag, the repository's paths and the estimate. */
  approachDecision(id: string): ApproachDecision {
    const item = this.mustGet(id)
    const report = this.items.preflight(id)?.report
    return decideApproach({
      requested: this.items.approach(id)?.requested ?? false,
      paths: this.deps.repos?.[item.repo]?.approach?.paths ?? [],
      estimate: report ? report.files : undefined,
      repo: item.repo,
    })
  }

  /**
   * The task stands at the approach's gate: before its first write run, the agent's approach
   * written and not approved, `factory.approach` on. Only a person's approval or correction
   * moves it on.
   */
  awaitsApproval(id: string): boolean {
    const a = this.deps.approach?.enabled ? this.items.approach(id) : undefined
    return Boolean(
      a && a.agent_text !== null && a.approved_text === null && this.items.runs(id).length === 0,
    )
  }
}

export const NO_PREFLIGHT = {
  report: null,
  run_id: null,
  cost_usd: null,
  turns: null,
  duration_s: null,
}

import { type Config, type Harness, loadConfig } from '../config/config.js'
import { UserError } from '../util/errors.js'
import { git } from '../workspace/git.js'
import { SecurityDay, securitySetting } from './auto-queue.js'
import { Branches } from './branches.js'
import type { FactoryDeps, ModelChoice } from './deps.js'
import { Gates } from './gates.js'
import { Holds } from './holds.js'
import type { WorkItems } from './items.js'
import { Launcher } from './launcher.js'
import type { WorkItem } from './model.js'
import { type RunLimitSources, runLimitSources, runLimits } from './model-limits.js'
import { Models } from './models.js'
import { NAMING_DEFAULTS, type NamingSettings, resolveNaming } from './naming.js'
import { Paths } from './paths.js'
import { REPO_FACTORY_FILE } from './preflight.js'
import { Profiles } from './profiles.js'
import { RateLimits } from './rate-limit.js'
import { FACTORY_IDENTITY, type GitIdentity } from './repo.js'
import { KnownRepos } from './repos.js'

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
 * What the parts of the factory share: its dependencies and the tasks, and by name the things
 * each of them needs: `repos` (what is set for a repository), `branches` (which branch a task
 * belongs to), `gates` (what comes before its first write run), `holds` (what it waits for),
 * `paths` (where files are), `profiles` (which sandbox), `models` (which model), `launcher`
 * (starting an agent and recording what it ran on). A helper two parts need goes into one of
 * these, not here. The config of a run (`configFor`) is here because it takes from several:
 * the model, the repository's settings and what is left of its day (`securityDay`).
 */
export class FactoryBase {
  readonly items: WorkItems
  /** tasks with a run, an update or a verification in flight in this process */
  readonly active = new Set<string>()

  readonly repos: KnownRepos
  readonly branches: Branches
  readonly gates: Gates
  readonly holds: Holds
  readonly models: Models
  readonly paths: Paths
  readonly profiles: Profiles
  readonly launcher: Launcher
  /** what each repository's security tasks did today (`security.queue: auto` and its limits) */
  readonly securityDay: SecurityDay
  /** models the model API's rate limit holds back, and the queued tasks waiting for them */
  readonly rateLimits: RateLimits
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
    this.repos = new KnownRepos(deps)
    this.branches = new Branches(deps, this.paths, this.repos)
    this.gates = new Gates(deps, (id) => this.mustGet(id))
    this.holds = new Holds(deps, this.repos, this.active)
    this.launcher = new Launcher(deps)
    this.securityDay = new SecurityDay(deps.items, kick)
    this.rateLimits = new RateLimits(deps.items)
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

  mustGet(id: string): WorkItem {
    const item = this.items.get(id)
    if (!item) throw new UserError(`no task ${id}`)
    return item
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
     * too little left to be of use (`SecurityDay.share`) is an error. What it is given is held for the task (`SecurityDay.reserve`) until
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
    const security = this.repos.security(item.repo)
    const out = { ...config, model, limits }
    if (!opts.dailyCap || security.max_cost_usd_per_day === undefined) return out
    const setting = securitySetting(item.repo, 'max_cost_usd_per_day')
    const share = this.securityDay.share(item.repo, security, item.id, limits.budget_usd)
    if (share === 'spent') throw new DailyBudgetSpentError(`${setting} is spent for today (UTC)`)
    if (share === 'held')
      throw new DailyBudgetReservedError(
        `what is left today (UTC) of ${setting} is held by runs in flight`,
      )
    if (share < limits.budget_usd) {
      out.limits = { ...limits, budget_usd: share }
      this.capped.add(out)
    }
    this.securityDay.reserve(item.id, item.repo, share)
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
}

export const NO_PREFLIGHT = {
  report: null,
  run_id: null,
  cost_usd: null,
  turns: null,
  duration_s: null,
}

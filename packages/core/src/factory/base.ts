import { type Config, loadConfig } from '../config/config.js'
import { UserError } from '../util/errors.js'
import type { FactoryDeps, ModelChoice } from './deps.js'
import type { WorkItems } from './items.js'
import { Launcher } from './launcher.js'
import type { WorkItem } from './model.js'
import { Models } from './models.js'
import { Paths } from './paths.js'
import { Profiles } from './profiles.js'
import type { Project } from './tracker.js'

// the assessment reads, it does not build: a fraction of a write run's budget
export const PREFLIGHT_RUN = { max_turns: 30, timeout_s: 600 }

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
  }

  log(m: string) {
    this.deps.log?.(m)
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

  /** What the task page shows: the model of the next run, and what it is without an own choice. */
  async modelOf(id: string): Promise<ModelChoice & { chosen: string | null; fallback: string }> {
    const item = this.mustGet(id)
    const config = await loadConfig(await this.paths.configPath(item.config))
    return {
      ...this.models.choice(id, config.model),
      chosen: this.items.model(id) ?? null,
      fallback: this.models.standard() ?? config.model,
    }
  }

  /**
   * The task's config with the model its next run uses. The config file keeps harness, skills
   * and limits; only the model is replaced, and the result is what gets hashed and recorded.
   */
  async configFor(item: WorkItem): Promise<Config> {
    const config = await loadConfig(await this.paths.configPath(item.config))
    const { model, source } = this.models.choice(item.id, config.model)
    // a choice made earlier must still be on offer when the run starts
    if (source !== 'config') this.models.check(model)
    return { ...config, model }
  }

  /** A task is assessed once, before its first write run. */
  wantsPreflight(id: string) {
    return Boolean(
      this.deps.preflight?.enabled && !this.items.preflight(id) && this.items.runs(id).length === 0,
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

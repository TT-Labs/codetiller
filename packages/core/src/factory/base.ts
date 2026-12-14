import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import type { AgentResult, AgentRunInput } from '../agents/agent.js'
import { launchAgent } from '../agents/launch.js'
import { type Config, loadConfig } from '../config/config.js'
import type { ResolvedSkill } from '../context/resolve.js'
import { type RepoProfile, RepoProfileSchema } from '../profile/profile.js'
import type { GatewayUsage, ModelAccess } from '../sandbox/gateway.js'
import { currentImage } from '../sandbox/image.js'
import { UserError } from '../util/errors.js'
import { sha256 } from '../util/hash.js'
import { git } from '../workspace/git.js'
import type { FactoryDeps, ModelChoice } from './deps.js'
import type { WorkItems } from './items.js'
import { type RunManifest, writeManifest } from './manifest.js'
import type { WorkItem } from './model.js'
import { Models } from './models.js'
import { type ProfileSource, repoSandbox } from './onboard.js'
import { REPO_FACTORY_FILE } from './preflight.js'
import { TaskRepo } from './repo.js'
import type { Project } from './tracker.js'

// the assessment reads, it does not build: a fraction of a write run's budget
export const PREFLIGHT_RUN = { max_turns: 30, timeout_s: 600 }
export const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  )

/**
 * What every part of the factory stands on: its dependencies, where a task's files are, which
 * config, model and sandbox profile a task runs with, and what a run was made of.
 */
export class FactoryBase {
  readonly items: WorkItems
  /** tasks with a run, an update or a verification in flight in this process */
  readonly active = new Set<string>()
  /** start what is queued; set by the `Factory` that owns the queue */
  kick: () => void = () => {}

  readonly models: Models

  constructor(readonly deps: FactoryDeps) {
    this.items = deps.items
    this.models = new Models(deps)
  }

  /** Where a factory skill `name@N` is looked for: the working dir, then what ships. */
  skillDirs() {
    return [
      join(this.deps.root, 'skills'),
      ...(this.deps.defaults ? [join(this.deps.defaults, 'skills')] : []),
    ]
  }

  log(m: string) {
    this.deps.log?.(m)
  }

  mustGet(id: string): WorkItem {
    const item = this.items.get(id)
    if (!item) throw new UserError(`no task ${id}`)
    return item
  }

  /** A file of the working dir, or the one of that name the factory ships with. */
  async own(...rel: string[]) {
    const mine = join(this.deps.root, ...rel)
    if (!this.deps.defaults || (await exists(mine))) return mine
    return join(this.deps.defaults, ...rel)
  }

  configPath(name: string) {
    return this.own('configs', `${name}.yaml`)
  }

  async prompt(name: string) {
    return readFile(await this.own('prompts', 'factory', name), 'utf8')
  }

  workspaceDir(id: string) {
    return join(this.deps.workspaces.cacheDir, 'work', `task-${id}`)
  }

  /** Trusted git for the item: its git dir is never mounted into a container. */
  repo(id: string) {
    return new TaskRepo(
      join(this.deps.workspaces.cacheDir, 'work', `task-${id}.repo`),
      this.workspaceDir(id),
    )
  }

  stateDir(id: string) {
    return join(this.deps.workspaces.cacheDir, 'work', `task-${id}.state`)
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
   * The sandbox profile of a task: the repository's own (`.factory/factory.yaml` → `sandbox`,
   * read from git at the task's base commit, so an agent cannot change the sandbox it runs in),
   * else the one proposed when the repository was onboarded, else a profile of the factory's
   * own checkout (`datasets/<name>/profile.yaml`: how repositories were set up before).
   */
  async profileOf(
    repo: string,
    commit: string,
    dataset: string,
  ): Promise<{ profile: RepoProfile; source: ProfileSource }> {
    const cache = this.deps.workspaces.repoCache(repo)
    const file = await git(cache, 'show', `${commit}:${REPO_FACTORY_FILE}`).catch(() => undefined)
    const own = repoSandbox(file)
    if (own) return { profile: own, source: 'repository' }
    const onboarded = this.items.repos.get(repo)?.profile
    if (onboarded)
      return {
        profile: { ...onboarded, image: currentImage(onboarded.image) },
        source: 'onboarding',
      }
    if (dataset) {
      const raw = await readFile(
        join(this.deps.root, 'datasets', dataset, 'profile.yaml'),
        'utf8',
      ).catch(() => undefined)
      if (raw !== undefined)
        return { profile: RepoProfileSchema.parse(parse(raw)), source: 'factory' }
    }
    throw new UserError(
      `no sandbox profile for ${repo}: add \`sandbox:\` to ${REPO_FACTORY_FILE} in the repository, or run \`tiller repo add ${repo}\``,
    )
  }

  async profile(item: Pick<WorkItem, 'repo' | 'base_commit' | 'dataset'>) {
    return (await this.profileOf(item.repo, item.base_commit, item.dataset)).profile
  }

  /** What the task page shows: the model of the next run, and what it is without an own choice. */
  async modelOf(id: string): Promise<ModelChoice & { chosen: string | null; fallback: string }> {
    const item = this.mustGet(id)
    const config = await loadConfig(await this.configPath(item.config))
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
    const config = await loadConfig(await this.configPath(item.config))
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

  /**
   * The codetiller code doing the work (run manifest): version and git commit of this package's
   * checkout, not of the working dir, which only holds datasets and configs. Resolved once.
   */
  checkout: Promise<RunManifest['factory']> | undefined
  factoryInfo() {
    this.checkout ??= (async () => {
      // src/factory or dist/factory → the package root
      const pkgDir = fileURLToPath(new URL('../..', import.meta.url))
      const commit = await git(pkgDir, 'rev-parse', 'HEAD').then(
        (s) => s.trim(),
        () => null,
      )
      const dirty = commit ? Boolean((await git(pkgDir, 'status', '--porcelain')).trim()) : false
      const pkg = await readFile(join(pkgDir, 'package.json'), 'utf8').then(
        (s) => JSON.parse(s) as { version?: string },
        () => ({}) as { version?: string },
      )
      return { version: pkg.version ?? 'unknown', commit, dirty }
    })()
    return this.checkout
  }

  /** Model credentials, or the reason no agent can run. */
  modelEnv() {
    if (!this.deps.env) throw new UserError('no model credentials (ANTHROPIC_API_KEY)')
    return this.deps.env
  }

  /**
   * One agent run of the factory, of any kind: the prompt and the manifest of its inputs are in
   * the run's directory before the agent starts, the transcript while it runs. `record` adds the
   * outcome to the manifest once the caller knows it.
   */
  async launch(item: WorkItem, r: FactoryRun) {
    const promptFile = join(r.dir, 'prompt.md')
    await writeFile(promptFile, r.prompt)
    let manifest: RunManifest | undefined
    const { agent, usage } = await launchAgent({
      sandbox: this.deps.sandbox,
      env: this.modelEnv(),
      gateway: this.deps.gateway,
      prices: this.deps.prices,
      label: r.label,
      dir: r.dir,
      image: r.image,
      workspace: r.workspace,
      promptFile,
      config: r.config,
      readOnly: r.kind !== 'run' || undefined,
      volumes: r.volumes,
      tmpfs: r.tmpfs,
      stateDir: r.stateDir,
      resumeSession: r.resumed ?? undefined,
      cleanup: r.cleanup,
      onAccess: async (access) => {
        manifest = await this.manifest(item, r, access)
        await writeManifest(r.dir, manifest)
      },
    })
    const inputs = manifest as RunManifest
    const record = (
      result: Pick<NonNullable<RunManifest['result']>, 'signal' | 'commit' | 'verification'>,
    ) =>
      writeManifest(r.dir, {
        ...inputs,
        result: {
          exit: agent.exit,
          ...costOf(agent, usage),
          turns: agent.turns ?? null,
          duration_s: agent.duration_s,
          ...result,
        },
      })
    return { agent, usage, record }
  }

  /** The inputs of a run, written before the agent starts. */
  private async manifest(item: WorkItem, r: FactoryRun, access: ModelAccess): Promise<RunManifest> {
    const { config, skills } = r
    const readOnly = r.kind !== 'run'
    return {
      schema: 1,
      run: { id: r.id, kind: r.kind, seq: r.seq, started_at: new Date().toISOString() },
      task: {
        id: item.id,
        title: item.title,
        source: item.source,
        external_url: item.external_url,
      },
      repo: {
        name: item.repo,
        branch: item.branch,
        base_commit: item.base_commit,
        head_before: r.head,
      },
      factory: await this.factoryInfo(),
      agent: {
        harness: config.harness,
        model: config.model,
        config: config.name,
        config_id: r.configId,
        limits: config.limits,
        resumed_session: r.resumed,
      },
      sandbox: {
        image: r.image,
        image_id: (await this.deps.sandbox.imageId?.(r.image)) ?? null,
        workspace: readOnly ? 'read-only' : 'read-write',
        network: access.network ?? 'bridge',
        model_access: access.via,
        disallowed_tools: [
          'WebFetch',
          'WebSearch',
          ...(readOnly ? ['Edit', 'Write', 'NotebookEdit'] : []),
        ],
      },
      prompt: { template: r.template, sha256: sha256(r.prompt) },
      skills: skills.map(({ name, source, ref, sha256: hash, tokens }) => ({
        name,
        source,
        ref,
        sha256: hash,
        tokens,
      })),
      context_sha256: r.context ? sha256(r.context) : null,
      human_messages: r.messages,
    }
  }
}

/** What one agent run of the factory is made of. */
export interface FactoryRun {
  id: string
  dir: string
  /** `run` writes; the others read a tree they cannot change */
  kind: RunManifest['run']['kind']
  seq: number | null
  /** the commit the agent starts from */
  head: string
  label: string
  config: Config
  configId: string
  skills: ResolvedSkill[]
  image: string
  workspace: string
  template: string
  prompt: string
  /** the context file as the agent sees it; '' = none */
  context: string
  resumed: string | null
  /** timeline ids of the human messages the prompt carries */
  messages: number[]
  volumes?: AgentRunInput['volumes']
  tmpfs?: string[]
  stateDir?: string
  cleanup?: () => Promise<unknown>
}

export const NO_PREFLIGHT = {
  report: null,
  run_id: null,
  cost_usd: null,
  turns: null,
  duration_s: null,
}

/** A run's cost as the manifest records it: the figure, where it is from, and the agent's own. */
export function costOf(agent: AgentResult, usage: GatewayUsage | undefined) {
  return {
    cost_usd: agent.cost_usd,
    cost_source: agent.cost_source,
    ...(usage
      ? {
          agent_cost_usd: agent.agent_cost_usd ?? null,
          gateway: { requests: usage.requests, refused: usage.refused, tokens: usage.tokens },
        }
      : {}),
  }
}

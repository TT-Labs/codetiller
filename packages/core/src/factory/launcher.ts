import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentResult, AgentRunInput } from '../agents/agent.js'
import { launchAgent } from '../agents/launch.js'
import { openCodeDenied } from '../agents/opencode.js'
import type { Config } from '../config/config.js'
import type { RepoMap } from '../context/repo-map.js'
import type { ResolvedSkill } from '../context/resolve.js'
import type { GatewayUsage, ModelAccess } from '../sandbox/gateway.js'
import { NO_MODEL } from '../sandbox/local-models.js'
import { UserError } from '../util/errors.js'
import { sha256 } from '../util/hash.js'
import { git } from '../workspace/git.js'
import type { FactoryDeps } from './deps.js'
import { type RunManifest, writeManifest } from './manifest.js'
import type { WorkItem } from './model.js'
import type { RunLimitSources } from './model-limits.js'
import { factoryBuild } from './version.js'

/** Starts the factory's agents (write runs, assessments, readings) and records what each ran on. */
export class Launcher {
  constructor(
    private readonly deps: Pick<
      FactoryDeps,
      'sandbox' | 'env' | 'gateway' | 'prices' | 'localModels' | 'followup' | 'log'
    >,
  ) {}

  /**
   * The codetiller code doing the work (run manifest): the version `tiller --version` prints and
   * the release's stamped commit, else the git commit of this package's checkout, not of the
   * working dir, which only holds datasets and configs. Resolved once.
   */
  private checkout: Promise<RunManifest['factory']> | undefined
  private factoryInfo() {
    this.checkout ??= factoryBuild(async () => {
      // src/factory or dist/factory → the package root
      const pkgDir = fileURLToPath(new URL('../..', import.meta.url))
      const commit = (await git(pkgDir, 'rev-parse', 'HEAD')).trim()
      const dirty = Boolean((await git(pkgDir, 'status', '--porcelain')).trim())
      return { commit, dirty }
    })
    return this.checkout
  }

  /** Model credentials, or the reason no agent can run. */
  modelEnv() {
    if (!this.deps.env) throw new UserError(`no model to run on: ${NO_MODEL}`)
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
    const cacheTtl = cacheTtlOf(r.kind, this.deps.followup)
    const { agent, usage } = await launchAgent({
      sandbox: this.deps.sandbox,
      env: this.modelEnv(),
      gateway: this.deps.gateway,
      prices: this.deps.prices,
      localModels: this.deps.localModels,
      label: r.label,
      cacheTtl,
      dir: r.dir,
      image: r.image,
      workspace: r.workspace,
      promptFile,
      config: r.config,
      readOnly: !writes(r.kind) || undefined,
      untrustedTree: reads(r.kind) || undefined,
      volumes: r.volumes,
      tmpfs: r.tmpfs,
      stateDir: r.stateDir,
      resumeSession: r.resumed ?? undefined,
      cleanup: r.cleanup,
      onOutput: r.onOutput,
      onAccess: async (access) => {
        manifest = await this.manifest(item, r, access)
        await writeManifest(r.dir, manifest)
      },
    })
    const ignored = cacheTtlIgnored(cacheTtl, usage)
    if (ignored) this.deps.log?.(`${r.label}: ${ignored}`)
    const inputs = manifest as RunManifest
    const record = (
      result: Pick<NonNullable<RunManifest['result']>, 'signal' | 'commit' | 'verification'>,
    ) =>
      writeManifest(r.dir, {
        ...inputs,
        agent: {
          ...inputs.agent,
          ...(agent.harness_version ? { harness_version: agent.harness_version } : {}),
        },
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
    const readOnly = !writes(r.kind)
    const denied =
      config.harness === 'opencode'
        ? openCodeDenied(readOnly)
        : ['WebFetch', 'WebSearch', ...(readOnly ? ['Edit', 'Write', 'NotebookEdit'] : [])]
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
        ...(r.limitsFrom ? { limits_from: r.limitsFrom } : {}),
        resumed_session: r.resumed,
      },
      sandbox: {
        image: r.image,
        image_id: (await this.deps.sandbox.imageId?.(r.image)) ?? null,
        workspace: r.kind === 'run' ? 'read-write' : readOnly ? 'read-only' : 'throwaway',
        network: access.network ?? 'bridge',
        model_access: access.via,
        disallowed_tools: denied,
        shell: config.harness === 'opencode' ? !denied.includes('bash') : true,
        ...(r.volumes?.length ? { dependencies: 'read-only' as const } : {}),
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
      ...(r.repoMap
        ? {
            repo_map: {
              sha256: r.repoMap.sha256,
              fingerprint: r.repoMap.fingerprint,
              tokens: r.repoMap.tokens,
            },
          }
        : {}),
      human_messages: r.messages,
      ...(r.approach
        ? {
            approach: {
              sha256: sha256(r.approach.text),
              approved_by: r.approach.approved_by,
              corrected: r.approach.corrected,
            },
          }
        : {}),
    }
  }
}

/**
 * May the agent of a run of this kind change the tree it is given (and, on OpenCode, use a
 * shell)? A write run, on the task's workspace; a proving reading, on a throwaway export of the
 * head that is deleted after it. Every run has the same network and credentials whatever its kind:
 * the model gateway's network, no credential in the container.
 */
export const writes = (kind: RunManifest['run']['kind']) =>
  kind === 'run' || kind === 'proving-review'

/**
 * Is the tree of a run of this kind a change another agent wrote, here to be read? Such a run
 * loads nothing the tree configures for the harness (`AgentRunInput.untrustedTree`): the change
 * must not steer its own reading. The other kinds work on the task's own tree and keep the
 * repository's configuration and context file, which also carries the skills.
 */
export const reads = (kind: RunManifest['run']['kind']) =>
  kind === 'review' || kind === 'proving-review'

/**
 * The prompt-cache lifetime a run asks the gateway for: tiller.yaml `factory.followup.cache_ttl:
 * 1h` gives it to task runs (kind `run`); readings, assessments and the preflight keep the
 * default, as does every run under `5m`.
 */
export const cacheTtlOf = (
  kind: RunManifest['run']['kind'],
  followup: FactoryDeps['followup'],
): '1h' | undefined => (kind === 'run' && followup?.cache_ttl === '1h' ? '1h' : undefined)

/**
 * Why the hour-long cache a run asked for was not applied, or undefined when it was (or not
 * asked for, or no gateway report came back). A gateway older than the setting ignores the
 * grant's `cache_ttl` and says nothing of it in its report.
 */
export function cacheTtlIgnored(
  asked: '1h' | undefined,
  usage: GatewayUsage | undefined,
): string | undefined {
  if (asked !== '1h' || !usage || usage.local || usage.cache_ttl === '1h') return undefined
  return usage.cache_ttl === undefined
    ? 'factory.followup.cache_ttl is 1h, but the model gateway does not know the setting (an older gateway image?): the run had the 5-minute cache'
    : `factory.followup.cache_ttl is 1h, but the model gateway applied ${usage.cache_ttl}`
}

/** What one agent run of the factory is made of. */
export interface FactoryRun {
  id: string
  dir: string
  /**
   * `run` writes the task's workspace; `proving-review` writes a throwaway export ({@link writes});
   * the others read a tree they cannot change
   */
  kind: RunManifest['run']['kind']
  seq: number | null
  /** the commit the agent starts from */
  head: string
  label: string
  config: Config
  /** where each of `config.limits` came from (manifest `agent.limits_from`) */
  limitsFrom?: RunLimitSources
  configId: string
  skills: ResolvedSkill[]
  image: string
  workspace: string
  template: string
  prompt: string
  /** the context file as the agent sees it; '' = none */
  context: string
  /** the repository map in that context file; absent = none */
  repoMap?: RepoMap
  resumed: string | null
  /** timeline ids of the human messages the prompt carries */
  messages: number[]
  /** the approved approach the prompt carries; absent = none */
  approach?: { text: string; approved_by: string | null; corrected: boolean }
  volumes?: AgentRunInput['volumes']
  tmpfs?: string[]
  stateDir?: string
  cleanup?: () => Promise<unknown>
  /** the agent ran (its first output, or its end): a failure after this is not a failed start */
  onOutput?: () => void
}

/** A run's cost as the manifest records it: the figure, where it is from, and the agent's own. */
function costOf(agent: AgentResult, usage: GatewayUsage | undefined) {
  return {
    cost_usd: agent.cost_usd,
    cost_source: agent.cost_source,
    ...(usage
      ? {
          agent_cost_usd: agent.agent_cost_usd ?? null,
          gateway: { requests: usage.requests, refused: usage.refused, tokens: usage.tokens },
        }
      : // the gateway's count was lost: the cost is the run's budget, the agent's figure beside it
        agent.cost_source === 'budget'
        ? { agent_cost_usd: agent.agent_cost_usd ?? null }
        : {}),
  }
}

/**
 * What several agent runs that make one reading spent together (an unreadable report read once
 * more): a cost no run knew stays unknown only when none of them knew it.
 */
export function spentOver(agents: AgentResult[]) {
  const costs = agents.map((a) => a.cost_usd).filter((c): c is number => c !== null)
  const turns = agents.map((a) => a.turns).filter((t): t is number => t !== undefined)
  return {
    cost_usd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
    turns: turns.length ? turns.reduce((a, b) => a + b, 0) : null,
    duration_s: agents.reduce((a, b) => a + b.duration_s, 0),
  }
}

import type { ModelGateway } from '../sandbox/gateway.js'
import type { LocalModels } from '../sandbox/local-models.js'
import type { Prices } from '../sandbox/prices.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { UserError } from '../util/errors.js'
import type { GitWorkspaces } from '../workspace/git.js'
import type { ApproachSettings } from './approach.js'
import type { FollowupSettings } from './followup.js'
import type { Forge } from './forge.js'
import type { WorkItems } from './items.js'
import type { Via, WorkItem } from './model.js'
import type { ModelLimitsByModel } from './model-limits.js'
import type { ModelsByHarness } from './models.js'
import type { NamingSettings } from './naming.js'
import type { OverlapMode } from './overlap.js'
import type { PreflightLimits } from './preflight.js'
import type { ReviewSettings } from './review.js'
import type { RepoSettings } from './security.js'
import type { Project, Tracker } from './tracker.js'

/** How many tasks run at once unless tiller.yaml `factory.max_concurrent` says otherwise. */
export const MAX_CONCURRENT = 2

/** tiller.yaml `factory.repo_map`: true or false; absent = off. */
export function repoMapSetting(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false
  if (typeof raw !== 'boolean')
    throw new UserError(
      `tiller.yaml factory.repo_map must be true or false, not ${JSON.stringify(raw)}`,
    )
  return raw
}

/** tiller.yaml `factory.max_concurrent`: a positive integer; absent = `MAX_CONCURRENT`. */
export function maxConcurrentSetting(raw: unknown): number {
  if (raw === undefined || raw === null) return MAX_CONCURRENT
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1)
    throw new UserError(
      `tiller.yaml factory.max_concurrent must be a positive integer, not ${JSON.stringify(raw)}`,
    )
  return raw
}

export interface FactoryDeps {
  items: WorkItems
  sandbox: Sandbox
  workspaces: GitWorkspaces
  /** working dir holding datasets/, configs/, skills/, prompts/ */
  root: string
  /**
   * What ships with the factory: `configs/`, `prompts/factory/` and `skills/` are read from here when the
   * working dir has no file of that name, so an installation starts with an empty one and keeps
   * only what it changed.
   */
  defaults?: string
  /** model credentials; undefined = factory can't run agents. With a gateway they never enter an agent container */
  env?: Record<string, string>
  /** Agents reach the model through this and nothing else; without it they get `env` and the open network */
  gateway?: ModelGateway
  /** models a human may choose in place of a config's own, per harness (tiller.yaml `factory.models`) */
  models?: ModelsByHarness
  /** model prices the gateway budgets with; default: the built-in list */
  prices?: Prices
  /**
   * tiller.yaml `factory.local_models`: a local model server and the models it runs; those need
   * no price and cost nothing. Absent = off
   */
  localModels?: LocalModels
  /** forge credentials stay here, on the host; undefined = no push / PR, human reviews locally */
  forge?: Forge
  /**
   * intake: issues labelled for the factory in `projects` become IMPORTED work items, and the
   * Dependabot alerts of repositories with `security.sources: [dependabot]`
   */
  tracker?: Tracker
  projects?: Project[]
  /**
   * tiller.yaml `factory.repos`: what the operator sets per repository (`security`). An entry for
   * a repository the factory does not know yet applies once it is onboarded or in `projects`.
   */
  repos?: Record<string, RepoSettings>
  /** read-only assessment before a task's first run; undefined / disabled = runs start directly */
  preflight?: PreflightLimits
  /**
   * tiller.yaml `factory.approach`: a read-only agent writes the approach of a task that wants
   * one (`factory.repos.<repo>.approach.paths`, or asked for when queued) and the task waits for
   * a person to approve or replace it before its first write run. Undefined / disabled = off
   */
  approach?: ApproachSettings
  /**
   * tiller.yaml `factory.model_limits`: task size and run limits per model, for whichever model a
   * run actually runs on. A model without an entry keeps `preflight` and its agent config's limits.
   */
  modelLimits?: ModelLimitsByModel
  /** factory skills (`name@N`) every task gets, before the repository's and the config's */
  skills?: string[]
  /**
   * tiller.yaml `factory.repo_map`: write runs get a map of the repository in their context file
   * (made from the tree at the base commit, kept per repository and layout). An agent config's
   * own `repo_map` wins. Default off.
   */
  repoMap?: boolean
  /**
   * second reader: a read-only agent reads every change that passed verification. `fix: auto`
   * sends its concerns back to the agent before the PR opens; a repository may override it all.
   */
  review?: ReviewSettings
  /** masks for the task's branch, its commits and its pull request's title; a repository may override them */
  naming?: NamingSettings
  /**
   * When the repository's CI fails on a task's PR: `ask` (default) = shown, a human sends it to
   * the agent; `auto` = the factory does, at most `max_attempts` times per task; `off` = not read.
   */
  ci?: { fix: 'ask' | 'auto' | 'off'; max_attempts: number }
  /**
   * tiller.yaml `factory.queue`: `overlap: hold` (default) = a task whose files overlap with work
   * in flight waits before its first run; `off` = it does not. `overlap_stale_days` (default 3):
   * a task in REVIEW or WAITING_FOR_HUMAN without activity for that many days holds no one back;
   * 0 = never stale. `factory.repos.<repo>.queue` overrides both per repository.
   */
  queue?: { overlap: OverlapMode; overlap_stale_days?: number }
  /**
   * tiller.yaml `factory.followup`: how a follow-up run goes on. `continue: resume` (default) =
   * the agent's session of the run before; `fresh` = a new session reading the task, the diff so
   * far and what was said since (`followup.ts`). `cache_ttl: 1h` = the grant of every write run
   * (kind `run`) asks the model gateway for the hour-long prompt cache; `5m` (default) = it
   * does not, and requests reach the model API as the agent sent them.
   */
  followup?: FollowupSettings
  /** how many tasks run at once (tiller.yaml `factory.max_concurrent`); default `MAX_CONCURRENT` */
  maxConcurrent?: number
  /** `max` attempts one task may have side by side (`tiller task attempts`); 1 = off */
  attempts?: { max: number }
  log?: (m: string) => void
}

/**
 * Result of one intake pass: new items, items cancelled because their source is gone (a fixed or
 * dismissed Dependabot alert), plus per-project errors (a bad token, a missing repo).
 */
export interface Intake {
  created: WorkItem[]
  closed: string[]
  /** tasks the factory queued on its own (`security.queue: auto`) */
  queued: string[]
  errors: string[]
}

/** Result of one PR sync pass: item ids queued by a PR comment, closed with their PR, and errors. */
export interface PrSync {
  queued: string[]
  closed: string[]
  errors: string[]
}

export interface CreateWorkItem {
  title: string
  body: string
  repo: string
  dataset: string
  config: string
  /** git ref to branch from; default: the repository's `base` (tiller.yaml), else its default branch */
  ref?: string
  /** tracker the item came from (default: manual) */
  source?: string
  external_url?: string
  /** run this task on this model instead of the default */
  model?: string
  /** who created it, as the authenticating proxy named them; absent = not known */
  person?: string
  /** `mcp` = created through an MCP client (`server.mcp`); its timeline entry says so */
  via?: Via
  /**
   * written in the same transaction as the task (where it came from, e.g. its Dependabot
   * alerts): when it throws, there is no task either
   */
  record?: (item: WorkItem) => void
  /**
   * asked once the base commit is known, before the task is made: a string = why it is not
   * made (thrown as {@link NotCreated}); `cache` = the repository's clone, fetched
   */
  check?: (cache: string, base: string) => Promise<string | undefined>
}

/** a task {@link CreateWorkItem.check} refused: nothing is wrong but the input */
export class NotCreated extends Error {}

/** Which model a task's next run uses and where that comes from. */
export interface ModelChoice {
  model: string
  /** `task` = chosen for this task; `default` = the factory's default model; `config` = the task's config file */
  source: 'task' | 'default' | 'config'
}

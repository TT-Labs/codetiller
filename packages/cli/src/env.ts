import { createHash, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type ApproachSettings,
  approachSetting,
  claimVolumes,
  containerGbSetting,
  createFactory,
  DockerGateway,
  DockerRegistryProxy,
  DockerSandbox,
  type Factory,
  type FollowupSettings,
  followupSetting,
  GitHubAppAuth,
  GitHubAppSetupError,
  type GitHubAuth,
  GitHubForge,
  GitHubIssues,
  GitWorkspaces,
  gbQuantity,
  InClusterApi,
  inClusterNamespace,
  KubernetesSandbox,
  type LocalModels,
  loadTask,
  localModelsSetting,
  type McpSettings,
  type ModelGateway,
  type ModelLimitsByModel,
  type ModelsByHarness,
  maxConcurrentSetting,
  mcpSettings,
  modelLimitsSetting,
  modelsByHarness,
  type NamingSettings,
  NO_MODEL,
  namingSettings,
  PRICES,
  type PreflightLimits,
  PreflightLimitsSchema,
  type Prices,
  PricesSchema,
  type Project,
  ProjectSchema,
  type ProxyAuth,
  proxyAuthSetting,
  type QueueSetting,
  queueSetting,
  REAP_EVERY_MS,
  REGISTRY_ADMIN_FIX,
  RepoProfileSchema,
  type RepoSettings,
  type ReviewSettings,
  readAppKey,
  reapRunVolumes,
  recordRunVolumeUse,
  registryAdminSecret,
  removeOwnNetworksAtExit,
  repoMapSetting,
  repoSettings,
  reviewSettings,
  runVolumeDaysSetting,
  type Sandbox,
  ServiceGateway,
  ServiceRegistryProxy,
  Store,
  type Task,
  tokenAuth,
  UserError,
  type VolumeHost,
  type WorkerSandbox,
  workspaceGbSetting,
} from '@codetiller/core'
import { parse } from 'yaml'

/** Where tiller is installed (the checkout, or the image's install dir): `images/`, `defaults/`. */
export const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

/**
 * What ships with tiller: default configs, prompts and skills. The working dir holds what an
 * installation changed or added.
 */
export const DEFAULTS = resolve(ROOT, 'defaults')

/** A file of the working dir, or the one of that name tiller ships with. */
export const own = (...rel: string[]) =>
  existsSync(resolve(...rel)) ? resolve(...rel) : resolve(DEFAULTS, ...rel)

/** Where a skill `name@N` is looked for: the working dir first. */
export const SKILL_DIRS = [resolve('skills'), resolve(DEFAULTS, 'skills')]

/** The keys of tiller.yaml and of its `factory`. A new setting is added here first: the loaders read no other key. */
const TILLER_KEYS = ['prices', 'factory', 'server'] as const
export const FACTORY_KEYS = [
  'approach',
  'attempts',
  'ci',
  'container_gb',
  'followup',
  'git',
  'local_models',
  'max_concurrent',
  'model_limits',
  'models',
  'preflight',
  'projects',
  'queue',
  'repo_map',
  'repos',
  'review',
  'run_volume_days',
  'skills',
  'workspace_gb',
] as const

/**
 * Keys the first example file had and nothing ever read, with what to do about each. Files copied
 * from it are still around, so these are a warning: refusing them would stop a factory at its
 * upgrade over a line that changes nothing.
 */
const FORMER_KEYS: Record<string, string> = {
  concurrency: 'set factory.max_concurrent instead',
  defaults: "limits are set in an agent config's `limits` and in factory.model_limits",
  env: 'secrets are read from the variables of .env, under their own names',
  paths: 'the directories of the working dir have fixed names',
}

type TillerYaml = {
  prices?: unknown
  factory?: Partial<Record<(typeof FACTORY_KEYS)[number], unknown>> | null
  server?: { auth?: { proxy?: unknown }; mcp?: unknown } | null
} | null

/** How many letters apart two keys are (added, left out, changed, two swapped); case, `_` and `-` aside. */
function lettersApart(one: string, other: string): number {
  const plain = (s: string) => s.toLowerCase().replace(/[_-]/g, '')
  const [a, b] = [plain(one), plain(other)]
  const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)]
  const at = (i: number, j: number) => rows[i]?.[j] ?? 0
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    rows.push(row)
    for (let j = 1; j <= b.length; j++) {
      const swapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]
      row.push(
        Math.min(
          at(i - 1, j) + 1,
          at(i, j - 1) + 1,
          at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1),
          swapped ? at(i - 2, j - 2) + 1 : Number.POSITIVE_INFINITY,
        ),
      )
    }
  }
  return at(a.length, b.length)
}

/** The key that was probably meant by `key`, as its full path: its own level first, then the other. */
function meant(key: string, under: '' | 'factory.'): string | undefined {
  const here = { '': TILLER_KEYS, 'factory.': FACTORY_KEYS }
  const paths = (['', 'factory.'] as const)
    .flatMap((level) => here[level].map((k) => ({ path: level + k, k, level })))
    .map((c) => ({ ...c, apart: lettersApart(key, c.k) }))
    // two letters of a long key, one of a short one: `ci` is not what `git` meant
    .filter((c) => c.apart <= (c.k.length > 5 ? 2 : c.k.length > 3 ? 1 : 0))
    .sort((a, b) => a.apart - b.apart || Number(b.level === under) - Number(a.level === under))
  return paths[0]?.path
}

/** said once by a process, though it reads the file many times */
const saidFormer = new Set<string>()

/**
 * A key nobody reads is an error, at the top and directly under `factory` (below that each setting
 * checks its own): `reviw: { enabled: true }` would otherwise leave the review off without a word.
 */
function checkKeys(yaml: unknown): asserts yaml is TillerYaml {
  const mapping = (value: unknown, what: string): string[] => {
    if (value === undefined || value === null) return []
    if (typeof value !== 'object' || Array.isArray(value))
      throw new UserError(
        `tiller.yaml${what}: a mapping of settings, not a ${Array.isArray(value) ? 'list' : typeof value}`,
      )
    return Object.keys(value)
  }
  const unknown: string[] = []
  const check = (keys: string[], known: readonly string[], under: '' | 'factory.') => {
    for (const key of keys) {
      // `x-…` holds what YAML anchors point to, as in a compose file
      if (known.includes(key) || (!under && key.startsWith('x-'))) continue
      if (!under && Object.hasOwn(FORMER_KEYS, key)) {
        if (saidFormer.has(key)) continue
        saidFormer.add(key)
        console.error(`tiller.yaml: ${key} is not a setting and is ignored: ${FORMER_KEYS[key]}`)
        continue
      }
      const near = meant(key, under)
      unknown.push(
        `unknown key ${under}${key} (${near ? `did you mean ${near}?` : `known${under ? ' under factory' : ''}: ${known.join(', ')}`})`,
      )
    }
  }
  check(mapping(yaml, ''), TILLER_KEYS, '')
  const { factory } = (yaml ?? {}) as { factory?: unknown }
  check(mapping(factory, ' factory'), FACTORY_KEYS, 'factory.')
  if (unknown.length) throw new UserError(`tiller.yaml: ${unknown.join('; ')}`)
}

/**
 * tiller.yaml of the working dir as data; no file = nothing set. YAML that does not parse, or a
 * key that is no setting, is the operator's to fix: one line that names the file, not a stack.
 */
function tillerYaml(): TillerYaml {
  let raw = ''
  try {
    raw = readFileSync(resolve('tiller.yaml'), 'utf8')
  } catch {}
  let yaml: unknown
  try {
    yaml = parse(raw)
  } catch (e) {
    // the lines after the first draw the place, which the first one names
    throw new UserError(`tiller.yaml: ${(e as Error).message.split('\n')[0]?.replace(/:$/, '')}`)
  }
  checkKeys(yaml)
  return yaml
}

/** a schema of core, as far as `setting` needs it */
interface Parses<T> {
  safeParse(
    value: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } }
}

/** A value of tiller.yaml read with its schema; what is wrong with it is said with its key. */
function setting<T>(schema: Parses<T>, value: unknown, key: string): T {
  const r = schema.safeParse(value)
  if (r.success) return r.data
  const issues = r.error.issues.map(
    (i) => (i.path.length ? `${i.path.map(String).join('.')}: ` : '') + i.message,
  )
  throw new UserError(`tiller.yaml ${key}: ${issues.join('; ')}`)
}

export const loadProfile = async (dir: string) =>
  RepoProfileSchema.parse(parse(await readFile(resolve(dir, 'profile.yaml'), 'utf8')))

/**
 * Where sandboxes run. Default: containers of the docker daemon of this machine. With
 * `TILLER_SANDBOX=kubernetes`: pods of the cluster and namespace tiller itself runs in, where the
 * model gateway and the registry proxy are Deployments somebody installed (deploy/kubernetes).
 */
export const ON_KUBERNETES = process.env.TILLER_SANDBOX === 'kubernetes'

/** `http://name:port` with the name resolved: sandbox pods have no DNS. */
export async function byAddress(url: string): Promise<URL> {
  const u = new URL(url)
  u.hostname = (await lookup(u.hostname, { family: 4 })).address
  return u
}

/** What the factory needs to know about its cluster; `problem` when it could not find out. */
export async function kubernetes() {
  const gatewayUrl = process.env.TILLER_GATEWAY_URL ?? 'http://tiller-gateway:8080'
  const registryUrl = process.env.TILLER_REGISTRY_URL ?? 'http://tiller-registry:8081'
  const adminToken = process.env.TILLER_GATEWAY_ADMIN_TOKEN ?? ''
  // the registry proxy's own secret: never the gateway's in its place
  const registryAdmin = registryAdminSecret(process.env.TILLER_REGISTRY_ADMIN_TOKEN, adminToken)
  const base = {
    gatewayUrl,
    adminToken,
    registryAdmin,
    claim: process.env.TILLER_CLAIM ?? 'tiller-home',
  }
  try {
    if (adminToken.length < 32)
      throw new Error('TILLER_GATEWAY_ADMIN_TOKEN is not set (the secret the gateway also has)')
    const [gateway, registry] = await Promise.all([byAddress(gatewayUrl), byAddress(registryUrl)])
    const health = (u: URL) => new URL('/healthz', u).href
    return {
      ...base,
      api: new InClusterApi(),
      namespace: inClusterNamespace(),
      gateway,
      registry,
      // Before it runs anything, every pod checks that the cluster's API is out of its reach
      // (its network policy is in place), and an agent or an install that its one way out works.
      networks: {
        '*': {
          closed: `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT ?? 443}/version`,
        },
        'tiller-agents': { open: health(gateway) },
        'tiller-install': { open: health(registry) },
      },
    }
  } catch (e) {
    return { ...base, problem: (e as Error).message }
  }
}
export const KUBE = ON_KUBERNETES ? await kubernetes() : undefined

export function kube() {
  if (!KUBE || 'problem' in KUBE)
    throw new Error(`Kubernetes: ${KUBE?.problem ?? 'TILLER_SANDBOX is not kubernetes'}`)
  return KUBE
}

/**
 * Agents reach the model through a gateway container and nothing else, and never hold the
 * key. `TILLER_EGRESS=direct` opts out (key in the agent's env, open network): for debugging only.
 * On Kubernetes the gateway is a Deployment that holds the key; the factory has none.
 */
export function modelGateway(key: string, owner?: string): ModelGateway | undefined {
  if (ON_KUBERNETES) {
    const k = kube()
    return new ServiceGateway({
      url: k.gatewayUrl,
      agentUrl: k.gateway.origin,
      adminToken: k.adminToken,
    })
  }
  if (process.env.TILLER_EGRESS === 'direct') {
    console.error('TILLER_EGRESS=direct: agents get the model key and open network access')
    return undefined
  }
  // every run gets a network: whatever ends this process, they go with it
  if (NETWORKS !== 'shared') removeOwnNetworksAtExit()
  return new DockerGateway({
    key,
    openaiKey: process.env.OPENAI_API_KEY,
    name: serviceName('gateway'),
    script: resolve(ROOT, 'images', 'gateway', 'gateway.ts'),
    // the local model server, when tiller.yaml names one: served at /local/v1
    localUpstream: loadLocalModels()?.url,
    owner,
    networks: NETWORKS,
  })
}

/**
 * `TILLER_NETWORKS=shared`: all agents on one docker network, all installs on another, in place
 * of a network for each. For a docker host that has no address ranges for that many networks;
 * containers of different runs can then reach each other's ports.
 */
const NETWORKS = process.env.TILLER_NETWORKS === 'shared' ? 'shared' : 'per-run'
if (NETWORKS === 'shared' && !ON_KUBERNETES)
  console.error(
    'TILLER_NETWORKS=shared: agents of different runs share one docker network and can reach each other',
  )

/**
 * The UI's API token: made once, kept in a file only this user can read (`.cache/ui-token`), so
 * the printed link keeps working across restarts. Never mounted into a container. Delete the
 * file to get a new one.
 */
export function uiToken(): string {
  const file = resolve('.cache', 'ui-token')
  try {
    const token = readFileSync(file, 'utf8').trim()
    if (/^[0-9a-f]{48,}$/.test(token)) return token
  } catch {}
  const token = randomBytes(32).toString('hex')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${token}\n`, { mode: 0o600 })
  chmodSync(file, 0o600)
  return token
}

/**
 * tiller.yaml `server`: how people sign in to the dashboard besides the token, and what an MCP
 * client may do (`server.mcp`). A broken value of either is an error here.
 */
export function loadServerConfig(): { proxy?: ProxyAuth; mcp: McpSettings } {
  const server = tillerYaml()?.server
  const proxy = proxyAuthSetting(server?.auth?.proxy)
  const mcp = mcpSettings(server?.mcp)
  return proxy ? { proxy, mcp } : { mcp }
}

/**
 * Where `tiller ui` last listened (`--host`), for `tiller doctor`; null = it has not run in this
 * working dir. Written at every start.
 */
const LISTEN_FILE = () => resolve('.cache', 'ui-listen')
export function writeUiListen(host: string) {
  mkdirSync(dirname(LISTEN_FILE()), { recursive: true })
  writeFileSync(LISTEN_FILE(), `${host}\n`)
}
export function readUiListen(): string | null {
  try {
    return readFileSync(LISTEN_FILE(), 'utf8').trim()
  } catch {
    return null
  }
}

/** Model prices the gateway budgets with: the built-in list, with tiller.yaml `prices` on top. */
export function loadPrices(): Prices {
  const own = tillerYaml()?.prices
  return { ...PRICES, ...setting(PricesSchema, own ?? {}, 'prices') }
}

/**
 * tiller.yaml `factory.local_models`: an OpenAI-compatible model server and the models it runs;
 * undefined = off. A broken value is an error here, when the file is read.
 */
export function loadLocalModels(): LocalModels | undefined {
  return localModelsSetting(tillerYaml()?.factory?.local_models)
}

/**
 * tiller.yaml `factory.workspace_gb`: how much a container may hold in the directories of the
 * working dir it can write, before the sandbox stops it. A broken value is an error here.
 */
export function loadWorkspaceGb(): number {
  return workspaceGbSetting(tillerYaml()?.factory?.workspace_gb)
}

/**
 * tiller.yaml `factory.container_gb`: how much a container may hold in its own filesystem,
 * outside its mounts, before it is stopped. A broken value is an error here.
 */
export function loadContainerGb(): number {
  return containerGbSetting(tillerYaml()?.factory?.container_gb)
}

/**
 * `TILLER_EPHEMERAL_STORAGE`: on Kubernetes, the most a sandbox pod may write outside its mounts
 * (a quantity such as `10Gi`); unset = tiller.yaml `factory.container_gb`.
 */
function ephemeralStorage(): string | undefined {
  const raw = process.env.TILLER_EPHEMERAL_STORAGE
  if (!raw) return undefined
  if (!/^[1-9]\d*(Mi|Gi)$/.test(raw))
    throw new Error(`TILLER_EPHEMERAL_STORAGE must be a size such as 10Gi or 500Mi, not ${raw}`)
  return raw
}

/**
 * The sandbox every command uses. Dependency installs reach the package registries through a
 * read-only proxy on a closed network (`TILLER_EGRESS=direct`: open network, without the gateway).
 */
export function dockerSandbox(owner?: string): WorkerSandbox {
  const sandbox = sandboxOf(owner)
  // which change's dependency volumes are still used: the worker removes the others (`runWorker`)
  recordRunVolumeUse(sandbox, RUN_VOLUMES_DIR())
  return sandbox
}

const RUN_VOLUMES_DIR = () => resolve('.cache', 'run-volumes')

function sandboxOf(owner?: string): WorkerSandbox {
  const disk = { gb: loadWorkspaceGb(), container_gb: loadContainerGb() }
  if (ON_KUBERNETES) {
    const k = kube()
    const { token, problem } = k.registryAdmin
    // said where the factory starts (its worker), not by every command run in its pod
    if (owner && problem) console.error(`warning: ${problem}. To fix: ${REGISTRY_ADMIN_FIX}`)
    return new KubernetesSandbox({
      api: k.api,
      namespace: k.namespace,
      home: resolve('.'),
      claim: k.claim,
      // grants of Go modules are made with the proxy's own secret; without it, none is made
      registry: new ServiceRegistryProxy(
        async () => k.registry.hostname,
        token ? { url: k.registry.origin, token } : undefined,
      ),
      owner,
      // next to the factory's own pod: one node mounts the claim
      colocate: { 'app.kubernetes.io/name': 'tiller' },
      networks: k.networks,
      disk,
      // one setting for both hosts; the variable, where it is set, says it for this cluster
      ephemeralStorage: ephemeralStorage() ?? gbQuantity(disk.container_gb),
      log: console.log,
      // on stderr: a first pull takes minutes, in which `tiller doctor` says nothing else
      onPull: (image, s) =>
        console.error(
          `waiting for the cluster to pull ${image} (${s} s; a first pull takes minutes)`,
        ),
    })
  }
  if (process.env.TILLER_EGRESS === 'direct') return new DockerSandbox({ owner, disk })
  return new DockerSandbox({ registry: registryProxy(owner), owner, disk })
}

/**
 * The named volumes of the sandbox backend: docker's, or on Kubernetes the directories of the
 * claim (in use = a pod of the namespace mounts it).
 */
function volumeHost(sandbox: WorkerSandbox): VolumeHost | undefined {
  if (sandbox instanceof DockerSandbox) return sandbox
  if (!ON_KUBERNETES) return undefined
  const k = kube()
  return claimVolumes({
    home: resolve('.'),
    pods: async () => {
      const res = await k.api.call('GET', `/api/v1/namespaces/${k.namespace}/pods`)
      // anything but a list: not known, so nothing is removed
      if (res.status !== 200) return null
      return (res.body as { items?: unknown[] } | null)?.items ?? null
    },
  })
}

/** tiller.yaml `factory.run_volume_days`; a broken value is an error here, when the file is read. */
export function loadRunVolumeDays(): number {
  return runVolumeDaysSetting(tillerYaml()?.factory?.run_volume_days)
}

/** For `GitWorkspaces`: what of the sandbox may still write into a workspace. */
export const writerOf =
  (sandbox: Sandbox) =>
  async (dir: string): Promise<string | undefined> =>
    sandbox.writer?.(dir)

/** A command's sandbox, and workspaces that keep out of what its containers still write. */
export function sandboxAndWorkspaces() {
  const sandbox = dockerSandbox()
  return {
    sandbox,
    workspaces: new GitWorkspaces(resolve('.cache'), { writer: writerOf(sandbox) }),
  }
}

/** The worker of this working dir, as the label of the containers it starts. */
export const workerName = () => createHash('sha256').update(resolve('.')).digest('hex').slice(0, 12)

/**
 * The containers of this installation that run beside its sandboxes, named after its working dir:
 * with one name for the whole docker host, two installations with different keys or releases would
 * replace each other's under running tasks.
 */
export const serviceName = (service: 'gateway' | 'registry') => `tiller-${service}-${workerName()}`

export const registryProxy = (owner?: string) => {
  // every install gets a network: whatever ends this process, they go with it
  if (NETWORKS !== 'shared') removeOwnNetworksAtExit()
  return new DockerRegistryProxy({
    name: serviceName('registry'),
    script: resolve(ROOT, 'images', 'gateway', 'registry.ts'),
    owner,
    networks: NETWORKS,
  })
}

export function stringList(v: unknown, what: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
    throw new UserError(`tiller.yaml ${what} must be a list of strings`)
  return v as string[]
}

/**
 * tiller.yaml `factory`: `projects` (intake; none = no intake) and `preflight` limits (defaults
 * apply without the section; `enabled: false` turns the assessment off), `max_concurrent` (tasks
 * at once), `queue` (the overlap hold, and when a task without activity stops holding),
 * `approach` (a person approves how a task will be done before its first run; off by default),
 * `repos` (per repository: `security`, `base`, `queue`, `approach`). A broken value is an error
 * here, when the file is read.
 */
function attemptsMax(raw: unknown): number {
  if (raw === undefined) return 1
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 10)
    throw new UserError('tiller.yaml factory.attempts.max: a whole number from 1 to 10')
  return raw
}

const CI_FIX = ['ask', 'auto', 'off'] as const

/**
 * tiller.yaml `factory.ci` over the defaults (`fix: ask`, `max_attempts: 2`). A value it does not
 * know is an error, as for every other key: `fix: atuo` read as `ask` would leave CI failures
 * waiting for a person nobody told.
 */
function ciSetting(raw: unknown): { fix: (typeof CI_FIX)[number]; max_attempts: number } {
  if (raw === undefined || raw === null) return { fix: 'ask', max_attempts: 2 }
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new UserError('tiller.yaml factory.ci: a mapping with fix and max_attempts')
  const { fix = 'ask', max_attempts = 2, ...other } = raw as Record<string, unknown>
  const unknown = Object.keys(other)
  if (unknown.length)
    throw new UserError(
      `tiller.yaml factory.ci: unknown key ${unknown.join(', ')} (fix, max_attempts)`,
    )
  const known = CI_FIX.find((f) => f === fix)
  if (!known)
    throw new UserError(
      `tiller.yaml factory.ci.fix: ${JSON.stringify(fix)} is not one of ${CI_FIX.join(', ')}`,
    )
  if (typeof max_attempts !== 'number' || !Number.isInteger(max_attempts) || max_attempts < 1)
    throw new UserError('tiller.yaml factory.ci.max_attempts: a whole number, at least 1')
  return { fix: known, max_attempts }
}

export function loadFactoryConfig(): {
  projects: Project[]
  preflight: PreflightLimits
  approach: ApproachSettings
  modelLimits: ModelLimitsByModel
  skills: string[]
  repoMap: boolean
  models: ModelsByHarness
  review: ReviewSettings
  naming: NamingSettings
  attempts: { max: number }
  ci: { fix: 'ask' | 'auto' | 'off'; max_attempts: number }
  maxConcurrent: number
  queue: QueueSetting
  followup: FollowupSettings
  repos: Record<string, RepoSettings>
  localModels: LocalModels | undefined
} {
  const factory = tillerYaml()?.factory
  return {
    projects: setting(ProjectSchema.array(), factory?.projects ?? [], 'factory.projects'),
    preflight: setting(PreflightLimitsSchema, factory?.preflight ?? {}, 'factory.preflight'),
    // a person approves how a task will be done before its first run, where tasks want it
    // (factory.repos.<repo>.approach.paths, or asked for when queued); off unless enabled
    approach: approachSetting(factory?.approach),
    // task size and run limits per model, for whichever model a run runs on; none = per config
    modelLimits: modelLimitsSetting(factory?.model_limits),
    // factory skills every task gets; empty until one has passed the eval gate
    skills: stringList(factory?.skills ?? [], 'factory.skills'),
    // a map of the repository in the context file of write runs; an agent config's own wins
    repoMap: repoMapSetting(factory?.repo_map),
    // models a human may choose for a task or as the default, in place of a config's own, per
    // harness; the older flat list is the models of claude-code
    models: modelsByHarness(factory?.models),
    // second reader of every verified change; off unless tiller.yaml turns it on
    review: reviewSettings(factory?.review),
    // masks for branches, commits and pull request titles
    naming: namingSettings(factory?.git),
    // how many attempts one task may have side by side; 1 = off
    attempts: {
      max: attemptsMax((factory?.attempts as { max?: unknown } | null | undefined)?.max),
    },
    // what to do when the repository's CI fails on a task's PR; a human decides unless told otherwise
    ci: ciSetting(factory?.ci),
    // how many tasks run at once: fewer on a small host or a rate-limited token
    maxConcurrent: maxConcurrentSetting(factory?.max_concurrent),
    // whether a task whose files overlap with work in flight waits before its first run, and
    // after how many days without activity a task in REVIEW or WAITING_FOR_HUMAN stops holding
    queue: queueSetting(factory?.queue),
    // how a follow-up run goes on: the agent's session of the run before, or a fresh one; and
    // the prompt-cache lifetime the gateway gives write runs (5m unless set to 1h)
    followup: followupSetting(factory?.followup),
    // what the operator grants per repository (security work); all off without an entry
    repos: repoSettings(factory?.repos),
    // a local model server and the models it runs: those need no price and cost nothing
    localModels: localModelsSetting(factory?.local_models),
  }
}

/**
 * Who the factory is on GitHub: a GitHub App (TILLER_GITHUB_APP_ID + TILLER_GITHUB_APP_KEY_FILE,
 * the app's private key; a relative path is in the working dir), else a personal token
 * (TILLER_GITHUB_TOKEN), else nobody. The app wins when both are set.
 */
export function githubAuth(): GitHubAuth | undefined {
  const appId = process.env.TILLER_GITHUB_APP_ID
  if (appId) {
    const file = process.env.TILLER_GITHUB_APP_KEY_FILE
    if (!/^\d+$/.test(appId.trim()))
      throw new GitHubAppSetupError(
        `TILLER_GITHUB_APP_ID is ${JSON.stringify(appId)}, not an App ID`,
        "set TILLER_GITHUB_APP_ID to the number shown as App ID in the app's settings on GitHub (General → About); not the Client ID",
      )
    if (!file)
      throw new GitHubAppSetupError(
        'TILLER_GITHUB_APP_ID is set and TILLER_GITHUB_APP_KEY_FILE is not: the app needs its private key',
        "set TILLER_GITHUB_APP_KEY_FILE to the app's .pem file (a relative path is in the working directory)",
      )
    return new GitHubAppAuth({ appId: appId.trim(), privateKey: readAppKey(resolve(file)) })
  }
  const token = process.env.TILLER_GITHUB_TOKEN
  return token ? tokenAuth(token) : undefined
}

/** The factory's GitHub credential in the message that GitHub refuses it, and what to do then. */
export const REFUSED_CREDENTIAL: Record<GitHubAuth['kind'], { name: string; fix: string }> = {
  token: {
    name: 'the token in TILLER_GITHUB_TOKEN',
    fix: 'replace it, or remove it if only public repositories are read',
  },
  // the factory asks GitHub for these itself, with the app's key, and keeps one for up to an hour
  app: {
    name: "the GitHub App's installation token",
    fix: "run tiller doctor, which checks the app's key and its installation on the repository; when both are fine, restart the factory: it then asks GitHub for a new token",
  },
}

/**
 * Factory over tiller.db; agents run only when there is a model: ANTHROPIC_API_KEY or
 * OPENAI_API_KEY is set, or tiller.yaml names local models. With a GitHub
 * credential (`githubAuth`, never passed to the agent) branches are pushed, draft PRs opened and
 * labelled issues of the tiller.yaml projects imported.
 */
export function openFactory(
  log: (m: string) => void = console.log,
  opts: { worker?: boolean } = {},
) {
  // the worker's containers and networks are marked as its own: see `runWorker`
  const owner = opts.worker ? workerName() : undefined
  const sandbox = dockerSandbox(owner)
  // on Kubernetes the model key is the gateway's alone: the factory runs agents without it
  const key = process.env.ANTHROPIC_API_KEY ?? ''
  const github = githubAuth()
  const forge = github ? new GitHubForge(github) : undefined
  const settings = { ...loadFactoryConfig(), prices: loadPrices() }
  if (opts.worker) loadRunVolumeDays()
  const gateway =
    key || ON_KUBERNETES || otherModels(settings.localModels) ? modelGateway(key, owner) : undefined
  const canRun = Boolean(key || gateway)
  // last: a tiller.yaml that is refused leaves the database as it is, not migrated by a release
  // that then does not start
  const store = openStore()
  const factory = createFactory({
    store,
    sandbox,
    // clones and fetches as the factory, not as whoever's git is configured on this machine
    workspaces: new GitWorkspaces(resolve('.cache'), {
      auth: forge && ((repo) => forge.gitAuth(repo)),
      credential: REFUSED_CREDENTIAL[github?.kind ?? 'token'],
      writer: writerOf(sandbox),
    }),
    root: resolve('.'),
    defaults: DEFAULTS,
    env: canRun ? modelEnv(key) : undefined,
    gateway,
    forge,
    tracker: github ? new GitHubIssues(github) : undefined,
    ...settings,
    log,
  })
  return { store, factory, sandbox }
}

export const openStore = () => new Store(resolve('tiller.db'), resolve('artifacts'))

/** A command that reads or writes tiller.db: the database is closed whatever the command does. */
export async function withStore<T>(fn: (store: Store) => T | Promise<T>): Promise<T> {
  const store = openStore()
  try {
    return await fn(store)
  } finally {
    store.close()
  }
}

/** what the factory says while it works, on stderr: for a command whose stdout is data alone */
export const logToStderr = (m: string) => console.error(m)

/**
 * A command on the factory of this working dir (no worker: nothing starts by itself). `log`:
 * where the factory's own lines go (stdout unless said).
 */
export async function withFactory<T>(
  fn: (factory: Factory, store: Store) => T | Promise<T>,
  log?: (m: string) => void,
): Promise<T> {
  const { store, factory } = openFactory(log)
  try {
    return await fn(factory, store)
  } finally {
    store.close()
  }
}

/** The key of a command that talks to the Anthropic API itself. */
export function anthropicKey(): string {
  const key = process.env.ANTHROPIC_API_KEY
  if (!key) throw new UserError('ANTHROPIC_API_KEY not set (.env)')
  return key
}

/** Models there are without an Anthropic key; reached through the gateway only (TILLER_EGRESS=direct has none). */
const otherModels = (local: LocalModels | undefined): boolean =>
  process.env.TILLER_EGRESS !== 'direct' &&
  Boolean(process.env.OPENAI_API_KEY || local?.models.length)

/** The Anthropic key of a command that runs an agent; empty when there are only other models. */
export function modelKey(): string {
  const key = process.env.ANTHROPIC_API_KEY ?? ''
  if (!key && !ON_KUBERNETES && !otherModels(loadLocalModels()))
    throw new UserError(`no model to run on: ${NO_MODEL}`)
  return key
}

/** The credentials of a run, as the factory holds them: none without an Anthropic key: the gateway holds the others. */
export const modelEnv = (key: string): Record<string, string> =>
  key ? { ANTHROPIC_API_KEY: key } : {}

/** The tasks of a dataset dir, by id. */
export async function datasetTasks(dir: string): Promise<Task[]> {
  const files = (await readdir(resolve(dir, 'tasks'))).filter((f) => f.endsWith('.yaml')).sort()
  return Promise.all(files.map((f) => loadTask(resolve(dir, 'tasks', f))))
}

/**
 * Start the worker of this working dir, and return how to stop it. A sandbox container outlives
 * the `docker run` that started it: when the factory stops, it ends its containers itself; when
 * it was killed instead, the next start removes what it left running. Either way no agent goes
 * on spending, or writing into a workspace, with nobody waiting for it.
 */
export async function runWorker(factory: Factory, sandbox: WorkerSandbox) {
  // a broken setting stops the start here, before this process is the worker
  const days = loadRunVolumeDays()
  // before anything is removed: the containers of a live worker are its runs, not left-overs
  factory.claimWorker()
  const left = await sandbox.reap()
  if (left) console.log(`removed ${left} container(s) a previous run of the factory left behind`)
  // dependency volumes of single changes nothing used for days: now, and once a day while the
  // worker runs. Beside the runs, not before them: it only asks docker, and never fails a start
  const host = volumeHost(sandbox)
  const reapVolumes = () =>
    host &&
    void reapRunVolumes({ host, dir: RUN_VOLUMES_DIR(), days, log: console.log }).catch(
      (e: Error) => console.log(`dependency volumes not cleaned up: ${e.message}`),
    )
  reapVolumes()
  // the networks of runs and installs whose time is over (those of a killed worker went above)
  const reapNetworks = () => void sandbox.reapNetworks?.().catch(() => 0)
  const daily = setInterval(() => {
    reapVolumes()
    reapNetworks()
  }, REAP_EVERY_MS)
  daily.unref()
  factory.start()
  return async () => {
    clearInterval(daily)
    factory.stop()
    const ended = await sandbox.killAll()
    if (ended) console.log(`stopped ${ended} running container(s)`)
    // each interrupted run writes down how it ended before the database closes
    await factory.idle()
    // last: the next worker may start only when this one has written everything down
    factory.releaseWorker()
  }
}

/** Two benchmarks of one dataset paired per task: all tasks, and without the underspecified ones. */

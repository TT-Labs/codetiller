import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import type { Config } from '../config/config.js'
import { UserError } from '../util/errors.js'
import { sha256 } from '../util/hash.js'
import type { GatewayUsage, RunGrant } from './gateway-types.js'
import { DEFAULT_IMAGE } from './image.js'
import type { LocalModels } from './local-models.js'
import { API_KEY, modelApi, modelRefusal } from './model-api.js'
import { closeOwnNetwork, openOwnNetwork } from './network.js'
import { PRICES, type Prices, priceFor } from './prices.js'
import {
  type Docker,
  type ServiceContainer,
  ServiceKeeper,
  serviceCode,
} from './service-container.js'

export type { GatewayUsage, RunGrant }

const exec = promisify(execFile)
/**
 * The most a `docker` call of the gateway may print: far above any admin reply (a run's report
 * is a few kilobytes, its reasons are capped at the gateway), and said here rather than left to
 * `execFile`'s default of 1 MB, past which the call fails and the run's count is lost.
 */
export const ADMIN_MAX_BUFFER = 16 * 1024 * 1024

/**
 * The gateway's count of a closed run, from its reply; undefined when the reply is not one (cut
 * off, not JSON, no spend in it): a count that cannot be read is no count.
 */
/** how long `close` waits before each further try to get a run's count from the gateway */
export const CLOSE_RETRY_MS = [250, 1000, 3000]

/**
 * Close a run at the gateway and return its count. A try that fails (the `docker exec` did, the
 * connection was reset, the reply did not read) is made again after each of `delays`: the
 * gateway keeps the report of a closed run for some minutes and gives the same one again. Only
 * when no try brings a count is there none.
 */
export async function closeRun(
  call: () => Promise<string>,
  delays: number[] = CLOSE_RETRY_MS,
): Promise<GatewayUsage | undefined> {
  for (let i = 0; ; i++) {
    const usage = await call().then(usageFrom, () => undefined)
    if (usage || i >= delays.length) return usage
    await new Promise((r) => setTimeout(r, delays[i]))
  }
}

/** set in the factory's environment, it reaches the gateway: the most a request body may be */
const MAX_BODY_ENV = 'TILLER_MAX_BODY_MB'

/**
 * The gateway's heap and its container's memory, in MB, for a largest request body of `body_mb`
 * (default 16, TILLER_MAX_BODY_MB): 8 MB of heap for each MB of body (the gateway does not start
 * with less: images/gateway/gateway-limits.ts, HEAP_PER_BODY_MB), and room beside the heap for the
 * bodies it holds outside it. A setting that does not read is the gateway's to refuse.
 */
export function gatewayMemory(body_mb = Number(process.env[MAX_BODY_ENV] ?? 16)) {
  const mb = body_mb >= 1 && body_mb <= 32 ? Math.ceil(body_mb) : 16
  return { heap_mb: 8 * mb, memory_mb: 48 * mb }
}

export function usageFrom(reply: string): GatewayUsage | undefined {
  try {
    const usage = JSON.parse(reply) as GatewayUsage | null
    const spent = usage?.spent_usd
    return usage && typeof spent === 'number' && Number.isFinite(spent) && spent >= 0
      ? usage
      : undefined
  } catch {
    return undefined
  }
}

/** How an agent container reaches the model: the network it joins and the env it gets. */
export interface Egress {
  /** docker network for the agent container */
  network: string
  /** model endpoint + a placeholder key: nothing in here is a credential */
  env: Record<string, string>
}

export interface OpenRun extends Egress {
  /** end the run at the gateway (its key stops working); undefined = the gateway lost track of it */
  close(): Promise<GatewayUsage | undefined>
}

/**
 * The trust boundary for model access. The agent never gets the API key and
 * has no route to the internet; it can reach one thing, a gateway that forwards model API calls
 * and adds the key itself. Every call belongs to a run the factory opened: the gateway holds the
 * run's models and budget and counts what it spends.
 */
export interface ModelGateway {
  /** start (or reuse) the gateway and open a run on it; what the agent container needs to use it */
  open(grant: RunGrant): Promise<OpenRun>
  stop(): Promise<void>
}

/**
 * The grant of a run of `config`: its model, its budget, for as long as it may take. A model
 * of `local` (tiller.yaml `factory.local_models.models`) needs no price: it costs nothing.
 * `cacheTtl: '1h'` asks the gateway for the hour-long prompt cache; a local run has no cache to
 * mark and does not ask, nor does a run on an OpenAI model.
 */
export function grantFor(
  label: string,
  config: Config,
  prices: Prices = PRICES,
  local?: LocalModels,
  cacheTtl?: '1h',
): RunGrant {
  const base = {
    label,
    budget_usd: config.limits.budget_usd,
    models: [config.model],
    ttl_s: config.limits.timeout_s + 600,
  }
  const refused = modelRefusal(config.model, config.harness, local)
  if (refused) throw new UserError(refused)
  const api = modelApi(config.model, local)
  if (api === 'local') return { ...base, prices: {}, local: true }
  const price = priceFor(config.model, prices)
  if (!price)
    throw new Error(
      `no price for model ${config.model}: the gateway cannot budget it (add it under \`prices\` in tiller.yaml, or under factory.local_models.models when a local model server runs it)`,
    )
  return {
    ...base,
    prices: { [config.model]: price },
    // OpenAI keeps its cache by itself: nothing to mark there
    ...(api === 'openai' ? { openai: true } : {}),
    ...(api === 'anthropic' && cacheTtl === '1h' ? { cache_ttl: cacheTtl } : {}),
  }
}

export interface DockerGatewayOptions {
  /**
   * the real Anthropic API key: goes to the gateway container only. Empty: this installation has
   * none, and runs on other models only
   */
  key: string
  /** the OpenAI API key, for runs on OpenAI models: to the gateway container only, as `key` */
  openaiKey?: string
  /** host path of `images/gateway/gateway.ts`; the modules beside it go with it */
  script: string
  /** any image with node; the gateway has no dependencies. Default: the sandbox image of this factory, which `tiller setup` put on the host */
  image?: string
  /**
   * the container's name, and its host name for the agents. Two installations on one docker host
   * need two: each replaces a container of its name that was made with another key or release
   */
  name?: string
  network?: string
  /** runs a docker command (tests); default: the `docker` CLI */
  docker?: Docker
  /**
   * tiller.yaml `factory.local_models.url`: an OpenAI-compatible server the gateway serves at
   * `/local/v1`, reached from the gateway's outward network (`host.docker.internal` is the
   * docker host); undefined = that route answers 503
   */
  localUpstream?: string
  /** waits between the tries of `close` (default CLOSE_RETRY_MS) */
  closeRetryMs?: number[]
  /**
   * the worker of one installation: the networks of its runs carry the name, so its next worker
   * removes what a killed one left (`reapOwnNetworks`)
   */
  owner?: string
  /**
   * `shared`: every agent joins the gateway's one network, as before each run had its own. Agents
   * can then reach each other's ports. For a host whose docker daemon has no address ranges for
   * a network per run (`TILLER_NETWORKS=shared`).
   */
  networks?: 'per-run' | 'shared'
  /** waits between the tries to remove a run's network (default NETWORK_RM_RETRY_MS) */
  networkRmRetryMs?: number[]
}

export interface ModelAccess {
  env: Record<string, string>
  /** undefined = docker's default bridge (open internet) */
  network?: string
  via: 'gateway' | 'direct'
  /** the container has no route to the internet: tools must not wait for one */
  offline: boolean
  /** call when the agent is done: ends the run at the gateway and returns its accounting */
  close(): Promise<GatewayUsage | undefined>
  /**
   * Through the gateway only: what the run is charged when the gateway's count of it is lost
   * (`close` returns nothing). Its budget, the most the gateway let it spend; 0 on a local model.
   */
  ceiling_usd?: number
}

/**
 * What an agent container gets to reach the model. With a gateway: no credential and no other
 * route. Without one (tests, or an explicit opt-out) the key itself on the default network.
 */
export async function modelAccess(
  credentials: Record<string, string>,
  gateway: ModelGateway | undefined,
  run: {
    label: string
    config: Config
    prices?: Prices
    localModels?: LocalModels
    /** tiller.yaml `factory.followup.cache_ttl: 1h`, for a task run only (RunGrant.cache_ttl) */
    cacheTtl?: '1h'
  },
): Promise<ModelAccess> {
  if (!gateway)
    return { env: credentials, via: 'direct', offline: false, close: async () => undefined }
  const grant = grantFor(run.label, run.config, run.prices, run.localModels, run.cacheTtl)
  const { network, env, close } = await gateway.open(grant)
  return {
    // which route the run's model is on, for an agent that speaks more than one API
    env: { ...env, [MODEL_API_ENV]: modelApi(run.config.model, run.localModels) },
    network,
    via: 'gateway',
    offline: true,
    close,
    ceiling_usd: grant.local ? 0 : grant.budget_usd,
  }
}

/** in a run's environment: the ModelApi of its model */
export const MODEL_API_ENV = 'TILLER_MODEL_API'

const PORT = 8080
/** what the agent gets instead of a key until a run is opened: the gateway serves nothing for it */
export const PLACEHOLDER_KEY = 'provided-by-the-gateway'

/** What an agent gets to find the gateway at `base`: an address and a placeholder, no credential. */
export const agentEnv = (base: string): Record<string, string> => ({
  ANTHROPIC_BASE_URL: base,
  ANTHROPIC_API_KEY: PLACEHOLDER_KEY,
  // telemetry, update checks and the like have nowhere to go: do not let them wait
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
})

/** where the gateway writes down what its runs spent and hold back, for itself after a restart */
const STATE_DIR = '/tmp/tiller-gateway'

/** the network agents are on; in Kubernetes the label a NetworkPolicy selects them by */
export const AGENTS_NETWORK = 'tiller-agents'

/**
 * A gateway somebody else runs (a Deployment and a Service in Kubernetes): the factory does not
 * start it and cannot enter its container, so it opens runs over the network with the secret
 * the two share. `agentUrl` is how agents reach it: by address, they have no DNS.
 */
export class ServiceGateway implements ModelGateway {
  constructor(
    private readonly opts: {
      /** how the factory reaches it, e.g. `http://tiller-gateway:8080` */
      url: string
      /** how agents reach it; resolved once per run when it is a function */
      agentUrl: string | (() => Promise<string>)
      adminToken: string
      network?: string
      fetcher?: typeof fetch
      /** waits between the tries of `close` (default CLOSE_RETRY_MS) */
      closeRetryMs?: number[]
    },
  ) {}

  private async admin(method: string, path: string, body?: unknown): Promise<string> {
    const res = await (this.opts.fetcher ?? fetch)(`${this.opts.url}${path}`, {
      method,
      headers: { 'x-tiller-admin': this.opts.adminToken },
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    if (!res.ok)
      throw new Error(`model gateway ${method} ${path}: ${res.status} ${text.slice(0, 200)}`)
    return text
  }

  async open(grant: RunGrant): Promise<OpenRun> {
    const { agentUrl } = this.opts
    const base = typeof agentUrl === 'function' ? await agentUrl() : agentUrl
    const token = `tiller-run-${randomBytes(24).toString('hex')}`
    await this.admin('POST', '/admin/runs', { token, ...grant })
    return {
      network: this.opts.network ?? AGENTS_NETWORK,
      env: { ...agentEnv(base), ANTHROPIC_API_KEY: token },
      close: () =>
        closeRun(() => this.admin('DELETE', `/admin/runs/${token}`), this.opts.closeRetryMs),
    }
  }

  async runs(): Promise<GatewayUsage[]> {
    return JSON.parse(await this.admin('GET', '/admin/runs')) as GatewayUsage[]
  }

  /** not the factory's to stop */
  async stop() {}
}

/**
 * Gateway as a docker container on the default bridge (to reach the model API) and on internal
 * networks without a route out. Every run gets such a network of its own, joined by the gateway
 * and by the run's agent container and removed when the run is closed: an agent reaches the
 * gateway and no other run's container. One gateway serves every process of an installation. It is
 * looked at whenever a run opens: one that was removed is made again, and one made with another
 * script or key is replaced by a process that starts with it (`ServiceKeeper`).
 */
export class DockerGateway implements ModelGateway {
  private readonly name: string
  private readonly network: string
  private readonly image: string
  private readonly docker: Docker
  private readonly keeper: ServiceKeeper

  constructor(private readonly opts: DockerGatewayOptions) {
    this.name = opts.name ?? 'tiller-gateway'
    this.network = opts.network ?? AGENTS_NETWORK
    this.image = opts.image ?? DEFAULT_IMAGE
    this.docker =
      opts.docker ??
      ((args, env) =>
        exec('docker', args, {
          env: { ...process.env, ...env },
          maxBuffer: ADMIN_MAX_BUFFER,
        }).then((r) => r.stdout.trim()))
    this.keeper = new ServiceKeeper(this.docker)
  }

  /**
   * The agent's "API key" is the name of its run: random, worth nothing outside the gateway, and
   * only as much as the run's budget inside it.
   */
  async open(grant: RunGrant): Promise<OpenRun> {
    // said here, before a container starts: the gateway's own refusal comes through `docker exec`
    const api = grant.openai ? 'openai' : 'anthropic'
    if (!grant.local && !(api === 'openai' ? this.opts.openaiKey : this.opts.key))
      throw new UserError(
        `${API_KEY[api]} is not set: ${grant.models.join(', ')} runs on the ${api === 'openai' ? 'OpenAI' : 'Anthropic'} API. Set the key, or run the task with an agent config of another model`,
      )
    const egress = await this.ensure()
    const token = `tiller-run-${randomBytes(24).toString('hex')}`
    const docker = (args: string[]) => this.docker(args)
    // the run's own network: no other run's container is on it
    const network =
      this.opts.networks === 'shared'
        ? undefined
        : await openOwnNetwork(
            docker,
            { kind: 'run', service: this.name, owner: this.opts.owner, ttl_s: grant.ttl_s },
            randomBytes(6).toString('hex'),
          )
    const leave = async () => {
      if (network) await closeOwnNetwork(docker, network, this.name, this.opts.networkRmRetryMs)
    }
    try {
      await this.admin('POST', '/admin/runs', { token, ...grant })
    } catch (e) {
      await leave()
      throw e
    }
    return {
      network: network ?? egress.network,
      env: { ...egress.env, ANTHROPIC_API_KEY: token },
      // the count first: the network goes whether or not it came
      close: () =>
        closeRun(
          () => this.admin('DELETE', `/admin/runs/${token}`),
          this.opts.closeRetryMs,
        ).finally(leave),
    }
  }

  /** Runs open on the gateway right now, with what each has spent. */
  async runs(): Promise<GatewayUsage[]> {
    await this.ensure()
    return JSON.parse(await this.admin('GET', '/admin/runs')) as GatewayUsage[]
  }

  /**
   * Run administration is served to the gateway's own loopback only, so it is called from inside
   * its container: nothing on the agents' network, and no port on the host, can open a run.
   */
  private admin(method: string, path: string, body?: unknown): Promise<string> {
    const call = `fetch('http://127.0.0.1:${PORT}'+process.env.TILLER_PATH,{method:process.env.TILLER_METHOD,body:process.env.TILLER_BODY||undefined}).then(async r=>{process.stdout.write(await r.text());process.exit(r.ok?0:1)},e=>{console.error(e.message);process.exit(1)})`
    return this.docker(
      // by name only: nothing of a run is in argv
      [
        'exec',
        '-e',
        'TILLER_PATH',
        '-e',
        'TILLER_METHOD',
        '-e',
        'TILLER_BODY',
        this.name,
        'node',
        '-e',
        call,
      ],
      { TILLER_PATH: path, TILLER_METHOD: method, TILLER_BODY: body ? JSON.stringify(body) : '' },
    )
  }

  async ensure(): Promise<Egress> {
    await this.keeper.ensure(() => this.container())
    return { network: this.network, env: agentEnv(`http://${this.name}:${PORT}`) }
  }

  private async container(): Promise<ServiceContainer> {
    const { key, openaiKey, script, localUpstream: local } = this.opts
    const maxBody = process.env[MAX_BODY_ENV]
    const { heap_mb, memory_mb } = gatewayMemory()
    const { code, run, text } = await serviceCode(script)
    return {
      what: 'model gateway',
      name: this.name,
      owner: this.opts.owner,
      network: this.network,
      clients: 'agents',
      label: 'tiller.gateway',
      // code, a key, local server or a limit changed → another container; a hash, never the key
      fingerprint: sha256(
        `${text}\n${key}${openaiKey ? `\nopenai ${openaiKey}` : ''}${local ? `\n${local}` : ''}${maxBody ? `\n${MAX_BODY_ENV}=${maxBody}` : ''}\n${heap_mb}/${memory_mb}`,
      ).slice(0, 16),
      create: [
        '--restart',
        'unless-stopped',
        '--user',
        '1000:1000',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--memory',
        `${memory_mb}m`,
        '--pids-limit',
        '128',
        // by name only: no key is in argv
        ...(key ? ['-e', 'ANTHROPIC_API_KEY'] : []),
        ...(openaiKey ? ['-e', 'OPENAI_API_KEY'] : []),
        // a local model server on the docker host is `host.docker.internal` on Linux too
        ...(local
          ? ['-e', 'TILLER_LOCAL_UPSTREAM', '--add-host', 'host.docker.internal:host-gateway']
          : []),
        ...(maxBody ? ['-e', MAX_BODY_ENV] : []),
        // in the container's own files: they are there after a restart, not in a new container
        '-e',
        `TILLER_STATE_DIR=${STATE_DIR}`,
        this.image,
        'node',
        // out of heap it refuses nothing, it dies: the heap is held below the container's memory
        `--max-old-space-size=${heap_mb}`,
        run,
      ],
      env: {
        ...(key ? { ANTHROPIC_API_KEY: key } : {}),
        ...(openaiKey ? { OPENAI_API_KEY: openaiKey } : {}),
        ...(local ? { TILLER_LOCAL_UPSTREAM: local } : {}),
      },
      code,
      port: PORT,
    }
  }

  stop() {
    return this.keeper.stop(this.name)
  }
}

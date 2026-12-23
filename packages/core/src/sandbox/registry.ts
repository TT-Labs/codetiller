import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { sha256 } from '../util/hash.js'
import { DEFAULT_IMAGE } from './image.js'
import { closeOwnNetwork, createInternalNetwork, openOwnNetwork } from './network.js'

const exec = promisify(execFile)
const PORT = 8081

/** How a dependency-install container reaches the package registries: its network and its env. */
export interface InstallAccess {
  /** docker network without a route out: the registry proxy is the only thing on it */
  network: string
  /** registry settings of the package managers, pointing at the proxy; no credential */
  env: Record<string, string>
  /**
   * proxied URL prefix → the upstream prefix it stands for. A lockfile written through the proxy
   * names files by the proxy's address; this turns them back into the registries' own.
   */
  upstreams?: Record<string, string>
  /**
   * The install is over: what it was given ends with it (its Go modules, on a docker host its
   * network). There when something was given; called by whoever ran the install, whether it
   * worked or not.
   */
  close?(): Promise<void>
}

/**
 * What one install may read beyond the registries that serve everything by name. `go`: the
 * module paths the Go module proxy is asked for (it fetches an unknown module from the module's
 * own host, so a free module path is a message to any host). Absent = nothing of Go.
 */
export interface InstallGrant {
  go?: string[]
}

/** What the proxy serves by default, by name: `images/gateway/registry.mjs` has the same list. */
export const DEFAULT_REGISTRIES: Record<string, string> = {
  npm: 'https://registry.npmjs.org',
  go: 'https://proxy.golang.org',
  pypi: 'https://pypi.org',
  pythonhosted: 'https://files.pythonhosted.org',
}

/**
 * Installs run code the agent chose and need the registry. They get no route
 * to the internet, only this proxy, which reads from the configured registries and nothing else.
 */
export interface RegistryProxy {
  ensure(grant?: InstallGrant): Promise<InstallAccess>
  stop(): Promise<void>
}

export interface DockerRegistryProxyOptions {
  /** host path of `images/gateway/registry.mjs` */
  script: string
  /** name → upstream URL, served at `/<name>/`; default: npm, the Go module proxy and PyPI */
  registries?: Record<string, string>
  /** any image with node; the proxy has no dependencies. Default: the sandbox image of this factory, which `tiller setup` put on the host */
  image?: string
  name?: string
  network?: string
  /** the worker of one installation: its installs' networks carry the name (`reapOwnNetworks`) */
  owner?: string
  /** `shared`: every install joins the proxy's one network (see DockerGatewayOptions.networks) */
  networks?: 'per-run' | 'shared'
  /** waits between the tries to remove an install's network (default NETWORK_RM_RETRY_MS) */
  networkRmRetryMs?: number[]
}

/** how long an install's network is needed at most: a grant of Go modules ends by itself as soon */
const INSTALL_NETWORK_TTL_S = 2 * 60 * 60

/** the network installs are on; in Kubernetes the label a NetworkPolicy selects them by */
export const INSTALL_NETWORK = 'tiller-install'

/** What an install gets to find the proxy at `host`: registry settings, no credential. */
export function installAccess(
  host: string,
  network = INSTALL_NETWORK,
  port = PORT,
  registries: Record<string, string> = DEFAULT_REGISTRIES,
): InstallAccess {
  const base = `http://${host}:${port}`
  return {
    network,
    upstreams: Object.fromEntries(
      Object.entries(registries).map(([name, url]) => [
        `${base}/${name}/`,
        `${url.replace(/\/$/, '')}/`,
      ]),
    ),
    env: {
      // npm, pnpm (which reads its own prefix, not npm's), bun, yarn (classic reads npm's
      // setting; berry has its own and must be told that plain http is meant) and corepack
      npm_config_registry: `${base}/npm/`,
      pnpm_config_registry: `${base}/npm/`,
      BUN_CONFIG_REGISTRY: `${base}/npm/`,
      YARN_NPM_REGISTRY_SERVER: `${base}/npm`,
      YARN_UNSAFE_HTTP_WHITELIST: host,
      COREPACK_NPM_REGISTRY: `${base}/npm`,
      // Go modules and, through the proxy's /sumdb/, their checksums. Served by grant only
      // (`granted`): at this address every request is refused, with the reason.
      GOPROXY: `${base}/go/`,
      // Python: pip and uv; the index is plain http inside the closed network
      PIP_INDEX_URL: `${base}/pypi/simple/`,
      PIP_TRUSTED_HOST: host,
      UV_DEFAULT_INDEX: `${base}/pypi/simple/`,
      UV_INDEX_URL: `${base}/pypi/simple/`,
      UV_INSECURE_HOST: host,
      // nothing else answers: do not wait for update checks or telemetry
      npm_config_update_notifier: 'false',
      DO_NOT_TRACK: '1',
    },
  }
}

/** the key of the Secret `tiller-secrets` that holds the registry proxy's own admin secret */
export const REGISTRY_ADMIN_KEY = 'TILLER_REGISTRY_ADMIN_TOKEN'
/** adds that key to an installation that has none, and restarts the two that read it */
export const REGISTRY_ADMIN_FIX = `kubectl -n tiller patch secret tiller-secrets --type merge -p "{\\"stringData\\":{\\"${REGISTRY_ADMIN_KEY}\\":\\"$(openssl rand -hex 32)\\"}}" && kubectl -n tiller rollout restart deploy/tiller-registry deploy/tiller`

/**
 * The secret the factory proves itself to the registry proxy with (Kubernetes), as the factory
 * found it in its environment: `token` when it can be used, `problem` when something is wrong
 * with it. It is the proxy's own, not the model gateway's: the proxy reads what the public
 * registries answer and is reachable by install code, and whoever took it over would, with the
 * gateway's secret, open runs on the gateway.
 */
export function registryAdminSecret(
  own: string | undefined,
  gateway: string | undefined,
): { token?: string; problem?: string } {
  if (!own || own.length < 32)
    return {
      problem: `${REGISTRY_ADMIN_KEY} is ${own ? 'shorter than 32 characters' : 'not set'}: the registry proxy takes no grant from the factory, so installs of repositories with Go modules fail`,
    }
  if (own === gateway)
    return {
      token: own,
      problem: `${REGISTRY_ADMIN_KEY} is the model gateway's secret (TILLER_GATEWAY_ADMIN_TOKEN): whoever takes the registry proxy over can open runs on the gateway`,
    }
  return { token: own }
}

/** A grant as the proxy takes it, under a name of its own: random, one per install. */
function newGrant(go: string[]) {
  const token = `tiller-install-${randomBytes(24).toString('hex')}`
  return { token, body: JSON.stringify({ token, go }) }
}

/** `access` for the install the proxy knows as `token`: its Go requests carry the grant's name. */
const granted = (
  access: InstallAccess,
  token: string,
  revoke: () => Promise<unknown>,
): InstallAccess => ({
  ...access,
  env: { ...access.env, GOPROXY: `${access.env.GOPROXY}${token}/` },
  // a grant that could not be revoked ends by itself (two hours): not the install's failure
  close: () =>
    revoke().then(
      () => {},
      () => {},
    ),
})

/**
 * A proxy somebody else runs (a Deployment and a Service in Kubernetes). Installs reach it by
 * address: they have no DNS. The factory cannot enter its container, so it makes grants over the
 * network with the secret the two share (`admin`: the proxy's own, not the one the model gateway
 * takes); without one, no install is granted Go.
 */
export class ServiceRegistryProxy implements RegistryProxy {
  constructor(
    private readonly host: () => Promise<string>,
    private readonly admin?: {
      /** how the factory reaches it, e.g. `http://tiller-registry:8081` */
      url: string
      token: string
      fetcher?: typeof fetch
    },
  ) {}

  async ensure(grant?: InstallGrant): Promise<InstallAccess> {
    const access = installAccess(await this.host())
    if (!grant?.go) return access
    if (!this.admin)
      throw new Error(
        `registry proxy: no admin secret (${REGISTRY_ADMIN_KEY} of the Secret tiller-secrets), so no install can be granted Go modules. Add it: ${REGISTRY_ADMIN_FIX}`,
      )
    const { url, token: secret, fetcher = fetch } = this.admin
    const headers = { 'x-tiller-admin': secret }
    const { token, body } = newGrant(grant.go)
    const res = await fetcher(`${url}/admin/installs`, { method: 'POST', headers, body })
    if (!res.ok)
      throw new Error(
        `registry proxy did not take the grant of Go modules: ${res.status} ${(await res.text()).slice(0, 200)} (the proxy does not have the factory's secret, the key ${REGISTRY_ADMIN_KEY} of the Secret tiller-secrets: a proxy of an older release, one started before the key was added, or no such key. Apply deploy/kubernetes of this release, add the key if it is missing, and restart both: ${REGISTRY_ADMIN_FIX})`,
      )
    return granted(access, token, () =>
      fetcher(`${url}/admin/installs/${token}`, { method: 'DELETE', headers }),
    )
  }

  /** not the factory's to stop */
  async stop() {}
}

/**
 * The proxy as a docker container on the default bridge (to reach the registries) and on internal
 * networks of its own. Every install gets one for itself, joined by the proxy and removed when
 * the install is over: two installs at once do not reach each other. Installs are not on the
 * agents' networks: an agent has no use for a registry, and an install none for the model gateway.
 */
export class DockerRegistryProxy implements RegistryProxy {
  private readonly name: string
  private readonly network: string
  private readonly image: string
  private ready: Promise<InstallAccess> | undefined

  constructor(private readonly opts: DockerRegistryProxyOptions) {
    this.name = opts.name ?? 'tiller-registry'
    this.network = opts.network ?? INSTALL_NETWORK
    this.image = opts.image ?? DEFAULT_IMAGE
  }

  private docker(args: string[], env?: Record<string, string>) {
    return exec('docker', args, { env: { ...process.env, ...env } }).then((r) => r.stdout.trim())
  }

  async ensure(grant?: InstallGrant): Promise<InstallAccess> {
    this.ready ??= this.start().catch((e) => {
      this.ready = undefined
      throw e
    })
    const shared = await this.ready
    const docker = (args: string[]) => this.docker(args)
    // the install's own network: no other install's container is on it
    const network =
      this.opts.networks === 'shared'
        ? undefined
        : await openOwnNetwork(
            docker,
            {
              kind: 'install',
              service: this.name,
              owner: this.opts.owner,
              ttl_s: INSTALL_NETWORK_TTL_S,
            },
            randomBytes(6).toString('hex'),
          )
    const leave = async () => {
      if (network) await closeOwnNetwork(docker, network, this.name, this.opts.networkRmRetryMs)
    }
    const access: InstallAccess = network ? { ...shared, network, close: leave } : shared
    if (!grant?.go) return access
    const { token, body } = newGrant(grant.go)
    try {
      await this.admin('POST', '/admin/installs', body)
    } catch (e) {
      await leave()
      throw e
    }
    const withGo = granted(access, token, () => this.admin('DELETE', `/admin/installs/${token}`))
    return { ...withGo, close: () => (withGo.close?.() ?? Promise.resolve()).finally(leave) }
  }

  /**
   * Grants are taken from the proxy's own loopback only, so they are made from inside its
   * container: nothing on the installs' network, and no port on the host, can make one. The list
   * goes in on stdin: it can be longer than an argument or a variable may be.
   */
  private async admin(method: string, path: string, body = '') {
    const call = `let b='';process.stdin.on('data',c=>{b+=c}).on('end',()=>fetch('http://127.0.0.1:${PORT}'+process.env.TILLER_PATH,{method:process.env.TILLER_METHOD,body:b||undefined}).then(async r=>{process.stdout.write(await r.text());process.exit(r.ok?0:1)},e=>{console.error(e.message);process.exit(1)}))`
    const run = exec(
      'docker',
      ['exec', '-i', '-e', 'TILLER_PATH', '-e', 'TILLER_METHOD', this.name, 'node', '-e', call],
      { env: { ...process.env, TILLER_PATH: path, TILLER_METHOD: method } },
    )
    // a container that is gone closes the pipe before the list is written: that is this call's
    // failure, not an error nobody listens to (which would end the factory)
    let unwritten: Error | undefined
    run.child.stdin?.on('error', (e) => {
      unwritten = e
    })
    run.child.stdin?.end(body)
    const failed = (why: string) =>
      new Error(
        `registry proxy did not take the ${method === 'POST' ? 'grant of Go modules' : 'end of a grant'}: ${why.trim().slice(0, 200)}`,
      )
    await run.catch((e: { stdout?: string; stderr?: string; message: string }) => {
      throw failed(e.stdout || e.stderr || e.message)
    })
    if (unwritten) throw failed(`the list did not reach it (${unwritten.message})`)
  }

  private async start(): Promise<InstallAccess> {
    const access = installAccess(
      this.name,
      this.network,
      undefined,
      this.opts.registries ?? DEFAULT_REGISTRIES,
    )
    const internal = await this.docker([
      'network',
      'inspect',
      '-f',
      '{{.Internal}}',
      this.network,
    ]).catch(() => null)
    // isolated where the daemon can: no address of the docker host on this bridge (docs: trust-boundary.md)
    if (internal === null) await createInternalNetwork((args) => this.docker(args), this.network)
    else if (internal !== 'true')
      throw new Error(
        `docker network ${this.network} exists but is not internal: installs on it could reach the internet`,
      )
    const registries = JSON.stringify(this.opts.registries ?? {})
    // script or registry list changed → replace
    const want = sha256(`${await readFile(this.opts.script, 'utf8')}\n${registries}`).slice(0, 16)
    const label = '{{index .Config.Labels "tiller.registry"}}'
    const state = await this.docker([
      'inspect',
      '-f',
      `{{.State.Running}} ${label}`,
      this.name,
    ]).catch(() => '')
    if (state !== `true ${want}`) {
      await this.docker(['rm', '-f', this.name]).catch(() => {})
      await this.run(want, registries).catch(async (e) => {
        // another factory process may have started the same proxy in between
        const now = await this.docker(['inspect', '-f', label, this.name]).catch(() => '')
        if (now !== want) throw e
      })
    }
    await this.healthy()
    return access
  }

  private async run(fingerprint: string, registries: string) {
    await this.docker(
      [
        'create',
        '--name',
        this.name,
        '--label',
        `tiller.registry=${fingerprint}`,
        '--restart',
        'unless-stopped',
        '--user',
        '1000:1000',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--memory',
        '256m',
        '--pids-limit',
        '128',
        ...(this.opts.registries ? ['-e', 'TILLER_REGISTRIES'] : []),
        this.image,
        'node',
        '/registry.mjs',
      ],
      { TILLER_REGISTRIES: registries },
    )
    // The script is copied in, not mounted: a mount names a path of the docker host, and the
    // factory may itself run in a container whose files the host does not have.
    await this.docker(['cp', this.opts.script, `${this.name}:/registry.mjs`])
    await this.docker(['network', 'connect', this.network, this.name])
    await this.docker(['start', this.name])
  }

  private async healthy() {
    const check = `fetch('http://127.0.0.1:${PORT}/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`
    for (let i = 0; i < 40; i++) {
      const ok = await this.docker(['exec', this.name, 'node', '-e', check]).then(
        () => true,
        () => false,
      )
      if (ok) return
      await new Promise((r) => setTimeout(r, 250))
    }
    const logs = await this.docker(['logs', '--tail', '20', this.name]).catch(() => '')
    throw new Error(`registry proxy did not come up: ${logs.slice(-500)}`)
  }

  async stop() {
    this.ready = undefined
    await this.docker(['rm', '-f', this.name]).catch(() => {})
  }
}

/**
 * The docker bridge option that gives an internal network no address on the docker host
 * (docker 28.0 and later). Without it the host has an address on that bridge (`.1`), and on Linux
 * a host service listening on 0.0.0.0, or on that address, answers containers that connect to it:
 * a local model server's own API, with no run token in the way.
 */
export const ISOLATED_GATEWAY = 'com.docker.network.bridge.gateway_mode_ipv4=isolated'

/** Does a docker daemon of this version (`docker version -f {{.Server.Version}}`) know `isolated`? */
export function supportsIsolatedGateway(serverVersion: string): boolean {
  const major = /^v?(\d+)\./.exec(serverVersion.trim())?.[1]
  return major !== undefined && Number(major) >= 28
}

/**
 * Create an internal network (no route out), with the docker host out of its reach where the
 * daemon supports that; returns whether it does. A daemon that refuses the option gets the
 * network without it, and since that network stays, a daemon of 28 or later that refuses is
 * logged: one line, with docker's reason.
 */
export async function createInternalNetwork(
  docker: (args: string[]) => Promise<string>,
  name: string,
  log: (message: string) => void = (m) => console.warn(m),
  labels: Record<string, string> = {},
): Promise<boolean> {
  const labelled = Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`])
  const version = await docker(['version', '-f', '{{.Server.Version}}']).catch(() => '')
  // docker's reason when a daemon that knows the option refused it
  let refused: string | undefined
  if (supportsIsolatedGateway(version)) {
    const made = await docker([
      'network',
      'create',
      '--internal',
      '-o',
      ISOLATED_GATEWAY,
      ...labelled,
      name,
    ]).then(
      () => true,
      (e: unknown) => {
        refused = (e instanceof Error ? e.message : String(e)).trim().split('\n')[0]
        return false
      },
    )
    if (made) return true
  }
  await docker(['network', 'create', '--internal', ...labelled, name])
  // said once the network without the option exists: it stays until removed
  if (refused !== undefined)
    log(
      `docker ${version.trim()} refused an isolated network ${name} (${refused}): created it without ${ISOLATED_GATEWAY}, the docker host has an address on it; it stays until removed (docs: configuration.md)`,
    )
  return false
}

type Docker = (args: string[]) => Promise<string>

/**
 * Labels of a network made for one container: what it is for (`run`: an agent and the model
 * gateway; `install`: a dependency install and the registry proxy), the container that serves it,
 * the worker that made it, and when whoever finds it may remove it (seconds since 1970).
 */
const KIND = 'tiller.network'
const SERVICE = 'tiller.service'
const OWNER = 'tiller.owner'
const EXPIRES = 'tiller.expires'
/** the only names that are ever removed: `tiller-run-…`, `tiller-install-…`, made here */
const OWN_NAME = /^tiller-(run|install)-[0-9a-f]{12}$/
const SERVICE_NAME = /^[\w][\w.-]*$/

export interface OwnNetwork {
  kind: 'run' | 'install'
  /** the container every such network is joined by: the model gateway, the registry proxy */
  service: string
  /** the worker of one installation: the next worker of it removes what this one left */
  owner?: string
  /** how long the network is needed at most; after that any worker may remove it */
  ttl_s: number
}

/** a daemon that refuses the isolated option refuses it for every run: said for the first only */
let refusalSaid = false
const sayOnce = (message: string) => {
  if (refusalSaid) return
  refusalSaid = true
  console.warn(message)
}

/** docker's words for "no address range left for another network" */
const NO_ADDRESSES = /address pools? have been fully subnetted|non-overlapping IPv4 address pool/i

/**
 * A network of its own for one container, with the service it may reach. Agents (and installs) are
 * each on one: a container that listens (a dev server an agent starts) is then out of reach of
 * every other run, which a network shared by all agents does not give. Internal, and without the
 * docker host where the daemon can (`createInternalNetwork`).
 *
 * Each docker network takes an address range of the daemon: with docker's default pools there
 * are about 30 on one host, for everything on it. Beyond that the daemon refuses, and this
 * throws with what to do (docs: install-docker.md).
 */
export async function openOwnNetwork(
  docker: Docker,
  net: OwnNetwork,
  id: string,
  now = Date.now(),
  log: (message: string) => void = sayOnce,
): Promise<string> {
  const name = `tiller-${net.kind}-${id}`
  if (!OWN_NAME.test(name)) throw new Error(`bad network name ${name}`)
  try {
    await createInternalNetwork(docker, name, log, {
      [KIND]: net.kind,
      [SERVICE]: net.service,
      ...(net.owner ? { [OWNER]: net.owner } : {}),
      [EXPIRES]: String(Math.ceil(now / 1000 + net.ttl_s)),
    })
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).trim()
    if (NO_ADDRESSES.test(why))
      throw new Error(
        `docker has no address range left for another network (each ${net.kind} gets its own; the default pools hold about 30 networks on a host): run fewer at once (factory.max_concurrent), remove unused networks (docker network prune), or give the daemon more ranges (default-address-pools; docs: install-docker.md#networks)`,
      )
    throw e
  }
  try {
    await docker(['network', 'connect', name, net.service])
  } catch (e) {
    await docker(['network', 'rm', name]).catch(() => {})
    throw e
  }
  return name
}

/** waits before each try to remove a network: its container may still be on its way out */
export const NETWORK_RM_RETRY_MS = [0, 500, 2000]

/**
 * Remove a network made by `openOwnNetwork`: its service leaves it, then it goes. A network that
 * still has another container on it (one that has not ended yet) is not removed, and nothing is
 * thrown: the next worker's `reapOwnNetworks` takes it. Returns whether it is gone.
 */
export async function closeOwnNetwork(
  docker: Docker,
  name: string,
  service: string,
  delays: number[] = NETWORK_RM_RETRY_MS,
): Promise<boolean> {
  if (!OWN_NAME.test(name) || !SERVICE_NAME.test(service)) return false
  await docker(['network', 'disconnect', '-f', name, service]).catch(() => {})
  for (const ms of delays) {
    if (ms) await new Promise((r) => setTimeout(r, ms))
    const gone = await docker(['network', 'rm', name]).then(
      () => true,
      () => false,
    )
    if (gone) return true
  }
  return false
}

/**
 * Remove the networks a worker that was killed left behind: those of `owner` (its containers are
 * removed before this is called), and those of anyone whose time is over. Only networks that carry
 * the labels of `openOwnNetwork` and a name it gives. Returns how many are gone.
 */
export async function reapOwnNetworks(
  docker: Docker,
  owner: string | undefined,
  now = Date.now(),
  delays: number[] = NETWORK_RM_RETRY_MS,
): Promise<number> {
  const listed = await docker([
    'network',
    'ls',
    '--filter',
    `label=${KIND}`,
    '--format',
    `{{.Name}}\t{{.Label "${SERVICE}"}}\t{{.Label "${OWNER}"}}\t{{.Label "${EXPIRES}"}}`,
  ]).catch(() => '')
  let gone = 0
  for (const line of listed.split('\n')) {
    const [name = '', service = '', of = '', expires = ''] = line.trim().split('\t')
    if (!OWN_NAME.test(name)) continue
    const over = /^\d+$/.test(expires) && Number(expires) * 1000 < now
    if (!(over || (owner !== undefined && of === owner))) continue
    if (await closeOwnNetwork(docker, name, service, delays)) gone++
  }
  return gone
}

import { spawnSync } from 'node:child_process'
import { hostname } from 'node:os'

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
      `docker ${version.trim()} refused an isolated network ${name} (${refused}): created it without ${ISOLATED_GATEWAY}, the docker host has an address on it; it stays until removed (docs: configuration-models.md)`,
    )
  return false
}

type Docker = (args: string[]) => Promise<string>

/**
 * Labels of a network made for one container: what it is for (`run`: an agent and the model
 * gateway; `install`: a dependency install and the registry proxy), the container that serves it,
 * the worker that made it, the process that made it (`host:pid`), and when whoever finds it may
 * remove it (seconds since 1970).
 */
const KIND = 'tiller.network'
const SERVICE = 'tiller.service'
const OWNER = 'tiller.owner'
const PROC = 'tiller.proc'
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
  /** how long the network is needed at most; after that any process may remove it */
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
 * What this process knows of its networks. `open`: those it made and has not removed (name →
 * service), for the clean-up when it ends. `pending`: those it could not remove when their run
 * closed (a container was still on its way out); tried again at the next open or close.
 * `reaped`: it has looked for left-overs of others once.
 */
const mine = {
  open: new Map<string, string>(),
  pending: new Map<string, { docker: Docker; service: string }>(),
  reaped: false,
}
/** for tests: this process knows of no network */
export function forgetOwnNetworks() {
  mine.open.clear()
  mine.pending.clear()
  mine.reaped = false
}
/** networks of this process that are still to be removed (tests, `tiller doctor`) */
export const pendingOwnNetworks = () => [...mine.pending.keys()]

const self = () => `${hostname()}:${process.pid}`
/** made by a process of this host that is no more (not: of another host, or one that lives) */
function makerGone(proc: string): boolean {
  const m = /^(.+):(\d+)$/.exec(proc)
  if (!m || m[1] !== hostname() || Number(m[2]) === process.pid) return false
  try {
    process.kill(Number(m[2]), 0)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/**
 * Is a network of a run (an install) one that a process still running on this host has open? Of a
 * process of another host (a factory container since replaced) it cannot be told: false.
 */
export async function openInLiveProcess(docker: Docker, name: string, now = Date.now()) {
  const [proc = '', expires = ''] = (
    await docker([
      'network',
      'inspect',
      '-f',
      `{{index .Labels "${PROC}"}} {{index .Labels "${EXPIRES}"}}`,
      name,
    ]).catch(() => '')
  ).split(' ')
  return proc.startsWith(`${hostname()}:`) && Number(expires) * 1000 > now && !makerGone(proc)
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).trim()

/**
 * Try once to remove a network. `gone`: it is (or was already). `busy`: a container other than
 * its service is still on it, and nothing was touched: the service stays connected, so a
 * container that still runs there keeps its one way out. `kept`: docker did not say or refused.
 */
async function removeOnce(
  docker: Docker,
  name: string,
  service: string,
): Promise<'gone' | 'busy' | 'kept'> {
  let on: string[]
  try {
    on = (
      await docker(['network', 'inspect', '-f', '{{range .Containers}}{{.Name}} {{end}}', name])
    )
      .split(/\s+/)
      .filter(Boolean)
  } catch (e) {
    return /no such network|not found/i.test(message(e)) ? 'gone' : 'kept'
  }
  if (on.some((c) => c !== service)) return 'busy'
  if (on.length) await docker(['network', 'disconnect', '-f', name, service]).catch(() => {})
  return docker(['network', 'rm', name]).then(
    () => 'gone' as const,
    () => 'kept' as const,
  )
}

/** One more try for each network this process could not remove before. */
async function drainPending(except?: string) {
  for (const [name, { docker, service }] of [...mine.pending]) {
    if (name === except) continue
    if ((await removeOnce(docker, name, service).catch(() => 'kept')) !== 'gone') continue
    mine.pending.delete(name)
    mine.open.delete(name)
  }
}

/**
 * A network of its own for one container, with the service it may reach. Agents (and installs) are
 * each on one: a container that listens (a dev server an agent starts) is then out of reach of
 * every other run, which a network shared by all agents does not give. Internal, and without the
 * docker host where the daemon can (`createInternalNetwork`).
 *
 * Each docker network takes an address range of the daemon: with docker's default pools there
 * are about 30 on one host, for everything on it. So left-overs are looked for here, by every
 * process that opens one: once when it opens its first (`reapOwnNetworks`), its own failed
 * removals before each, and once more when the daemon has no range left, before that is an error
 * (docs: install-docker.md).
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
  if (!mine.reaped) {
    mine.reaped = true
    await reapOwnNetworks(docker, undefined, now, [0]).catch(() => 0)
  }
  await drainPending()
  const create = () =>
    createInternalNetwork(docker, name, log, {
      [KIND]: net.kind,
      [SERVICE]: net.service,
      ...(net.owner ? { [OWNER]: net.owner } : {}),
      [PROC]: self(),
      [EXPIRES]: String(Math.ceil(now / 1000 + net.ttl_s)),
    })
  try {
    await create().catch(async (e) => {
      if (!NO_ADDRESSES.test(message(e))) throw e
      // what nothing uses any more may be all that is in the way: removed, then once more
      await reapOwnNetworks(docker, undefined, now, [0]).catch(() => 0)
      await create()
    })
  } catch (e) {
    if (NO_ADDRESSES.test(message(e)))
      throw new Error(
        `docker has no address range left for another network (each ${net.kind} gets its own; the default pools hold about 30 networks on a host, for everything on it). The factory's own left-overs were removed first. Run fewer at once (factory.max_concurrent), give the daemon more ranges (default-address-pools), or remove networks by hand: \`docker network ls\` lists them; one of the factory's (tiller-run-…, tiller-install-…) goes with \`docker network disconnect -f <network> ${net.service}; docker network rm <network>\` (\`docker network prune\` leaves it: ${net.service} is on it). docs: install-docker.md#networks`,
      )
    throw e
  }
  try {
    await docker(['network', 'connect', name, net.service])
  } catch (e) {
    await docker(['network', 'rm', name]).catch(() => {})
    throw e
  }
  mine.open.set(name, net.service)
  return name
}

/** waits before each try to remove a network: its container may still be on its way out */
export const NETWORK_RM_RETRY_MS = [0, 500, 2000]

/**
 * Remove a network made by `openOwnNetwork`: once no container but its service is on it, the
 * service leaves it and it goes. While another container is still there (one that has not ended
 * yet) nothing is touched. A network that does not go within `delays` is kept in mind and tried
 * again at this process's next open or close; nothing is thrown. Returns whether it is gone.
 */
export async function closeOwnNetwork(
  docker: Docker,
  name: string,
  service: string,
  delays: number[] = NETWORK_RM_RETRY_MS,
): Promise<boolean> {
  if (!OWN_NAME.test(name) || !SERVICE_NAME.test(service)) return false
  let gone = false
  for (const ms of delays) {
    if (ms) await new Promise((r) => setTimeout(r, ms))
    gone = (await removeOnce(docker, name, service).catch(() => 'kept')) === 'gone'
    if (gone) break
  }
  if (gone) {
    mine.open.delete(name)
    mine.pending.delete(name)
  } else mine.pending.set(name, { docker, service })
  // the ones before it: their containers have had more time to go
  await drainPending(name)
  return gone
}

/**
 * Remove networks nobody needs any more: those of `owner` (a worker's start: its containers are
 * removed before this is called), those whose time is over, and those made by a process of this
 * host that no longer lives (a command ended with ctrl-c). Only networks that carry the labels of
 * `openOwnNetwork` and a name it gives, and never one a container other than its service is
 * still on. Returns how many are gone.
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
    `{{.Name}}\t{{.Label "${SERVICE}"}}\t{{.Label "${OWNER}"}}\t{{.Label "${EXPIRES}"}}\t{{.Label "${PROC}"}}`,
  ]).catch(() => '')
  let gone = 0
  for (const line of listed.split('\n')) {
    const [name = '', service = '', of = '', expires = '', proc = ''] = line.trim().split('\t')
    if (!OWN_NAME.test(name) || !SERVICE_NAME.test(service)) continue
    const over = /^\d+$/.test(expires) && Number(expires) * 1000 < now
    if (!(over || (owner !== undefined && of === owner) || makerGone(proc))) continue
    for (const ms of delays) {
      if (ms) await new Promise((r) => setTimeout(r, ms))
      const did = await removeOnce(docker, name, service).catch(() => 'kept')
      if (did === 'gone') gone++
      if (did !== 'kept') break
    }
  }
  return gone
}

/** runs one docker command to its end, synchronously: its stdout, or null when it failed */
type DockerSync = (args: string[]) => string | null
const dockerSync: DockerSync = (args) => {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 5000 })
  return r.status === 0 ? r.stdout : null
}

/**
 * The last thing a process does with its networks: those it still has open go, unless a
 * container other than the service is on one (then the next process to open a network finds it:
 * its maker is gone). Synchronous: it runs when the process exits.
 */
export function removeOwnNetworksNow(docker: DockerSync = dockerSync): number {
  let gone = 0
  for (const [name, service] of [...mine.open]) {
    const on = docker(['network', 'inspect', '-f', '{{range .Containers}}{{.Name}} {{end}}', name])
    if (on === null || on.split(/\s+/).some((c) => c && c !== service)) continue
    docker(['network', 'disconnect', '-f', name, service])
    if (docker(['network', 'rm', name]) !== null) gone++
    mine.open.delete(name)
    mine.pending.delete(name)
  }
  return gone
}

let atExit = false
/**
 * From now on this process removes its networks when it ends, also on ctrl-c or a `kill`: a
 * command that is no worker (`tiller audit`, a benchmark) has nobody else to do it. A process
 * that handles those signals itself (the worker, which stops its runs first) is left to it, and
 * the clean-up runs when it exits.
 */
export function removeOwnNetworksAtExit() {
  if (atExit) return
  atExit = true
  process.on('exit', () => {
    removeOwnNetworksNow()
  })
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)
    process.on(signal, () => {
      // alone with the signal: it would have ended the process, so it still does
      if (process.listenerCount(signal) === 1) process.exit(code)
    })
}

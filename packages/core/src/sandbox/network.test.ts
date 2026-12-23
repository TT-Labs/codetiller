import { hostname } from 'node:os'
import { beforeEach, expect, it } from 'vitest'
import {
  closeOwnNetwork,
  createInternalNetwork,
  forgetOwnNetworks,
  ISOLATED_GATEWAY,
  openOwnNetwork,
  pendingOwnNetworks,
  reapOwnNetworks,
  removeOwnNetworksNow,
  supportsIsolatedGateway,
} from './network.js'

it('docker 28 and later can keep the host off an internal bridge', () => {
  expect(supportsIsolatedGateway('28.0.0')).toBe(true)
  expect(supportsIsolatedGateway('29.5.2\n')).toBe(true)
  expect(supportsIsolatedGateway('27.5.1')).toBe(false)
  expect(supportsIsolatedGateway('')).toBe(false)
})

it('creates an internal network isolated from the host where the daemon can, plain elsewhere', async () => {
  const fake = (version: string, refuse = false) => {
    const calls: string[][] = []
    const docker = async (args: string[]) => {
      calls.push(args)
      if (args[0] === 'version') return version
      if (refuse && args.includes(ISOLATED_GATEWAY)) throw new Error('invalid gateway mode')
      return 'id'
    }
    return { calls, docker }
  }
  const logged: string[] = []
  const log = (m: string) => logged.push(m)
  const new_ = fake('28.3.0')
  expect(await createInternalNetwork(new_.docker, 'tiller-agents', log)).toBe(true)
  expect(new_.calls.at(-1)).toEqual([
    'network',
    'create',
    '--internal',
    '-o',
    ISOLATED_GATEWAY,
    'tiller-agents',
  ])
  const old = fake('26.1.4')
  expect(await createInternalNetwork(old.docker, 'n', log)).toBe(false)
  // an old daemon is expected to lack the option: nothing to say
  expect(logged).toEqual([])
  expect(old.calls.slice(1)).toEqual([['network', 'create', '--internal', 'n']])
  // a daemon that says it is new enough and still refuses: the network without the option
  const refusing = fake('28.0.0', true)
  expect(await createInternalNetwork(refusing.docker, 'n', log)).toBe(false)
  expect(refusing.calls.at(-1)).toEqual(['network', 'create', '--internal', 'n'])
  // ...and that fallback, a network that stays, is said in one line with docker's reason
  expect(logged).toHaveLength(1)
  expect(logged[0]).toContain('docker 28.0.0 refused an isolated network n (invalid gateway mode)')
  expect(logged[0]).not.toContain('\n')
  // said only once the plain network exists, and not at all when that create fails too
  const order: string[] = []
  const plain = async (args: string[], fail = false) => {
    if (args[0] === 'version') return '28.1.0'
    order.push(args.includes(ISOLATED_GATEWAY) ? 'isolated' : 'plain')
    if (args.includes(ISOLATED_GATEWAY) || fail) throw new Error('no')
    return 'id'
  }
  expect(await createInternalNetwork(plain, 'n', () => order.push('log'))).toBe(false)
  expect(order).toEqual(['isolated', 'plain', 'log'])
  order.length = 0
  await expect(
    createInternalNetwork(
      (a) => plain(a, true),
      'n',
      () => order.push('log'),
    ),
  ).rejects.toThrow('no')
  expect(order).toEqual(['isolated', 'plain'])
})

beforeEach(forgetOwnNetworks)

/** a docker that keeps networks: which exist, with their labels and the containers on them */
function fakeDocker(version = '28.3.0') {
  const networks = new Map<string, { labels: Record<string, string>; on: Set<string> }>()
  const calls: string[][] = []
  /** `refuse`: `network create` fails with this; `room`: only while more networks than this exist */
  const state: { refuse?: string; room?: number } = {}
  const sync = (args: string[]): string => {
    calls.push(args)
    if (args[0] === 'version') return version
    const [, verb] = args
    const name = args.at(verb === 'connect' || verb === 'disconnect' ? -2 : -1) as string
    if (verb === 'create') {
      if (state.refuse && (state.room === undefined || networks.size >= state.room))
        throw new Error(`Command failed: docker network create\n${state.refuse}`)
      const labels: Record<string, string> = {}
      args.forEach((a, i) => {
        if (a !== '--label') return
        const [k, v] = (args[i + 1] as string).split('=') as [string, string]
        labels[k] = v
      })
      networks.set(name, { labels, on: new Set() })
      return name
    }
    if (verb === 'ls')
      return [...networks]
        .map(([n, { labels: l }]) =>
          [n, l['tiller.service'], l['tiller.owner'], l['tiller.expires'], l['tiller.proc']].join(
            '\t',
          ),
        )
        .join('\n')
    const network = networks.get(name)
    if (!network) throw new Error(`Error response from daemon: No such network: ${name}`)
    if (verb === 'inspect') return [...network.on].map((c) => `${c} `).join('')
    if (verb === 'connect') network.on.add(args.at(-1) as string)
    else if (verb === 'disconnect') network.on.delete(args.at(-1) as string)
    else if (verb === 'rm') {
      if (network.on.size) throw new Error(`network ${name} has active endpoints`)
      networks.delete(name)
    }
    return ''
  }
  const docker = async (args: string[]) => sync(args)
  /** as `spawnSync` gives it: null for a command that failed */
  const now = (args: string[]) => {
    try {
      return sync(args)
    } catch {
      return null
    }
  }
  return { docker, now, networks, calls, state }
}
const verbs = (calls: string[][], from = 0) => calls.slice(from).map((c) => c[1])
const RUN = { kind: 'run', service: 'tiller-gateway', owner: 'w1', ttl_s: 3600 } as const
const NOW = Date.parse('2026-12-01T00:00:00Z')
/** a pid no process has (above any pid_max), on this host: its maker is gone */
const DEAD = `${hostname()}:4194999`

it('gives one container a network of its own with its service, and takes it away again', async () => {
  const { docker, networks, calls } = fakeDocker()
  const name = await openOwnNetwork(docker, RUN, 'a1b2c3d4e5f6', NOW)
  expect(name).toBe('tiller-run-a1b2c3d4e5f6')
  // internal, without the docker host, and labelled so that it is found again
  expect(calls.find((c) => c[1] === 'create')).toEqual([
    'network',
    'create',
    '--internal',
    '-o',
    ISOLATED_GATEWAY,
    '--label',
    'tiller.network=run',
    '--label',
    'tiller.service=tiller-gateway',
    '--label',
    'tiller.owner=w1',
    '--label',
    `tiller.proc=${hostname()}:${process.pid}`,
    '--label',
    `tiller.expires=${NOW / 1000 + 3600}`,
    name,
  ])
  expect([...(networks.get(name)?.on ?? [])]).toEqual(['tiller-gateway'])
  // a second run: another network, not the first one's
  const other = await openOwnNetwork(docker, RUN, 'ffffffffffff', NOW)
  expect(other).not.toBe(name)
  expect(networks.size).toBe(2)
  expect(await closeOwnNetwork(docker, name, 'tiller-gateway', [0])).toBe(true)
  expect([...networks.keys()]).toEqual([other])
  // closed twice (a count asked for again): it is gone, which is what was asked
  expect(await closeOwnNetwork(docker, name, 'tiller-gateway', [0])).toBe(true)
  // never a network it did not name itself
  const n = calls.length
  expect(await closeOwnNetwork(docker, 'bridge', 'tiller-gateway', [0])).toBe(false)
  expect(await closeOwnNetwork(docker, 'tiller-agents', 'tiller-gateway', [0])).toBe(false)
  expect(calls.length).toBe(n)
  await expect(openOwnNetwork(docker, RUN, '../x', NOW)).rejects.toThrow('bad network name')
})

it('a network a container is still on keeps its service, and goes at the next open or close', async () => {
  const { docker, networks, calls } = fakeDocker()
  const first = await openOwnNetwork(docker, RUN, '000000000001', NOW)
  const second = await openOwnNetwork(docker, RUN, '000000000002', NOW)
  // the agent's container has not ended yet (it was killed a moment ago)
  networks.get(first)?.on.add('codetiller-agent')
  let from = calls.length
  expect(await closeOwnNetwork(docker, first, 'tiller-gateway', [0, 1, 1])).toBe(false)
  // looked at three times, and nothing done to it: the container that still runs there keeps
  // the gateway, its one way out
  expect(verbs(calls, from)).toEqual(['inspect', 'inspect', 'inspect'])
  expect([...(networks.get(first)?.on ?? [])].sort()).toEqual([
    'codetiller-agent',
    'tiller-gateway',
  ])
  expect(pendingOwnNetworks()).toEqual([first])
  // still there at the next close: tried again, once, and kept in mind
  from = calls.length
  expect(await closeOwnNetwork(docker, second, 'tiller-gateway', [0])).toBe(true)
  expect(
    calls
      .slice(from)
      .filter((c) => c.at(-1) === first)
      .map((c) => c[1]),
  ).toEqual(['inspect'])
  expect(pendingOwnNetworks()).toEqual([first])
  // the container is gone: the next open takes the network away before it makes another
  networks.get(first)?.on.delete('codetiller-agent')
  const third = await openOwnNetwork(docker, RUN, '000000000003', NOW)
  expect([...networks.keys()]).toEqual([third])
  expect(pendingOwnNetworks()).toEqual([])
  // or the next close does
  const fourth = await openOwnNetwork(docker, RUN, '000000000004', NOW)
  networks.get(fourth)?.on.add('codetiller-agent')
  expect(await closeOwnNetwork(docker, fourth, 'tiller-gateway', [0])).toBe(false)
  networks.get(fourth)?.on.delete('codetiller-agent')
  expect(await closeOwnNetwork(docker, third, 'tiller-gateway', [0])).toBe(true)
  expect(networks.size).toBe(0)
})

it('says what to do when docker has no address range left, after removing its own left-overs', async () => {
  for (const why of [
    'Error response from daemon: all predefined address pools have been fully subnetted',
    'Error response from daemon: could not find an available, non-overlapping IPv4 address pool among the defaults to assign to the network',
  ]) {
    forgetOwnNetworks()
    const { docker, networks, state, calls } = fakeDocker()
    state.refuse = why
    const failed = await openOwnNetwork(docker, RUN, 'a1b2c3d4e5f6', NOW).catch((e: Error) => e)
    expect((failed as Error).message).toMatch(/no address range left for another network/)
    // the advice works on a network the gateway is still on, which `prune` leaves
    expect((failed as Error).message).toContain(
      'docker network disconnect -f <network> tiller-gateway; docker network rm <network>',
    )
    expect((failed as Error).message).toContain('`docker network prune` leaves it')
    expect(networks.size).toBe(0)
    // looked for left-overs again before giving up, and tried once more
    expect(verbs(calls).filter((v) => v === 'ls')).toHaveLength(2)
    expect(verbs(calls).filter((v) => v === 'create').length).toBeGreaterThanOrEqual(2)
  }
  // left-overs were what filled the pools: they go, and the run gets its network
  forgetOwnNetworks()
  const full = fakeDocker()
  for (let i = 1; i <= 3; i++) {
    const left = await openOwnNetwork(full.docker, RUN, `00000000000${i}`, NOW)
    // of a command that ended with ctrl-c: nobody closed them, nothing but the gateway is on them
    ;(full.networks.get(left) as { labels: Record<string, string> }).labels['tiller.proc'] = DEAD
  }
  forgetOwnNetworks()
  // this process has looked for left-overs before (it is a worker that has run for a while)
  const mine = await openOwnNetwork(full.docker, { ...RUN, ttl_s: 60 }, '00000000000a', NOW - 1)
  expect(full.networks.size).toBe(1)
  for (let i = 4; i <= 6; i++) {
    const left = await openOwnNetwork(full.docker, RUN, `00000000000${i}`, NOW)
    ;(full.networks.get(left) as { labels: Record<string, string> }).labels['tiller.proc'] = DEAD
  }
  full.state.refuse = 'all predefined address pools have been fully subnetted'
  full.state.room = 4
  const got = await openOwnNetwork(full.docker, RUN, '00000000000b', NOW)
  expect([...full.networks.keys()].sort()).toEqual([mine, got].sort())
  // any other refusal is docker's own
  forgetOwnNetworks()
  const { docker, state } = fakeDocker()
  state.refuse = 'Error response from daemon: permission denied'
  await expect(
    openOwnNetwork(
      docker,
      { kind: 'install', service: 'tiller-registry', ttl_s: 60 },
      'a1b2c3d4e5f6',
    ),
  ).rejects.toThrow('permission denied')
  // a service that cannot join: the network does not stay
  const gone = fakeDocker()
  const failing = async (args: string[]) => {
    if (args[1] === 'connect') throw new Error('No such container: tiller-gateway')
    return gone.docker(args)
  }
  await expect(openOwnNetwork(failing, RUN, 'a1b2c3d4e5f6')).rejects.toThrow('No such container')
  expect(gone.networks.size).toBe(0)
})

it("removes a killed worker's networks, those whose time is over and those whose maker is gone; no others", async () => {
  const { docker, networks } = fakeDocker()
  const open = (id: string, owner: string | undefined, ttl_s: number, kind: 'run' | 'install') =>
    openOwnNetwork(
      docker,
      { kind, service: kind === 'run' ? 'tiller-gateway' : 'tiller-registry', owner, ttl_s },
      id,
      NOW,
    )
  const mine = await open('000000000001', 'w1', 3600, 'run')
  const mineInstall = await open('000000000002', 'w1', 3600, 'install')
  const theirs = await open('000000000003', 'w2', 3600, 'run')
  const theirsOver = await open('000000000004', 'w2', -10, 'run')
  const nobodys = await open('000000000005', undefined, 3600, 'run')
  const nobodysOver = await open('000000000006', undefined, -10, 'install')
  // of an audit that was ended with ctrl-c: no owner, not over, its process is no more
  const orphan = await open('000000000007', undefined, 3600, 'run')
  ;(networks.get(orphan) as { labels: Record<string, string> }).labels['tiller.proc'] = DEAD
  // the same pid on another host (the factory in another container) says nothing here
  const elsewhere = await open('000000000008', undefined, 3600, 'run')
  ;(networks.get(elsewhere) as { labels: Record<string, string> }).labels['tiller.proc'] =
    'another-host:4194999'
  // networks of the host that are not the factory's, whatever labels somebody gave them
  networks.set('tiller-agents', { labels: {}, on: new Set(['tiller-gateway']) })
  networks.set('compose_default', {
    labels: { 'tiller.network': 'run', 'tiller.owner': 'w1', 'tiller.expires': '1' },
    on: new Set(),
  })
  // without an owner (any process, its first network; a worker's daily round): over, or orphaned
  expect(await reapOwnNetworks(docker, undefined, NOW, [0])).toBe(3)
  expect([theirsOver, nobodysOver, orphan].some((n) => networks.has(n))).toBe(false)
  // a worker's start: its own as well
  expect(await reapOwnNetworks(docker, 'w1', NOW, [0])).toBe(2)
  expect([...networks.keys()].sort()).toEqual(
    ['compose_default', elsewhere, nobodys, theirs, 'tiller-agents'].sort(),
  )
  expect([mine, mineInstall].some((n) => networks.has(n))).toBe(false)
  const late = NOW + 2 * 3600 * 1000
  expect(await reapOwnNetworks(docker, undefined, late, [0])).toBe(3)
  expect([...networks.keys()].sort()).toEqual(['compose_default', 'tiller-agents'])
})

it('an expired network with a container still on it is left whole: its service stays connected', async () => {
  const { docker, networks, calls } = fakeDocker()
  // an install that takes longer than its network was given
  const net = { kind: 'install', service: 'tiller-registry', ttl_s: 60 } as const
  const name = await openOwnNetwork(docker, net, '000000000001', NOW)
  networks.get(name)?.on.add('codetiller-install')
  const from = calls.length
  expect(await reapOwnNetworks(docker, undefined, NOW + 3600_000, [0, 1])).toBe(0)
  // not disconnected first and found busy after: looked at, and left
  expect(verbs(calls, from)).toEqual(['ls', 'inspect'])
  expect([...(networks.get(name)?.on ?? [])].sort()).toEqual([
    'codetiller-install',
    'tiller-registry',
  ])
  // the install is over: now it goes
  networks.get(name)?.on.delete('codetiller-install')
  expect(await reapOwnNetworks(docker, undefined, NOW + 3600_000, [0])).toBe(1)
  expect(networks.size).toBe(0)
})

it('the first network a process opens removes the left-overs of others, once', async () => {
  const { docker, networks, calls } = fakeDocker()
  const left = await openOwnNetwork(docker, { ...RUN, owner: undefined }, '000000000001', NOW)
  ;(networks.get(left) as { labels: Record<string, string> }).labels['tiller.proc'] = DEAD
  // another process (`tiller audit`, no worker, no owner) starts
  forgetOwnNetworks()
  const from = calls.length
  const first = await openOwnNetwork(docker, { ...RUN, owner: undefined }, '000000000002', NOW)
  expect([...networks.keys()]).toEqual([first])
  await openOwnNetwork(docker, { ...RUN, owner: undefined }, '000000000003', NOW)
  expect(verbs(calls, from).filter((v) => v === 'ls')).toHaveLength(1)
})

it('a process that ends removes the networks it still has open, and no network a container is on', async () => {
  const { docker, now, networks } = fakeDocker()
  const idle = await openOwnNetwork(docker, RUN, '000000000001', NOW)
  const busy = await openOwnNetwork(docker, RUN, '000000000002', NOW)
  const closed = await openOwnNetwork(docker, RUN, '000000000003', NOW)
  await closeOwnNetwork(docker, closed, 'tiller-gateway', [0])
  networks.get(busy)?.on.add('codetiller-agent')
  // what ctrl-c in `tiller audit` leaves: synchronously, as the process exits
  expect(removeOwnNetworksNow(now)).toBe(1)
  expect(networks.has(idle)).toBe(false)
  // left whole for the next process, which finds its maker gone
  expect([...(networks.get(busy)?.on ?? [])].sort()).toEqual(['codetiller-agent', 'tiller-gateway'])
  // nothing is done twice
  expect(removeOwnNetworksNow(now)).toBe(0)
})

import { expect, it } from 'vitest'
import {
  closeOwnNetwork,
  createInternalNetwork,
  ISOLATED_GATEWAY,
  openOwnNetwork,
  reapOwnNetworks,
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

/** a docker that keeps networks: which exist, with their labels and the containers on them */
function fakeDocker(version = '28.3.0') {
  const networks = new Map<string, { labels: Record<string, string>; on: Set<string> }>()
  const calls: string[][] = []
  /** `network create` fails with this from now on */
  const state: { refuse?: string } = {}
  const docker = async (args: string[]) => {
    calls.push(args)
    if (args[0] === 'version') return version
    const [, verb] = args
    const name = args.at(verb === 'connect' || verb === 'disconnect' ? -2 : -1) as string
    if (verb === 'create') {
      if (state.refuse) throw new Error(`Command failed: docker network create\n${state.refuse}`)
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
          [n, l['tiller.service'], l['tiller.owner'], l['tiller.expires']].join('\t'),
        )
        .join('\n')
    const network = networks.get(name)
    if (!network) throw new Error(`network ${name} not found`)
    if (verb === 'connect') network.on.add(args.at(-1) as string)
    else if (verb === 'disconnect') network.on.delete(args.at(-1) as string)
    else if (verb === 'rm') {
      if (network.on.size) throw new Error(`network ${name} has active endpoints`)
      networks.delete(name)
    }
    return ''
  }
  return { docker, networks, calls, state }
}

it('gives one container a network of its own with its service, and takes it away again', async () => {
  const { docker, networks, calls } = fakeDocker()
  const now = Date.parse('2026-12-01T00:00:00Z')
  const net = { kind: 'run', service: 'tiller-gateway', owner: 'w1', ttl_s: 3600 } as const
  const name = await openOwnNetwork(docker, net, 'a1b2c3d4e5f6', now)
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
    `tiller.expires=${now / 1000 + 3600}`,
    name,
  ])
  expect([...(networks.get(name)?.on ?? [])]).toEqual(['tiller-gateway'])
  // a second run: another network, not the first one's
  const other = await openOwnNetwork(docker, net, 'ffffffffffff', now)
  expect(other).not.toBe(name)
  expect(networks.size).toBe(2)
  expect(await closeOwnNetwork(docker, name, 'tiller-gateway', [0])).toBe(true)
  expect([...networks.keys()]).toEqual([other])
  // a container still on it (an agent that has not ended): not removed, nothing thrown, tried again
  networks.get(other)?.on.add('codetiller-agent')
  const before = calls.length
  expect(await closeOwnNetwork(docker, other, 'tiller-gateway', [0, 1, 1])).toBe(false)
  expect(calls.slice(before).filter((c) => c[1] === 'rm')).toHaveLength(3)
  expect(networks.has(other)).toBe(true)
  // never a network it did not name itself
  const n = calls.length
  expect(await closeOwnNetwork(docker, 'bridge', 'tiller-gateway', [0])).toBe(false)
  expect(await closeOwnNetwork(docker, 'tiller-agents', 'tiller-gateway', [0])).toBe(false)
  expect(calls.length).toBe(n)
  await expect(openOwnNetwork(docker, net, '../x', now)).rejects.toThrow('bad network name')
})

it('says what to do when docker has no address range left for another network', async () => {
  for (const why of [
    'Error response from daemon: all predefined address pools have been fully subnetted',
    'Error response from daemon: could not find an available, non-overlapping IPv4 address pool among the defaults to assign to the network',
  ]) {
    const { docker, networks, state } = fakeDocker()
    state.refuse = why
    await expect(
      openOwnNetwork(docker, { kind: 'run', service: 'tiller-gateway', ttl_s: 60 }, 'a1b2c3d4e5f6'),
    ).rejects.toThrow(/no address range left for another network.*default-address-pools/)
    expect(networks.size).toBe(0)
  }
  // any other refusal is docker's own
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
  await expect(
    openOwnNetwork(failing, { kind: 'run', service: 'tiller-gateway', ttl_s: 60 }, 'a1b2c3d4e5f6'),
  ).rejects.toThrow('No such container')
  expect(gone.networks.size).toBe(0)
})

it("removes a killed worker's networks and those whose time is over, and no others", async () => {
  const { docker, networks } = fakeDocker()
  const now = Date.parse('2026-12-01T00:00:00Z')
  const open = (id: string, owner: string | undefined, ttl_s: number, kind: 'run' | 'install') =>
    openOwnNetwork(
      docker,
      { kind, service: kind === 'run' ? 'tiller-gateway' : 'tiller-registry', owner, ttl_s },
      id,
      now,
    )
  const mine = await open('000000000001', 'w1', 3600, 'run')
  const mineInstall = await open('000000000002', 'w1', 3600, 'install')
  const theirs = await open('000000000003', 'w2', 3600, 'run')
  const theirsOver = await open('000000000004', 'w2', -10, 'run')
  const nobodys = await open('000000000005', undefined, 3600, 'run')
  const nobodysOver = await open('000000000006', undefined, -10, 'install')
  // networks of the host that are not the factory's, whatever labels somebody gave them
  networks.set('tiller-agents', { labels: {}, on: new Set(['tiller-gateway']) })
  networks.set('compose_default', {
    labels: { 'tiller.network': 'run', 'tiller.owner': 'w1', 'tiller.expires': '1' },
    on: new Set(),
  })
  expect(await reapOwnNetworks(docker, 'w1', now, [0])).toBe(4)
  expect([...networks.keys()].sort()).toEqual(
    ['compose_default', nobodys, theirs, 'tiller-agents'].sort(),
  )
  expect([mine, mineInstall, theirsOver, nobodysOver].some((n) => networks.has(n))).toBe(false)
  // without an owner: only what is over
  const late = now + 2 * 3600 * 1000
  expect(await reapOwnNetworks(docker, undefined, late, [0])).toBe(2)
  expect([...networks.keys()].sort()).toEqual(['compose_default', 'tiller-agents'])
})

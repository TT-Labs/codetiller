import { writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it } from 'vitest'
import { tempDir } from '../util/temp-dir.testing.js'
import { DockerGateway, type RunGrant } from './gateway.js'
import { forgetOwnNetworks } from './network.js'
import { DockerRegistryProxy } from './registry.js'
import { serviceCode } from './service-container.js'

// The containers beside the sandboxes, over their life: against a docker daemon in memory.
const script = (name: string) =>
  new URL(`../../../../images/gateway/${name}.ts`, import.meta.url).pathname

interface Container {
  id: string
  name: string
  status: 'created' | 'running' | 'exited' | 'removing'
  started: number
  labels: Record<string, string>
  networks: Set<string>
}

function daemon() {
  const containers: Container[] = []
  /** name → labels */
  const networks = new Map<string, Record<string, string>>()
  const calls: string[][] = []
  let ids = 0
  /** runs before a command is carried out: what happens meanwhile, or its failure */
  const hooks: { before?: (args: string[]) => void | Promise<void> } = {}
  const get = (ref: string) => {
    const c = containers.find((c) => c.id === ref || c.name === ref)
    if (!c) throw new Error(`Error response from daemon: No such container: ${ref}`)
    return c
  }
  const drop = (c: Container) => containers.splice(containers.indexOf(c), 1)
  const add = (name: string, over: Partial<Container> = {}) => {
    if (containers.some((c) => c.name === name))
      throw new Error(
        `Conflict. The container name "/${name}" is already in use by container "x". You have to remove (or rename) that container`,
      )
    const id = `id${++ids}`
    const c: Container = {
      id,
      name,
      status: 'created',
      started: 0,
      labels: {},
      networks: new Set(['bridge']),
      ...over,
    }
    containers.push(c)
    return c
  }
  const docker = async (args: string[]) => {
    calls.push(args)
    await hooks.before?.(args)
    const last = args.at(-1) as string
    switch (args[0]) {
      case 'version':
        return '29.0.0'
      case 'inspect': {
        const c = get(last)
        const format = args[args.indexOf('-f') + 1] as string
        if (format.includes('.Networks')) return [...c.networks].join(' ')
        const label = /Labels "([^"]+)"/.exec(format)?.[1] as string
        return `${c.id} ${c.status} ${c.started} ${c.labels[label]}`
      }
      case 'create': {
        const [key, value] = (args[args.indexOf('--label') + 1] as string).split('=')
        return add(args[args.indexOf('--name') + 1] as string, {
          labels: { [key as string]: value as string },
        }).id
      }
      case 'cp':
        get(last.split(':')[0] as string)
        return ''
      case 'start': {
        const c = get(last)
        c.status = 'running'
        c.started = ++ids
        return ''
      }
      case 'exec': {
        if (get(args.find((a) => /^tiller-/.test(a)) as string).status !== 'running')
          throw new Error('container is not running')
        return '{"spent_usd":0}'
      }
      case 'rm': {
        const c = get(last)
        if (c.status === 'running' && !args.includes('-f'))
          throw new Error(
            `cannot remove container "/${c.name}": container is running: stop the container before removing or force remove`,
          )
        drop(c)
        return ''
      }
      case 'ps': {
        const network = args[args.indexOf('--filter') + 1]?.replace('network=', '') as string
        const label = (c: Container, k: string) => c.labels[k] ?? ''
        return containers
          .filter((c) => c.status === 'running' && c.networks.has(network))
          .map((c) =>
            [
              c.name,
              label(c, 'tiller.gateway') + label(c, 'tiller.registry'),
              label(c, 'tiller.owner'),
            ].join('\t'),
          )
          .join('\n')
      }
      case 'network': {
        const name = /connect$/.test(args[1] as string) ? (args.at(-2) as string) : last
        if (args[1] === 'create')
          networks.set(
            name,
            Object.fromEntries(
              args.flatMap((a, i) => (args[i - 1] === '--label' ? [a.split('=')] : [])),
            ),
          )
        else if (args[1] !== 'ls' && !networks.has(name))
          throw new Error(`Error response from daemon: network ${name} not found`)
        if (args[1] === 'connect') get(last).networks.add(name)
        if (args[1] === 'rm') networks.delete(name)
        if (args[1] === 'disconnect') get(last).networks.delete(args.at(-2) as string)
        const format = args[args.indexOf('-f') + 1] as string
        if (args[1] === 'inspect' && format.includes('.Labels'))
          return [...format.matchAll(/Labels "([^"]+)"/g)]
            .map((m) => networks.get(name)?.[m[1] as string] ?? '')
            .join(' ')
        if (args[1] === 'inspect')
          return args.some((a) => a.includes('.Containers'))
            ? containers
                .filter((c) => c.networks.has(name))
                .map((c) => c.name)
                .join(' ')
            : 'true'
        return ''
      }
    }
    throw new Error(`docker ${args.join(' ')}: not expected`)
  }
  return {
    docker,
    containers,
    networks,
    calls,
    hooks,
    add,
    get,
    drop,
    count: (command: string) => calls.filter((c) => c[0] === command).length,
  }
}
type Daemon = ReturnType<typeof daemon>
beforeEach(forgetOwnNetworks)

const gateway = (d: Daemon, name: string, key = 'k') =>
  new DockerGateway({ key, name, script: script('gateway'), docker: d.docker })
const registry = (d: Daemon, name: string, key = 'k') => {
  const proxy = new DockerRegistryProxy({
    name,
    script: script('registry'),
    docker: d.docker,
    networks: 'shared',
    // what stands for "made from something else" here
    registries: { npm: `https://${key}.example.com` },
  })
  return { ensure: () => proxy.ensure(), stop: () => proxy.stop() }
}

for (const [what, make, name] of [
  ['model gateway', gateway, 'tiller-gateway-a'],
  ['registry proxy', registry, 'tiller-registry-a'],
] as const) {
  it(`${what}: made once, and again after it was stopped or removed under a running factory`, async () => {
    const d = daemon()
    const factory = make(d, name)
    await factory.ensure()
    await factory.ensure()
    expect(d.count('create')).toBe(1)
    const first = d.get(name).id
    // `tiller gateway stop` is another process
    await make(d, name).stop()
    expect(d.containers).toEqual([])
    await factory.ensure()
    expect(d.get(name)).toMatchObject({ status: 'running' })
    expect(d.get(name).id).not.toBe(first)
    // `docker rm -f`, with the networks gone too
    d.drop(d.get(name))
    d.networks.clear()
    await factory.ensure()
    expect(d.get(name).status).toBe('running')
    // `docker stop`
    d.get(name).status = 'exited'
    await factory.ensure()
    expect(d.get(name).status).toBe('running')
    expect(d.containers).toHaveLength(1)
    expect(d.count('create')).toBe(4)
  })

  it(`${what}: runs that open at once, in one process or in two, make one container`, async () => {
    const d = daemon()
    const [one, two] = [make(d, name), make(d, name)]
    await Promise.all([one.ensure(), one.ensure(), two.ensure(), two.ensure()])
    expect(d.containers).toHaveLength(1)
    d.get(name).status = 'exited'
    await Promise.all([one.ensure(), one.ensure(), two.ensure(), two.ensure()])
    expect(d.containers).toHaveLength(1)
    expect(d.get(name).status).toBe('running')
    // nobody removed what the other had made
    expect(d.count('start')).toBe(2)
    expect(d.calls.filter((c) => c[0] === 'rm' && c.at(-1) === name)).toEqual([])
  })

  it(`${what}: two installations have a container each, whatever their keys`, async () => {
    const d = daemon()
    const other = name.replace(/a$/, 'b')
    const [one, two] = [make(d, name, 'one'), make(d, other, 'two')]
    await one.ensure()
    const first = d.get(name).id
    await two.ensure()
    await one.ensure()
    expect(d.get(name).id).toBe(first)
    expect(d.containers.map((c) => c.name).sort()).toEqual([name, other])
    await two.stop()
    expect(d.containers.map((c) => c.id)).toEqual([first])
  })

  it(`${what}: one that is up is not replaced for being slow, nor under an open run`, async () => {
    const d = daemon()
    const factory = make(d, name, 'old')
    await factory.ensure()
    const first = d.get(name).id
    // it answers nothing any more: the next run is not the one to judge that
    d.hooks.before = (args) => {
      if (args[0] === 'exec') throw new Error('timeout')
    }
    await factory.ensure()
    d.hooks.before = undefined
    // a process with another key, while the container of a run is on a network with it
    const run = 'tiller-run-0123456789ab'
    d.networks.set(run, {})
    d.get(name).networks.add(run)
    const agent = d.add('codetiller-agent', { status: 'running', networks: new Set([run]) })
    const later = make(d, name, 'new')
    await expect(later.ensure()).rejects.toThrow(/a run that is still open uses it/)
    expect(d.get(name).id).toBe(first)
    // the run is over: replaced now, and the process that used the old one goes on with this one
    d.drop(agent)
    await later.ensure()
    const second = d.get(name).id
    expect(second).not.toBe(first)
    await factory.ensure()
    expect(d.get(name).id).toBe(second)
  })
}

it('waits for a container another process is making', async () => {
  const d = daemon()
  const name = 'tiller-gateway-a'
  await gateway(d, name).ensure()
  const labels = d.get(name).labels
  d.drop(d.get(name))
  const theirs = d.add(name, { labels })
  let looks = 0
  d.hooks.before = (args) => {
    // started by its maker after the third look
    if (args[0] === 'inspect' && ++looks === 3) theirs.status = 'running'
  }
  await gateway(d, name).ensure()
  expect(d.get(name).id).toBe(theirs.id)
  expect(d.count('create')).toBe(1)
})

it('leaves no half-made container behind when docker fails, and says what docker said', async () => {
  const d = daemon()
  d.hooks.before = (args) => {
    if (args[0] === 'start') throw new Error('driver failed programming external connectivity')
  }
  const factory = gateway(d, 'tiller-gateway-a')
  await expect(factory.ensure()).rejects.toThrow('driver failed')
  expect(d.containers).toEqual([])
  // a daemon that does not answer is not a container that is gone
  d.hooks.before = (args) => {
    if (args[0] === 'inspect') throw new Error('Cannot connect to the Docker daemon')
  }
  const made = d.count('create')
  await expect(factory.ensure()).rejects.toThrow('Cannot connect to the Docker daemon')
  expect(d.count('create')).toBe(made)
  // the next run tries again
  d.hooks.before = undefined
  await factory.ensure()
  expect(d.containers).toHaveLength(1)
})

const GRANT: RunGrant = { label: 'T-1 run 1', budget_usd: 1, models: [], prices: {}, ttl_s: 3600 }
const IN_USE = /a run that is still open uses it/

it('TILLER_NETWORKS=shared: an agent on the shared network keeps the gateway too', async () => {
  const d = daemon()
  const name = 'tiller-gateway-a'
  const shared = (key: string, owner?: string) =>
    new DockerGateway({
      key,
      name,
      owner,
      networks: 'shared',
      script: script('gateway'),
      docker: d.docker,
    })
  const { network } = await shared('old').open(GRANT)
  const first = d.get(name).id
  const agent = d.add('codetiller-1', { status: 'running', networks: new Set([network]) })
  await expect(shared('new').ensure()).rejects.toThrow(IN_USE)
  await expect(shared('new', 'w1').ensure()).rejects.toThrow(IN_USE)
  expect(d.get(name).id).toBe(first)
  // what else is on that network is not a run of this gateway: the gateway of another
  // installation, and what the worker of another one runs
  agent.labels['tiller.owner'] = 'w2'
  d.add('tiller-gateway-b', {
    status: 'running',
    networks: new Set([network]),
    labels: { 'tiller.gateway': 'x' },
  })
  await shared('new', 'w1').ensure()
  expect(d.get(name).id).not.toBe(first)
})

it('a run that is open keeps the gateway before its agent is up; one a dead process left does not', async () => {
  const d = daemon()
  const name = 'tiller-gateway-a'
  const run = await gateway(d, name, 'old').open(GRANT)
  const first = d.get(name).id
  await expect(gateway(d, name, 'new').ensure()).rejects.toThrow(IN_USE)
  expect(d.get(name).id).toBe(first)
  // the same network, had its maker been a factory container since replaced, or its time been over
  const labels = d.networks.get(run.network) as Record<string, string>
  for (const left of [
    { 'tiller.proc': `not-${hostname()}:${process.pid}` },
    { 'tiller.expires': '1' },
  ]) {
    d.networks.set(run.network, { ...labels, ...left })
    const key = JSON.stringify(left)
    const before = d.get(name).id
    await gateway(d, name, key).ensure()
    expect(d.get(name).id).not.toBe(before)
    d.get(name).networks.add(run.network)
  }
})

it('a stopped container somebody starts just before it is removed is used, not an error', async () => {
  const d = daemon()
  const name = 'tiller-gateway-a'
  const factory = gateway(d, name)
  await factory.ensure()
  const { id } = d.get(name)
  d.get(name).status = 'exited'
  d.hooks.before = (args) => {
    if (args[0] === 'rm') d.get(name).status = 'running'
  }
  await factory.ensure()
  expect(d.get(name)).toMatchObject({ id, status: 'running' })
})

it('a service is made from its script and every module beside it', async () => {
  const dir = tempDir('tiller-code-')
  const script = join(dir, 'gateway.ts')
  await writeFile(script, "import './part.ts'")
  await writeFile(join(dir, 'part.ts'), 'one')
  await writeFile(join(dir, 'notes.md'), 'not code')
  const made = await serviceCode(script)
  expect(made).toMatchObject({ code: { from: dir, to: '/tiller' }, run: '/tiller/gateway.ts' })
  // the fingerprint is of all of it: a module that changed makes another container
  await writeFile(join(dir, 'part.ts'), 'two')
  expect((await serviceCode(script)).text).not.toBe(made.text)
  await writeFile(join(dir, 'part.ts'), 'one')
  await writeFile(join(dir, 'notes.md'), 'changed')
  expect((await serviceCode(script)).text).toBe(made.text)
})

it('the gateway is told where to write its runs down, for itself after a restart', async () => {
  const d = daemon()
  await gateway(d, 'tiller-gateway-a').ensure()
  const create = d.calls.find((c) => c[0] === 'create')
  expect(create).toContain('TILLER_STATE_DIR=/tmp/tiller-gateway')
})

it('model gateway without a key: none in its container, and a run on an Anthropic model is refused first', async () => {
  const d = daemon()
  const local = new DockerGateway({
    key: '',
    name: 'tiller-gateway-a',
    script: script('gateway'),
    docker: d.docker,
    localUpstream: 'http://host.docker.internal:11434/v1',
  })
  const grant = { label: 'x', budget_usd: 1, models: ['claude-sonnet-5-5'], prices: {}, ttl_s: 60 }
  await expect(local.open(grant)).rejects.toThrow(/ANTHROPIC_API_KEY is not set: claude-sonnet-5-5/)
  expect(d.count('create')).toBe(0)
  await local.ensure()
  const create = d.calls.find((c) => c[0] === 'create') ?? []
  expect(create).toContain('TILLER_LOCAL_UPSTREAM')
  expect(create).not.toContain('ANTHROPIC_API_KEY')
})

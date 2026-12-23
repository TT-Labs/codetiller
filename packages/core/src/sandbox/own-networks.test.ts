import { chmod, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { sharedTempDirs } from '../util/temp-dir.testing.js'
import { DockerGateway, type RunGrant } from './gateway.js'
import { forgetOwnNetworks, ISOLATED_GATEWAY } from './network.js'
import { PRICES } from './prices.js'
import { DockerRegistryProxy } from './registry.js'

// On a docker host every run and every install has a network of its own, which the gateway (the
// registry proxy) joins and which goes when the run (the install) is over. Against a `docker`
// that writes down what it is asked.
const gatewayScript = new URL('../../../../images/gateway/gateway.mjs', import.meta.url).pathname
const registryScript = new URL('../../../../images/gateway/registry.mjs', import.meta.url).pathname
let dir: string
let path: string | undefined
const calls = async () =>
  (await readFile(join(dir, 'log'), 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split(' '))
const networkCalls = async () =>
  (await calls()).filter((c) => c[0] === 'network' && c[1] !== 'inspect')
const GRANT: RunGrant = {
  label: 'T-1 run 1',
  budget_usd: 1,
  models: ['claude-sonnet-5-5'],
  prices: { 'claude-sonnet-5-5': PRICES['claude-sonnet-5-5'] as never },
  ttl_s: 3600,
}

const shared = sharedTempDirs()
beforeAll(async () => {
  dir = shared('tiller-fake-docker-')
  // `fail-post`: opening a run (making a grant) fails; `busy`: a container is still on every network
  await writeFile(
    join(dir, 'docker'),
    `#!/bin/sh
echo "$*" >> "${dir}/log"
case "$1 $2" in
  "version "*) echo 28.3.0 ;;
  "network inspect")
    case "$*" in
      *Containers*)
        # who is on it: its service, and while \`busy\` a container that has not ended yet
        case "$5" in tiller-run-*) printf 'tiller-gateway ' ;; *) printf 'tiller-registry ' ;; esac
        [ -e "${dir}/busy" ] && printf 'codetiller-agent ' ;;
      *) echo true ;;
    esac ;;
  exec*)
    case " $* " in *" -i "*) cat >/dev/null ;; esac
    if [ "$TILLER_METHOD" = POST ] && [ -e "${dir}/fail-post" ]; then echo refused >&2; exit 1; fi
    if [ "$TILLER_METHOD" = DELETE ]; then printf '{"spent_usd":0.5}'; fi ;;
esac
exit 0
`,
  )
  await chmod(join(dir, 'docker'), 0o755)
  path = process.env.PATH
  process.env.PATH = `${dir}:${path}`
})
beforeEach(async () => {
  forgetOwnNetworks()
  for (const f of ['log', 'fail-post', 'busy']) await rm(join(dir, f), { force: true })
})
afterAll(() => {
  process.env.PATH = path
})

it('opens every run on a network of its own and removes it when the run is closed', async () => {
  const gateway = new DockerGateway({ key: 'k', script: gatewayScript, owner: 'w1' })
  const first = await gateway.open(GRANT)
  const second = await gateway.open(GRANT)
  expect(first.network).toMatch(/^tiller-run-[0-9a-f]{12}$/)
  expect(second.network).toMatch(/^tiller-run-[0-9a-f]{12}$/)
  // not the network all agents were on, and not each other's
  expect(new Set([first.network, second.network, 'tiller-agents']).size).toBe(3)
  // the gateway is found by its name on either
  expect(first.env.ANTHROPIC_BASE_URL).toBe('http://tiller-gateway:8080')
  const made = (await networkCalls()).filter((c) => c[1] === 'create' && c.at(-1) === first.network)
  expect(made).toHaveLength(1)
  const create = made[0] as string[]
  expect(create.slice(0, 5)).toEqual(['network', 'create', '--internal', '-o', ISOLATED_GATEWAY])
  expect(create).toContain('tiller.network=run')
  expect(create).toContain('tiller.service=tiller-gateway')
  expect(create).toContain('tiller.owner=w1')
  expect(create.some((a) => /^tiller\.expires=\d+$/.test(a))).toBe(true)
  expect(await networkCalls()).toContainEqual([
    'network',
    'connect',
    first.network,
    'tiller-gateway',
  ])
  // closed: the count comes back, the gateway leaves the network, the network goes
  expect((await first.close())?.spent_usd).toBe(0.5)
  const after = await networkCalls()
  expect(after).toContainEqual(['network', 'disconnect', '-f', first.network, 'tiller-gateway'])
  expect(after).toContainEqual(['network', 'rm', first.network])
  // the other run's network is untouched
  expect(after).not.toContainEqual(['network', 'rm', second.network])
  await second.close()
})

it('leaves no network behind for a run that could not be opened, and gives the count of one whose network stays', async () => {
  const gateway = new DockerGateway({
    key: 'k',
    script: gatewayScript,
    networkRmRetryMs: [0, 1],
    closeRetryMs: [1],
  })
  await writeFile(join(dir, 'fail-post'), '')
  await expect(gateway.open(GRANT)).rejects.toThrow()
  const made = (await networkCalls()).filter((c) => c[1] === 'create').map((c) => c.at(-1))
  expect(made).toHaveLength(1)
  expect(await networkCalls()).toContainEqual(['network', 'rm', made[0]])
  await rm(join(dir, 'fail-post'))
  // a network the agent's container is still on: left as it is, and the run's count is not lost
  // over it
  const run = await gateway.open(GRANT)
  await writeFile(join(dir, 'busy'), '')
  expect((await run.close())?.spent_usd).toBe(0.5)
  const of = async (network: string) =>
    (await networkCalls()).filter((c) => c.includes(network)).map((c) => c[1])
  expect(await of(run.network)).toEqual(['create', 'connect'])
  // the container is gone: the next run's open takes the network away
  await rm(join(dir, 'busy'))
  const next = await gateway.open(GRANT)
  expect(await of(run.network)).toEqual(['create', 'connect', 'disconnect', 'rm'])
  await next.close()
})

it('TILLER_NETWORKS=shared: every agent on the one network, none made', async () => {
  const gateway = new DockerGateway({ key: 'k', script: gatewayScript, networks: 'shared' })
  const run = await gateway.open(GRANT)
  expect(run.network).toBe('tiller-agents')
  await run.close()
  expect((await networkCalls()).filter((c) => c[1] !== 'connect')).toEqual([])
})

it('gives every install a network of its own, with or without a grant of Go modules', async () => {
  const proxy = new DockerRegistryProxy({ script: registryScript, owner: 'w1' })
  const plain = await proxy.ensure()
  const go = await proxy.ensure({ go: ['golang.org/x/mod'] })
  expect(plain.network).toMatch(/^tiller-install-[0-9a-f]{12}$/)
  expect(go.network).toMatch(/^tiller-install-[0-9a-f]{12}$/)
  expect(new Set([plain.network, go.network, 'tiller-install']).size).toBe(3)
  expect(plain.env.npm_config_registry).toBe('http://tiller-registry:8081/npm/')
  const created = (await networkCalls()).filter((c) => c[1] === 'create')
  expect(created.every((c) => c.includes('tiller.network=install'))).toBe(true)
  expect(created.every((c) => c.includes('tiller.service=tiller-registry'))).toBe(true)
  expect(await networkCalls()).toContainEqual(['network', 'connect', go.network, 'tiller-registry'])
  // both end with their install: the grant is taken back, and the network goes
  await plain.close?.()
  await go.close?.()
  const after = await networkCalls()
  for (const network of [plain.network, go.network]) {
    expect(after).toContainEqual(['network', 'disconnect', '-f', network, 'tiller-registry'])
    expect(after).toContainEqual(['network', 'rm', network])
  }
  expect((await calls()).filter((c) => c[0] === 'exec' && c.includes('-i'))).toHaveLength(2)
  // a grant the proxy did not take: no network stays
  await rm(join(dir, 'log'))
  await writeFile(join(dir, 'fail-post'), '')
  await expect(proxy.ensure({ go: ['golang.org/x/mod'] })).rejects.toThrow(
    'registry proxy did not take the grant of Go modules',
  )
  const made = (await networkCalls()).filter((c) => c[1] === 'create').map((c) => c.at(-1))
  expect(await networkCalls()).toContainEqual(['network', 'rm', made[0]])
  // shared: the one network, nothing to close without a grant
  const shared = await new DockerRegistryProxy({
    script: registryScript,
    networks: 'shared',
  }).ensure()
  expect(shared.network).toBe('tiller-install')
  expect(shared.close).toBeUndefined()
})

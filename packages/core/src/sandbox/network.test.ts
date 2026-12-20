import { expect, it } from 'vitest'
import { createInternalNetwork, ISOLATED_GATEWAY, supportsIsolatedGateway } from './network.js'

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
})

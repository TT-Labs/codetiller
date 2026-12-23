import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { RepoProfileSchema } from '../profile/profile.js'
import { ensureDeps } from './deps.js'
import { KubernetesSandbox } from './kubernetes.js'
import {
  claimVolumes,
  isRunVolume,
  RUN_PREFIX,
  reapRunVolumes,
  recordRunVolumeUse,
  runVolumeDaysSetting,
  runVolumesUsed,
  type VolumeHost,
} from './run-volumes.js'
import type { ExecRequest, Sandbox } from './sandbox.js'

const DAY = 24 * 3600 * 1000
const NOW = Date.parse('2026-12-23T10:00:00.000Z')
const tmp = () => mkdtempSync(join(tmpdir(), 'tiller-runvol-'))

/** a docker host in small: named volumes, which of them a container has, what was asked of it */
function fakeHost(names: string[], mounted: string[] = []) {
  const there = new Set(names)
  const inUse = new Set(mounted)
  const asked: string[] = []
  const host: VolumeHost = {
    volumes: async (prefix) => [...there].filter((n) => n.startsWith(prefix)),
    volumeInUse: async (name) => {
      asked.push(`in use? ${name}`)
      return inUse.has(name)
    },
    removeVolume: async (name) => {
      asked.push(`rm ${name}`)
      return there.delete(name)
    },
  }
  return { host, there, inUse, asked }
}

/** what is written down: `name` was last used `days` ago */
function usedDaysAgo(dir: string, name: string, days: number) {
  const at = new Date(NOW - days * DAY)
  writeFileSync(join(dir, name), '')
  utimesSync(join(dir, name), at, at)
}

const OLD = `${RUN_PREFIX}o_.r-${'a'.repeat(32)}`
const FRESH = `${RUN_PREFIX}o_.r-${'b'.repeat(32)}`
const BUSY = `${RUN_PREFIX}o_.r-${'c'.repeat(32)}`
const UNKNOWN = `${RUN_PREFIX}o_.r-${'d'.repeat(32)}`
const BASE = 'tiller-deps-o_.r-0123456789ab'
const CACHE = 'tiller-pnpm-store-o_.r'

it('removes run volumes not used for the days set, and no other volume', async () => {
  const dir = tmp()
  const { host, there, asked } = fakeHost([OLD, FRESH, BUSY, UNKNOWN, BASE, CACHE], [BUSY])
  usedDaysAgo(dir, OLD, 8)
  usedDaysAgo(dir, FRESH, 6)
  usedDaysAgo(dir, BUSY, 30)
  // what is written down about a base volume or a cache changes nothing: never looked at
  usedDaysAgo(dir, BASE, 400)
  usedDaysAgo(dir, CACHE, 400)
  const log: string[] = []
  expect(await reapRunVolumes({ host, dir, now: NOW, log: (m) => log.push(m) })).toEqual([OLD])
  // the one a container has mounted stays, however old; the one nothing is written down about too
  expect([...there].sort()).toEqual([FRESH, BUSY, UNKNOWN, BASE, CACHE].sort())
  expect(asked.filter((a) => a.startsWith('rm'))).toEqual([`rm ${OLD}`])
  expect(log).toEqual(['removed 1 dependency volume(s) of single changes not used for 7 days'])
  expect(existsSync(join(dir, OLD))).toBe(false)
  // nothing is written down about the unknown one, now or later: it is another working dir's
  expect(existsSync(join(dir, UNKNOWN))).toBe(false)
  expect(await reapRunVolumes({ host, dir, now: NOW + DAY / 2 })).toEqual([])
  expect(await reapRunVolumes({ host, dir, now: NOW + 6 * DAY })).toEqual([FRESH])
  expect(await reapRunVolumes({ host, dir, now: NOW + 400 * DAY })).toEqual([])
  expect([...there].sort()).toEqual([BUSY, UNKNOWN, BASE, CACHE].sort())
  expect(asked.some((a) => a.endsWith(UNKNOWN))).toBe(false)
})

it('the days are a setting', async () => {
  const dir = tmp()
  const { host } = fakeHost([OLD, FRESH])
  usedDaysAgo(dir, OLD, 8)
  usedDaysAgo(dir, FRESH, 2)
  expect(await reapRunVolumes({ host, dir, now: NOW, days: 30 })).toEqual([])
  expect(await reapRunVolumes({ host, dir, now: NOW, days: 1 })).toEqual([OLD, FRESH])
  expect(runVolumeDaysSetting(undefined)).toBe(7)
  expect(runVolumeDaysSetting(30)).toBe(30)
  for (const bad of [0, -1, 0.5, '7', Number.NaN, true])
    expect(() => runVolumeDaysSetting(bad)).toThrow(/factory\.run_volume_days/)
})

it('only a name that is a run volume and nothing else is ever removed', async () => {
  expect(isRunVolume(OLD)).toBe(true)
  for (const name of [BASE, CACHE, 'tiller-deps-o-r-abc', `x${OLD}`, `${RUN_PREFIX}../x`, ''])
    expect(isRunVolume(name), name).toBe(false)
  // a host that answers with more than was asked for
  const dir = tmp()
  const { there } = fakeHost([BASE, OLD])
  const host: VolumeHost = {
    volumes: async () => [BASE, `${RUN_PREFIX}a/../../b`, OLD],
    volumeInUse: async () => false,
    removeVolume: async (name) => there.delete(name),
  }
  usedDaysAgo(dir, OLD, 9)
  usedDaysAgo(dir, BASE, 9)
  expect(await reapRunVolumes({ host, dir, now: NOW })).toEqual([OLD])
  expect([...there]).toEqual([BASE])
})

it('a host that cannot say, or refuses, removes nothing and breaks nothing', async () => {
  const dir = tmp()
  usedDaysAgo(dir, OLD, 9)
  const log: string[] = []
  const say = (m: string) => log.push(m)
  const down: VolumeHost = {
    volumes: async () => {
      throw new Error('docker is not running')
    },
    volumeInUse: async () => false,
    removeVolume: async () => true,
  }
  expect(await reapRunVolumes({ host: down, dir, now: NOW, log: say })).toEqual([])
  const refuses: VolumeHost = {
    volumes: async () => [OLD, FRESH],
    volumeInUse: async (name) => {
      if (name === OLD) throw new Error('no answer')
      return false
    },
    removeVolume: async () => false,
  }
  usedDaysAgo(dir, FRESH, 9)
  expect(await reapRunVolumes({ host: refuses, dir, now: NOW, log: say })).toEqual([])
  expect(log).toEqual([
    'run volumes not looked at: docker is not running',
    `run volume ${OLD} not removed: no answer`,
  ])
  // what is written down stays: asked again next time
  expect(existsSync(join(dir, OLD))).toBe(true)
  expect(existsSync(join(dir, FRESH))).toBe(true)
})

it('what is written down about a volume that is gone is dropped once it is old', async () => {
  const dir = tmp()
  const { host } = fakeHost([])
  usedDaysAgo(dir, OLD, 9)
  // written down a moment before its volume exists (an install about to start)
  usedDaysAgo(dir, FRESH, 0)
  writeFileSync(join(dir, 'notes.txt'), 'not ours')
  await reapRunVolumes({ host, dir, now: NOW })
  expect(readdirSync(dir).sort()).toEqual([FRESH, 'notes.txt'].sort())
})

it('a use while a volume is looked at keeps it; a use during its removal waits for it', async () => {
  const dir = tmp()
  const sandbox: Sandbox = { exec: async () => ({}) as never }
  recordRunVolumeUse(sandbox, dir)
  // (names of their own: what this process knows of a volume's use outlives a test)
  const KEPT = `${RUN_PREFIX}o_.r-${'e'.repeat(32)}`
  const GONE = `${RUN_PREFIX}o_.r-${'f'.repeat(32)}`
  // used while the host is asked whether a container has it
  let { host, there } = fakeHost([KEPT])
  usedDaysAgo(dir, KEPT, 9)
  const inUse = host.volumeInUse
  let told: Promise<unknown> | undefined
  host.volumeInUse = async (name) => {
    told = runVolumesUsed(sandbox, [name], NOW)
    return inUse(name)
  }
  expect(await reapRunVolumes({ host, dir, now: NOW })).toEqual([])
  await told
  expect([...there]).toEqual([KEPT])
  // used once the removal has begun: the use waits for it
  ;({ host, there } = fakeHost([GONE]))
  usedDaysAgo(dir, GONE, 9)
  const order: string[] = []
  const remove = host.removeVolume
  host.removeVolume = async (name) => {
    told = runVolumesUsed(sandbox, [name], NOW + 1000).then(() => order.push('use goes on'))
    await new Promise((r) => setTimeout(r, 5))
    order.push('removed')
    return remove(name)
  }
  expect(await reapRunVolumes({ host, dir, now: NOW + 1000 })).toEqual([GONE])
  await told
  expect(order).toEqual(['removed', 'use goes on'])
  // and its new use is written down
  expect(existsSync(join(dir, GONE))).toBe(true)
})

const profile = RepoProfileSchema.parse({
  image: 'i',
  toolchains: [{ lockfile: 'pnpm-lock.yaml', setup: 'pnpm install', test: 't' }],
  parser: 'vitest-json',
})

/** a sandbox whose volumes are ready once an install ran into them */
function installer() {
  const ready = new Set<string>()
  const installs: ExecRequest[] = []
  const sandbox: Sandbox = {
    exec: async (req) => {
      const first = req.volumes?.[0]?.name as string
      if (req.cmd[0] === 'sh') {
        installs.push(req)
        ready.add(first)
      }
      const ok = req.cmd[0] !== 'test' || ready.has(first)
      return { exitCode: ok ? 0 : 1, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
    },
  }
  return { sandbox, installs, ready }
}

it("ensureDeps writes down each use of a tree's own volume, never of a base volume, and installs again after a removal", async () => {
  const dir = tmp()
  const ws = tmp()
  writeFileSync(join(ws, 'pnpm-lock.yaml'), 'lock-reaper')
  writeFileSync(join(ws, 'package.json'), '{"name":"app"}')
  const { sandbox, installs, ready } = installer()
  recordRunVolumeUse(sandbox, dir)
  // the repository's own commit: a base volume, nothing written down
  const base = await ensureDeps(sandbox, profile, ws, 'o/r', () => {}, { base: true })
  expect(base.volumes[0]?.name.startsWith('tiller-deps-')).toBe(true)
  expect(readdirSync(dir)).toEqual([])
  // a tree that reads the base volume: nothing either
  await ensureDeps(sandbox, profile, ws, 'o/r')
  expect(readdirSync(dir)).toEqual([])
  // a tree with a lockfile of its own
  writeFileSync(join(ws, 'pnpm-lock.yaml'), 'lock-reaper-changed')
  const run = await ensureDeps(sandbox, profile, ws, 'o/r')
  const name = run.volumes[0]?.name as string
  expect(name.startsWith(RUN_PREFIX)).toBe(true)
  expect(readdirSync(dir)).toEqual([name])
  expect(installs).toHaveLength(2)
  // used just now: a worker that looks leaves it, whatever the file says (this process knows)
  const at = new Date(Date.now() - 30 * DAY)
  utimesSync(join(dir, name), at, at)
  const host: VolumeHost = {
    volumes: async () => [...ready],
    volumeInUse: async () => false,
    removeVolume: async (n) => ready.delete(n),
  }
  expect(await reapRunVolumes({ host, dir })).toEqual([])
  // eight days on, unused: removed, the base volume not
  utimesSync(join(dir, name), at, at)
  expect(await reapRunVolumes({ host, dir, now: Date.now() + 8 * DAY })).toEqual([name])
  expect([...ready]).toEqual([base.volumes[0]?.name])
  // the same tree again: installed again, although the volume was seen complete a moment ago
  const again = await ensureDeps(sandbox, profile, ws, 'o/r')
  expect(again.volumes[0]?.name).toBe(name)
  expect(installs).toHaveLength(3)
  expect(readdirSync(dir)).toEqual([name])
  // removed by somebody else a moment after it was seen complete (the worker of another
  // working dir on the same host): the volume itself is asked before every use, not memory
  ready.delete(name)
  await ensureDeps(sandbox, profile, ws, 'o/r')
  expect(installs).toHaveLength(4)
  // a base volume is still taken as complete for a while without asking
  await ensureDeps(sandbox, profile, ws, 'o/r')
  expect(installs).toHaveLength(4)
})

it('on Kubernetes the volumes are directories of the claim; one a pod mounts stays', async () => {
  const OLD = `${RUN_PREFIX}o_.r-${'1'.repeat(32)}`
  const BUSY = `${RUN_PREFIX}o_.r-${'2'.repeat(32)}`
  const home = tmp()
  const dir = join(home, '.cache', 'run-volumes')
  mkdirSync(dir, { recursive: true })
  // where the sandbox itself puts a named volume
  const sandbox = new KubernetesSandbox({
    api: { call: async () => ({ status: 200, body: {} }) },
    namespace: 'ns',
    home,
    claim: 'tiller-home',
  })
  await sandbox.ownVolumes([{ name: OLD }, { name: BUSY }, { name: BASE }])
  writeFileSync(join(home, '.volumes', OLD, '.tiller-ready-v2'), '')
  mkdirSync(join(home, '.volumes', OLD, 'pkg'))
  const pod = sandbox.podFor(
    {
      image: 'i',
      cmd: ['true'],
      volumes: [{ name: BUSY, container: '/w' }],
      limits: { timeout_s: 1 },
    },
    'p',
  )
  let pods: unknown[] | null = [pod]
  const host = claimVolumes({ home, pods: async () => pods })
  expect((await host.volumes(RUN_PREFIX)).sort()).toEqual([OLD, BUSY].sort())
  expect(await host.volumeInUse(BUSY)).toBe(true)
  expect(await host.volumeInUse(OLD)).toBe(false)
  for (const name of [OLD, BUSY, BASE]) usedDaysAgo(dir, name, 9)
  expect(await reapRunVolumes({ host, dir, now: NOW })).toEqual([OLD])
  expect(readdirSync(join(home, '.volumes')).sort()).toEqual([BUSY, BASE].sort())
  // pods that cannot be listed: every volume counts as in use
  pods = null
  expect(await host.volumeInUse(OLD)).toBe(true)
  const failing = claimVolumes({
    home,
    pods: async () => {
      throw new Error('403')
    },
  })
  expect(await failing.volumeInUse(OLD)).toBe(true)
  // never anything but a run volume, whoever asks
  expect(await host.removeVolume(BASE)).toBe(false)
  expect(await host.removeVolume('../x')).toBe(false)
  expect(existsSync(join(home, '.volumes', BASE))).toBe(true)
  // no claim directory yet: nothing to list
  expect(await claimVolumes({ home: tmp(), pods: async () => [] }).volumes(RUN_PREFIX)).toEqual([])
})

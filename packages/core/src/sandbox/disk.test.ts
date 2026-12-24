import {
  chmod,
  link,
  mkdir,
  readdir,
  readFile,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { agentFailure, limitHit } from '../agents/agent.js'
import { ClaudeCodeAdapter } from '../agents/claude-code.js'
import { OpenCodeAdapter } from '../agents/opencode.js'
import type { Config } from '../config/config.js'
import { tempDir } from '../util/temp-dir.testing.js'
import {
  containerGbSetting,
  gbQuantity,
  type Measured,
  measure,
  nextCheckMs,
  watchDisk,
  workspaceGbSetting,
} from './disk.js'
import { type KubeApi, KubernetesSandbox } from './kubernetes.js'
import { DockerSandbox, type ExecResult, type Sandbox } from './sandbox.js'

// A container must not fill the disk the factory lives on: what it can write there is measured
// while it runs, and past the limit it is stopped. On real files; the container is a stand-in.
const MB = 1024 * 1024
const GB = 1024 * MB
const ANY = { bytes: 1000 * GB, entries: 1_000_000 }
const tmp = () => tempDir('tiller-disk-')
const fill = (path: string, bytes: number) => writeFile(path, Buffer.alloc(bytes, 1))
const isRoot = process.getuid?.() === 0
/** what a container that is over the limit when it is first looked at is told besides */
const FIRST =
  ' It was so at the first check: when the checkout alone is that large, the limit is too low for this repository.'

it('measures what a directory holds on disk, without following a link out of it', async () => {
  const dir = tmp()
  const outside = tmp()
  await fill(join(outside, 'big'), 8 * MB)
  await mkdir(join(dir, 'a/b'), { recursive: true })
  await fill(join(dir, 'a/b/one'), 2 * MB)
  await fill(join(dir, 'two'), MB)
  // a link to a large tree elsewhere is a link: a few bytes
  await symlink(outside, join(dir, 'elsewhere'))
  await symlink(join(outside, 'big'), join(dir, 'a/big'))
  const m = await measure([dir], ANY)
  expect(m.bytes).toBeGreaterThanOrEqual(3 * MB)
  expect(m.bytes).toBeLessThan(4 * MB)
  // dir, a, a/b, one, two, and the two links
  expect(m.entries).toBe(7)
  expect(m.over).toBeUndefined()
  expect(m.unreadable).toEqual([])
  expect(m.failed).toBeUndefined()
  // a file with a second name is one file
  await link(join(dir, 'two'), join(dir, 'a/two-again'))
  expect((await measure([dir], ANY)).bytes).toBeLessThan(4 * MB)
  // several directories are measured together, and one that is not there holds nothing
  const both = await measure([dir, outside, join(dir, 'gone')], ANY)
  expect(both.bytes).toBeGreaterThanOrEqual(11 * MB)
  // a sparse file takes what it takes on disk, not its length
  await writeFile(join(dir, 'sparse'), 'x')
  await truncate(join(dir, 'sparse'), 4 * GB)
  expect((await measure([dir], ANY)).bytes).toBeLessThan(64 * MB)
})

it('stops walking once the limit is passed, by bytes or by number of files', async () => {
  const dir = tmp()
  for (let i = 0; i < 300; i++) await fill(join(dir, `f${i}`), 16 * 1024)
  const bytes = await measure([dir], { bytes: MB, entries: 1_000_000 })
  expect(bytes.over).toBe('bytes')
  // not all 300 were read to know it
  expect(bytes.entries).toBeLessThan(200)
  const entries = await measure([dir], { bytes: 1000 * GB, entries: 100 })
  expect(entries.over).toBe('entries')
  expect(entries.entries).toBeLessThan(200)
  expect((await measure([dir], ANY)).over).toBeUndefined()
})

it.skipIf(isRoot)('names a directory it cannot read instead of counting it as empty', async () => {
  const dir = tmp()
  await mkdir(join(dir, 'hidden'))
  await fill(join(dir, 'hidden/big'), 2 * MB)
  await chmod(join(dir, 'hidden'), 0o000)
  try {
    const m = await measure([dir], ANY)
    expect(m.unreadable).toEqual([join(dir, 'hidden')])
    expect(m.bytes).toBeLessThan(MB)
  } finally {
    await chmod(join(dir, 'hidden'), 0o700)
  }
})

it('reads factory.workspace_gb, and refuses what is no size', () => {
  expect(workspaceGbSetting(undefined)).toBe(10)
  expect(workspaceGbSetting(null)).toBe(10)
  expect(workspaceGbSetting(25)).toBe(25)
  expect(workspaceGbSetting(0.5)).toBe(0.5)
  for (const bad of [0, -1, '10', Number.NaN, Number.POSITIVE_INFINITY, true, {}])
    expect(() => workspaceGbSetting(bad)).toThrow('factory.workspace_gb must be a positive number')
})

const waitFor = async (done: () => boolean, ms = 3000) => {
  const until = Date.now() + ms
  while (!done() && Date.now() < until) await new Promise((r) => setTimeout(r, 10))
}

it('tells whoever watches once, with the reason, when a directory grows past its limit', async () => {
  const dir = tmp()
  const said: string[] = []
  const stop = watchDisk([dir], (why) => said.push(why), { gb: 1 / 1024, every_ms: 20 })
  // under the limit nothing is said, however often it is measured
  await fill(join(dir, 'small'), 256 * 1024)
  await new Promise((r) => setTimeout(r, 120))
  expect(said).toEqual([])
  await fill(join(dir, 'large'), 2 * MB)
  await waitFor(() => said.length > 0)
  await new Promise((r) => setTimeout(r, 80))
  expect(said).toEqual([
    `its workspace holds more than ${1 / 1024} GB, the most it may (factory.workspace_gb in tiller.yaml).`,
  ])
  stop()
  // too many files, whatever their size: each takes an inode
  const many = tmp()
  for (let i = 0; i < 80; i++) await writeFile(join(many, `f${i}`), '')
  const files: string[] = []
  const stopFiles = watchDisk([many], (why) => files.push(why), { entries: 50, every_ms: 20 })
  await waitFor(() => files.length > 0)
  expect(files).toEqual([
    `its workspace holds more than 50 files and directories, the most it may.${FIRST}`,
  ])
  stopFiles()
  // stopped: nothing is said any more, and nothing to watch is nothing
  const quiet: string[] = []
  const stopQuiet = watchDisk([dir], (why) => quiet.push(why), { gb: 1 / 1024, every_ms: 20 })
  stopQuiet()
  watchDisk([], (why) => quiet.push(why), { every_ms: 1 })()
  await new Promise((r) => setTimeout(r, 80))
  expect(quiet).toEqual([])
})

it.skipIf(isRoot)(
  'a directory the factory cannot read at two checks in a row stops the container as a full one does',
  async () => {
    const dir = tmp()
    await mkdir(join(dir, 'hidden'))
    const said: string[] = []
    const stop = watchDisk([dir], (why) => said.push(why), { every_ms: 30 })
    try {
      // for a moment only (a test that makes one and removes it): nothing is said
      await chmod(join(dir, 'hidden'), 0o000)
      await new Promise((r) => setTimeout(r, 40))
      await chmod(join(dir, 'hidden'), 0o700)
      await new Promise((r) => setTimeout(r, 100))
      expect(said).toEqual([])
      await chmod(join(dir, 'hidden'), 0o000)
      await waitFor(() => said.length > 0)
      expect(said).toEqual([
        'the factory cannot read "hidden" in its workspace, so the workspace\'s size cannot be checked (factory.workspace_gb)',
      ])
    } finally {
      stop()
      await chmod(join(dir, 'hidden'), 0o700)
    }
  },
)

/**
 * What a fake `docker run` does: it ends once it was measured twice, or, with a file `over`,
 * only when it is killed (or the test has long given up).
 */
const RUNS = `i=0
while [ ! -e "$bin/killed" ] && [ "$i" -lt 200 ]; do
  if [ ! -e "$bin/over" ] && [ "$(grep -c . "$bin/asked" 2>/dev/null)" -ge 2 ] 2>/dev/null; then break; fi
  sleep 0.05; i=$((i+1))
done`

it('docker: a container whose workspace grows past the limit is killed, and the result says why', async () => {
  // a `docker` whose container runs until it is killed; `docker kill` ends it
  const bin = tempDir('tiller-fake-docker-')
  const killed = join(bin, 'killed')
  const asked = join(bin, 'asked')
  await writeFile(
    join(bin, 'docker'),
    `#!/bin/sh
bin="${bin}"
if [ "$1" = kill ]; then echo "$2" >> "${killed}"; exit 0; fi
# what the container wrote to its own filesystem: little, unless \`layer\` says how much
if [ "$1" = inspect ]; then echo "$*" >> "${asked}"; cat "${bin}/layer" 2>/dev/null || echo 8192; exit 0; fi
echo started; echo "from the agent" >&2
${RUNS}
[ -e "${killed}" ] && exit 137
exit 0
`,
  )
  await chmod(join(bin, 'docker'), 0o755)
  const ws = tmp()
  const prompt = tmp()
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  try {
    const sandbox = new DockerSandbox({ disk: { gb: 1 / 1024, every_ms: 20 } })
    const req = {
      image: 'i',
      cmd: ['x'],
      mounts: [
        { host: ws, container: '/workspace' },
        // what it cannot write is not its to fill: not measured
        { host: prompt, container: '/tiller', readonly: true },
      ],
      limits: { timeout_s: 30 },
    }
    await fill(join(prompt, 'large'), 4 * MB)
    // within the limit it runs to its end
    const fine = await sandbox.exec(req)
    expect(fine).toMatchObject({ exitCode: 0, timedOut: false, stdout: 'started\n' })
    expect(fine.stopped).toBeUndefined()
    await fill(join(ws, 'core.dump'), 2 * MB)
    await writeFile(join(bin, 'over'), '')
    const res = await sandbox.exec(req)
    const why = `its workspace holds more than ${1 / 1024} GB, the most it may (factory.workspace_gb in tiller.yaml).${FIRST}`
    expect(res.stopped).toBe(why)
    expect(res.exitCode).toBe(137)
    expect(res.timedOut).toBe(false)
    // what the container wrote is kept, and the reason is the last line of its error output
    expect(res.stderr).toBe(`from the agent\ntiller: the container was stopped: ${why}\n`)
    expect((await readFile(killed, 'utf8')).trim()).toMatch(/^codetiller-/)
  } finally {
    process.env.PATH = path
  }
})

it('kubernetes: a pod whose workspace grows past the limit is removed, and the result says why', async () => {
  const home = tmp()
  const calls: string[] = []
  // a pod that never ends by itself, only when it is removed
  const api: KubeApi = {
    async call(method, path) {
      const removed = calls.some((c) => c.startsWith('DELETE'))
      calls.push(`${method} ${path.split('/').slice(5).join('/').split('?')[0]}`)
      if (removed) return { status: 404, body: {} }
      return method === 'GET'
        ? { status: 200, body: { status: { phase: 'Running' } } }
        : { status: 201, body: {} }
    },
  }
  const sandbox = new KubernetesSandbox({
    api,
    namespace: 'ns',
    home,
    claim: 'tiller-home',
    poll_ms: 10,
    disk: { gb: 1 / 1024, every_ms: 20 },
  })
  const ws = join(home, '.cache/work/task-1')
  await mkdir(ws, { recursive: true })
  await fill(join(ws, 'core.dump'), 2 * MB)
  const res = await sandbox.exec({
    image: 'i',
    cmd: ['x'],
    mounts: [{ host: ws, container: '/workspace' }],
    limits: { timeout_s: 30 },
  })
  const why = `its workspace holds more than ${1 / 1024} GB, the most it may (factory.workspace_gb in tiller.yaml).${FIRST}`
  expect(res).toMatchObject({ exitCode: 137, timedOut: false, stopped: why })
  expect(res.stderr).toBe(`tiller: the container was stopped: ${why}`)
  expect(calls.at(-2)).toMatch(/^DELETE pods\/tiller-/)
})

it('kubernetes: what a pod prints is counted with its workspace: it is written to the claim', async () => {
  const home = tmp()
  let removed = false
  const api: KubeApi = {
    async call(method) {
      if (method === 'DELETE') removed = true
      if (removed) return { status: 404, body: {} }
      if (method === 'GET') return { status: 200, body: { status: { phase: 'Running' } } }
      // the pod prints 2 MB at once
      const io = join(home, '.cache', 'io')
      for (const pod of await readdir(io)) await fill(join(io, pod, 'stdout'), 2 * MB)
      return { status: 201, body: {} }
    },
  }
  const sandbox = new KubernetesSandbox({
    api,
    namespace: 'ns',
    home,
    claim: 'tiller-home',
    poll_ms: 10,
    disk: { gb: 1 / 1024, every_ms: 20 },
  })
  const res = await sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s: 3 } })
  expect(res).toMatchObject({ exitCode: 137, timedOut: false })
  expect(res.stopped).toContain('its workspace holds more than')
})

it('kubernetes: a pod may write so much outside its mounts, and is scheduled for less', async () => {
  const api: KubeApi = { call: async () => ({ status: 200, body: {} }) }
  const pod = (ephemeralStorage?: string) =>
    (
      new KubernetesSandbox({
        api,
        namespace: 'ns',
        home: '/h',
        claim: 'c',
        ephemeralStorage,
      }).podFor({ image: 'i', cmd: ['x'], limits: { timeout_s: 60 } }, 'p') as {
        spec: { containers: { resources: Record<string, Record<string, string>> }[] }
      }
    ).spec.containers[0]?.resources
  expect(pod()?.limits?.['ephemeral-storage']).toBe('10Gi')
  // a request of its own: without one the limit would be what a node must have free
  expect(pod()?.requests?.['ephemeral-storage']).toBe('256Mi')
  expect(pod('2Gi')?.limits?.['ephemeral-storage']).toBe('2Gi')
})

it('an agent run that was stopped for its workspace fails with that reason, not as a time limit', async () => {
  const why =
    'its workspace holds more than 10 GB, the most it may (factory.workspace_gb in tiller.yaml).'
  const stopped: ExecResult = {
    exitCode: 137,
    timedOut: false,
    stdout: '',
    stderr: `tiller: the container was stopped: ${why}\n`,
    duration_s: 12,
    stopped: why,
  }
  const sandbox: Sandbox = { exec: async () => stopped }
  const config = {
    name: 'default',
    harness: 'claude-code',
    model: 'claude-sonnet-5-5',
    skills: [],
    prompt_template: 'p',
    limits: { max_turns: 10, timeout_s: 60, budget_usd: 1 },
  } as Config
  const input = { sandbox, image: 'i', workspace: '/w', promptFile: '/p', config, env: {} }
  for (const agent of [
    await new ClaudeCodeAdapter().run(input),
    await new OpenCodeAdapter().run({
      ...input,
      config: { ...config, harness: 'opencode', model: 'qwen3-coder:30b' },
      env: { ANTHROPIC_BASE_URL: 'http://tiller-gateway:8080', ANTHROPIC_API_KEY: 'tiller-run-x' },
    }),
  ]) {
    expect(agent.exit).toBe('error')
    expect(agent.limit).toBe(`stopped: ${why}`)
    const said = `the run's container was stopped: ${why}`
    expect(limitHit(agent, config.limits)).toBe(said)
    expect(agentFailure(agent, config.limits)).toBe(said)
  }
  // the limits of the agent config read as before
  expect(limitHit({ exit: 'error', limit: 'max_turns' }, config.limits)).toContain('turn limit')
  expect(limitHit({ exit: 'error' }, config.limits)).toBeUndefined()
})

it('a path too long to name is skipped, and files that vanish mid-walk are nothing', {
  timeout: 30_000,
}, async () => {
  const dir = tmp()
  await fill(join(dir, 'kept'), MB)
  // deeper than the system takes as one path: made step by step, as a container would
  const seg = 'd'.repeat(200)
  let deep = dir
  const { execFileSync } = await import('node:child_process')
  execFileSync('sh', [
    '-c',
    `cd "$1" && i=0; while [ $i -lt 30 ]; do mkdir ${seg} && cd ${seg} || exit 0; i=$((i+1)); done; echo x > f`,
    'sh',
    dir,
  ])
  for (let i = 0; i < 30; i++) deep = join(deep, seg)
  expect(deep.length).toBeGreaterThan(4096)
  const m = await measure([dir], ANY)
  // not unreadable, not a failed walk: nothing that stops a container
  expect(m.unreadable).toEqual([])
  expect(m.failed).toBeUndefined()
  expect(m.bytes).toBeGreaterThanOrEqual(MB)
  // a root that is a file, and one that is not there
  const one = await measure([join(dir, 'kept'), join(dir, 'gone')], ANY)
  expect(one).toMatchObject({ entries: 1, unreadable: [] })
  expect(one.failed).toBeUndefined()
})

it('only the same path unreadable twice in a row stops a container; a failed walk says nothing', async () => {
  const walk = (over: Partial<Measured>): Measured => ({
    bytes: 0,
    entries: 1,
    unreadable: [],
    took_ms: 1,
    ...over,
  })
  const run = async (walks: Partial<Measured>[], ms = 150) => {
    const said: string[] = []
    let i = 0
    const stop = watchDisk(['/w'], (why) => said.push(why), {
      every_ms: 5,
      measure: async () => walk(walks[Math.min(i++, walks.length - 1)] as Partial<Measured>),
    })
    await new Promise((r) => setTimeout(r, ms))
    stop()
    return said
  }
  // a build that makes and removes private directories: another path every time
  expect(
    await run([{ unreadable: ['/w/a'] }, { unreadable: ['/w/b'] }, { unreadable: ['/w/c'] }, {}]),
  ).toEqual([])
  // the factory itself out of file handles, an I/O error, a stale handle storm: no verdict,
  // however often
  expect(await run([{ failed: 'EMFILE' }, { failed: 'EIO' }, { failed: 'EMFILE' }])).toEqual([])
  // the same directory, closed to the factory at two checks in a row
  expect(
    await run([{}, { unreadable: ['/w/hidden'] }, { unreadable: ['/w/x', '/w/hidden'] }]),
  ).toEqual([
    'the factory cannot read "hidden" in its workspace, so the workspace\'s size cannot be checked (factory.workspace_gb)',
  ])
  // a failed walk between the two does not clear what was seen before it
  expect(
    await run([{ unreadable: ['/w/hidden'] }, { failed: 'EMFILE' }, { unreadable: ['/w/hidden'] }]),
  ).toHaveLength(1)
  // readable in between: it starts again
  expect(await run([{ unreadable: ['/w/hidden'] }, {}, { unreadable: ['/w/hidden'] }, {}])).toEqual(
    [],
  )
  // over the limit after the first check: said without the note about the checkout
  expect(await run([{}, { over: 'bytes' }])).toEqual([
    'its workspace holds more than 10 GB, the most it may (factory.workspace_gb in tiller.yaml).',
  ])
  expect((await run([{ over: 'bytes' }]))[0]).toContain('It was so at the first check')
})

it('a slow walk is followed by a longer rest: it stays a tenth of the time at most', async () => {
  expect(nextCheckMs(30_000, 400)).toBe(30_000)
  expect(nextCheckMs(30_000, 6_000)).toBe(60_000)
  expect(nextCheckMs(30_000, 60_000)).toBe(600_000)
  // a walk that takes 40 ms is not started every 5 ms
  let walks = 0
  const stop = watchDisk(['/w'], () => {}, {
    every_ms: 5,
    measure: async () => {
      walks++
      return { bytes: 0, entries: 1, unreadable: [], took_ms: 40 }
    },
  })
  await new Promise((r) => setTimeout(r, 450))
  stop()
  expect(walks).toBeLessThanOrEqual(2)
  expect(walks).toBeGreaterThanOrEqual(1)
})

it('reads factory.container_gb, and says it as a quantity for a pod', () => {
  expect(containerGbSetting(undefined)).toBe(10)
  expect(containerGbSetting(4)).toBe(4)
  for (const bad of [0, -1, '10', Number.NaN, true])
    expect(() => containerGbSetting(bad)).toThrow('factory.container_gb must be a positive number')
  expect(gbQuantity(10)).toBe('10Gi')
  expect(gbQuantity(0.5)).toBe('512Mi')
  expect(gbQuantity(2.5)).toBe('2560Mi')
})

it("a container's own filesystem past its limit stops it; a size that cannot be asked says nothing", async () => {
  const GiB = 1024 ** 3
  const run = async (sizes: (number | undefined | Error)[], dirs: string[] = []) => {
    const said: string[] = []
    let i = 0
    const stop = watchDisk(
      dirs,
      (why) => said.push(why),
      {
        every_ms: 5,
        container_gb: 2,
        measure: async () => ({ bytes: 0, entries: 1, unreadable: [], took_ms: 1 }),
      },
      async () => {
        const size = sizes[Math.min(i++, sizes.length - 1)]
        if (size instanceof Error) throw size
        return size
      },
    )
    await new Promise((r) => setTimeout(r, 120))
    stop()
    return said
  }
  const why =
    'its own filesystem (what it wrote outside its workspace, /tmp included) holds more than 2 GB, the most it may (factory.container_gb in tiller.yaml).'
  // a container without a writable mount (a test run on a read-only tree) is watched all the same
  expect(await run([8192, GiB, 3 * GiB])).toEqual([why])
  expect(await run([8192, GiB, 3 * GiB], ['/w'])).toEqual([why])
  // at the limit, not over it
  expect(await run([2 * GiB])).toEqual([])
  // docker does not answer, or the container is not there (yet, or any more): no verdict
  expect(await run([undefined, new Error('docker is away'), undefined])).toEqual([])
})

it('docker: a container that fills its own filesystem is killed, and the result says why', async () => {
  const bin = tempDir('tiller-fake-docker-')
  const killed = join(bin, 'killed')
  const asked = join(bin, 'asked')
  await writeFile(
    join(bin, 'docker'),
    `#!/bin/sh
bin="${bin}"
if [ "$1" = kill ]; then echo "$2" >> "${killed}"; exit 0; fi
if [ "$1" = inspect ]; then echo "$*" >> "${asked}"; cat "${bin}/layer"; exit 0; fi
${RUNS}
[ -e "${killed}" ] && exit 137
exit 0
`,
  )
  await chmod(join(bin, 'docker'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  try {
    const sandbox = new DockerSandbox({ disk: { container_gb: 0.25, every_ms: 20 } })
    // no writable mount at all: verification on a read-only tree, a probe
    const req = { image: 'i', cmd: ['x'], network: 'none', limits: { timeout_s: 30 } }
    // 200 MB of 256: it runs to its end
    await writeFile(join(bin, 'layer'), `${200 * MB}\n`)
    const fine = await sandbox.exec(req)
    expect(fine.exitCode).toBe(0)
    expect(fine.stopped).toBeUndefined()
    // as docker is asked: the size of the container's writable layer, by the container's name
    expect((await readFile(asked, 'utf8')).split('\n')[0]).toMatch(
      /^inspect --size -f \{\{\.SizeRw\}\} codetiller-/,
    )
    await writeFile(join(bin, 'layer'), `${300 * MB}\n`)
    await writeFile(join(bin, 'over'), '')
    const res = await sandbox.exec(req)
    const why =
      'its own filesystem (what it wrote outside its workspace, /tmp included) holds more than 0.25 GB, the most it may (factory.container_gb in tiller.yaml).'
    expect(res).toMatchObject({ exitCode: 137, timedOut: false, stopped: why })
    expect(res.stderr).toBe(`tiller: the container was stopped: ${why}\n`)
    expect((await readFile(killed, 'utf8')).trim()).toMatch(/^codetiller-/)
  } finally {
    process.env.PATH = path
  }
})

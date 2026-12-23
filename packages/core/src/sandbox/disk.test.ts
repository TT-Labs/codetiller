import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { agentFailure, limitHit } from '../agents/agent.js'
import { ClaudeCodeAdapter } from '../agents/claude-code.js'
import { OpenCodeAdapter } from '../agents/opencode.js'
import type { Config } from '../config/config.js'
import { type Measured, measure, nextCheckMs, watchDisk, workspaceGbSetting } from './disk.js'
import { type KubeApi, KubernetesSandbox } from './kubernetes.js'
import { DockerSandbox, type ExecResult, type Sandbox } from './sandbox.js'

// A container must not fill the disk the factory lives on: what it can write there is measured
// while it runs, and past the limit it is stopped. On real files; the container is a stand-in.
const MB = 1024 * 1024
const GB = 1024 * MB
const ANY = { bytes: 1000 * GB, entries: 1_000_000 }
const tmp = () => mkdtemp(join(tmpdir(), 'tiller-disk-'))
const fill = (path: string, bytes: number) => writeFile(path, Buffer.alloc(bytes, 1))
const isRoot = process.getuid?.() === 0
/** what a container that is over the limit when it is first looked at is told besides */
const FIRST =
  ' It was so at the first check: when the checkout alone is that large, the limit is too low for this repository.'

it('measures what a directory holds on disk, without following a link out of it', async () => {
  const dir = await tmp()
  const outside = await tmp()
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
  const dir = await tmp()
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
  const dir = await tmp()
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
  const dir = await tmp()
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
  const many = await tmp()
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
    const dir = await tmp()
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

it('docker: a container whose workspace grows past the limit is killed, and the result says why', async () => {
  // a `docker` whose container runs until it is killed; `docker kill` ends it
  const bin = await mkdtemp(join(tmpdir(), 'tiller-fake-docker-'))
  const killed = join(bin, 'killed')
  await writeFile(
    join(bin, 'docker'),
    `#!/bin/sh
if [ "$1" = kill ]; then echo "$2" >> "${killed}"; exit 0; fi
echo started; echo "from the agent" >&2
i=0; while [ ! -e "${killed}" ] && [ "$i" -lt 20 ]; do sleep 0.05; i=$((i+1)); done
[ -e "${killed}" ] && exit 137
exit 0
`,
  )
  await chmod(join(bin, 'docker'), 0o755)
  const ws = await tmp()
  const prompt = await tmp()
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
    await rm(bin, { recursive: true, force: true })
  }
})

it('kubernetes: a pod whose workspace grows past the limit is removed, and the result says why', async () => {
  const home = await tmp()
  const calls: string[] = []
  // a pod that never ends by itself
  const api: KubeApi = {
    async call(method, path) {
      calls.push(`${method} ${path.split('/').slice(5).join('/').split('?')[0]}`)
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
  expect(calls.at(-1)).toMatch(/^DELETE pods\/tiller-/)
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
  const dir = await tmp()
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
  await rm(dir, { recursive: true, force: true }).catch(() => {})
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

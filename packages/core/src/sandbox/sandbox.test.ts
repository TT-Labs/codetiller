import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { DockerSandbox } from './sandbox.js'

it('builds docker args with limits, env by name only', () => {
  const args = new DockerSandbox().buildArgs(
    {
      image: 'codetiller/hono',
      cmd: ['echo', 'hi'],
      mounts: [{ host: '/tmp/ws', container: '/workspace' }],
      env: { ANTHROPIC_API_KEY: 'secret' },
      limits: { timeout_s: 10 },
    },
    'n',
  )
  expect(args).toContain('--pids-limit')
  expect(args.join(' ')).toContain('--cap-drop ALL --security-opt no-new-privileges')
  expect(args).not.toContain('--cap-add')
  expect(args).toContain('/tmp/ws:/workspace')
  expect(args.join(' ')).not.toContain('secret')
  expect(args.slice(-3)).toEqual(['codetiller/hono', 'echo', 'hi'])
})

it('adds network none when requested', () => {
  const args = new DockerSandbox().buildArgs(
    { image: 'i', cmd: ['x'], network: 'none', limits: { timeout_s: 1 } },
    'n',
  )
  expect(args.join(' ')).toContain('--network none')
})

it('joins a named network and keeps only the capabilities asked for', () => {
  const args = new DockerSandbox().buildArgs(
    {
      image: 'i',
      cmd: ['x'],
      network: 'tiller-agents',
      user: '0:0',
      caps: ['CHOWN'],
      limits: { timeout_s: 1 },
    },
    'n',
  )
  expect(args.join(' ')).toContain('--network tiller-agents')
  expect(args.join(' ')).toContain(
    '--cap-drop ALL --security-opt no-new-privileges --cap-add CHOWN',
  )
})

it("a worker's containers carry its name; other processes' do not", () => {
  const req = { image: 'i', cmd: ['x'], limits: { timeout_s: 1 } }
  expect(new DockerSandbox({ owner: 'abc123' }).buildArgs(req, 'n').join(' ')).toContain(
    '--label tiller.owner=abc123',
  )
  expect(new DockerSandbox().buildArgs(req, 'n')).not.toContain('--label')
})

it('after it stopped its containers a sandbox starts nothing new', async () => {
  const sandbox = new DockerSandbox()
  expect(await sandbox.killAll()).toBe(0)
  await expect(sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s: 1 } })).rejects.toThrow(
    'the factory is shutting down',
  )
})

it('stdout past maxOutput stops the container and the client, and says so', async () => {
  // a `docker` whose container prints without end; `docker kill` is written down
  const dir = await mkdtemp(join(tmpdir(), 'tiller-fake-docker-'))
  const killed = join(dir, 'killed')
  await writeFile(
    join(dir, 'docker'),
    `#!/bin/sh\nif [ "$1" = kill ]; then echo "$2" >> "${killed}"; exit 0; fi\nif [ -n "$FAKE_LINES" ]; then seq "$FAKE_LINES"; exit 0; fi\nwhile :; do echo 0123456789abcdef0123456789abcdef; done\n`,
  )
  await chmod(join(dir, 'docker'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${dir}:${path}`
  try {
    const sandbox = new DockerSandbox()
    const res = await sandbox.exec({
      image: 'i',
      cmd: ['x'],
      maxOutput: 64 * 1024,
      limits: { timeout_s: 30 },
    })
    expect(res.overflow).toBe(true)
    expect(res.exitCode).toBe(137)
    expect(res.timedOut).toBe(false)
    expect(res.stdout.length).toBeLessThanOrEqual(64 * 1024)
    // the container is killed by its name
    await new Promise((r) => setTimeout(r, 200))
    expect((await readFile(killed, 'utf8')).trim()).toMatch(/^codetiller-/)
    // below the limit nothing changes
    const small = await sandbox.exec({
      image: 'i',
      cmd: ['x'],
      env: { FAKE_LINES: '3' },
      maxOutput: 64 * 1024,
      limits: { timeout_s: 30 },
    })
    expect(small).toMatchObject({ exitCode: 0, stdout: '1\n2\n3\n' })
    expect(small.overflow).toBeUndefined()
  } finally {
    process.env.PATH = path
  }
})

it('keeps a bounded part of what a container writes, stdout and stderr each, and lets it run on', async () => {
  // a `docker` whose container writes 1 MB to each, then says it came to its end
  const dir = await mkdtemp(join(tmpdir(), 'tiller-fake-docker-'))
  const done = join(dir, 'done')
  await writeFile(
    join(dir, 'docker'),
    `#!/bin/sh\nhead -c 1048576 /dev/zero | tr '\\0' o\nhead -c 1048576 /dev/zero | tr '\\0' e >&2\necho end > "${done}"\n`,
  )
  await chmod(join(dir, 'docker'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${dir}:${path}`
  try {
    let streamed = 0
    const res = await new DockerSandbox({ maxOutput: 64 * 1024 }).exec({
      image: 'i',
      cmd: ['x'],
      limits: { timeout_s: 30 },
      onStdout: (c) => {
        streamed += c.length
      },
    })
    expect(res.stdout).toBe('o'.repeat(64 * 1024))
    expect(res.stderr).toBe('e'.repeat(64 * 1024))
    expect(streamed).toBe(64 * 1024)
    // not stopped, not an overflow: that is for a request that set its own limit
    expect(res).toMatchObject({ exitCode: 0, timedOut: false })
    expect(res.overflow).toBeUndefined()
    expect(await readFile(done, 'utf8')).toBe('end\n')
    // by default the limit is far above what a run writes
    const whole = await new DockerSandbox().exec({
      image: 'i',
      cmd: ['x'],
      limits: { timeout_s: 30 },
    })
    expect(whole.stdout).toHaveLength(1048576)
    expect(whole.stderr).toHaveLength(1048576)
  } finally {
    process.env.PATH = path
  }
})

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { RepoProfileSchema } from '../profile/profile.js'
import { ensureDeps } from './deps.js'
import { DockerSandbox, type ExecRequest, type Sandbox } from './sandbox.js'

const profile = RepoProfileSchema.parse({
  image: 'i',
  toolchains: [
    {
      lockfile: 'pnpm-lock.yaml',
      setup: 'pnpm install --frozen-lockfile',
      test: 't',
      cache: { volume: 'tiller-pnpm-store', path: '/home/node/.pnpm-store' },
    },
  ],
  parser: 'vitest-json',
})

/** a sandbox whose dependency volume is empty: the marker check fails, so an install follows */
function recorder(access?: Awaited<ReturnType<NonNullable<Sandbox['installAccess']>>>) {
  const requests: ExecRequest[] = []
  const sandbox: Sandbox = {
    exec: async (req) => {
      requests.push(req)
      const cold = req.cmd[0] === 'test'
      return { exitCode: cold ? 1 : 0, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
    },
    ...(access ? { installAccess: async () => access } : {}),
  }
  return { sandbox, requests }
}

const workspace = (lock: string) => {
  const ws = mkdtempSync(join(tmpdir(), 'tiller-deps-'))
  writeFileSync(join(ws, 'pnpm-lock.yaml'), lock)
  return ws
}

it('an install reaches the registry proxy only, with a package store of its repository', async () => {
  const { sandbox, requests } = recorder({
    network: 'tiller-install',
    env: { pnpm_config_registry: 'http://tiller-registry:8081/npm/' },
  })
  const nm = await ensureDeps(sandbox, profile, workspace('lock-a'), 'o/r')
  const install = requests.find((r) => r.cmd.join(' ').includes('pnpm install')) as ExecRequest
  expect(install.network).toBe('tiller-install')
  expect(install.env).toEqual({
    pnpm_config_registry: 'http://tiller-registry:8081/npm/',
    // without it pnpm 12 keeps its store inside the container and the volume stays empty
    pnpm_config_store_dir: '/home/node/.pnpm-store',
  })
  expect(install.volumes).toEqual([
    { name: nm.volumes[0]?.name, container: '/workspace/node_modules' },
    { name: 'tiller-pnpm-store-o-r', container: '/home/node/.pnpm-store' },
  ])
  // the steps around it need no network at all
  expect(requests.filter((r) => r !== install).map((r) => r.network)).toEqual(['none', 'none'])
  // another repository gets another store
  const other = recorder({ network: 'tiller-install', env: {} })
  await ensureDeps(other.sandbox, profile, workspace('lock-b'), 'x/y')
  expect(
    other.requests.find((r) => r.cmd.join(' ').includes('pnpm install'))?.volumes?.[1]?.name,
  ).toBe('tiller-pnpm-store-x-y')
})

it('without a registry proxy the install runs on the open network, as before', async () => {
  const { sandbox, requests } = recorder()
  await ensureDeps(sandbox, profile, workspace('lock-c'), 'o/r')
  const install = requests.find((r) => r.cmd.join(' ').includes('pnpm install')) as ExecRequest
  expect(install.network).toBeUndefined()
  expect(install.env).toEqual({ pnpm_config_store_dir: '/home/node/.pnpm-store' })
})

it('dependencies can live anywhere: a venv, a module cache, and a second language with its own install', async () => {
  const poly = RepoProfileSchema.parse({
    image: 'i',
    toolchains: [
      {
        lockfile: 'go.sum',
        setup: 'go mod download',
        test: 't',
        deps: ['/home/node/go/pkg/mod'],
      },
    ],
    parser: 'go-test-json',
    suites: [
      {
        name: 'api tests',
        test: 'cd api && .venv/bin/pytest --junitxml={{out}}',
        parser: 'junit-xml',
        lockfile: 'api/requirements.txt',
        setup: 'cd api && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt',
        deps: ['api/.venv', 'api/.tools'],
        cache: { volume: 'tiller-pip-cache', path: '/home/node/.cache/pip' },
      },
      // a suite without an install of its own shares what is there
      { name: 'lint', test: 'x', parser: 'junit-xml' },
    ],
  })
  const { sandbox, requests } = recorder({ network: 'tiller-install', env: {} })
  const ws = mkdtempSync(join(tmpdir(), 'tiller-deps-'))
  writeFileSync(join(ws, 'go.sum'), 'sum')
  mkdirSync(join(ws, 'api'))
  writeFileSync(join(ws, 'api', 'requirements.txt'), 'pytest')
  const nm = await ensureDeps(sandbox, poly, ws, 'o/r')
  expect(nm.volumes.map((v) => [v.container, v.readonly])).toEqual([
    ['/home/node/go/pkg/mod', true],
    ['/workspace/api/.venv', true],
    ['/workspace/api/.tools', true],
  ])
  // names: per lockfile content, the suite's carry its name, further paths a suffix
  expect(nm.volumes[0]?.name).toMatch(/^tiller-deps-o-r-[0-9a-f]{12}$/)
  expect(nm.volumes[1]?.name).toMatch(/^tiller-deps-o-r-[0-9a-f]{12}-api_tests$/)
  expect(nm.volumes[2]?.name).toMatch(/^tiller-deps-o-r-[0-9a-f]{12}-api_tests-[0-9a-f]{6}$/)
  // nothing JS here: no scratch dirs, and no pnpm setting
  expect(nm.scratch).toEqual([])
  const installs = requests.filter((r) => r.network === 'tiller-install')
  expect(installs.map((r) => r.cmd.at(-1)?.replace(/^.* && \(/, '('))).toEqual([
    '(go mod download) && touch /home/node/go/pkg/mod/.tiller-ready-v2',
    '(cd api && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt) && touch /workspace/api/.venv/.tiller-ready-v2',
  ])
  expect(installs[0]?.env).toEqual({})
  expect(installs[1]?.volumes?.at(-1)).toEqual({
    name: 'tiller-pip-cache-o-r',
    container: '/home/node/.cache/pip',
  })
  // the cache volume is given to the node user like the dependency volumes
  const chown = requests.find(
    (r) => r.cmd[0] === 'chown' && r.volumes?.some((v) => v.name === nm.volumes[1]?.name),
  )
  expect(chown?.volumes?.map((v) => v.name)).toEqual([
    nm.volumes[1]?.name,
    nm.volumes[2]?.name,
    'tiller-pip-cache-o-r',
  ])
  expect(chown?.cmd).toEqual(['chown', '1000:1000', '/own/0', '/own/1', '/own/2'])
  // a profile that installs the same lockfile somewhere else gets volumes of its own
  const moved = RepoProfileSchema.parse({
    ...poly,
    toolchains: [{ ...poly.toolchains[0], deps: ['/home/node/go/pkg/mod', 'vendor'] }],
  })
  const again = await ensureDeps(recorder().sandbox, moved, ws, 'o/r')
  expect(again.volumes[0]?.name).not.toBe(nm.volumes[0]?.name)
  // a suite whose lockfile is not in this commit is not installed
  const later = recorder({ network: 'tiller-install', env: {} })
  const bare = mkdtempSync(join(tmpdir(), 'tiller-deps-'))
  writeFileSync(join(bare, 'go.sum'), 'other')
  expect((await ensureDeps(later.sandbox, poly, bare, 'o/r')).volumes).toHaveLength(1)
})

it('on docker every fresh volume is handed to uid 1000 by a root container with CHOWN alone', async () => {
  const two = RepoProfileSchema.parse({
    ...profile,
    toolchains: [{ ...profile.toolchains[0], deps: ['node_modules', 'packages/a/node_modules'] }],
  })
  const { sandbox, requests } = recorder()
  const nm = await ensureDeps(sandbox, two, workspace('lock-chown'), 'o/r')
  const chown = requests.find((r) => r.cmd[0] === 'chown') as ExecRequest
  expect(chown.user).toBe('0:0')
  expect(chown.caps).toEqual(['CHOWN'])
  const fresh = [
    ...nm.volumes.map(({ name, container }) => ({ name, container })),
    { name: 'tiller-pnpm-store-o-r', container: '/home/node/.pnpm-store' },
  ]
  // no workspace: root without DAC_OVERRIDE cannot traverse a 0700 export to the mount points
  // below it. Each volume at a path of its own, outside /workspace, and chowned there.
  expect(chown.mounts ?? []).toEqual([])
  expect(chown.volumes?.map((v) => v.name)).toEqual(fresh.map((v) => v.name))
  for (const v of chown.volumes ?? []) expect(v.container).not.toMatch(/^\/workspace(\/|$)/)
  expect(new Set(chown.volumes?.map((v) => v.container)).size).toBe(fresh.length)
  expect(chown.cmd).toEqual([
    'chown',
    '1000:1000',
    ...(chown.volumes ?? []).map((v) => v.container),
  ])
  // and the install runs as the sandbox user, after a check that each one is writable
  const install = requests.at(-1) as ExecRequest
  expect(install.user).toBeUndefined()
  expect(install.volumes).toEqual(fresh)
  for (const v of fresh) expect(install.cmd.at(-1)).toContain(`test -w '${v.container}'`)
  // docker's arguments for it: root, every capability dropped but CHOWN
  const args = new DockerSandbox().buildArgs(chown, 'n').join(' ')
  expect(args).toContain('--user 0:0')
  expect(args).toContain('--cap-drop ALL --security-opt no-new-privileges --cap-add CHOWN')
  expect(args).not.toContain(':/workspace')
  for (const v of chown.volumes ?? []) expect(args).toContain(`-v ${v.name}:${v.container} `)
})

it('a failing chown stops before the install, naming the volumes', async () => {
  const requests: ExecRequest[] = []
  const sandbox: Sandbox = {
    exec: async (req) => {
      requests.push(req)
      const failed = req.cmd[0] === 'test' || req.cmd[0] === 'chown'
      const stderr = req.cmd[0] === 'chown' ? 'chown: Operation not permitted' : ''
      return { exitCode: failed ? 1 : 0, timedOut: false, stdout: '', stderr, duration_s: 0 }
    },
  }
  await expect(ensureDeps(sandbox, profile, workspace('lock-denied'), 'o/r')).rejects.toThrow(
    /could not hand volume tiller-deps-o-r-[0-9a-f]{12} \(\/workspace\/node_modules\), volume tiller-pnpm-store-o-r \(\/home\/node\/.pnpm-store\) to uid 1000: chown exited 1: chown: Operation not permitted/,
  )
  expect(requests.map((r) => r.cmd[0])).toEqual(['test', 'chown'])
})

it('a volume still not writable at install time is reported by name, not as the install failing', async () => {
  const sandbox: Sandbox = {
    exec: async (req) => {
      if (req.cmd[0] === 'test')
        return { exitCode: 1, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
      if (req.cmd[0] === 'chown')
        return { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
      // run the install's own check, with the first volume not writable
      const script = (req.cmd.at(-1) as string).split(' && (')[0] as string
      const res = spawnSync(
        'sh',
        // `test -w` fails for the first volume, whoever runs the tests
        ['-c', script.replace('test -w', 'false')],
        {
          encoding: 'utf8',
        },
      )
      return {
        exitCode: res.status,
        timedOut: false,
        stdout: res.stdout,
        stderr: res.stderr,
        duration_s: 0,
      }
    },
  }
  await expect(ensureDeps(sandbox, profile, workspace('lock-unwritable'), 'o/r')).rejects.toThrow(
    /^deps: volume tiller-deps-o-r-[0-9a-f]{12} \(\/workspace\/node_modules\) is not writable by uid 1000/,
  )
})

it('an install is granted the Go modules of its profile, and nothing of Go without them', async () => {
  const asked: unknown[] = []
  const sandboxOf = () => {
    const { sandbox, requests } = recorder()
    sandbox.installAccess = async (grant) => {
      asked.push(grant)
      const go = grant?.go ? 'tiller-install-x/' : ''
      return { network: 'tiller-install', env: { GOPROXY: `http://tiller-registry:8081/go/${go}` } }
    }
    return { sandbox, requests }
  }
  const go = RepoProfileSchema.parse({
    image: 'i',
    toolchains: [
      { lockfile: 'go.sum', setup: 'go mod download', test: 't', deps: ['/go/pkg/mod'] },
    ],
    parser: 'go-test-json',
  })
  const ws = mkdtempSync(join(tmpdir(), 'tiller-deps-'))
  writeFileSync(join(ws, 'go.sum'), 'sum-a')
  // the list the factory read from git at the base commit goes to the proxy as it is
  const granted = sandboxOf()
  await ensureDeps(granted.sandbox, { ...go, goModules: ['golang.org/x/text'] }, ws, 'o/go')
  expect(asked).toEqual([{ go: ['golang.org/x/text'] }])
  const install = granted.requests.find((r) => r.cmd.join(' ').includes('go mod download'))
  expect(install?.env?.GOPROXY).toBe('http://tiller-registry:8081/go/tiller-install-x/')
  // no list (a profile nobody read the base commit for): no grant, whatever the workspace holds
  writeFileSync(join(ws, 'go.sum'), 'sum-b')
  writeFileSync(join(ws, 'go.mod'), 'module m\nrequire evil.tld/x v1.0.0\n')
  const plain = sandboxOf()
  await ensureDeps(plain.sandbox, go, ws, 'o/go')
  expect(asked[1]).toBeUndefined()
  expect(
    plain.requests.find((r) => r.cmd.join(' ').includes('go mod download'))?.env?.GOPROXY,
  ).toBe('http://tiller-registry:8081/go/')
  // a repository without Go
  const js = sandboxOf()
  await ensureDeps(js.sandbox, profile, workspace('lock-go'), 'o/js')
  expect(asked[2]).toBeUndefined()
})

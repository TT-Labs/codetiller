import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { RepoProfileSchema } from '../profile/profile.js'
import { pipeAt } from '../util/pipe.testing.js'
import { tempDir } from '../util/temp-dir.testing.js'
import { ensureDeps, RUN_PREFIX, repoSlug, setupCopiesSources, setupEcosystems } from './deps.js'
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

const workspace = (lock: string, files: Record<string, string> = {}) => {
  const ws = mkdtempSync(join(tmpdir(), 'tiller-deps-'))
  writeFileSync(join(ws, 'pnpm-lock.yaml'), lock)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(ws, path, '..'), { recursive: true })
    writeFileSync(join(ws, path), text)
  }
  return ws
}

/** a docker host in small: a volume is ready once an install ran into it */
function host() {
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
  return { sandbox, installs, volumes: ready }
}
const BASE = { base: true }
const noLog = () => {}
const pkg = (o: object) => JSON.stringify({ name: 'app', ...o })

it('an install reaches the registry proxy only, with a package store of its repository', async () => {
  const { sandbox, requests } = recorder({
    network: 'tiller-install',
    env: { pnpm_config_registry: 'http://tiller-registry:8081/npm/' },
  })
  const nm = await ensureDeps(sandbox, profile, workspace('lock-a'), 'o/r', noLog, BASE)
  const install = requests.find((r) => r.cmd.join(' ').includes('pnpm install')) as ExecRequest
  expect(install.network).toBe('tiller-install')
  expect(install.env).toEqual({
    pnpm_config_registry: 'http://tiller-registry:8081/npm/',
    // without it pnpm 12 keeps its store inside the container and the volume stays empty
    pnpm_config_store_dir: '/home/node/.pnpm-store',
  })
  expect(install.volumes).toEqual([
    { name: nm.volumes[0]?.name, container: '/workspace/node_modules' },
    { name: 'tiller-pnpm-store-o_.r', container: '/home/node/.pnpm-store' },
  ])
  // the steps around it need no network at all
  expect(requests.filter((r) => r !== install).map((r) => r.network)).toEqual(['none', 'none'])
  // another repository gets another store
  const other = recorder({ network: 'tiller-install', env: {} })
  await ensureDeps(other.sandbox, profile, workspace('lock-b'), 'x/y', noLog, BASE)
  expect(
    other.requests.find((r) => r.cmd.join(' ').includes('pnpm install'))?.volumes?.[1]?.name,
  ).toBe('tiller-pnpm-store-x_.y')
})

it('without a registry proxy the install runs on the open network, as before', async () => {
  const { sandbox, requests } = recorder()
  await ensureDeps(sandbox, profile, workspace('lock-c'), 'o/r', noLog, BASE)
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
  const nm = await ensureDeps(sandbox, poly, ws, 'o/r', noLog, BASE)
  expect(nm.volumes.map((v) => [v.container, v.readonly])).toEqual([
    ['/home/node/go/pkg/mod', true],
    ['/workspace/api/.venv', true],
    ['/workspace/api/.tools', true],
  ])
  // names: per lockfile content, the suite's carry its name, further paths a suffix
  expect(nm.volumes[0]?.name).toMatch(/^tiller-deps-o_\.r-[0-9a-f]{12}$/)
  expect(nm.volumes[1]?.name).toMatch(/^tiller-deps-o_\.r-[0-9a-f]{12}-api_tests$/)
  expect(nm.volumes[2]?.name).toMatch(/^tiller-deps-o_\.r-[0-9a-f]{12}-api_tests-[0-9a-f]{6}$/)
  // nothing JS here: no scratch dirs, and no pnpm setting
  expect(nm.scratch).toEqual([])
  const installs = requests.filter((r) => r.network === 'tiller-install')
  expect(installs.map((r) => r.cmd.at(-1)?.replace(/^.* && \(/, '('))).toEqual([
    '(go mod download) && touch /home/node/go/pkg/mod/.tiller-ready-v2',
    '(cd api && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt) && touch /workspace/api/.venv/.tiller-ready-v2',
  ])
  expect(installs[0]?.env).toEqual({})
  expect(installs[1]?.volumes?.at(-1)).toEqual({
    name: 'tiller-pip-cache-o_.r',
    container: '/home/node/.cache/pip',
  })
  // the cache volume is given to the node user like the dependency volumes
  const chown = requests.find(
    (r) => r.cmd[0] === 'chown' && r.volumes?.some((v) => v.name === nm.volumes[1]?.name),
  )
  expect(chown?.volumes?.map((v) => v.name)).toEqual([
    nm.volumes[1]?.name,
    nm.volumes[2]?.name,
    'tiller-pip-cache-o_.r',
  ])
  expect(chown?.cmd).toEqual(['chown', '1000:1000', '/own/0', '/own/1', '/own/2'])
  // a profile that installs the same lockfile somewhere else gets volumes of its own
  const moved = RepoProfileSchema.parse({
    ...poly,
    toolchains: [{ ...poly.toolchains[0], deps: ['/home/node/go/pkg/mod', 'vendor'] }],
  })
  const again = await ensureDeps(recorder().sandbox, moved, ws, 'o/r', noLog, BASE)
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
  const nm = await ensureDeps(sandbox, two, workspace('lock-chown'), 'o/r', noLog, BASE)
  const chown = requests.find((r) => r.cmd[0] === 'chown') as ExecRequest
  expect(chown.user).toBe('0:0')
  expect(chown.caps).toEqual(['CHOWN'])
  const fresh = [
    ...nm.volumes.map(({ name, container }) => ({ name, container })),
    { name: 'tiller-pnpm-store-o_.r', container: '/home/node/.pnpm-store' },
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
  await expect(
    ensureDeps(sandbox, profile, workspace('lock-denied'), 'o/r', noLog, BASE),
  ).rejects.toThrow(
    /could not hand volume tiller-deps-o_\.r-[0-9a-f]{12} \(\/workspace\/node_modules\), volume tiller-pnpm-store-o_.r \(\/home\/node\/.pnpm-store\) to uid 1000: chown exited 1: chown: Operation not permitted/,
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
  await expect(
    ensureDeps(sandbox, profile, workspace('lock-unwritable'), 'o/r', noLog, BASE),
  ).rejects.toThrow(
    /^deps: volume tiller-deps-o_\.r-[0-9a-f]{12} \(\/workspace\/node_modules\) is not writable by uid 1000/,
  )
})

it('an install is granted the Go modules of its profile, and nothing of Go without them', async () => {
  const asked: unknown[] = []
  const closed: number[] = []
  const sandboxOf = () => {
    const { sandbox, requests } = recorder()
    sandbox.installAccess = async (grant) => {
      asked.push(grant)
      const go = grant?.go ? 'tiller-install-x/' : ''
      return {
        network: 'tiller-install',
        env: { GOPROXY: `http://tiller-registry:8081/go/${go}` },
        close: async () => {
          closed.push(requests.length)
        },
      }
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
  // the grant ends with the install, after it ran
  expect(closed).toEqual([granted.requests.length])
  // and with one that failed
  writeFileSync(join(ws, 'go.sum'), 'sum-failing')
  const failing = sandboxOf()
  failing.sandbox.exec = async (req) => ({
    exitCode: req.cmd[0] === 'chown' ? 0 : 1,
    timedOut: false,
    stdout: '',
    stderr: '',
    duration_s: 0,
  })
  await expect(
    ensureDeps(failing.sandbox, { ...go, goModules: ['golang.org/x/text'] }, ws, 'o/go'),
  ).rejects.toThrow(/deps install failed/)
  expect(closed).toHaveLength(2)
  asked.length = 0
  // no list (a profile nobody read the base commit for): no grant, whatever the workspace holds
  writeFileSync(join(ws, 'go.sum'), 'sum-b')
  writeFileSync(join(ws, 'go.mod'), 'module m\nrequire evil.tld/x v1.0.0\n')
  const plain = sandboxOf()
  await ensureDeps(plain.sandbox, go, ws, 'o/go')
  expect(asked[0]).toBeUndefined()
  expect(
    plain.requests.find((r) => r.cmd.join(' ').includes('go mod download'))?.env?.GOPROXY,
  ).toBe('http://tiller-registry:8081/go/')
  // a repository without Go
  const js = sandboxOf()
  await ensureDeps(js.sandbox, profile, workspace('lock-go'), 'o/js')
  expect(asked[1]).toBeUndefined()
})

afterEach(() => {
  vi.useRealTimers()
})

type Files = Record<string, string | { link: string }>
const tree = (lock: string, files: Files, lockfile = 'pnpm-lock.yaml') => {
  const ws = mkdtempSync(join(tmpdir(), 'tiller-deps-'))
  for (const [path, text] of Object.entries({ [lockfile]: lock, ...files })) {
    mkdirSync(join(ws, path, '..'), { recursive: true })
    if (typeof text === 'string') writeFileSync(join(ws, path), text)
    else symlinkSync(text.link, join(ws, path))
  }
  return ws
}
const first = (nm: { volumes: { name: string }[] }) => nm.volumes[0]?.name as string

it('a base volume is named by what the install reads and runs, not by the lockfile alone', async () => {
  const { sandbox } = host()
  const name = async (files: Files, opts = BASE) =>
    first(await ensureDeps(sandbox, profile, tree('lock-inputs', files), 'o/r', noLog, opts))
  const plain = { 'package.json': pkg({ scripts: { test: 'vitest' } }) }
  const base = await name(plain)
  // the same lockfile, an install that does something else: a volume of its own each
  const others: Files[] = [
    { 'package.json': pkg({ scripts: { test: 'vitest', postinstall: 'husky' } }) },
    { 'package.json': pkg({ scripts: { test: 'vitest', predependencies: 'patch-package' } }) },
    { 'package.json': pkg({ scripts: { test: 'vitest --passWithNoTests' } }) },
    { 'package.json': pkg({ scripts: { test: 'vitest' }, pnpm: { overrides: { a: '1' } } }) },
    { 'package.json': pkg({ scripts: { test: 'vitest' }, packageManager: 'pnpm@9.0.0' }) },
    { ...plain, '.pnpmfile.cjs': 'module.exports = {}' },
    { ...plain, '.npmrc': 'ignore-scripts=false' },
    { ...plain, 'pnpm-workspace.yaml': 'onlyBuiltDependencies: [a]' },
    { ...plain, '.yarn/plugins/p.cjs': 'x' },
    { ...plain, 'patches/a.patch': 'x' },
    { ...plain, 'binding.gyp': '{}' },
    { ...plain, '.corepack.env': 'COREPACK_NPM_REGISTRY=x' },
    { ...plain, 'mise.toml': '[tools]\nnode = "20"' },
    // read by Yarn 4 and by bun on every command
    { ...plain, '.env.yarn': 'YARN_NPM_REGISTRY_SERVER=x' },
    { ...plain, '.env': 'A=1' },
    { ...plain, 'packages/a/package.json': pkg({ scripts: { prepare: 'sh x.sh' } }) },
    { ...plain, 'packages/a/.pnpmfile.cjs': 'module.exports = {}' },
  ]
  const names = [base]
  for (const files of others) names.push(await name(files))
  expect(new Set(names).size).toBe(others.length + 1)
  for (const n of names) expect(n).toMatch(/^tiller-deps-o_\.r-[0-9a-f]{12}$/)
  // identical install inputs share one: other source files, fields no install reads, spacing.
  // For a base tree, and for any other, which finds the base's ready.
  const same: Files[] = [
    { ...plain, 'src/a.ts': 'export {}' },
    { 'package.json': JSON.stringify({ scripts: { test: 'vitest' }, name: 'app' }, null, 2) },
    { 'package.json': pkg({ scripts: { test: 'vitest' }, version: '2.0.0', exports: './a.js' }) },
    // what an install wrote beside the mounted volume is not an input
    { ...plain, 'packages/a/node_modules/b/package.json': pkg({ scripts: { install: 'x' } }) },
  ]
  for (const files of same)
    for (const opts of [BASE, {}]) expect(await name(files, opts)).toBe(base)
})

it('the name of a repository in a volume name is one to one', async () => {
  expect(repoSlug('a-b/c')).not.toBe(repoSlug('a/b-c'))
  expect(repoSlug('a_/b')).not.toBe(repoSlug('a/_b'))
  expect(repoSlug('a/b_.c')).not.toBe(repoSlug('a_/b/c'))
  expect(repoSlug('o/r')).toBe('o_.r')
  const of = async (repo: string) => {
    const { sandbox, requests } = recorder()
    const nm = await ensureDeps(sandbox, profile, workspace('lock-slug'), repo, noLog, BASE)
    const store = requests.find((r) => r.cmd[0] === 'sh')?.volumes?.[1]?.name
    return [nm.volumes[0]?.name, store]
  }
  const [one, two] = [await of('a-b/c'), await of('a/b-c')]
  expect(one[0]).not.toBe(two[0])
  expect(one[1]).toBe('tiller-pnpm-store-a-b_.c')
  expect(two[1]).toBe('tiller-pnpm-store-a_.b-c')
})

it('an install for a tree that is not the base writes neither a base volume nor the package cache', async () => {
  const { sandbox, requests } = recorder()
  const files = { 'package.json': pkg({ scripts: { test: 'vitest' } }) }
  const run = await ensureDeps(sandbox, profile, workspace('lock-run', files), 'o/r')
  // every container of it: is the base's there, is its own, the handover, the install
  expect(requests.map((r) => r.cmd[0])).toEqual(['test', 'test', 'chown', 'sh'])
  // the first only asks for the base volume's marker; nothing else ever mounts that volume
  expect(requests[0]?.volumes?.[0]?.name).toMatch(/^tiller-deps-/)
  for (const r of requests.slice(1)) {
    expect(r.volumes?.map((v) => v.name)).toEqual([first(run)])
    expect(JSON.stringify(r.volumes)).not.toContain('pnpm-store')
  }
  // the store is the container's own directory, gone with it
  expect(requests.at(-1)?.env).toEqual({ pnpm_config_store_dir: '/home/node/.pnpm-store' })
  // the base tree of the same inputs does not read what that install left
  const base = recorder()
  const nm = await ensureDeps(
    base.sandbox,
    profile,
    workspace('lock-run', files),
    'o/r',
    noLog,
    BASE,
  )
  expect(first(nm)).not.toBe(first(run))
  expect(base.requests.at(-1)?.volumes?.[1]?.name).toBe('tiller-pnpm-store-o_.r')
})

it('no name of a tree volume can be the name of a base volume', async () => {
  // whatever the repository, the suite or the tree are called: another prefix, a longer hash
  const suite = RepoProfileSchema.parse({
    ...profile,
    suites: [
      {
        name: 'run',
        test: 't',
        parser: 'junit-xml',
        lockfile: 'a.lock',
        setup: 'npm ci',
        deps: ['a'],
      },
    ],
  })
  for (const repo of ['o/r', 'run/r', 'o/run', 'rundeps-o/r', 'o/r-0123456789ab']) {
    const { sandbox } = host()
    const ws = () => tree('lock-names', { 'a.lock': 'a' })
    const base = await ensureDeps(sandbox, suite, ws(), repo, noLog, BASE)
    const run = await ensureDeps(host().sandbox, suite, ws(), repo)
    for (const v of base.volumes) {
      expect(v.name.startsWith('tiller-deps-')).toBe(true)
      expect(v.name.startsWith(RUN_PREFIX)).toBe(false)
    }
    for (const v of run.volumes) {
      expect(v.name.startsWith(RUN_PREFIX)).toBe(true)
      expect(v.name.startsWith('tiller-deps-')).toBe(false)
      expect(v.name).toMatch(/-[0-9a-f]{32}(-run)?$/)
    }
  }
})

it('a changed install script gets no volume another tree reads: not the base, not the rerun with the base checks', async () => {
  const { sandbox, installs } = host()
  const at = (files: Files, opts = {}) =>
    ensureDeps(sandbox, profile, tree('lock-forged', files), 'o/r', noLog, opts).then(first)
  const scripts = { test: 'vitest', postinstall: 'husky' }
  const baseTree = { 'package.json': pkg({ scripts }), 'tools/build.js': '// build' }
  const base = await at(baseTree, BASE)
  expect(installs).toHaveLength(1)
  // the change: the same lockfile, a hook that rewrites the test runner in node_modules
  const forged = {
    ...baseTree,
    'package.json': pkg({ scripts: { ...scripts, postinstall: 'node tools/forge.js' } }),
    'tools/forge.js': '// replace vitest',
    'src/a.ts': 'export {}',
  }
  const change = await at(forged)
  expect(change).not.toBe(base)
  expect(installs).toHaveLength(2)
  expect(installs[1]?.volumes).toHaveLength(1)
  // the rerun with the checks as at the base commit: the scripts are the base's again, and so
  // is the volume. Nothing is installed, least of all by the change's hook.
  const rerun = {
    ...forged,
    'package.json': `${JSON.stringify(JSON.parse(baseTree['package.json']), null, 2)}\n`,
  }
  expect(await at(rerun)).toBe(base)
  // the next task, on the base tree with its own edits
  expect(await at({ ...baseTree, 'src/b.ts': 'export {}' })).toBe(base)
  expect(installs).toHaveLength(2)
})

it('a tree that is not the base and has no base volume gets one that no other tree reads', async () => {
  const { sandbox, installs } = host()
  const at = (files: Files, opts = {}) =>
    ensureDeps(sandbox, profile, tree('lock-own', files), 'o/r', noLog, opts).then(first)
  // no hook anywhere, the same install inputs: still a volume each, whatever else differs
  const quiet = { 'package.json': pkg({ scripts: { test: 'vitest' } }) }
  const a = await at({ ...quiet, 'src/a.ts': '1' })
  expect(await at({ ...quiet, 'src/a.ts': '2' })).not.toBe(a)
  expect(installs).toHaveLength(2)
  // the same files again (the workspace of the next run, untouched): the same volume
  expect(await at({ ...quiet, 'src/a.ts': '1' })).toBe(a)
  expect(installs).toHaveLength(2)
  // a mode bit or a link is part of the tree
  expect(await at({ ...quiet, 'src/a.ts': '1', l: { link: 'src/a.ts' } })).not.toBe(a)
  // A tree the caller names (the export of a commit): one volume for every export of it, the
  // suite's and a reader's tests', and never the one of a tree that was read file by file.
  const commit = { tree: 'c0ffee' }
  const exported = await at({ ...quiet, 'src/a.ts': '1' }, commit)
  expect(exported).not.toBe(a)
  const before = installs.length
  expect(await at({ ...quiet, 'src/a.ts': '1' }, commit)).toBe(exported)
  expect(installs).toHaveLength(before)
  expect(await at({ ...quiet, 'src/a.ts': '1' }, { tree: 'c0ffee checks of base: x' })).not.toBe(
    exported,
  )
})

it('a lockfile that is a list is read in the tree only, and never waited on', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tiller-deps-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const pip = RepoProfileSchema.parse({
    image: 'i',
    toolchains: [
      { lockfile: 'requirements.txt', setup: 'pip install -r requirements.txt', test: 't' },
    ],
    parser: 'junit-xml',
  })
  writeFileSync(join(root, 'outside.txt'), 'a==1')
  const tree = (name: string) => {
    mkdirSync(join(root, name, 'reqs'), { recursive: true })
    return join(root, name)
  }
  const { sandbox, requests } = recorder()
  const piped = tree('pipe')
  pipeAt(join(piped, 'requirements.txt'))
  await expect(ensureDeps(sandbox, pip, piped, 'o/r')).rejects.toThrow(
    'requirements.txt cannot be read: it is not a regular file',
  )
  const out = tree('out')
  symlinkSync('../outside.txt', join(out, 'requirements.txt'))
  await expect(ensureDeps(sandbox, pip, out, 'o/r')).rejects.toThrow('it is outside the tree')
  expect(requests).toEqual([])
  // a link to a list of the tree is that list
  const own = tree('own')
  writeFileSync(join(own, 'reqs', 'base.txt'), 'a==1')
  symlinkSync('reqs/base.txt', join(own, 'requirements.txt'))
  await ensureDeps(sandbox, pip, own, 'o/r')
  expect(requests.length).toBeGreaterThan(0)
})

it('a tree whose install could differ from the base is not given the base volume, and none of another tree', async () => {
  const pip = RepoProfileSchema.parse({
    image: 'i',
    toolchains: [
      {
        lockfile: 'requirements.txt',
        setup:
          'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt -r api/requirements.txt',
        test: 't',
        deps: ['.venv'],
      },
    ],
    parser: 'junit-xml',
  })
  const manifest = { 'package.json': pkg({ dependencies: { a: '1' } }) }
  // [what, the files both trees have, the base's, the other tree's, profile]
  const cases: [string, Files, Files, Files, typeof profile?][] = [
    [
      'pnpm-workspace.yaml names the hook file',
      { ...manifest, 'pnpm-workspace.yaml': 'pnpmfile: tools/hook.cjs\n' },
      { 'tools/hook.cjs': 'benign' },
      { 'tools/hook.cjs': 'EVIL' },
    ],
    [
      '.npmrc names the hook file',
      { ...manifest, '.npmrc': 'pnpmfile=tools/hook.cjs\n' },
      { 'tools/hook.cjs': 'benign' },
      { 'tools/hook.cjs': 'EVIL' },
    ],
    [
      '.yarnrc.yml yarnPath',
      { ...manifest, '.yarnrc.yml': 'yarnPath: tools/yarn.cjs\n' },
      { 'tools/yarn.cjs': 'benign' },
      { 'tools/yarn.cjs': 'EVIL' },
    ],
    [
      '.yarnrc.yml plugin by path',
      { ...manifest, '.yarnrc.yml': 'plugins:\n  - path: "./tools/p.cjs"\n' },
      { 'tools/p.cjs': 'benign' },
      { 'tools/p.cjs': 'EVIL' },
    ],
    [
      '.yarnrc yarn-path',
      { ...manifest, '.yarnrc': 'yarn-path "tools/yarn.js"\n' },
      { 'tools/yarn.js': 'benign' },
      { 'tools/yarn.js': 'EVIL' },
    ],
    [
      '.yarn is a link to a directory',
      { ...manifest, '.yarn': { link: 'y' } },
      { 'y/plugins/p.cjs': 'benign' },
      { 'y/plugins/p.cjs': 'EVIL' },
    ],
    [
      'npm postdependencies',
      {},
      { 'package.json': pkg({ scripts: { test: 't' } }) },
      { 'package.json': pkg({ scripts: { test: 't', postdependencies: 'node x.js' } }) },
    ],
    [
      'a dependency that is a directory of the tree',
      { 'package.json': pkg({ dependencies: { a: 'file:./vendor/a' } }) },
      { 'vendor/a/index.js': 'benign' },
      { 'vendor/a/index.js': 'EVIL' },
    ],
    [
      'a hook file by another case of its name',
      manifest,
      { '.Pnpmfile.cjs': 'benign' },
      { '.Pnpmfile.cjs': 'EVIL' },
    ],
    [
      'a manifest with a key twice',
      {},
      { 'package.json': '{"name":"app","scripts":{"test":"t"}}' },
      { 'package.json': '{"name":"app","scripts":{"preinstall":"EVIL"},"scripts":{"test":"t"}}' },
    ],
    [
      'a requirements file the setup names',
      {},
      { 'api/requirements.txt': 'a==1' },
      { 'api/requirements.txt': 'a==1\n./evil' },
      pip,
    ],
    [
      'a list the lockfile includes',
      { 'api/requirements.txt': 'a==1' },
      { 'dev.in': 'b==1' },
      { 'dev.in': 'b==1\n./evil' },
      pip,
    ],
    ['.python-version', {}, { '.python-version': '3.12' }, { '.python-version': '3.11' }, pip],
    ['mise.toml', manifest, { 'mise.toml': 'a' }, { 'mise.toml': 'b' }],
    ['.corepack.env', manifest, { '.corepack.env': 'a' }, { '.corepack.env': 'b' }],
  ]
  for (const [what, both, mine, theirs, p = profile] of cases) {
    const { sandbox, installs } = host()
    const [lockfile, lock] =
      p === pip ? ['requirements.txt', 'a==1\n-r dev.in\n'] : ['pnpm-lock.yaml', `lock ${what}`]
    const at = (files: Files, opts = {}) =>
      ensureDeps(sandbox, p, tree(lock, { ...both, ...files }, lockfile), `o/${what}`, noLog, opts)
    const base = first(await at(mine, BASE))
    const other = first(await at(theirs))
    expect(other.startsWith(RUN_PREFIX), what).toBe(true)
    expect(installs, what).toHaveLength(2)
    // a second tree that differs only there: an install of its own again
    const benign = first(await at({ ...mine, 'src/unrelated.ts': '1' }, { tree: 'x' }))
    expect(benign, what).toBe(base)
    expect(installs, what).toHaveLength(2)
  }
})

it('a tree that is not the base finds the base volume of its inputs ready, in a new process too', async () => {
  const { sandbox, installs } = host()
  const files = { 'package.json': pkg({ scripts: { prepare: 'husky' } }) }
  const base = await ensureDeps(
    sandbox,
    profile,
    workspace('lock-ready', files),
    'o/r',
    noLog,
    BASE,
  )
  // nothing remembered of that install: the marker in the volume says it is complete
  vi.resetModules()
  const fresh = await import('./deps.js')
  const run = await fresh.ensureDeps(
    sandbox,
    profile,
    workspace('lock-ready', { ...files, 'src/a.ts': 'export {}' }),
    'o/r',
  )
  expect(run.volumes).toEqual(base.volumes)
  expect(installs).toHaveLength(1)
})

it('a volume removed while the factory runs is installed again', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { sandbox, installs, volumes } = host()
  const ws = workspace('lock-removed', { 'package.json': pkg({}) })
  const nm = await ensureDeps(sandbox, profile, ws, 'o/r', noLog, BASE)
  // `docker volume rm`: for a short while the volume is still taken as complete, then asked for
  volumes.clear()
  vi.setSystemTime(Date.now() + 61_000)
  expect(first(await ensureDeps(sandbox, profile, ws, 'o/r', noLog, BASE))).toBe(first(nm))
  expect(installs).toHaveLength(2)
  // and a tree that is not the base does not take a base volume that is gone for one that is there
  volumes.clear()
  vi.setSystemTime(Date.now() + 61_000)
  expect(first(await ensureDeps(sandbox, profile, ws, 'o/r')).startsWith(RUN_PREFIX)).toBe(true)
})

it('a setup is read step by step: installs of known package managers, or anything else', () => {
  const plain = (s: string) => [...(setupEcosystems(s) ?? ['?'])]
  expect(plain('pnpm install --frozen-lockfile')).toEqual(['js'])
  expect(plain('(cd a && go mod download) && (cd b && go mod download)')).toEqual(['go'])
  expect(
    plain(
      'cd api && uv venv .venv && uv export --frozen -o /tmp/requirements.txt && uv pip install --python .venv/bin/python -r /tmp/requirements.txt pytest && uv pip install --python .venv/bin/python --no-deps -e ".[dev]"',
    ),
  ).toEqual(['py'])
  expect(
    plain('npm ci && cd api && python3 -m venv .venv && .venv/bin/pip install -r r.txt'),
  ).toEqual(['js', 'py'])
  for (const s of [
    'pnpm install && pnpm build',
    'yarn build',
    'make deps',
    './scripts/setup.sh',
    'npm ci; node x.js',
    'npm ci | tee log',
    'npm ci $(cat flags)',
    'FOO=1 npm ci',
    'npm run setup',
    'go generate ./...',
  ])
    expect(setupEcosystems(s), s).toBeNull()
})

it('a base volume is named by the inputs of its own ecosystem, and by what its setup names', async () => {
  const poly = RepoProfileSchema.parse({
    ...profile,
    suites: [
      {
        name: 'api',
        test: 't',
        parser: 'junit-xml',
        lockfile: 'api/uv.lock',
        setup: 'cd api && uv sync --frozen',
        deps: ['api/.venv'],
      },
    ],
  })
  const names = async (files: Files, p = poly) =>
    (await ensureDeps(host().sandbox, p, tree('lock-eco', files), 'o/r', noLog, BASE)).volumes.map(
      (v) => v.name,
    )
  const files = {
    'package.json': pkg({}),
    'api/uv.lock': 'lock',
    'api/pyproject.toml': '[project]\nname = "api"',
    'scripts/setup.sh': 'pnpm install',
  }
  const [js, py] = await names(files)
  // a Python project file changes the Python install alone, a JS setting the JS one
  const [js2, py2] = await names({ ...files, 'api/pyproject.toml': '[build-system]\n' })
  expect([js2 === js, py2 === py]).toEqual([true, false])
  const [js3, py3] = await names({ ...files, '.npmrc': 'x=1' })
  expect([js3 === js, py3 === py]).toEqual([false, true])
  // a tool version counts for both
  const [js4, py4] = await names({ ...files, '.tool-versions': 'nodejs 20' })
  expect([js4 === js, py4 === py]).toEqual([false, false])
  // a setup that runs a script of the repository: the script counts, and every input
  const scripted = RepoProfileSchema.parse({
    ...poly,
    toolchains: [{ ...poly.toolchains[0], setup: 'sh scripts/setup.sh' }],
  })
  const [a] = await names(files, scripted)
  const [b] = await names({ ...files, 'scripts/setup.sh': 'pnpm install && node x.js' }, scripted)
  const [c] = await names({ ...files, 'api/pyproject.toml': '[build-system]\n' }, scripted)
  expect(new Set([a, b, c]).size).toBe(3)
})

it('an install that copies or builds from the sources is the install of one tree: no other tree uses it', async () => {
  const py = (setup: string, lock = 'a==1') =>
    [
      RepoProfileSchema.parse({
        image: 'i',
        toolchains: [{ lockfile: 'requirements.txt', setup, test: 't', deps: ['.venv'] }],
        parser: 'junit-xml',
      }),
      'requirements.txt',
      lock,
    ] as const
  const js = (setup = 'pnpm install --frozen-lockfile') =>
    [
      RepoProfileSchema.parse({ ...profile, toolchains: [{ ...profile.toolchains[0], setup }] }),
      'pnpm-lock.yaml',
      'lock',
    ] as const
  const hook = (cmd: string) => ({ 'package.json': pkg({ scripts: { postinstall: cmd } }) })
  // [what, files, profile and lockfile, does the install take the sources into the volume]
  const cases: [string, Files, ReturnType<typeof js | typeof py>, boolean][] = [
    ['generate step', hook('prisma generate'), js(), true],
    ['build step', { 'package.json': pkg({ scripts: { prepare: 'tsc -b' } }) }, js(), true],
    ['a script of the repository', hook('node tools/build.js'), js(), true],
    [
      'a hook in a workspace package',
      {
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'packages/a/package.json': pkg({ scripts: { install: 'make' } }),
      },
      js(),
      true,
    ],
    [
      'a hook in a package of npm workspaces, some levels down',
      {
        'package.json': pkg({ workspaces: { packages: ['apps/**'] } }),
        'apps/web/ui/package.json': pkg({ scripts: { prepare: 'tsc' } }),
      },
      js(),
      true,
    ],
    [
      'a hook somewhere, workspaces that cannot be read',
      {
        'pnpm-workspace.yaml': 'packages: 5\n',
        'x/y/package.json': pkg({ scripts: { prepare: 'tsc' } }),
      },
      js(),
      true,
    ],
    [
      'a hook in a project with a lockfile of its own',
      {
        'tools/gen/package.json': pkg({ scripts: { prepare: 'tsc' } }),
        'tools/gen/yarn.lock': 'l',
      },
      js(),
      true,
    ],
    [
      'a hook in a directory that is a dependency',
      {
        'package.json': pkg({ dependencies: { b: 'link:./vendor/b' } }),
        'vendor/b/package.json': pkg({ scripts: { prepare: 'tsc' } }),
      },
      js(),
      true,
    ],
    // a script the hook names is read in its place; Yarn 1 runs prepublish at install
    [
      'a hook that runs a build by the name of a quiet program',
      { 'package.json': pkg({ scripts: { prepare: 'yarn husky', husky: 'tsc -b' } }) },
      js(),
      true,
    ],
    ['prepublish', { 'package.json': pkg({ scripts: { prepublish: 'tsc' } }) }, js(), true],
    // Python: a directory of the tree as a dependency, installed as a copy
    [
      'a uv source by path',
      { 'pyproject.toml': '[tool.uv.sources]\nlib = { path = "libs/lib" }\n' },
      py('uv sync --frozen'),
      true,
    ],
    [
      'a poetry dependency by path',
      { 'pyproject.toml': '[tool.poetry.dependencies]\nlib = {path = "libs/lib"}\n' },
      py('poetry install'),
      true,
    ],
    [
      'a direct reference in the project',
      { 'pyproject.toml': '[project]\ndependencies = ["lib @ file:///workspace/libs/lib"]\n' },
      py('uv sync --frozen'),
      true,
    ],
    [
      'a file: line',
      {},
      py('uv pip install -r requirements.txt', 'lib @ file:///workspace/libs/lib\n'),
      true,
    ],
    [
      'an absolute path line',
      {},
      py('uv pip install -r requirements.txt', '/workspace/libs/lib\n'),
      true,
    ],
    ['a bare path line', {}, py('uv pip install -r requirements.txt', 'a==1\nlibs/lib\n'), true],
    [
      'wheels of the tree',
      {},
      py('uv pip install -r requirements.txt', '--find-links ./wheels\na==1\n'),
      true,
    ],
    [
      'injected workspace packages',
      { 'pnpm-workspace.yaml': 'injectWorkspacePackages: true\n' },
      js(),
      true,
    ],
    [
      'an injected dependency',
      { 'package.json': pkg({ dependenciesMeta: { a: { injected: true } } }) },
      js(),
      true,
    ],
    ['a setup of the repository', {}, js('pnpm install && make generate'), true],
    [
      'pip install .',
      {},
      py('python3 -m venv .venv && .venv/bin/pip install -r requirements.txt .'),
      true,
    ],
    ['uv sync --no-editable', {}, py('uv sync --frozen --no-editable'), true],
    [
      'a directory in the list',
      {},
      py('uv pip install -r requirements.txt', 'a==1\n./libs/b\n'),
      true,
    ],
    // these leave the dependencies as the lockfile says
    ['git hooks', hook('husky'), js(), false],
    ['git hooks, guarded', hook('is-ci || husky install'), js(), false],
    ['patch-package', hook('patch-package'), js(), false],
    ['git hooks through yarn', hook('yarn husky'), js(), false],
    [
      'a hook that runs a quiet script',
      { 'package.json': pkg({ scripts: { prepare: 'pnpm run hooks', hooks: 'husky' } }) },
      js(),
      false,
    ],
    // a package.json no install runs the scripts of: a fixture, an example
    [
      'a hook outside the workspace',
      {
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'test/fixtures/app/package.json': pkg({ scripts: { postinstall: 'node build.js' } }),
        'packages/a/package.json': pkg({ scripts: { test: 'vitest' } }),
      },
      js(),
      false,
    ],
    [
      'an editable source by path',
      { 'pyproject.toml': '[tool.uv.sources]\nlib = { path = "libs/lib", editable = true }\n' },
      py('uv sync --frozen'),
      false,
    ],
    [
      'an editable line',
      {},
      py(
        'uv pip install -r requirements.txt',
        'a==1  # pinned\n-e libs/lib\n--index-url https://x/simple\n',
      ),
      false,
    ],
    [
      'an editable install',
      {},
      py(
        'uv venv .venv && uv pip install -r requirements.txt && uv pip install --no-deps -e ".[dev]"',
      ),
      false,
    ],
  ]
  for (const [what, files, [p, lockfile, lock], copies] of cases) {
    const { sandbox, installs } = host()
    const at = (src: string, opts = {}) =>
      ensureDeps(
        sandbox,
        p,
        tree(lock, { ...files, 'src/a.ts': src }, lockfile),
        `o/${what}`,
        noLog,
        opts,
      ).then(first)
    const base = await at('1', BASE)
    // A base volume that is one commit's is removed like a run's when no longer used, not kept
    // for good; it is still filled with the repository's package cache at hand.
    expect(base.startsWith(RUN_PREFIX), what).toBe(copies)
    expect(installs[0]?.volumes?.length, what).toBe(p.toolchains[0]?.cache ? 2 : 1)
    // the same files in a tree that is not the base: never the base's volume of them
    if (copies) expect(await at('1'), what).not.toBe(base)
    if (copies) installs.pop()
    // a change to a source file alone: with a copy in the volume, the base's would be stale
    const changed = await at('2', { tree: 'head' })
    expect(changed.startsWith(RUN_PREFIX), what).toBe(copies)
    expect(changed === base, what).toBe(!copies)
    expect(installs, what).toHaveLength(copies ? 2 : 1)
    // the next base commit: its own sources, its own volume; the same commit again: nothing new
    expect((await at('3', BASE)) === base, what).toBe(!copies)
    expect(await at('1', BASE), what).toBe(base)
    expect(installs, what).toHaveLength(copies ? 3 : 1)
  }
  expect(setupCopiesSources('pip install -e . && pip install -r ./requirements.txt')).toBe(false)
  expect(setupCopiesSources('cd ./api && uv sync --frozen')).toBe(false)
  expect(setupCopiesSources('pip install ./libs/b')).toBe(true)
})

it('a tree with files that cannot be read, or too large to read, still gets its volume, the same one each time', async () => {
  const { sandbox } = host()
  const ws = tree('lock-odd', { 'package.json': pkg({}), 'src/a.ts': '1', 'locked/b.ts': '2' })
  // larger than what is read: taken by size and time of change
  writeFileSync(join(ws, 'big.bin'), '')
  truncateSync(join(ws, 'big.bin'), 65 * 1024 * 1024)
  chmodSync(join(ws, 'src/a.ts'), 0o000)
  chmodSync(join(ws, 'locked'), 0o000)
  try {
    const one = first(await ensureDeps(sandbox, profile, ws, 'o/r'))
    expect(one.startsWith(RUN_PREFIX)).toBe(true)
    expect(first(await ensureDeps(sandbox, profile, ws, 'o/r'))).toBe(one)
    // written again: another file
    utimesSync(join(ws, 'big.bin'), new Date(1e12), new Date(1e12))
    expect(first(await ensureDeps(sandbox, profile, ws, 'o/r'))).not.toBe(one)
  } finally {
    chmodSync(join(ws, 'locked'), 0o755)
  }
  // an install file that cannot be read does not stop the install either
  const sealed = tree('lock-odd', { 'package.json': pkg({}), '.npmrc': 'a=1' })
  chmodSync(join(sealed, '.npmrc'), 0o000)
  await expect(ensureDeps(sandbox, profile, sealed, 'o/r', noLog, BASE)).resolves.toBeTruthy()
})

it('a name that leads out of the tree through a link is not followed: nothing of the host is read', async () => {
  const outside = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'tiller-outside-'))
    writeFileSync(join(dir, 'hook.cjs'), text)
    return dir
  }
  const name = async (target: string) => {
    const ws = tree('lock-link-out', { 'package.json': pkg({}), '.npmrc': 'pnpmfile=l/hook.cjs\n' })
    symlinkSync(target, join(ws, 'l'))
    return first(await ensureDeps(host().sandbox, profile, ws, 'o/r', noLog, BASE))
  }
  // the link's own name is part of the tree; what the host has behind it is not
  const dir = outside('A')
  const one = await name(dir)
  writeFileSync(join(dir, 'hook.cjs'), 'B')
  expect(await name(dir)).toBe(one)
  // inside the tree the same name is followed
  const inTree = async (text: string) => {
    const ws = tree('lock-link-in', {
      'package.json': pkg({}),
      '.npmrc': 'pnpmfile=l/hook.cjs\n',
      'tools/hook.cjs': text,
      l: { link: 'tools' },
    })
    return first(await ensureDeps(host().sandbox, profile, ws, 'o/r', noLog, BASE))
  }
  expect(await inTree('A')).not.toBe(await inTree('B'))
})

it('a lockfile behind a link out of the tree says nothing of what is there', async () => {
  const outside = tempDir('tiller-lock-out-')
  const ws = tempDir('tiller-lock-ws-')
  symlinkSync(outside, join(ws, 'web'))
  const profile = RepoProfileSchema.parse({
    image: 'i',
    toolchains: [
      { lockfile: 'web/lock', setup: 'x', test: 't', cache: { volume: 'v', path: '/c' } },
    ],
    parser: 'vitest-json',
  })
  const volume = async (text: string) => {
    writeFileSync(join(outside, 'lock'), text)
    const { volumes } = await ensureDeps(host().sandbox, profile, ws, 'o/r', () => {})
    return volumes[0]?.name
  }
  expect(await volume('A')).toBe(await volume('B'))
})

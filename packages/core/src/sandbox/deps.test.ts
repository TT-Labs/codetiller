import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { RepoProfileSchema } from '../profile/profile.js'
import { ensureDeps, repoSlug, setupEcosystems } from './deps.js'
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
  return { sandbox, installs }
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

it('a volume is named by what the install reads and runs, not by the lockfile alone', async () => {
  const name = async (files: Record<string, string>, opts = BASE) =>
    (await ensureDeps(host().sandbox, profile, workspace('lock-inputs', files), 'o/r', noLog, opts))
      .volumes[0]?.name
  const plain = { 'package.json': pkg({ scripts: { test: 'vitest' } }) }
  const base = await name(plain)
  // the same lockfile, an install that does something else: a volume of its own each
  const others = [
    { 'package.json': pkg({ scripts: { test: 'vitest', postinstall: 'node x.js' } }) },
    { 'package.json': pkg({ scripts: { test: 'vitest --passWithNoTests' } }) },
    { 'package.json': pkg({ scripts: { test: 'vitest' }, pnpm: { overrides: { a: '1' } } }) },
    { 'package.json': pkg({ scripts: { test: 'vitest' }, packageManager: 'pnpm@9.0.0' }) },
    { ...plain, '.pnpmfile.cjs': 'module.exports = {}' },
    { ...plain, '.npmrc': 'ignore-scripts=false' },
    { ...plain, 'pnpm-workspace.yaml': 'onlyBuiltDependencies: [a]' },
    { ...plain, '.yarn/plugins/p.cjs': 'x' },
    { ...plain, 'patches/a.patch': 'x' },
    { ...plain, 'packages/a/package.json': pkg({ scripts: { prepare: 'sh x.sh' } }) },
    { ...plain, 'packages/a/.pnpmfile.cjs': 'module.exports = {}' },
  ]
  const names = [base]
  for (const files of others) names.push(await name(files))
  expect(new Set(names).size).toBe(others.length + 1)
  // and each of them is the same again, for a base tree and for any other
  for (const opts of [BASE, {}])
    expect(await name(others[4] as Record<string, string>, opts)).toBe(names[5])
  // identical install inputs share one: other source files, fields no install reads, spacing
  const same = [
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

it('an install for a tree that is not the base writes neither the shared volume nor the package cache', async () => {
  const { sandbox, requests } = recorder()
  const files = { 'package.json': pkg({ scripts: { test: 'vitest' } }) }
  const run = await ensureDeps(sandbox, profile, workspace('lock-run', files), 'o/r')
  // every container of it: the check, the handover, the install
  expect(requests.map((r) => r.cmd[0])).toEqual(['test', 'test', 'chown', 'sh'])
  for (const r of requests.slice(1)) {
    expect(r.volumes?.map((v) => v.name)).toEqual([run.volumes[0]?.name])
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
  expect(nm.volumes[0]?.name).not.toBe(run.volumes[0]?.name)
  expect(base.requests.at(-1)?.volumes?.[1]?.name).toBe('tiller-pnpm-store-o_.r')
})

it('a changed install script gets no volume another tree reads: not the base, not the rerun with the base checks', async () => {
  const { sandbox, installs } = host()
  const at = (files: Record<string, string>, opts = {}) =>
    ensureDeps(sandbox, profile, workspace('lock-forged', files), 'o/r', noLog, opts).then(
      (nm) => nm.volumes[0]?.name,
    )
  const scripts = { test: 'vitest', postinstall: 'node tools/build.js' }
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
  // a hook file with the base's name and other content: again a volume of its own
  const hook = { '.pnpmfile.cjs': 'module.exports = {}' }
  const hooked = await at({ ...baseTree, ...hook }, BASE)
  expect(await at({ ...baseTree, '.pnpmfile.cjs': 'require("./tools/forge.js")' })).not.toBe(hooked)
})

it('trees that are not the base share a volume only when the install runs no code of theirs', async () => {
  const { sandbox, installs } = host()
  const at = (lock: string, files: Record<string, string>, p = profile) =>
    ensureDeps(sandbox, p, workspace(lock, files), 'o/r').then((nm) => nm.volumes[0]?.name)
  // no hook: the lockfile and the settings decide everything, whatever else the trees hold
  const quiet = { 'package.json': pkg({ scripts: { test: 'vitest' } }) }
  const a = await at('lock-quiet', { ...quiet, 'src/a.ts': '1' })
  expect(await at('lock-quiet', { ...quiet, 'src/a.ts': '2' })).toBe(a)
  expect(installs).toHaveLength(1)
  // a hook that was there all along runs a file the change may have written: by the whole tree
  const hook = { 'package.json': pkg({ scripts: { postinstall: 'node tools/build.js' } }) }
  const b = await at('lock-hook', { ...hook, 'tools/build.js': '// build' })
  expect(await at('lock-hook', { ...hook, 'tools/build.js': '// replace vitest' })).not.toBe(b)
  expect(await at('lock-hook', { ...hook, 'tools/build.js': '// build' })).toBe(b)
  // the same for a setup command that is more than a package manager's install
  const made = RepoProfileSchema.parse({
    ...profile,
    toolchains: [{ ...profile.toolchains[0], setup: 'pnpm install && make generate' }],
  })
  const c = await at('lock-make', { ...quiet, Makefile: 'generate:\n\ttrue' }, made)
  expect(await at('lock-make', { ...quiet, Makefile: 'generate:\n\tfalse' }, made)).not.toBe(c)
  // and for a link where a manifest or a hook should be
  const linked = workspace('lock-link', quiet)
  symlinkSync('tools/x.cjs', join(linked, '.pnpmfile.cjs'))
  const other = workspace('lock-link', { ...quiet, 'tools/x.cjs': 'x' })
  symlinkSync('tools/x.cjs', join(other, '.pnpmfile.cjs'))
  const first = (await ensureDeps(sandbox, profile, linked, 'o/r')).volumes[0]?.name
  expect((await ensureDeps(sandbox, profile, other, 'o/r')).volumes[0]?.name).not.toBe(first)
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

it('an install is keyed by the inputs of its own ecosystem', async () => {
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
  const names = async (files: Record<string, string>) =>
    (
      await ensureDeps(host().sandbox, poly, workspace('lock-eco', files), 'o/r', noLog, BASE)
    ).volumes.map((v) => v.name)
  const tree = {
    'package.json': pkg({}),
    'api/uv.lock': 'lock',
    'api/pyproject.toml': '[project]\nname = "api"',
  }
  const [js, py] = await names(tree)
  // a Python project file changes the Python install alone, a JS setting the JS one
  const [js2, py2] = await names({
    ...tree,
    'api/pyproject.toml': '[build-system]\nbackend-path = ["."]',
  })
  expect([js2 === js, py2 === py]).toEqual([true, false])
  const [js3, py3] = await names({ ...tree, '.npmrc': 'x=1' })
  expect([js3 === js, py3 === py]).toEqual([false, true])
  // installing a Python project runs its build backend: a tree that is not the base gets its own
  const { sandbox } = host()
  const run = (files: Record<string, string>) =>
    ensureDeps(sandbox, poly, workspace('lock-eco-run', files), 'o/r').then((nm) =>
      nm.volumes.map((v) => v.name),
    )
  const changed = { ...tree, 'api/uv.lock': 'lock of the change' }
  const [js4, py4] = await run({ ...changed, 'api/hatch_build.py': '# build' })
  const [js5, py5] = await run({ ...changed, 'api/hatch_build.py': '# other' })
  expect([js5 === js4, py5 === py4]).toEqual([true, false])
})

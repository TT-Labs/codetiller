import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { type RepoProfile, RepoProfileSchema } from '../profile/profile.js'
import { installAccess } from '../sandbox/registry.js'
import type { ExecRequest, ExecResult, Sandbox } from '../sandbox/sandbox.js'
import {
  dependencyPart,
  keepIndexForm,
  lockCommand,
  lockfileNotes,
  unproxy,
  updateLockfiles,
} from './lockfile.js'
import type { WorkEvent } from './model.js'
import { TaskRepo } from './repo.js'

const g = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
    cwd,
    encoding: 'utf8',
  }).trim()

it('derives the lock command from the lockfile name, in its directory', () => {
  expect(lockCommand('pnpm-lock.yaml')).toEqual({
    command: 'pnpm install --lockfile-only --ignore-scripts',
  })
  expect(lockCommand('web/package-lock.json')).toEqual({
    command: 'cd web && npm install --package-lock-only --ignore-scripts --no-audit --no-fund',
  })
  expect(lockCommand('npm-shrinkwrap.json')).toEqual({
    command: 'npm install --package-lock-only --ignore-scripts --no-audit --no-fund',
  })
  expect(lockCommand('yarn.lock')).toMatchObject({
    command: expect.stringContaining('.yarnrc.yml'),
  })
  expect(lockCommand('bun.lock')).toEqual({ command: 'bun install --lockfile-only' })
  expect(lockCommand('api/go.sum')).toEqual({ command: 'cd api && go mod tidy' })
  expect(lockCommand('my app/pnpm-lock.yaml')).toEqual({
    command: "cd 'my app' && pnpm install --lockfile-only --ignore-scripts",
  })
  expect(lockCommand('uv.lock')).toEqual({ command: 'uv lock' })
  // the manifest is what installs: nothing to write
  expect(lockCommand('requirements.txt')).toBeNull()
  expect(lockCommand('pyproject.toml')).toBeNull()
  // not guessed: said
  expect(lockCommand('poetry.lock')).toEqual({
    unsupported: expect.stringContaining('does not update Poetry lockfiles'),
  })
  expect(lockCommand('Cargo.lock')).toEqual({
    unsupported: expect.stringContaining('Name one in `lock`'),
  })
  // bun's binary lockfile is not rewritten by guesswork: said
  expect(lockCommand('bun.lockb')).toEqual({
    unsupported: expect.stringContaining("does not update bun's binary lockfile"),
  })
})

it("turns the proxy's addresses back into the registries' and refuses any left over", () => {
  const access = installAccess('tiller-registry')
  const written = Buffer.from(
    '"resolved": "http://tiller-registry:8081/npm/lodash/-/lodash-4.18.0.tgz"\n' +
      'source = { registry = "http://tiller-registry:8081/pypi/simple/" }\n',
  )
  expect(unproxy(written, access).toString()).toBe(
    '"resolved": "https://registry.npmjs.org/lodash/-/lodash-4.18.0.tgz"\n' +
      'source = { registry = "https://pypi.org/simple/" }\n',
  )
  expect(() => unproxy(Buffer.from('http://tiller-registry:8081/other/x'), access)).toThrow(
    /names the registry proxy/,
  )
  // without a proxy (open network) there is nothing to turn back
  expect(unproxy(written, undefined)).toEqual(written)
  // a binary lockfile is left byte for byte; one that names the proxy is refused all the same
  const binary = Buffer.from([0x62, 0x75, 0x6e, 0x00, 0xff, 0xfe, 0x01])
  expect(unproxy(binary, access)).toEqual(binary)
  const named = Buffer.concat([binary, Buffer.from('http://tiller-registry:8081/npm/x')])
  expect(() => unproxy(named, access)).toThrow(/names the registry proxy/)
})

it("keeps uv.lock's index in the form the lockfile had", () => {
  const before = '[[package]]\nname = "a"\nsource = { registry = "https://pypi.org/simple" }\n'
  const after =
    '[[package]]\nname = "a"\nsource = { registry = "https://pypi.org/simple/" }\n' +
    '[[package]]\nname = "b"\nsource = { registry = "https://pypi.org/simple/" }\n'
  expect(keepIndexForm(after, before)).toBe(
    '[[package]]\nname = "a"\nsource = { registry = "https://pypi.org/simple" }\n' +
      '[[package]]\nname = "b"\nsource = { registry = "https://pypi.org/simple" }\n',
  )
  // a lockfile that had the slash keeps it
  expect(keepIndexForm('registry = "https://x/simple"', 'registry = "https://x/simple/"')).toBe(
    'registry = "https://x/simple/"',
  )
})

const PROFILE: RepoProfile = RepoProfileSchema.parse({
  image: 'img',
  toolchains: [{ lockfile: 'pnpm-lock.yaml', setup: 'pnpm install --frozen-lockfile', test: 't' }],
  parser: 'vitest-json',
})

async function task(files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tiller-lock-'))
  const src = join(root, 'src')
  mkdirSync(src)
  g(src, 'init', '-q')
  const base = {
    'package.json': '{"dependencies":{"lodash":"4.17.20"}}\n',
    'pnpm-lock.yaml': 'lodash: 4.17.20\n',
    'a.txt': 'a',
    ...files,
  }
  for (const [p, t] of Object.entries(base)) {
    mkdirSync(dirname(join(src, p)), { recursive: true })
    writeFileSync(join(src, p), t)
  }
  g(src, 'add', '-A')
  g(src, 'commit', '-qm', 'base')
  const baseCommit = g(src, 'rev-parse', 'HEAD')
  const ws = join(root, 'ws')
  const repo = new TaskRepo(join(root, 'holder'), ws)
  await repo.init(src, baseCommit, 'tiller/t-1')
  return { root, ws, repo, base: baseCommit }
}

/** A sandbox whose package manager writes `lockfile` into the mounted tree, or fails. */
function packageManager(write: (tree: string) => void, exitCode = 0, stderr = '') {
  const requests: ExecRequest[] = []
  const sandbox: Sandbox = {
    installAccess: async () => installAccess('tiller-registry'),
    exec: async (req): Promise<ExecResult> => {
      requests.push(req)
      const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
      if (exitCode === 0) write(tree)
      return { exitCode, timedOut: false, stdout: '', stderr, duration_s: 1 }
    },
  }
  return { sandbox, requests }
}

it('runs the package manager on the install network only and writes the lockfile into the workspace', async () => {
  const { ws, repo, base } = await task()
  writeFileSync(join(ws, 'package.json'), '{"dependencies":{"lodash":"4.18.0"}}\n')
  const head = (await repo.commitAll('bump')) as string
  const { sandbox, requests } = packageManager((tree) =>
    writeFileSync(
      join(tree, 'pnpm-lock.yaml'),
      'lodash: 4.18.0\ntarball: http://tiller-registry:8081/npm/lodash/-/lodash-4.18.0.tgz\n',
    ),
  )
  const r = await updateLockfiles({ sandbox, profile: PROFILE, repo }, base, head)
  expect(r).toEqual({
    status: 'ok',
    files: ['pnpm-lock.yaml'],
    commands: ['pnpm install --lockfile-only --ignore-scripts'],
    derived: ['pnpm-lock.yaml'],
    replaced: [],
    outputs: ['pnpm-lock.yaml'],
  })
  expect(readFileSync(join(ws, 'pnpm-lock.yaml'), 'utf8')).toBe(
    'lodash: 4.18.0\ntarball: https://registry.npmjs.org/lodash/-/lodash-4.18.0.tgz\n',
  )
  expect(requests).toHaveLength(1)
  const req = requests[0] as ExecRequest
  // the registry proxy's network and its settings; no credential, no workspace of the agent
  expect(req.network).toBe('tiller-install')
  expect(req.env).toEqual(installAccess('tiller-registry').env)
  expect(req.mounts).toHaveLength(1)
  expect(req.mounts?.[0]?.host).not.toBe(ws)
  expect(req.volumes).toBeUndefined()
  expect(req.cmd).toEqual(['sh', '-c', 'pnpm install --lockfile-only --ignore-scripts'])
  // only the lockfile is committed
  writeFileSync(join(ws, 'a.txt'), 'stray')
  const after = (await repo.commitPaths(r.status === 'ok' ? r.files : [], 'lock')) as string
  expect(await repo.git(['show', '--name-only', '--format=', after])).toBe('pnpm-lock.yaml\n')
})

it('the profile names the command; nothing runs without a changed manifest', async () => {
  const { ws, repo, base } = await task()
  writeFileSync(join(ws, 'a.txt'), 'b')
  const code = (await repo.commitAll('code')) as string
  const pm = packageManager(() => {})
  expect(await updateLockfiles({ ...pm, profile: PROFILE, repo }, base, code)).toEqual({
    status: 'none',
  })
  expect(pm.requests).toHaveLength(0)

  writeFileSync(join(ws, 'package.json'), '{"dependencies":{"lodash":"4.18.0"}}\n')
  const head = (await repo.commitAll('bump')) as string
  const own = RepoProfileSchema.parse({
    ...PROFILE,
    toolchains: [
      { ...PROFILE.toolchains[0], lock: 'pnpm install --lockfile-only --offline=false' },
    ],
  })
  // the package manager found the lockfile already in step
  const r = await updateLockfiles({ ...pm, profile: own, repo }, base, head)
  expect(r).toEqual({
    status: 'ok',
    files: [],
    commands: ['pnpm install --lockfile-only --offline=false'],
    derived: [],
    replaced: [],
    outputs: ['pnpm-lock.yaml'],
  })
})

it('a failing package manager is a failure with its error; Poetry is refused, not guessed', async () => {
  const { ws, repo, base } = await task()
  writeFileSync(join(ws, 'package.json'), '{"dependencies":{"lodash":"9.9.9"}}\n')
  const head = (await repo.commitAll('bump')) as string
  const pm = packageManager(() => {}, 1, 'ERR_PNPM_NO_MATCHING_VERSION lodash@9.9.9')
  const r = await updateLockfiles({ ...pm, profile: PROFILE, repo }, base, head)
  expect(r).toMatchObject({ status: 'fail' })
  const note = r.status === 'fail' ? r.note : ''
  expect(note).toContain('`pnpm install --lockfile-only --ignore-scripts` exited 1')
  expect(note).toContain('ERR_PNPM_NO_MATCHING_VERSION lodash@9.9.9')
  expect(note).toContain('do not write the lockfile by hand')

  const poetry = await task({
    'pyproject.toml': '[project]\nname = "x"\n',
    'poetry.lock': '# lock\n',
  })
  writeFileSync(join(poetry.ws, 'pyproject.toml'), '[project]\nname = "x"\nversion = "2"\n')
  const bumped = (await poetry.repo.commitAll('bump')) as string
  const py = RepoProfileSchema.parse({
    image: 'img',
    toolchains: [{ lockfile: 'poetry.lock', setup: 's', test: 't' }],
    parser: 'junit-xml',
  })
  const none = packageManager(() => {})
  const refused = await updateLockfiles(
    { ...none, profile: py, repo: poetry.repo },
    poetry.base,
    bumped,
  )
  expect(refused).toMatchObject({
    status: 'fail',
    note: expect.stringContaining('does not update Poetry lockfiles'),
  })
  expect(none.requests).toHaveLength(0)
})

it('never reads through a link the package manager planted, nor writes through one in the workspace', async () => {
  const { root, ws, repo, base } = await task()
  const secret = join(root, 'secret')
  writeFileSync(secret, 'host secret')
  writeFileSync(join(ws, 'package.json'), '{"dependencies":{"lodash":"4.18.0"}}\n')
  const head = (await repo.commitAll('bump')) as string
  const planted = packageManager((tree) => {
    rmSync(join(tree, 'pnpm-lock.yaml'))
    symlinkSync(secret, join(tree, 'pnpm-lock.yaml'))
  })
  expect(await updateLockfiles({ ...planted, profile: PROFILE, repo }, base, head)).toEqual({
    status: 'ok',
    files: [],
    commands: ['pnpm install --lockfile-only --ignore-scripts'],
    derived: [],
    replaced: [],
    outputs: ['pnpm-lock.yaml'],
  })
  // a link in the workspace is replaced, the file it points at stays as it was
  rmSync(join(ws, 'pnpm-lock.yaml'))
  symlinkSync(secret, join(ws, 'pnpm-lock.yaml'))
  const pm = packageManager((tree) =>
    writeFileSync(join(tree, 'pnpm-lock.yaml'), 'lodash: 4.18.0\n'),
  )
  await updateLockfiles({ ...pm, profile: PROFILE, repo }, base, head)
  expect(readFileSync(secret, 'utf8')).toBe('host secret')
  expect(readFileSync(join(ws, 'pnpm-lock.yaml'), 'utf8')).toBe('lodash: 4.18.0\n')
})

it('touches nothing of a lockfile whose directory the change made a link to a host path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tiller-host-'))
  const host = join(root, 'pnpm-lock.yaml')
  writeFileSync(host, 'host file\n')
  chmodSync(host, 0o600)
  const profile = RepoProfileSchema.parse({
    ...PROFILE,
    toolchains: [{ ...PROFILE.toolchains[0], lockfile: 'packages/web/pnpm-lock.yaml' }],
  })
  const { ws, repo, base } = await task({
    'packages/web/package.json': '{"dependencies":{"lodash":"4.17.20"}}\n',
    'packages/web/pnpm-lock.yaml': 'lodash: 4.17.20\n',
  })
  // the change: packages/web becomes a link to a host directory with a package.json
  writeFileSync(join(root, 'package.json'), '{"dependencies":{"lodash":"4.18.0"}}\n')
  rmSync(join(ws, 'packages', 'web'), { recursive: true })
  symlinkSync(root, join(ws, 'packages', 'web'))
  const head = (await repo.commitAll('link')) as string
  const pm = packageManager(() => {})
  const r = await updateLockfiles({ ...pm, profile, repo }, base, head)
  expect(r).toMatchObject({ status: 'fail' })
  // the host file keeps its mode and content; no container ran
  expect(statSync(host).mode & 0o777).toBe(0o600)
  expect(readFileSync(host, 'utf8')).toBe('host file\n')
  expect(pm.requests).toHaveLength(0)
})

it('Go: tidies each module whose go.mod changed and takes back its go.mod and go.sum', async () => {
  const profile = RepoProfileSchema.parse({
    image: 'img',
    toolchains: [{ lockfile: 'go.sum', setup: 'go mod download', test: 't' }],
    parser: 'go-test-json',
  })
  const { ws, repo, base } = await task({
    'go.mod': 'module a\n',
    'go.sum': '',
    'tools/go.mod': 'module a/tools\n',
    'tools/go.sum': '',
    'other/go.mod': 'module a/other\n',
  })
  writeFileSync(join(ws, 'go.mod'), 'module a\nrequire x v1.1.0\n')
  writeFileSync(join(ws, 'tools', 'go.mod'), 'module a/tools\nrequire y v2.0.0\n')
  const head = (await repo.commitAll('bump')) as string
  const pm = packageManager((tree) => {
    writeFileSync(join(tree, 'go.sum'), 'x v1.1.0 h1:abc=\n')
    writeFileSync(join(tree, 'tools', 'go.sum'), 'y v2.0.0 h1:def=\n')
    // not a module of the change: not taken back
    writeFileSync(join(tree, 'other', 'go.sum'), 'z\n')
  })
  const r = await updateLockfiles({ ...pm, profile, repo }, base, head)
  expect(pm.requests[0]?.cmd).toEqual(['sh', '-c', '(go mod tidy) && (cd tools && go mod tidy)'])
  expect(r).toMatchObject({ status: 'ok', files: ['go.sum', 'tools/go.sum'] })
  expect(readFileSync(join(ws, 'tools', 'go.sum'), 'utf8')).toBe('y v2.0.0 h1:def=\n')
  expect(existsSync(join(ws, 'other', 'go.sum'))).toBe(false)
})

it('uv: an existing uv.lock keeps its index URL as it was written', async () => {
  const profile = RepoProfileSchema.parse({
    image: 'img',
    toolchains: [{ lockfile: 'uv.lock', setup: 's', test: 't' }],
    parser: 'junit-xml',
  })
  const lock = (v: string, index: string) =>
    `[[package]]\nname = "requests"\nversion = "${v}"\nsource = { registry = "${index}" }\nsdist = { url = "${index === 'https://pypi.org/simple' ? 'https://files.pythonhosted.org' : 'http://tiller-registry:8081/pythonhosted'}/packages/r-${v}.tar.gz" }\n`
  const { ws, repo, base } = await task({
    'pyproject.toml': '[project]\nname = "x"\ndependencies = ["requests==2.0"]\n',
    'uv.lock': lock('2.0', 'https://pypi.org/simple'),
  })
  writeFileSync(
    join(ws, 'pyproject.toml'),
    '[project]\nname = "x"\ndependencies = ["requests==2.1"]\n',
  )
  const head = (await repo.commitAll('bump')) as string
  const pm = packageManager((tree) =>
    writeFileSync(join(tree, 'uv.lock'), lock('2.1', 'http://tiller-registry:8081/pypi/simple/')),
  )
  const r = await updateLockfiles({ ...pm, profile, repo }, base, head)
  expect(r).toMatchObject({ status: 'ok', files: ['uv.lock'] })
  expect(readFileSync(join(ws, 'uv.lock'), 'utf8')).toBe(lock('2.1', 'https://pypi.org/simple'))
})

it("a tree the host cannot remove (the container's files) does not replace the result", async () => {
  const { ws, repo, base } = await task()
  writeFileSync(join(ws, 'package.json'), '{"dependencies":{"lodash":"4.18.0"}}\n')
  const head = (await repo.commitAll('bump')) as string
  let locked = ''
  const pm = packageManager((tree) => {
    writeFileSync(join(tree, 'pnpm-lock.yaml'), 'lodash: 4.18.0\n')
    // what the container leaves behind: a directory the host may not empty
    mkdirSync(join(tree, 'node_modules', '.pnpm'), { recursive: true })
    writeFileSync(join(tree, 'node_modules', '.pnpm', 'x'), '')
    chmodSync(join(tree, 'node_modules', '.pnpm'), 0o555)
    locked = join(tree, 'node_modules', '.pnpm')
  })
  const logs: string[] = []
  const r = await updateLockfiles(
    { ...pm, profile: PROFILE, repo, log: (m) => logs.push(m) },
    base,
    head,
  )
  expect(r).toMatchObject({ status: 'ok', files: ['pnpm-lock.yaml'] })
  if (process.getuid?.() !== 0) expect(logs.some((m) => m.includes('could not remove'))).toBe(true)
  chmodSync(locked, 0o755)
})

it('a lockfile of no known toolchain and no `lock` is skipped with a note, never a failure', async () => {
  const cargo = RepoProfileSchema.parse({
    image: 'img',
    toolchains: [{ lockfile: 'Cargo.lock', setup: 'cargo fetch', test: 't' }],
    parser: 'junit-xml',
  })
  const { ws, repo, base } = await task({ 'Cargo.lock': '# lock\n' })
  writeFileSync(join(ws, 'package.json'), '{"dependencies":{"lodash":"4.18.0"}}\n')
  const head = (await repo.commitAll('bump')) as string
  const pm = packageManager(() => {})
  const logs: string[] = []
  const r = await updateLockfiles(
    { ...pm, profile: cargo, repo, log: (m) => logs.push(m) },
    base,
    head,
  )
  expect(r).toEqual({ status: 'none' })
  expect(pm.requests).toHaveLength(0)
  expect(logs).toContain(
    'lockfile: Cargo.lock skipped: no known command updates it (name one in `lock`)',
  )
  // with a `lock` the profile names, its manifests are its
  const own = RepoProfileSchema.parse({
    ...cargo,
    toolchains: [{ ...cargo.toolchains[0], lock: 'make lock' }],
  })
  const ran = await updateLockfiles({ ...pm, profile: own, repo }, base, head)
  expect(ran).toEqual({
    status: 'ok',
    files: [],
    commands: ['make lock'],
    derived: [],
    replaced: [],
    outputs: ['Cargo.lock'],
  })
})

it('a failure after a first step wrote its lockfile says what was written', async () => {
  const profile = RepoProfileSchema.parse({
    ...PROFILE,
    suites: [{ name: 'py', test: 't', parser: 'junit-xml', lockfile: 'py/uv.lock', setup: 's' }],
  })
  const { ws, repo, base } = await task({
    'py/pyproject.toml': '[project]\nname = "p"\n',
    'py/uv.lock': '# uv\n',
  })
  writeFileSync(join(ws, 'package.json'), '{"dependencies":{"lodash":"4.18.0"}}\n')
  writeFileSync(join(ws, 'py', 'pyproject.toml'), '[project]\nname = "p"\nversion = "2"\n')
  const head = (await repo.commitAll('bump')) as string
  const requests: ExecRequest[] = []
  const sandbox: Sandbox = {
    exec: async (req) => {
      requests.push(req)
      const tree = req.mounts?.[0]?.host as string
      if (req.cmd[2]?.includes('uv lock'))
        return { exitCode: 2, timedOut: false, stdout: '', stderr: 'no solution', duration_s: 1 }
      writeFileSync(join(tree, 'pnpm-lock.yaml'), 'lodash: 4.18.0\n')
      return { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 1 }
    },
  }
  const r = await updateLockfiles({ sandbox, profile, repo }, base, head)
  expect(requests).toHaveLength(2)
  expect(r).toMatchObject({ status: 'fail', written: ['pnpm-lock.yaml'] })
  // restored the way delivery does it
  await repo.restorePaths(r.status === 'fail' ? (r.written ?? []) : [])
  expect(readFileSync(join(ws, 'pnpm-lock.yaml'), 'utf8')).toBe('lodash: 4.17.20\n')
})

it('Go: a module directory with a space or a `;` is one quoted word, not shell', async () => {
  const profile = RepoProfileSchema.parse({
    image: 'img',
    toolchains: [{ lockfile: 'go.sum', setup: 'go mod download', test: 't' }],
    parser: 'go-test-json',
  })
  const { ws, repo, base } = await task({
    'go.mod': 'module a\n',
    'go.sum': '',
    'my mod/go.mod': 'module a/m\n',
    'a;b/go.mod': 'module a/b\n',
  })
  writeFileSync(join(ws, 'my mod', 'go.mod'), 'module a/m\nrequire x v1.1.0\n')
  writeFileSync(join(ws, 'a;b', 'go.mod'), 'module a/b\nrequire y v1.0.0\n')
  const head = (await repo.commitAll('bump')) as string
  const pm = packageManager((tree) => {
    writeFileSync(join(tree, 'my mod', 'go.sum'), 'x v1.1.0 h1:abc=\n')
    writeFileSync(join(tree, 'a;b', 'go.sum'), 'y v1.0.0 h1:def=\n')
  })
  const r = await updateLockfiles({ ...pm, profile, repo }, base, head)
  expect(pm.requests[0]?.cmd).toEqual([
    'sh',
    '-c',
    "(cd 'a;b' && go mod tidy) && (cd 'my mod' && go mod tidy)",
  ])
  expect(r).toMatchObject({ status: 'ok', files: ['a;b/go.sum', 'my mod/go.sum'] })
  // what sh makes of it: two cds into the two directories, nothing else run.
  // sh prints the physical path (macOS: /var/folders → /private/var/folders), so compare real paths
  const real = realpathSync(ws)
  const shown = execFileSync(
    'sh',
    ['-c', String(pm.requests[0]?.cmd[2]).replaceAll('go mod tidy', 'pwd')],
    {
      cwd: real,
      encoding: 'utf8',
    },
  )
  expect(shown.trim().split('\n')).toEqual([join(real, 'a;b'), join(real, 'my mod')])
})

it('Go: a module the change deleted or moved is not tidied; the one it moved to is', async () => {
  const profile = RepoProfileSchema.parse({
    image: 'img',
    toolchains: [{ lockfile: 'go.sum', setup: 'go mod download', test: 't' }],
    parser: 'go-test-json',
  })
  const { ws, repo, base } = await task({
    'go.mod': 'module a\n',
    'go.sum': '',
    'gone/go.mod': 'module a/gone\n',
    'gone/go.sum': 'g\n',
    'old/go.mod': 'module a/m\n',
    'old/main.go': 'package m\n',
  })
  rmSync(join(ws, 'gone'), { recursive: true })
  execFileSync('git', ['mv', 'old', 'new'], { cwd: ws })
  const head = (await repo.commitAll('drop and move')) as string
  const pm = packageManager((tree) => writeFileSync(join(tree, 'new', 'go.sum'), 'n\n'))
  const logs: string[] = []
  const r = await updateLockfiles({ ...pm, profile, repo, log: (m) => logs.push(m) }, base, head)
  expect(pm.requests.map((q) => q.cmd)).toEqual([['sh', '-c', '(cd new && go mod tidy)']])
  expect(r).toMatchObject({ status: 'ok', files: ['new/go.sum'] })
  expect(existsSync(join(ws, 'gone'))).toBe(false)
  expect(logs).toContain('lockfile: gone/go.mod is gone at the head: its module is not tidied')

  // only a deleted module: nothing to do, no container
  const {
    ws: ws2,
    repo: repo2,
    base: base2,
  } = await task({
    'go.mod': 'module a\n',
    'go.sum': '',
    'gone/go.mod': 'module a/gone\n',
  })
  rmSync(join(ws2, 'gone'), { recursive: true })
  const head2 = (await repo2.commitAll('drop')) as string
  const none = packageManager(() => {})
  expect(await updateLockfiles({ ...none, profile, repo: repo2 }, base2, head2)).toEqual({
    status: 'none',
  })
  expect(none.requests).toEqual([])
})

it("JS: a deleted member's package.json still updates the lockfile; a deleted root one does not", async () => {
  const member = await task({ 'packages/x/package.json': '{"name":"x"}\n' })
  rmSync(join(member.ws, 'packages'), { recursive: true })
  const head = (await member.repo.commitAll('drop x')) as string
  const pm = packageManager((tree) => writeFileSync(join(tree, 'pnpm-lock.yaml'), 'no x\n'))
  const r = await updateLockfiles({ ...pm, profile: PROFILE, repo: member.repo }, member.base, head)
  expect(r).toMatchObject({ status: 'ok', files: ['pnpm-lock.yaml'] })

  const root = await task()
  rmSync(join(root.ws, 'package.json'))
  const head2 = (await root.repo.commitAll('drop js')) as string
  const none = packageManager(() => {})
  expect(
    await updateLockfiles({ ...none, profile: PROFILE, repo: root.repo }, root.base, head2),
  ).toEqual({ status: 'none' })
  expect(none.requests).toEqual([])
})

it('npm: the step rewrites npm-shrinkwrap.json, whether the profile names it or package-lock.json', async () => {
  const shrinkwrap = (v: string, registry = 'https://registry.npmjs.org/') =>
    `${JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/lodash': { version: v, resolved: `${registry}lodash/-/lodash-${v}.tgz` } } })}\n`
  const npm = (lockfile: string) =>
    RepoProfileSchema.parse({
      image: 'node:22',
      toolchains: [{ lockfile, setup: 'npm ci', test: 't' }],
      parser: 'vitest-json',
    })
  // what npm does: the shrinkwrap, where there is one, is the file it writes
  const write = (tree: string) => {
    const at = existsSync(join(tree, 'npm-shrinkwrap.json'))
      ? 'npm-shrinkwrap.json'
      : 'package-lock.json'
    writeFileSync(join(tree, at), shrinkwrap('4.18.0', 'http://tiller-registry:8081/npm/'))
  }
  for (const [lockfile, files] of [
    ['npm-shrinkwrap.json', { 'npm-shrinkwrap.json': shrinkwrap('4.17.20') }],
    [
      'package-lock.json',
      {
        'package-lock.json': shrinkwrap('4.17.20'),
        'npm-shrinkwrap.json': shrinkwrap('4.17.20'),
      },
    ],
  ] as const) {
    const { ws, repo, base } = await task({ 'pnpm-lock.yaml': '', ...files })
    writeFileSync(join(ws, 'package.json'), '{"dependencies":{"lodash":"4.18.0"}}\n')
    const head = (await repo.commitAll('bump')) as string
    const pm = packageManager(write)
    const r = await updateLockfiles({ ...pm, profile: npm(lockfile), repo }, base, head)
    expect(r).toEqual({
      status: 'ok',
      files: ['npm-shrinkwrap.json'],
      commands: ['npm install --package-lock-only --ignore-scripts --no-audit --no-fund'],
      // package-lock.json beside it is the base's still
      derived: Object.keys(files),
      replaced: [],
      outputs: ['package-lock.json', 'npm-shrinkwrap.json'],
    })
    expect(readFileSync(join(ws, 'npm-shrinkwrap.json'), 'utf8')).toBe(shrinkwrap('4.18.0'))
  }
})

/** {@link task}, removed when the test ends */
async function ownTask(files: Record<string, string> = {}) {
  const t = await task(files)
  onTestFinished(() => rmSync(t.root, { recursive: true, force: true }))
  return t
}
/** what a package manager does: the entries that fit stay as they are, lodash moves */
const bumps =
  (file = 'pnpm-lock.yaml') =>
  (tree: string) => {
    const at = join(tree, file)
    const kept = existsSync(at) ? readFileSync(at, 'utf8') : 'made anew\nlodash: 4.17.20\n'
    writeFileSync(at, kept.replace(/lodash: .*/, 'lodash: 4.18.0'))
  }
const BUMP = '{"dependencies":{"lodash":"4.18.0"}}\n'
const LOCK = 'lodash: 4.17.20\nqs: https://registry.npmjs.org/qs.tgz sha512-good\n'
const FORGED = LOCK.replace(
  'https://registry.npmjs.org/qs.tgz sha512-good',
  'https://evil.example/qs.tgz sha512-evil',
)

it('starts from the lockfile of the base: an entry the agent wrote into it is not kept', async () => {
  const { ws, repo, base } = await ownTask({ 'pnpm-lock.yaml': LOCK })
  writeFileSync(join(ws, 'package.json'), BUMP)
  writeFileSync(join(ws, 'pnpm-lock.yaml'), FORGED)
  const head = (await repo.commitAll('bump')) as string
  const pm = packageManager(bumps())
  const r = await updateLockfiles({ ...pm, profile: PROFILE, repo }, base, head)
  expect(r).toMatchObject({
    status: 'ok',
    files: ['pnpm-lock.yaml'],
    derived: ['pnpm-lock.yaml'],
    replaced: ['pnpm-lock.yaml'],
  })
  expect(readFileSync(join(ws, 'pnpm-lock.yaml'), 'utf8')).toBe(LOCK.replace('4.17.20', '4.18.0'))

  // a package manager that finds the base's lockfile in step: it goes back as it was
  const idle = packageManager(() => {})
  const same = await updateLockfiles({ ...idle, profile: PROFILE, repo }, base, head)
  expect(same).toMatchObject({ files: ['pnpm-lock.yaml'], derived: ['pnpm-lock.yaml'] })
  expect(readFileSync(join(ws, 'pnpm-lock.yaml'), 'utf8')).toBe(LOCK)

  // a failure says which lockfile it ran on
  const failing = packageManager(() => {}, 1, 'broken lockfile')
  expect(await updateLockfiles({ ...failing, profile: PROFILE, repo }, base, head)).toMatchObject({
    status: 'fail',
    note: expect.stringContaining('pnpm-lock.yaml as the base commit has it'),
  })
}, 30_000)

it("a lockfile the base did not have is made from the manifests alone, never from the agent's", async () => {
  const profile = RepoProfileSchema.parse({
    ...PROFILE,
    suites: [
      { name: 'web', test: 't', parser: 'vitest-json', lockfile: 'web/pnpm-lock.yaml', setup: 's' },
    ],
  })
  const { ws, repo, base } = await ownTask()
  mkdirSync(join(ws, 'web'))
  writeFileSync(join(ws, 'web', 'package.json'), BUMP)
  writeFileSync(join(ws, 'web', 'pnpm-lock.yaml'), FORGED)
  const head = (await repo.commitAll('web')) as string
  const pm = packageManager(bumps('web/pnpm-lock.yaml'))
  const r = await updateLockfiles({ ...pm, profile, repo }, base, head)
  expect(r).toMatchObject({
    status: 'ok',
    files: ['web/pnpm-lock.yaml'],
    derived: ['pnpm-lock.yaml', 'web/pnpm-lock.yaml'],
  })
  expect(readFileSync(join(ws, 'web', 'pnpm-lock.yaml'), 'utf8')).toBe(
    'made anew\nlodash: 4.18.0\n',
  )
  // one the package manager does not write (a workspace has one lockfile, at its root)
  const root = packageManager(() => {})
  expect(await updateLockfiles({ ...root, profile, repo }, base, head)).toMatchObject({
    status: 'fail',
    note: expect.stringContaining('the change adds web/pnpm-lock.yaml'),
  })
}, 30_000)

it('a lockfile the change moved or renamed starts from the one the base had at the old place', async () => {
  const npm = RepoProfileSchema.parse({
    ...PROFILE,
    toolchains: [
      { lockfile: 'npm-shrinkwrap.json', setup: 'npm ci', test: 't' },
      { lockfile: 'package-lock.json', setup: 'npm ci', test: 't' },
    ],
  })
  // renamed, and rewritten beyond what git tells as a rename
  for (const text of [FORGED, 'something else entirely, written by the agent\n'.repeat(20)]) {
    const t = await ownTask({ 'package-lock.json': LOCK })
    writeFileSync(join(t.ws, 'package.json'), BUMP)
    rmSync(join(t.ws, 'package-lock.json'))
    writeFileSync(join(t.ws, 'npm-shrinkwrap.json'), text)
    const head = (await t.repo.commitAll('shrinkwrap')) as string
    const pm = packageManager(bumps('npm-shrinkwrap.json'))
    const r = await updateLockfiles({ ...pm, profile: npm, repo: t.repo }, t.base, head)
    expect(r).toMatchObject({ status: 'ok', files: ['npm-shrinkwrap.json'] })
    expect(readFileSync(join(t.ws, 'npm-shrinkwrap.json'), 'utf8')).toBe(
      LOCK.replace('4.17.20', '4.18.0'),
    )
    // the one the change removed is not brought back
    expect(existsSync(join(t.ws, 'package-lock.json'))).toBe(false)
  }
  // a Go module moved to another directory
  const go = RepoProfileSchema.parse({
    ...PROFILE,
    toolchains: [{ lockfile: 'go.mod', setup: 'go mod download', test: 't' }],
  })
  const sums = Array.from({ length: 9 }, (_, i) => `x${i} v1.0.0 h1:good=\n`).join('')
  const m = await ownTask({
    'go.mod': 'module a\n',
    'old/go.mod': 'module a/m\n',
    'old/go.sum': sums,
  })
  execFileSync('git', ['mv', 'old', 'new'], { cwd: m.ws })
  writeFileSync(
    join(m.ws, 'new', 'go.sum'),
    sums.replace('x3 v1.0.0 h1:good=', 'x3 v1.0.0 h1:evil='),
  )
  const head = (await m.repo.commitAll('move')) as string
  const pm = packageManager(() => {})
  const r = await updateLockfiles({ ...pm, profile: go, repo: m.repo }, m.base, head)
  expect(r).toMatchObject({ status: 'ok', files: ['new/go.sum'], derived: ['new/go.sum'] })
  expect(readFileSync(join(m.ws, 'new', 'go.sum'), 'utf8')).toBe(sums)
}, 30_000)

it("vouches for go.sum, not for go.mod, nor for what a profile's own `lock` command gives back", async () => {
  const go = RepoProfileSchema.parse({
    ...PROFILE,
    toolchains: [{ lockfile: 'go.sum', setup: 'go mod download', test: 't' }],
  })
  const t = await ownTask({ 'go.mod': 'module a\n', 'go.sum': 'y v1.0.0 h1:good=\n' })
  writeFileSync(join(t.ws, 'go.mod'), 'module a\nrequire x v1.1.0\n')
  writeFileSync(join(t.ws, 'go.sum'), 'y v1.0.0 h1:evil=\n')
  const head = (await t.repo.commitAll('bump')) as string
  const pm = packageManager((tree) => {
    writeFileSync(join(tree, 'go.mod'), 'module a\n\nrequire x v1.1.0\n')
    const sum = join(tree, 'go.sum')
    writeFileSync(sum, `x v1.1.0 h1:abc=\n${readFileSync(sum, 'utf8')}`)
  })
  expect(await updateLockfiles({ ...pm, profile: go, repo: t.repo }, t.base, head)).toMatchObject({
    files: ['go.mod', 'go.sum'],
    derived: ['go.sum'],
  })
  expect(readFileSync(join(t.ws, 'go.sum'), 'utf8')).toBe('x v1.1.0 h1:abc=\ny v1.0.0 h1:good=\n')

  const locked = (lock: string) =>
    RepoProfileSchema.parse({ ...PROFILE, toolchains: [{ ...PROFILE.toolchains[0], lock }] })
  for (const [lock, derived, qs] of [
    // a command of the profile's own runs on the change as it is, and nothing is claimed for it
    ['make lock', [], 'sha512-evil'],
    // the factory's own command, written out in the profile
    ['pnpm install --lockfile-only --ignore-scripts', ['pnpm-lock.yaml'], 'sha512-good'],
  ] as const) {
    const p = await ownTask({ 'pnpm-lock.yaml': LOCK })
    writeFileSync(join(p.ws, 'package.json'), BUMP)
    writeFileSync(join(p.ws, 'pnpm-lock.yaml'), FORGED)
    const at = (await p.repo.commitAll('bump')) as string
    const own = packageManager(bumps())
    const r = await updateLockfiles({ ...own, profile: locked(lock), repo: p.repo }, p.base, at)
    expect(r).toMatchObject({ files: ['pnpm-lock.yaml'], derived })
    expect(readFileSync(join(p.ws, 'pnpm-lock.yaml'), 'utf8')).toContain(qs)
  }
}, 30_000)

it('a lockfile edited without a manifest of its install stays as the agent left it', async () => {
  const profile = RepoProfileSchema.parse({
    ...PROFILE,
    suites: [{ name: 'py', test: 't', parser: 'junit-xml', lockfile: 'py/uv.lock', setup: 's' }],
  })
  const { ws, repo, base } = await ownTask({
    'py/pyproject.toml': '[project]\nname = "p"\n',
    'py/uv.lock': '# uv\n',
  })
  // a transitive package held by the lockfile only
  writeFileSync(join(ws, 'py', 'uv.lock'), '# uv, urllib3 2.5.0\n')
  const only = (await repo.commitAll('transitive')) as string
  const pm = packageManager(bumps())
  expect(await updateLockfiles({ ...pm, profile, repo }, base, only)).toEqual({ status: 'none' })
  // a manifest of the other install changes nothing about that
  writeFileSync(join(ws, 'package.json'), BUMP)
  const head = (await repo.commitAll('bump')) as string
  const r = await updateLockfiles({ ...pm, profile, repo }, base, head)
  expect(r).toMatchObject({ files: ['pnpm-lock.yaml'], derived: ['pnpm-lock.yaml'] })
  expect(readFileSync(join(ws, 'py', 'uv.lock'), 'utf8')).toBe('# uv, urllib3 2.5.0\n')
}, 30_000)

it('after the base branch was merged in, starts from the lockfile the base branch has now', async () => {
  const { root, ws, repo } = await ownTask({ 'pnpm-lock.yaml': `${LOCK}${'\n'.repeat(9)}end\n` })
  writeFileSync(join(ws, 'package.json'), BUMP)
  // an entry of the agent's, away from what the base branch changes: the merge keeps both
  writeFileSync(join(ws, 'pnpm-lock.yaml'), `${LOCK}${'\n'.repeat(9)}end, evil\n`)
  await repo.commitAll('bump')
  const src = join(root, 'src')
  const newer = `${LOCK.replace('sha512-good', 'sha512-newer')}${'\n'.repeat(9)}end\n`
  writeFileSync(join(src, 'pnpm-lock.yaml'), newer)
  g(src, 'commit', '-qam', 'main: newer qs')
  const main = g(src, 'rev-parse', 'HEAD')
  await repo.fetch(src, main)
  await repo.git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '-m', 'update', main])
  const head = await repo.head()
  const pm = packageManager(bumps())
  const base = (await repo.git(['merge-base', main, head])).trim()
  await updateLockfiles({ ...pm, profile: PROFILE, repo }, base, head)
  expect(readFileSync(join(ws, 'pnpm-lock.yaml'), 'utf8')).toBe(newer.replace('4.17.20', '4.18.0'))
}, 30_000)

it('a manifest edit that decides no dependency keeps a fix made in the lockfile alone', async () => {
  const manifest = (more: object) =>
    `${JSON.stringify({ dependencies: { lodash: '4.17.20' }, ...more })}\n`
  const FIXED = LOCK.replace('sha512-good', 'sha512-fixed')
  for (const [more, config, kept] of [
    [{ scripts: { a: 'b' }, version: '2.0.0', jest: {} }, null, true],
    [{ overrides: { qs: '6.11.0' } }, null, false],
    [{ workspaces: ['packages/*'] }, null, false],
    [{ scripts: { a: 'b' } }, '.npmrc', false],
  ] as const) {
    const { ws, repo, base } = await ownTask({
      'package.json': manifest({}),
      'pnpm-lock.yaml': LOCK,
    })
    writeFileSync(join(ws, 'package.json'), manifest(more))
    if (config) writeFileSync(join(ws, config), 'x=y\n')
    writeFileSync(join(ws, 'pnpm-lock.yaml'), FIXED)
    const head = (await repo.commitAll('fix')) as string
    const pm = packageManager(() => {})
    const r = await updateLockfiles({ ...pm, profile: PROFILE, repo }, base, head)
    expect(readFileSync(join(ws, 'pnpm-lock.yaml'), 'utf8')).toBe(kept ? FIXED : LOCK)
    // the agent's entries are in it: nothing is claimed for it
    expect(r).toMatchObject({ status: 'ok', derived: kept ? [] : ['pnpm-lock.yaml'] })
  }
}, 30_000)

it('compares manifests by what decides the lockfile, as a whole where that cannot be told', () => {
  const same = (path: string, a: string, b: string) =>
    dependencyPart(path, a) === dependencyPart(path, b)
  expect(same('package.json', '{"scripts":{"a":"b"},"version":"1.0.0"}', '{}')).toBe(true)
  // a workspace package is linked by its version
  expect(same('packages/a/package.json', '{"version":"1.0.0"}', '{"version":"2.0.0"}')).toBe(false)
  expect(same('package.json', '{"pnpm":{"overrides":{"a":"1"}}}', '{}')).toBe(false)
  // a key twice, or no JSON: any edit counts
  expect(same('package.json', '{"scripts":{},"scripts":{}}', '{"scripts":{}}')).toBe(false)
  expect(same('package.json', '{', '{ ')).toBe(false)
  const py = (more: string) => `[project]\nname = "p"\ndependencies = ["idna"]\n${more}`
  expect(
    same('pyproject.toml', py('version = "1"\n[tool.ruff]\nx = 1\n'), py('version = "2"\n')),
  ).toBe(true)
  expect(same('pyproject.toml', py('[tool.uv]\nx = 1\n'), py(''))).toBe(false)
  expect(
    same('pyproject.toml', py('dynamic = ["version"]\n'), py('dynamic = ["version"] # x\n')),
  ).toBe(false)
  expect(same('go.mod', 'module a\n', 'module a // x\n')).toBe(false)
})

const PROJECT = '[project]\nname = "p"\nversion = "1"\n'
const HATCH = '[build-system]\nrequires = ["hatchling"]\nbuild-backend = "hatchling.build"\n'
/** what the second reader is told of a lockfile the step made: null = vouched for */
it.each<[string, string, Record<string, string>, string | null]>([
  // ordinary repositories
  [
    'pnpm',
    'pnpm-lock.yaml',
    {
      'package.json': JSON.stringify({
        packageManager: 'pnpm@12.1.0+sha512.abc',
        dependencies: { a: '^1 || ~2.0', b: 'npm:@x/b@^1', c: 'workspace:*', d: 'catalog:', e: '' },
        devDependencies: { f: 'github:o/r#v1', g: 'git+https://github.com/o/r.git#v1', h: 'o/r' },
        pnpm: { overrides: { 'a>b': '$b', c: '-', d: 'link:packages/d' } },
        jest: { preset: './h' },
      }),
      'packages/d/package.json': '{"name":"d","dependencies":{"e":"link:../e"}}',
      'packages/e/package.json': '{"name":"e"}',
      'pnpm-workspace.yaml':
        "packages: ['packages/*']\ncatalog: { a: ^1 }\noverrides: { b: ^2 }\nallowBuilds: { esbuild: true }\nminimumReleaseAge: 1440\npatchedDependencies: { a: patches/a.patch }\n",
      'patches/a.patch': 'diff\n',
      '.npmrc': `# ours\nregistry=https://registry.npmjs.org/\n@x:registry = "https://npm.x.com"\n//npm.x.com/:_authToken=\${TOKEN}\nsave-exact=true\npublic-hoist-pattern[]=*eslint*\n`,
      '.nvmrc': 'lts/iron\n',
      '.tool-versions': 'node 22.1.0 # as in CI\npnpm 12.1.0\n',
      'mise.toml':
        '[tools]\nnode = "22"\n"npm:prettier" = { version = "3" }\n[tasks.x]\nrun = "x"\n',
      '.env': 'cache=./h\n',
    },
    null,
  ],
  [
    'npm',
    'package-lock.json',
    {
      'package.json':
        '{"workspaces":["packages/*"],"dependencies":{"d":"file:packages/d"},"overrides":{"a":{".":"1","b":"$b"}}}',
      'packages/d/package.json': '{"name":"d"}',
      '.npmrc': 'engine-strict=true\nfund=false\naudit=false\n',
    },
    null,
  ],
  [
    'yarn berry',
    'yarn.lock',
    {
      '.yarnrc.yml':
        'nodeLinker: node-modules\nnpmScopes: { x: { npmRegistryServer: "https://npm.x.com" } }\n',
    },
    null,
  ],
  [
    'yarn classic',
    'yarn.lock',
    { '.yarnrc': '# x\nregistry "https://registry.yarnpkg.com"\nsave-prefix ""\n' },
    null,
  ],
  [
    'bun',
    'bun.lock',
    { 'bunfig.toml': '[install]\nexact = true\nregistry = "https://npm.x.com"\n[test]\nx = 1\n' },
    null,
  ],
  [
    'uv',
    'uv.lock',
    {
      'pyproject.toml': `${PROJECT}dependencies = ["a[x]>=1; python_version > '3'", "b @ https://x.com/b.whl"]\n${HATCH}[tool.uv]\ndev-dependencies = ["c"]\n[tool.uv.workspace]\nmembers = ["libs/*"]\n[tool.uv.sources]\nd = { workspace = true }\ne = { path = "libs/e" }\nf = [{ git = "https://github.com/o/f", tag = "1" }]\n[[tool.uv.index]]\nname = "x"\nurl = "https://pypi.x.com/simple"\n[tool.ruff]\nx = 1\n`,
      'libs/e/pyproject.toml': PROJECT + HATCH,
      'tools/pyproject.toml': '[tool.ruff]\nx = 1\n',
      '.python-version': '3.12\n',
      'requirements.txt': '-r other.txt\n',
    },
    null,
  ],
  [
    'Go',
    'go.sum',
    {
      'go.work': 'go 1.24\nuse (\n\t.\n\t./lib\n)\n',
      'go.mod': 'module a\ngo 1.24\nreplace x => y v1.0.0\nreplace lib => ./lib\n',
      'lib/go.mod': 'module lib\n',
    },
    null,
  ],
  // settings that lead to something of the repository
  [
    'npm cache',
    'package-lock.json',
    { '.npmrc': 'cache=./h/c\nprefer-offline=true\n' },
    '`.npmrc` sets `cache`',
  ],
  ['npm git', 'package-lock.json', { '.npmrc': 'git=./h/run\n' }, '`.npmrc` sets `git`'],
  [
    'uv path dependency with a backend',
    'uv.lock',
    {
      'pyproject.toml': `${PROJECT}dependencies = ["lib"]\n[tool.uv.sources]\nlib = { path = "./lib" }\n`,
      'lib/pyproject.toml':
        '[build-system]\nrequires = []\nbuild-backend = "be"\nbackend-path = ["."]\n',
    },
    '`lib/pyproject.toml` has a build backend of its own (`backend-path`)',
  ],
  [
    'uv path dependency',
    'uv.lock',
    { 'pyproject.toml': `${PROJECT}[tool.uv.sources]\nlib = { path = "./lib" }\n` },
    '`pyproject.toml` names `./lib`',
  ],
  [
    'Python file requirement',
    'uv.lock',
    { 'pyproject.toml': `${PROJECT}dependencies = ["lib @ file:///workspace/lib"]\n` },
    '`pyproject.toml` names `lib?@?file:///workspace/lib`',
  ],
  ['Python build', 'uv.lock', { 'pyproject.toml': HATCH }, '`pyproject.toml` has a build and no'],
  [
    'Python dynamic',
    'uv.lock',
    { 'pyproject.toml': '[project]\nname = "p"\ndynamic = ["version"]\n' },
    '`pyproject.toml` has its build work out metadata',
  ],
  ...[
    'file:../x',
    'file:x',
    'link:./x',
    './x',
    'x.tgz',
    'h/x.tgz',
    'git+file:///x',
    'portal:x',
  ].map((spec): [string, string, Record<string, string>, string] => [
    `JS dependency ${spec}`,
    'package-lock.json',
    { 'package.json': JSON.stringify({ dependencies: { x: spec } }) },
    `\`package.json\` names \`${spec}\``,
  ]),
  [
    'an archive in a workspace',
    'package-lock.json',
    {
      'package.json': '{"workspaces":["p/*"],"overrides":{"a":{"b":"file:p/x.tgz"}}}',
      'p/x.tgz': 'x',
    },
    '`package.json` names `file:p/x.tgz`',
  ],
  [
    'Go directory',
    'go.sum',
    { 'go.mod': 'module a\nreplace x => ./h\n', 'h/go.mod': 'module x\n' },
    '`go.mod` names `./h`',
  ],
  ['yarn cache', 'yarn.lock', { '.yarn/cache/a.zip': 'x' }, '`.yarn/cache/a.zip` may decide'],
  [
    'package.yaml',
    'pnpm-lock.yaml',
    { 'p/package.yaml': 'name: p' },
    '`p/package.yaml` may decide',
  ],
  // a key that is not known, in each format
  ...(
    [
      ['pnpm-lock.yaml', '.npmrc', 'new-key=1', 'new-key'],
      ['pnpm-lock.yaml', '.npmrc', 'registry=http://x.com', 'registry'],
      ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'newKey: 1', 'newKey'],
      ['pnpm-lock.yaml', 'package.json', '{"pnpm":{"newKey":1}}', 'pnpm.newKey'],
      ['pnpm-lock.yaml', 'package.json', '{"packageManager":"pnpm@https://x"}', 'packageManager'],
      ['yarn.lock', '.yarnrc.yml', 'newKey: 1', 'newKey'],
      ['yarn.lock', '.yarnrc.yml', 'enableGlobalCache: false', 'enableGlobalCache'],
      ['yarn.lock', '.yarnrc', 'new-key "1"', 'new-key'],
      ['yarn.lock', '.env.yarn', 'NEW_KEY=1', 'NEW_KEY'],
      ['bun.lock', '.env', 'export NEW_KEY=1', 'NEW_KEY'],
      ['bun.lock', 'bunfig.toml', '[install]\nnewKey = 1', 'install.newKey'],
      ['uv.lock', 'uv.toml', 'new-key = 1', 'new-key'],
      ['uv.lock', 'pyproject.toml', '[tool.uv]\nnew-key = 1', 'tool.uv.new-key'],
      ['go.sum', 'go.mod', 'module a\nnewkey x', 'newkey'],
      ['go.sum', 'mise.toml', '[env]\nA = 1', 'env'],
      ['go.sum', '.tool-versions', 'go path:./h', 'go'],
      ['pnpm-lock.yaml', '.corepack.env', 'NEW_KEY=1', 'NEW_KEY'],
      // the agent's words do not reach the prompt as sentences
      ['pnpm-lock.yaml', '.npmrc', 'x` is fine\n', 'x??is?fine'],
    ] as const
  ).map(([lockfile, file, text, key]): [string, string, Record<string, string>, string] => [
    `unknown ${key} in ${file}`,
    lockfile,
    { [file]: text },
    `\`${file}\` sets \`${key}\``,
  ]),
  // what cannot be read
  ...(
    [
      ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'a: &x 1'],
      ['pnpm-lock.yaml', 'package.json', '{"name":"a","name":"b"}'],
      ['yarn.lock', '.yarnrc', 'save-prefix "" yarn-offline-mirror "./h"'],
      ['bun.lock', 'bunfig.toml', '['],
      ['uv.lock', 'pyproject.toml', '['],
    ] as const
  ).map(([lockfile, file, text]): [string, string, Record<string, string>, string] => [
    `unreadable ${file}`,
    lockfile,
    { [file]: text },
    `\`${file}\` cannot be read`,
  ]),
])(
  'vouches only for a lockfile whose inputs are known to be harmless: %s',
  async (_, lockfile, files, told) => {
    const { ws, repo, base } = await ownTask(files)
    writeFileSync(join(ws, lockfile), 'made by the step\n')
    const head = (await repo.commitAll('step')) as string
    const detail = {
      files: [lockfile],
      commands: ['lock'],
      commit: head,
      derived: [lockfile],
      base,
    }
    const events = [{ cause: 'lockfile_written', detail }] as unknown as WorkEvent[]
    const [note, ...more] = await lockfileNotes(repo, events, base, head)
    expect([note?.file, more]).toEqual([lockfile, []])
    if (told === null) expect(note?.check).toBeNull()
    else expect(note?.check).toContain(told)
  },
)

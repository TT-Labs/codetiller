import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { type RepoProfile, RepoProfileSchema } from '../profile/profile.js'
import { installAccess } from '../sandbox/registry.js'
import type { ExecRequest, ExecResult, Sandbox } from '../sandbox/sandbox.js'
import { lockCommand, outputsOf, unproxy, updateLockfiles } from './lockfile.js'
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
  expect(lockCommand('yarn.lock')).toMatchObject({
    command: expect.stringContaining('.yarnrc.yml'),
  })
  expect(lockCommand('bun.lock')).toEqual({ command: 'bun install --lockfile-only' })
  expect(lockCommand('api/go.sum')).toEqual({ command: 'cd api && go mod tidy' })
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
  expect(outputsOf('api/go.sum')).toEqual(['api/go.mod', 'api/go.sum'])
  expect(outputsOf('pnpm-lock.yaml')).toEqual(['pnpm-lock.yaml'])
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
  for (const [p, t] of Object.entries(base)) writeFileSync(join(src, p), t)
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
  const { rmSync } = await import('node:fs')
  const planted = packageManager((tree) => {
    rmSync(join(tree, 'pnpm-lock.yaml'))
    symlinkSync(secret, join(tree, 'pnpm-lock.yaml'))
  })
  expect(await updateLockfiles({ ...planted, profile: PROFILE, repo }, base, head)).toEqual({
    status: 'ok',
    files: [],
    commands: ['pnpm install --lockfile-only --ignore-scripts'],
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

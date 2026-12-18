import { chmod, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import type { RepoProfile } from '../profile/profile.js'
import { type Install, installsOf } from '../sandbox/deps.js'
import type { InstallAccess } from '../sandbox/registry.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import type { TaskRepo } from './repo.js'

/**
 * The lockfile step (#84). The agent has no network but the model gateway: it cannot resolve a
 * version or learn its integrity hash, so it edits the manifests only. When a change touches a
 * manifest, the factory runs the repository's own package manager on an export of the change, in
 * a container that reaches only the registry proxy (the install network of verification, no
 * credentials), and takes the lockfile it wrote.
 */

/** files a change to which can leave a lockfile behind */
export const MANIFESTS = ['package.json', 'go.mod', 'pyproject.toml']

const WORKSPACE = '/workspace'
const JS_LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb']
const GO_LOCKFILES = ['go.sum', 'go.mod']
const PY_LOCKFILES = ['uv.lock', 'poetry.lock']

const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
const at = (dir: string, file: string) => (dir ? `${dir}/${file}` : file)
const cd = (dir: string) => (dir ? `cd ${dir} && ` : '')

/** The manifest that a lockfile of this name is made from; undefined = any of them. */
function manifestOf(lockfile: string): string | undefined {
  const name = basename(lockfile)
  if (JS_LOCKFILES.includes(name)) return 'package.json'
  if (GO_LOCKFILES.includes(name)) return 'go.mod'
  if (PY_LOCKFILES.includes(name)) return 'pyproject.toml'
  return undefined
}

/** What the step may take back from the export: the lockfile, and for Go the go.mod `tidy` rewrites. */
export function outputsOf(lockfile: string): string[] {
  const dir = dirOf(lockfile)
  return GO_LOCKFILES.includes(basename(lockfile))
    ? [at(dir, 'go.mod'), at(dir, 'go.sum')]
    : [lockfile]
}

export type LockCommand = { command: string } | { unsupported: string } | null

/**
 * The command that updates `lockfile` from its manifests, by the lockfile's name: for a profile
 * that names none (a `.factory/factory.yaml` from before there was a `lock`). null = nothing to
 * write (requirements.txt, a pyproject.toml without a lockfile: the manifest is what installs).
 */
export function lockCommand(lockfile: string): LockCommand {
  const dir = dirOf(lockfile)
  const name = basename(lockfile)
  const run = (c: string) => ({ command: `${cd(dir)}${c}` })
  switch (name) {
    case 'pnpm-lock.yaml':
      return run('pnpm install --lockfile-only --ignore-scripts')
    case 'package-lock.json':
      return run('npm install --package-lock-only --ignore-scripts --no-audit --no-fund')
    case 'yarn.lock':
      // berry repos carry .yarnrc.yml and can update the lockfile alone; classic cannot
      return run(
        'if [ -f .yarnrc.yml ]; then yarn install --mode update-lockfile; else yarn install --ignore-scripts --non-interactive; fi',
      )
    case 'bun.lock':
    case 'bun.lockb':
      return run('bun install --lockfile-only')
    case 'go.sum':
    case 'go.mod':
      return run('go mod tidy')
    case 'uv.lock':
      return run('uv lock')
    case 'poetry.lock':
      return {
        unsupported: `${lockfile}: the factory does not update Poetry lockfiles. Update ${lockfile} outside the factory, or name the command in \`lock\` of its toolchain in .factory/factory.yaml`,
      }
    case 'requirements.txt':
    case 'pyproject.toml':
    case 'setup.py':
      return null
    default:
      return {
        unsupported: `${lockfile}: no known command updates it. Name one in \`lock\` of its toolchain in .factory/factory.yaml`,
      }
  }
}

/** Does a change to `path` concern the install with this lockfile? */
function concerns(install: Pick<Install, 'lockfile'>, path: string): boolean {
  const name = basename(path)
  if (!MANIFESTS.includes(name)) return false
  const want = manifestOf(install.lockfile)
  if (want && want !== name) return false
  const dir = dirOf(install.lockfile)
  return dir === '' || path.startsWith(`${dir}/`)
}

/** Is `target` inside `root` once links are followed? */
async function inside(root: string, target: string): Promise<boolean> {
  let dir = dirname(target)
  while (!(await realpath(dir).catch(() => null))) dir = dirname(dir)
  const real = await realpath(dir)
  const base = await realpath(root)
  return real === base || real.startsWith(base + sep)
}

/** A regular file at `path` under `root`, never through a link; null = none there. */
async function readRegular(root: string, path: string): Promise<Buffer | null> {
  const target = join(root, path)
  if (!(await inside(root, target))) return null
  const st = await lstat(target).catch(() => null)
  if (!st?.isFile()) return null
  return readFile(target)
}

/**
 * The proxy's addresses in a lockfile turned back into the registries' own (npm and uv write the
 * URL they fetched from). A lockfile that still names the proxy afterwards is refused: it would
 * not install anywhere else.
 */
export function unproxy(text: Buffer, access: InstallAccess | undefined): Buffer {
  const upstreams = Object.entries(access?.upstreams ?? {})
  if (!upstreams.length) return text
  let out = text.toString('latin1')
  for (const [proxied, upstream] of upstreams) out = out.replaceAll(proxied, upstream)
  const hosts = new Set(upstreams.map(([proxied]) => new URL(proxied).host))
  for (const host of hosts)
    if (out.includes(host)) throw new Error(`it names the registry proxy (${host})`)
  return Buffer.from(out, 'latin1')
}

export interface LockfileDeps {
  sandbox: Sandbox
  /** the profile of the task's base: what the agent wrote into `.factory/` decides nothing */
  profile: RepoProfile
  repo: TaskRepo
  log?: (m: string) => void
}

export type LockfileResult =
  /** no manifest changed, or none with a lockfile to write */
  | { status: 'none' }
  /** `files`: what changed in the workspace (empty: the lockfile was already in step) */
  | { status: 'ok'; files: string[]; commands: string[] }
  | { status: 'fail'; note: string }

const tail = (s: string, n: number) => (s.length > n ? `…${s.slice(-n)}` : s)

/**
 * Bring the lockfiles of `head` in step with its manifests, for the manifests the change since
 * `base` touched. Runs on an export of `head`; what changed is written into the task's work tree
 * (regular files only, never through a link) for the caller to commit.
 */
export async function updateLockfiles(
  deps: LockfileDeps,
  base: string,
  head: string,
): Promise<LockfileResult> {
  const changed = (await deps.repo.git(['diff', '--name-only', '-z', base, head]))
    .split('\0')
    .filter((p) => p && MANIFESTS.includes(basename(p)))
  if (!changed.length) return { status: 'none' }
  const tree = await deps.repo.exportTree(head)
  try {
    let installs: Install[]
    try {
      installs = (await installsOf(deps.profile, tree)).installs
    } catch (e) {
      return { status: 'fail', note: `lockfile step failed: ${(e as Error).message}` }
    }
    const steps: { lockfile: string; command: string }[] = []
    for (const install of installs) {
      if (!changed.some((p) => concerns(install, p))) continue
      const how: LockCommand = install.lock
        ? { command: install.lock }
        : lockCommand(install.lockfile)
      if (!how) continue
      if ('unsupported' in how)
        return { status: 'fail', note: `lockfile step not possible: ${how.unsupported}` }
      steps.push({ lockfile: install.lockfile, command: how.command })
    }
    if (!steps.length) return { status: 'none' }
    // the container's user writes the lockfile next to the manifests of an export the host made
    await chmod(tree, 0o777)
    for (const s of steps)
      for (const out of outputsOf(s.lockfile)) {
        const dir = join(tree, dirOf(out))
        if (await inside(tree, join(dir, 'x'))) await chmod(dir, 0o777).catch(() => {})
        const st = await lstat(join(tree, out)).catch(() => null)
        if (st?.isFile()) await chmod(join(tree, out), 0o666)
      }
    // the same way out as the dependency install of verification: the registry proxy alone
    const access = await deps.sandbox.installAccess?.()
    const files: string[] = []
    for (const s of steps) {
      deps.log?.(`lockfile: ${s.command}`)
      const res = await deps.sandbox.exec({
        image: deps.profile.image,
        cmd: ['sh', '-c', s.command],
        mounts: [{ host: tree, container: WORKSPACE }],
        workdir: WORKSPACE,
        network: access?.network,
        env: access?.env,
        limits: { timeout_s: 900 },
      })
      if (res.exitCode !== 0 || res.timedOut) {
        const why = res.timedOut ? 'timed out' : `exited ${res.exitCode}`
        const output = tail(`${res.stdout}\n${res.stderr}`.trim(), 3000)
        return {
          status: 'fail',
          note: `lockfile step failed: \`${s.command}\` ${why} on the manifests of the change. Fix the manifest (a version that exists, constraints that fit together); do not write the lockfile by hand.\n\n${output}`,
        }
      }
      for (const out of outputsOf(s.lockfile)) {
        const raw = await readRegular(tree, out)
        if (raw === null) continue
        let text: Buffer
        try {
          text = unproxy(raw, access)
        } catch (e) {
          return { status: 'fail', note: `lockfile step failed: ${out}: ${(e as Error).message}` }
        }
        const before = await deps.repo.git(['show', `${head}:${out}`]).then(
          (t) => Buffer.from(t),
          () => null,
        )
        if (before?.equals(text)) continue
        await writeInto(deps.repo.workTree, out, text)
        if (!files.includes(out)) files.push(out)
      }
    }
    return { status: 'ok', files, commands: steps.map((s) => s.command) }
  } finally {
    await rm(tree, { recursive: true, force: true })
  }
}

/** Write `path` of the work tree: what is in the way (a link, a directory) is replaced, never written through. */
async function writeInto(root: string, path: string, content: Buffer) {
  const target = join(root, path)
  if (!(await inside(root, target))) throw new Error(`${path} leads outside the workspace`)
  await rm(target, { recursive: true, force: true })
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content)
}

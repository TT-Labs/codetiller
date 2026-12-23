import { createHash } from 'node:crypto'
import { access, lstat, readdir, readFile, readlink } from 'node:fs/promises'
import { join, posix } from 'node:path'
import type { RepoProfile, Toolchain } from '../profile/profile.js'
import { sha256, stableStringify } from '../util/hash.js'
import type { InstallGrant } from './registry.js'
import type { Sandbox } from './sandbox.js'

const WORKSPACE = '/workspace'
const MARKER = '.tiller-ready-v2'
// tool caches written at runtime inside node_modules; pre-created so tmpfs can mount over them
// in the read-only volume
const SCRATCH = ['.vite-temp', '.vite', '.cache']
/** exit code of the install step when a volume is not writable by the sandbox user */
const UNWRITABLE = 97
/** where the ownership handover mounts the volumes */
const OWN = '/own'
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

export interface DepsMount {
  /** every volume of installed dependencies: mounted read-only into agent and test containers */
  volumes: { name: string; container: string; readonly: true }[]
  /** writable scratch dirs inside those volumes */
  scratch: string[]
  toolchain: Toolchain
}

/** One dependency install: the main toolchain's, or that of a suite with a lockfile of its own. */
export interface Install {
  /** what distinguishes it in volume names; '' = the main toolchain */
  label: string
  lockfile: string
  setup: string
  /** the profile's command that updates the lockfile from the manifests */
  lock?: string
  deps: string[]
  cache?: { volume: string; path: string }
}

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  )

/** Pick the toolchain whose lockfile exists in the workspace (repos migrate package managers). */
export async function resolveToolchain(profile: RepoProfile, ws: string): Promise<Toolchain> {
  for (const t of profile.toolchains) if (await exists(join(ws, t.lockfile))) return t
  throw new Error(
    `no known lockfile in ${ws} (${profile.toolchains.map((t) => t.lockfile).join(', ')})`,
  )
}

/**
 * The dependency installs of `ws`: the main toolchain's, then each suite with a lockfile and a
 * setup of its own (a second language) whose lockfile is there.
 */
export async function installsOf(
  profile: RepoProfile,
  ws: string,
): Promise<{ toolchain: Toolchain; installs: Install[] }> {
  const toolchain = await resolveToolchain(profile, ws)
  const installs: Install[] = [{ label: '', ...toolchain }]
  for (const s of profile.suites)
    if (s.lockfile && s.setup && (await exists(join(ws, s.lockfile))))
      installs.push({
        label: s.name,
        lockfile: s.lockfile,
        setup: s.setup,
        lock: s.lock,
        deps: s.deps ?? ['node_modules'],
        cache: s.cache,
      })
  return { toolchain, installs }
}

/** What the installs of `profile` may read beyond the registries that serve everything by name. */
export const installGrant = (profile: RepoProfile): InstallGrant | undefined =>
  profile.goModules ? { go: profile.goModules } : undefined

/** a dependency path of the profile as a path in the container */
const inContainer = (p: string) => (p.startsWith('/') ? p : `${WORKSPACE}/${p}`)

/**
 * `owner/name` as part of a volume name, one to one: `a-b/c` and `a/b-c` get names of their own
 * (`_` is doubled, so `_.` can only be the slash).
 */
export const repoSlug = (repo: string) => repo.replaceAll('_', '__').replaceAll('/', '_.')

type Ecosystem = 'js' | 'py' | 'go'

/** A file of the tree that an install reads or runs. */
interface Input {
  path: string
  ecosystem: Ecosystem
  /** what of it goes into the key */
  text: string
  /** it is code the install runs, or names code of the tree that it runs: what that code reads cannot be listed */
  code: boolean
}

/** package.json fields no install reads */
const INERT = new Set([
  ...['version', 'description', 'keywords', 'author', 'contributors', 'license', 'homepage'],
  ...['repository', 'bugs', 'funding', 'files', 'main', 'module', 'types', 'typings', 'exports'],
  ...['imports', 'browser', 'sideEffects', 'type'],
])
/** scripts a package manager runs during an install */
const LIFECYCLE = /^((pre|post)?(install|prepare)|prepublish|dependencies|pnpm:devPreinstall)$/
const JS_FILES = new Set([
  ...['.npmrc', '.pnpmfile.cjs', '.pnpmfile.mjs', 'pnpm-workspace.yaml', '.yarnrc', '.yarnrc.yml'],
  ...['bunfig.toml', 'binding.gyp', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock'],
  ...['pnpm-lock.yaml', 'bun.lock', 'bun.lockb'],
])
/** run by the install itself: a pnpm hook file, a native build, a yarn plugin */
const JS_CODE = /(^|\/)(\.pnpmfile\.[cm]js|binding\.gyp|\.yarn\/plugins\/.*)$/
const JS_DIRS = /(^|\/)(\.yarn\/(plugins|releases|patches)|patches)\//
/** a Python project: installing it runs its build backend, which reads what it likes of the tree */
const PY_PROJECT = new Set(['pyproject.toml', 'setup.py', 'setup.cfg'])
const PY_FILES = new Set([
  ...['uv.toml', 'pip.conf', 'poetry.toml', 'Pipfile', 'MANIFEST.in'],
  ...['uv.lock', 'poetry.lock', 'pdm.lock', 'Pipfile.lock'],
])
const PY_LISTS =
  /^(requirements|constraints)[\w.-]*\.(txt|in)$|(^|\/)requirements\/[^/]+\.(txt|in)$/
const GO_FILES = new Set(['go.mod', 'go.sum', 'go.work', 'go.work.sum'])

const digest = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

/** Every file and link under `root`, in a fixed order; `.git` and the `skip`ped paths are left out. */
async function* walk(
  root: string,
  skip: (name: string, path: string) => boolean,
  dir = '',
): AsyncGenerator<{ path: string; link: boolean }> {
  const entries = await readdir(join(root, dir), { withFileTypes: true })
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const path = dir ? `${dir}/${e.name}` : e.name
    if (e.name === '.git' || skip(e.name, path)) continue
    if (e.isDirectory()) yield* walk(root, skip, path)
    else if (e.isFile() || e.isSymbolicLink()) yield { path, link: e.isSymbolicLink() }
  }
}

function ecosystemOfFile(path: string): Ecosystem | undefined {
  const name = posix.basename(path)
  if (name === 'package.json' || JS_FILES.has(name) || JS_DIRS.test(path)) return 'js'
  if (PY_PROJECT.has(name) || PY_FILES.has(name) || PY_LISTS.test(path)) return 'py'
  if (GO_FILES.has(name)) return 'go'
  return undefined
}

/** What of a package.json an install reads, and whether it has the install run a script. */
function packageJson(raw: string): Pick<Input, 'text' | 'code'> {
  try {
    const pkg = JSON.parse(raw) as Record<string, unknown>
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('not an object')
    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}
    return {
      // by content, not bytes: a file written again with other spacing is the same file
      text: stableStringify(Object.fromEntries(Object.entries(pkg).filter(([k]) => !INERT.has(k)))),
      code: Object.keys(scripts).some((k) => LIFECYCLE.test(k)),
    }
  } catch {
    // a package manager may read it some other way: every byte counts, and it may run anything
    return { text: raw, code: true }
  }
}

/**
 * The files of `ws` that decide what an install does besides the lockfile: manifests (their
 * scripts and settings), package manager configuration and hooks, patches, Python project files,
 * Go module files. `deps` = the profile's dependency paths (volumes, not part of the tree).
 */
async function installInputs(ws: string, deps: Set<string>): Promise<Input[]> {
  const inputs: Input[] = []
  // node_modules: what an install writes (a package's own beside the mounted volume), never read
  const skip = (name: string, path: string) => name === 'node_modules' || deps.has(path)
  for await (const { path, link } of walk(ws, skip)) {
    const ecosystem = ecosystemOfFile(path)
    if (!ecosystem) continue
    // a link's content is another file's: the name it points to is all that is known here
    if (link) {
      const text = `link:${await readlink(join(ws, path))}`
      inputs.push({ path, ecosystem, text, code: true })
      continue
    }
    const raw = await readFile(join(ws, path))
    const name = posix.basename(path)
    inputs.push(
      name === 'package.json'
        ? { path, ecosystem, ...packageJson(raw.toString('utf8')) }
        : { path, ecosystem, text: digest(raw), code: JS_CODE.test(path) || PY_PROJECT.has(name) },
    )
  }
  return inputs
}

/** A hash of everything in `ws` outside the dependency paths: names, content, the executable bit, links. */
async function treeHash(ws: string, deps: Set<string>): Promise<string> {
  const hash = createHash('sha256')
  for await (const { path, link } of walk(ws, (_, p) => deps.has(p))) {
    const full = join(ws, path)
    if (link) hash.update(`${path}\0link\0${await readlink(full)}\0`)
    else {
      const exec = ((await lstat(full)).mode & 0o111) !== 0
      hash.update(`${path}\0${exec ? 'x' : '-'}\0${digest(await readFile(full))}\0`)
    }
  }
  return hash.digest('hex')
}

const ARGS = String.raw`(?: [\w./@=:,+~^"'\[\]-]+)*`
/** setup steps that are a package manager's install and nothing else, by ecosystem */
const STEPS: [Ecosystem | undefined, RegExp][] = [
  [undefined, /^cd [\w./@-]+$/],
  ['js', new RegExp(`^(?:corepack )?(?:pnpm|npm|bun) (?:install|i|ci|fetch)${ARGS}$`)],
  // yarn runs a script of that name when given a word: flags only
  ['js', /^(?:corepack )?yarn(?: install)?(?: --?[\w=./:-]+)*$/],
  ['go', new RegExp(`^go mod download${ARGS}$`)],
  ['py', new RegExp(`^uv (?:venv|sync|export|pip install)${ARGS}$`)],
  ['py', new RegExp(`^(?:poetry|pdm|pipenv) (?:install|sync)${ARGS}$`)],
  [
    'py',
    new RegExp(
      `^(?:[\\w./-]+/)?(?:python3?(?:\\.\\d+)? -m (?:venv|pip install)|pip3? install)${ARGS}$`,
    ),
  ],
]

/**
 * The ecosystems a setup command installs for, when every step of it is a package manager's
 * install. `null`: it does something else too (a script of the repository, `make`, a pipe), and
 * what that reads of the tree cannot be told.
 */
export function setupEcosystems(setup: string): Set<Ecosystem> | null {
  const found = new Set<Ecosystem>()
  for (const step of setup.replace(/[()]/g, ' ').split('&&')) {
    const hit = STEPS.find(([, re]) => re.test(step.trim().replace(/\s+/g, ' ')))
    if (!hit) return null
    if (hit[0]) found.add(hit[0])
  }
  return found
}

const ecosystemOfLockfile = (lockfile: string): Ecosystem | undefined =>
  ecosystemOfFile(lockfile) ?? (/\.txt$/.test(lockfile) ? 'py' : undefined)

export interface DepsOptions {
  /**
   * The tree is a commit of the repository as checked out (the task's base, the head being
   * onboarded): nothing a run wrote is in it. Only such an install fills the volumes other trees
   * share and writes the repository's package cache.
   */
  base?: boolean
}

/**
 * Installed deps live in named volumes, installed once, then mounted read-only into agent +
 * verify containers (bind-mount installs on macOS take minutes).
 *
 * An install runs code of the tree it installs for (lifecycle scripts, a `.pnpmfile.cjs`, a
 * build backend) and could leave anything in the volume. So a volume is named by everything
 * that decides the install: repository, lockfile, setup, paths, and the install inputs of the
 * tree ({@link installInputs}). And only an install on a `base` tree fills the volume of that
 * name. Any other tree (a run's workspace, an export of its commit, that export with the checks
 * put back) uses that volume when it is there: same inputs, built from the repository's own
 * code. When it is not, it installs into a volume of its own kind, which a base tree never
 * reads: shared with other such trees of the same inputs when the install runs no code of the
 * tree, else named by the whole tree, so no tree gets what another tree's code wrote.
 */
const inflight = new Map<string, Promise<DepsMount['volumes']>>()

/** Concurrency-safe: parallel runs needing the same volumes share one install. */
export async function ensureDeps(
  sandbox: Sandbox,
  profile: RepoProfile,
  ws: string,
  repo: string,
  log: (m: string) => void = () => {},
  opts: DepsOptions = {},
): Promise<DepsMount> {
  const { toolchain, installs } = await installsOf(profile, ws)
  const slug = repoSlug(repo)
  const paths = new Set(
    installs.flatMap((i) =>
      i.deps.filter((d) => !d.startsWith('/')).map((d) => posix.normalize(d)),
    ),
  )
  const inputs = await installInputs(ws, paths)
  let tree: Promise<string> | undefined
  const volumes: DepsMount['volumes'] = []
  for (const install of installs) {
    const lock = digest(await readFile(join(ws, install.lockfile)))
    // a setup that is more than package manager installs may read any of the inputs, and more
    const plain = setupEcosystems(install.setup)
    const lockEcosystem = ecosystemOfLockfile(install.lockfile)
    if (plain && lockEcosystem) plain.add(lockEcosystem)
    const mine = plain?.size ? inputs.filter((i) => plain.has(i.ecosystem)) : inputs
    const label = install.label ? `-${install.label.replace(/[^\w.-]/g, '_')}` : ''
    const name = (key: unknown[]) =>
      `tiller-deps-${slug}-${sha256(JSON.stringify(key)).slice(0, 12)}${label}`
    // What is installed where is part of the identity: a profile that adds a path or changes the
    // install must not find the volumes of the old one "ready".
    const key = [
      repo,
      install.label,
      lock,
      install.setup,
      install.deps,
      mine.map((i) => [i.path, i.text]),
    ]
    const shared = name(key)
    const start = (base: string, cache: boolean) => {
      let p = inflight.get(base)
      if (!p) {
        p = installDeps(sandbox, profile, ws, base, install, cache ? slug : undefined, log)
        inflight.set(base, p)
        p.catch(() => inflight.delete(base))
      }
      return p
    }
    if (opts.base) {
      volumes.push(...(await start(shared, true)))
      continue
    }
    // under way or done for a base tree: the repository's own install of these inputs
    const found =
      (await inflight.get(shared)?.catch(() => undefined)) ??
      (await readyVolumes(sandbox, profile, ws, shared, install))
    if (found) {
      volumes.push(...found)
      continue
    }
    const code = !plain || mine.some((i) => i.code)
    if (code) tree ??= treeHash(ws, paths)
    // no package cache: what this install's code could write there, later installs would read
    volumes.push(...(await start(name([...key, 'run', code ? await tree : '']), false)))
  }
  const scratch = volumes
    .filter((v) => v.container.endsWith('/node_modules'))
    .flatMap((v) => SCRATCH.map((d) => `${v.container}/${d}`))
  return { volumes, scratch, toolchain }
}

/** the volumes of one install: the first path keeps the plain name, the others get a suffix */
const volumesOf = (base: string, install: Install) =>
  install.deps.map((path, i) => ({
    name: i === 0 ? base : `${base}-${sha256(path).slice(0, 6)}`,
    container: inContainer(path),
  }))

/** Is the install in the volumes named `base` complete (its marker is there)? */
async function isReady(
  sandbox: Sandbox,
  profile: RepoProfile,
  ws: string,
  base: string,
  install: Install,
) {
  const first = volumesOf(base, install)[0] as { name: string; container: string }
  const check = await sandbox.exec({
    image: profile.image,
    cmd: ['test', '-f', `${first.container}/${MARKER}`],
    mounts: [{ host: ws, container: WORKSPACE }],
    volumes: [first],
    network: 'none',
    limits: { timeout_s: 60 },
  })
  return check.exitCode === 0
}

/** The volumes named `base`, read-only, when their install is complete. */
async function readyVolumes(
  sandbox: Sandbox,
  profile: RepoProfile,
  ws: string,
  base: string,
  install: Install,
) {
  if (!(await isReady(sandbox, profile, ws, base, install))) return undefined
  return volumesOf(base, install).map((v) => ({ ...v, readonly: true as const }))
}

/** `cacheSlug`: the repository whose package cache this install reads and writes; absent = none. */
async function installDeps(
  sandbox: Sandbox,
  profile: RepoProfile,
  ws: string,
  base: string,
  install: Install,
  cacheSlug: string | undefined,
  log: (m: string) => void,
): Promise<DepsMount['volumes']> {
  const mounts = [{ host: ws, container: WORKSPACE }]
  const volumes = volumesOf(base, install)
  const first = volumes[0] as (typeof volumes)[number]
  const marker = `${first.container}/${MARKER}`
  // the package manager's cache, one per repository: an install driven by one repo's agent must
  // not write into what another repo's installs read from. Without one the package manager
  // keeps its cache in the container, and it goes away with it.
  const cache =
    install.cache && cacheSlug !== undefined
      ? [{ name: `${install.cache.volume}-${cacheSlug}`, container: install.cache.path }]
      : []
  // An install runs code the agent chose (install scripts, an edited lockfile): it reaches the
  // registries through the proxy and nothing else. Without a proxy (tests, opt-out): open network.
  if (!(await isReady(sandbox, profile, ws, base, install))) {
    log(
      `deps: ${install.lockfile} → volume ${base} (one-off install${cacheSlug === undefined ? ', for this tree, without the package cache' : ''})`,
    )
    // fresh volumes are root-owned, the cache's too when the image has no such directory
    const owned = [...volumes, ...cache]
    if (sandbox.ownVolumes) await sandbox.ownVolumes(owned)
    else {
      // each volume at a path of its own and no workspace: the workspace can be a directory
      // root cannot traverse without DAC_OVERRIDE (a verify export is mkdtemp's 0700 of uid
      // 1000), and then the mount points below it are out of reach
      const chown = await sandbox.exec({
        image: profile.image,
        user: '0:0',
        caps: ['CHOWN'],
        cmd: ['chown', '1000:1000', ...owned.map((_, i) => `${OWN}/${i}`)],
        volumes: owned.map((v, i) => ({ name: v.name, container: `${OWN}/${i}` })),
        network: 'none',
        limits: { timeout_s: 60 },
      })
      if (chown.exitCode !== 0 || chown.timedOut)
        throw new Error(
          `deps: could not hand ${owned.map((v) => `volume ${v.name} (${v.container})`).join(', ')} to uid 1000: chown ${chown.timedOut ? 'timed out' : `exited ${chown.exitCode}`}: ${`${chown.stdout}\n${chown.stderr}`.trim().slice(-500)}`,
        )
    }
    const scratch = volumes
      .filter((v) => v.container.endsWith('/node_modules'))
      .flatMap((v) => SCRATCH.map((d) => `${v.container}/${d}`))
    // a volume the handover did not reach fails here, by name, not as a package manager's
    // "Permission denied" somewhere inside it
    const writable = owned.map(
      (v) =>
        `{ test -w ${quote(v.container)} || { echo ${quote(`tiller: volume ${v.name} (${v.container}) is not writable by uid 1000; its ownership was not handed over`)} >&2; exit ${UNWRITABLE}; }; }`,
    )
    const after = [...(scratch.length ? [`mkdir -p ${scratch.join(' ')}`] : []), `touch ${marker}`]
    // Go by list: the modules the base commit names (profile.goModules), or nothing of Go
    const access = await sandbox.installAccess?.(installGrant(profile))
    const res = await sandbox
      .exec({
        image: profile.image,
        // subshell: a setup that ends with `exit` must not skip the marker
        cmd: [
          'sh',
          '-c',
          `${writable.join(' && ')} && (${install.setup}) && ${after.join(' && ')}`,
        ],
        mounts,
        volumes: owned,
        workdir: WORKSPACE,
        network: access?.network,
        env: {
          ...access?.env,
          // pnpm 12 reads its own prefix: without this its store is a directory of the container
          // that goes away with it, and the store volume stays empty
          ...(install.cache && install.lockfile.endsWith('pnpm-lock.yaml')
            ? { pnpm_config_store_dir: install.cache.path }
            : {}),
        },
        limits: { timeout_s: 1800 },
      })
      // the install is over: so is what it was granted
      .finally(() => access?.close?.())
    const unwritable = res.stderr.match(/^tiller: volume .*$/m)
    if (res.exitCode === UNWRITABLE && unwritable)
      throw new Error(`deps: ${unwritable[0].slice(8)}`)
    if (res.exitCode !== 0)
      throw new Error(`deps install failed: ${`${res.stdout}\n${res.stderr}`.trim().slice(-1500)}`)
  }
  return volumes.map((v) => ({ ...v, readonly: true as const }))
}

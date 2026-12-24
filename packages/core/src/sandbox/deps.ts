import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { dirname, join, posix, sep } from 'node:path'
import { type Ecosystem, installFile } from '../profile/install-files.js'
import type { RepoProfile, Toolchain } from '../profile/profile.js'
import { sha256, stableStringify } from '../util/hash.js'
import { readInside } from '../util/read.js'
import { parseYaml } from '../util/yaml.js'
import type { InstallGrant } from './registry.js'
import { RUN_PREFIX, runVolumesUsed } from './run-volumes.js'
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

/** A file of the tree that an install reads or runs, and what of it goes into the key. */
interface Input {
  path: string
  ecosystem?: Ecosystem
  text: string
}

/** package.json fields no install reads */
const INERT = new Set([
  ...['version', 'description', 'keywords', 'author', 'contributors', 'license', 'homepage'],
  ...['repository', 'bugs', 'funding', 'files', 'main', 'module', 'types', 'typings', 'exports'],
  ...['imports', 'browser', 'sideEffects', 'type'],
])
/** scripts a package manager runs during an install */
const LIFECYCLE = /^((pre|post)?(install|prepare|dependencies|publish)|pnpm:devpreinstall)$/i
/**
 * Install scripts known to leave the dependencies alone (git hooks, patches of packages). Any
 * other may build or generate into them from the sources: `prisma generate`, `tsc`, a script.
 */
const QUIET_SCRIPT =
  /^((npx |pnpm exec |pnpm dlx |yarn |pnpm |bunx )?(husky( install)?|lefthook install|simple-git-hooks|patch-package)( \|\| (true|exit 0))?|is-ci \|\| husky( install)?|true|exit 0|:)?$/
/** a command that runs a script of the package by name, or a program of that name when there is none */
const RUNS_SCRIPT = /^(?:(?:npm|pnpm|yarn|bun) run|yarn|pnpm) ([\w:.-]+)$/

/** Does `command` leave the dependencies alone? A script it names is read in its place. */
function quiet(command: string, scripts: Record<string, unknown>, depth = 3): boolean {
  const cmd = command.trim()
  const name = RUNS_SCRIPT.exec(cmd)?.[1]
  if (name !== undefined && Object.hasOwn(scripts, name))
    return (
      depth > 0 && typeof scripts[name] === 'string' && quiet(scripts[name], scripts, depth - 1)
    )
  return QUIET_SCRIPT.test(cmd)
}
/** settings that have the package manager copy workspace packages into the dependencies */
const INJECTED = /inject(ed|[-_]?workspace[-_]?packages)/i
/**
 * Does a requirements list install a directory or file of the tree as a copy? A line that is a
 * path (`./lib`, `libs/lib`, `/workspace/libs/lib`), a `name @ file:` reference, or a
 * `--find-links` to a directory. Not `-e`: an editable install links to the tree.
 */
export function localRequirement(text: string): boolean {
  for (const raw of text.split('\n')) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim()
    if (!line || /^(-e|--editable)(\s|=|$)/.test(line)) continue
    const links = /^(?:-f|--find-links)[\s=]+(\S+)/.exec(line)
    if (links) {
      if (!/^https?:\/\//.test(links[1] as string)) return true
      continue
    }
    // other options: an included list is read for itself, an index is not of the tree
    if (line.startsWith('-')) continue
    if (/file:/.test(line) || /^\.{0,2}\//.test(line) || /^\.{1,2}$/.test(line)) return true
    // a path without a scheme: `libs/lib`, `name @ libs/lib`
    if (line.includes('/') && !line.includes('://')) return true
  }
  return false
}
/**
 * Does a Python project file name a directory or file of the tree as a dependency that is
 * installed as a copy? uv, poetry and pdm sources (`{ path = "libs/lib" }`), a `file:`
 * reference. Not where the same line says `editable = true` or `develop = true`.
 */
export const pathSource = (text: string): boolean =>
  text
    .split('\n')
    .some(
      (line) =>
        !/^\s*#/.test(line) &&
        (/(^|[\s{,"'])path["']?\s*=\s*["']/.test(line) || /file:/.test(line)) &&
        !/(editable|develop)\s*=\s*true/.test(line),
    )
/** a dependency that is a file or directory of the tree */
const LOCAL = /(?:file|link|portal):([^\s"'`,;]+)/g
/** what could be the name of a file, in a settings file or a command */
const WORD = /[^\s"'`,;=:()[\]{}<>|&]+/g
/** a named file larger than this is counted, not read for names in turn */
const READ_NAMES_UP_TO = 256 * 1024

const digest = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const isNodeModules = (name: string) => name.toLowerCase() === 'node_modules'

/**
 * Every file and link under `root`, in a fixed order. Left out: `.git`, `node_modules` (what
 * an install wrote beside the mounted volumes) and the `deps` paths (the volumes themselves).
 */
async function* walk(
  root: string,
  deps: Set<string>,
  dir = '',
): AsyncGenerator<{ path: string; link: boolean }> {
  // a directory that cannot be listed has no files here: the same again next time
  const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => [])
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const path = dir ? `${dir}/${e.name}` : e.name
    if (e.name === '.git' || isNodeModules(e.name) || deps.has(path)) continue
    if (e.isDirectory()) yield* walk(root, deps, path)
    else if (e.isFile() || e.isSymbolicLink()) yield { path, link: e.isSymbolicLink() }
  }
}

/** how many files of a tree are read at a time */
const READ_AT_ONCE = 16
/** a file up to this size is read whole (so at most 16 MB at a time), a larger one as a stream */
const READ_WHOLE_UP_TO = 1024 * 1024
/** a file larger than this is taken by its size and time of change, not read */
const HASH_UP_TO = 64 * 1024 * 1024

/**
 * What stands for the content of a file in a hash: its digest, read as a stream. A very large
 * file is its size and time of change (written again, it is another file), and one that cannot
 * be read is a fixed word: the same again next time, never an error that stops every install.
 */
async function fileDigest(full: string): Promise<string> {
  try {
    const stat = await lstat(full)
    if (!stat.isFile()) return 'not-a-file'
    if (stat.size > HASH_UP_TO) return `large:${stat.size}:${stat.mtimeMs}`
    // a small file in one read (a stream each would take far longer over a whole tree)
    if (stat.size <= READ_WHOLE_UP_TO) return digest(await readFile(full))
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(full)) hash.update(chunk as Buffer)
    return hash.digest('hex')
  } catch {
    return 'unreadable'
  }
}

/** Does `path` of the tree `ws` exist, and lie outside of it by a link on the way? */
async function leadsOut(ws: string, path: string): Promise<boolean> {
  const [root, dir] = await Promise.all(
    [ws, join(ws, posix.dirname(path))].map((p) => realpath(p).catch(() => null)),
  )
  return !!root && !!dir && dir !== root && !dir.startsWith(root + sep)
}

/** A hash of the files under `dir` of `ws`: names, content, the executable bit, links. */
async function treeHash(ws: string, deps: Set<string>, dir = ''): Promise<string> {
  const entries: { path: string; link: boolean }[] = []
  for await (const e of walk(ws, deps, dir)) entries.push(e)
  const lines = new Array<string>(entries.length)
  let next = 0
  const read = async () => {
    for (let i = next++; i < entries.length; i = next++) {
      const { path, link } = entries[i] as (typeof entries)[number]
      const full = join(ws, path)
      if (link) {
        const to = await readlink(full).catch(() => 'unreadable')
        lines[i] = `${path}\0link\0${to}\0`
      } else {
        const mode = await lstat(full).then(
          (s) => ((s.mode & 0o111) !== 0 ? 'x' : '-'),
          () => '?',
        )
        lines[i] = `${path}\0${mode}\0${await fileDigest(full)}\0`
      }
    }
  }
  await Promise.all(Array.from({ length: READ_AT_ONCE }, read))
  const hash = createHash('sha256')
  for (const line of lines) hash.update(line)
  return hash.digest('hex')
}

/** a list of workspace patterns as it should be: strings; null = something else */
const globsOf = (list: unknown): string[] | null =>
  Array.isArray(list) && list.every((g) => typeof g === 'string') ? (list as string[]) : null

/** Does the workspace pattern `glob` (seen from `root`) take in the directory `dir`? */
export function globHas(root: string, glob: string, dir: string): boolean {
  // an exclusion is not followed: the directory counts
  if (glob.startsWith('!')) return false
  const from = posix.normalize(posix.join(root, glob.replace(/\/+$/, '')))
  const re = from
    .split(/(\*\*\/?|\*)/)
    .map((p) =>
      p === '*'
        ? '[^/]*'
        : p === '**/'
          ? '(.*/)?'
          : p === '**'
            ? '.*'
            : p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('')
  return new RegExp(`^${re}$`).test(dir)
}

/**
 * What of a package.json an install reads. By content, not bytes (a file written again with
 * other spacing is the same file), unless the two could differ: a file that does not parse, or
 * one with a key twice, which one reader takes the first of and another the last.
 */
function packageJson(raw: string): {
  text: string
  scripts: string[]
  /** an install script that may build or generate into the dependencies */
  loud?: string
  /** where its workspace packages are; null = not known */
  workspaces: string[] | null
} {
  try {
    const pkg = JSON.parse(raw) as Record<string, unknown>
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('not an object')
    const compact = raw.replace(/("(?:[^"\\]|\\.)*")|\s+/g, '$1')
    if (compact !== JSON.stringify(pkg)) throw new Error('not as written')
    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}
    return {
      text: stableStringify(Object.fromEntries(Object.entries(pkg).filter(([k]) => !INERT.has(k)))),
      scripts: Object.entries(scripts)
        .filter(([k, v]) => LIFECYCLE.test(k) && typeof v === 'string')
        .map(([, v]) => v as string),
      // not `publish` and `postpublish`: no install runs them (`prepublish`: Yarn 1 does)
      loud: Object.entries(scripts)
        .filter(([k]) => LIFECYCLE.test(k) && !/^(post)?publish$/i.test(k))
        .map(([, v]) => String(v))
        .find((v) => !quiet(v, scripts as Record<string, unknown>)),
      workspaces: globsOf(
        Array.isArray(pkg.workspaces)
          ? pkg.workspaces
          : ((pkg.workspaces as { packages?: unknown } | undefined)?.packages ?? []),
      ),
    }
  } catch {
    // whatever a package manager makes of it
    return { text: raw, scripts: [], loud: '?', workspaces: null }
  }
}

/**
 * The files of `ws` that decide what an install does besides the lockfile: the install files
 * of the list (`profile/install-files.ts`), and what they name: the hook a settings file points
 * to, a list a requirements file includes, the script an install hook of a package.json runs, a
 * dependency that is a file or directory of the tree.
 *
 * Read for one question only: is this tree's install the same as the one a base volume was
 * filled by? What is missed here makes a tree take the base's install where its own would
 * differ. It never makes a tree's install reach a volume another tree reads.
 */
class Inputs {
  readonly found: Input[] = []
  /**
   * Why an install of this tree copies or builds from its sources into the dependencies: then
   * the whole tree is an input, and a tree with other sources does not use the base's install.
   */
  private readonly direct: { ecosystem?: Ecosystem; why: string }[] = []
  /** install scripts that may build, by the directory of their package.json */
  private readonly hooks: { dir: string; ecosystem?: Ecosystem; why: string }[] = []
  /**
   * Where an install starts (the top, a directory with a lockfile or a workspace file) and the
   * patterns of its workspace packages; null = they could not be read.
   */
  private readonly roots = new Map<string, string[] | null>([['.', []]])
  /** directories a manifest names as a dependency */
  private readonly linked = new Set<string>()

  get sources(): { ecosystem?: Ecosystem; why: string }[] {
    return [...this.direct, ...this.hooks.filter((h) => this.installed(h.dir))]
  }

  /**
   * Is the package in `dir` one an install runs the scripts of: a root, a workspace package of
   * one, a directory named as a dependency? A package.json elsewhere (a fixture, an example)
   * is not. Where the workspace patterns of a root could not be read, everything below it is.
   */
  private installed(dir: string): boolean {
    if (this.roots.has(dir) || this.linked.has(dir)) return true
    for (const [root, globs] of this.roots) {
      if (root !== '.' && !dir.startsWith(`${root}/`)) continue
      if (globs === null || globs.some((g) => globHas(root, g, dir))) return true
    }
    return false
  }

  private root(dir: string, globs: string[] | null) {
    const known = this.roots.get(dir)
    this.roots.set(dir, known === null || globs === null ? null : [...(known ?? []), ...globs])
  }
  private readonly seen = new Set<string>()
  constructor(
    private readonly ws: string,
    private readonly deps: Set<string>,
  ) {}

  async scan(): Promise<this> {
    for await (const { path, link } of walk(this.ws, this.deps)) {
      const kind = installFile(path)
      // a link where a directory of install files should be: `.yarn` → elsewhere
      if (!kind && !(link && (installFile(`${path}/x`) || installFile(`${path}/plugins/x`))))
        continue
      await this.add(path, kind?.ecosystem, kind?.names ? 2 : 0)
    }
    return this
  }

  /** Count `path` (once), and the files it names, `depth` levels down. */
  private async add(path: string, ecosystem: Ecosystem | undefined, depth: number) {
    if (this.seen.has(path)) return
    this.seen.add(path)
    const full = join(this.ws, path)
    // never through a link that leads out of the tree: nothing of the host is read
    if (!(await this.inside(full))) return
    const stat = await lstat(full).catch(() => null)
    if (!stat) return
    const push = (text: string) => this.found.push({ path, ecosystem, text })
    if (stat.isSymbolicLink()) {
      // the name it points to, and what is there when that is in the tree
      const to = await readlink(full)
      push(`link:${to}`)
      const target = this.inTree(posix.dirname(path), to)
      if (target) await this.add(target, ecosystem, depth)
      return
    }
    if (stat.isDirectory()) return push(`dir:${await treeHash(this.ws, this.deps, path)}`)
    if (!stat.isFile()) return
    const kind = installFile(path)
    // a lockfile: an install starts here
    const name = posix.basename(path).toLowerCase()
    if (kind?.ecosystem === 'js' && kind.manifest && name !== 'package.json')
      this.root(posix.dirname(path), [])
    // not read into memory when it is no settings file's size: counted as it is
    if (stat.size > READ_NAMES_UP_TO) return push(await fileDigest(full))
    const raw = await readFile(full).catch(() => null)
    if (raw === null) return push('unreadable')
    if (name === 'package.json') {
      const pkg = packageJson(raw.toString('utf8'))
      push(pkg.text)
      const dir = posix.dirname(path)
      if (pkg.loud !== undefined)
        this.hooks.push({
          dir,
          ecosystem,
          why: `${path} runs \`${pkg.loud.slice(0, 80)}\` at install`,
        })
      if (pkg.workspaces === null || pkg.workspaces.length) this.root(dir, pkg.workspaces)
      if (INJECTED.test(pkg.text)) this.copies(ecosystem, `${path} injects workspace packages`)
      for (const m of pkg.text.matchAll(LOCAL)) {
        const to = this.inTree(dir, m[1] as string)
        if (to) this.linked.add(to)
        await this.named(dir, m[1] as string, ecosystem, 0, true)
      }
      for (const script of pkg.scripts) await this.names(posix.dirname(path), script, ecosystem, 1)
      return
    }
    push(digest(raw))
    if (raw.length > READ_NAMES_UP_TO) return
    const text = raw.toString('utf8')
    if (kind?.ecosystem === 'js' && kind.names && INJECTED.test(text))
      this.copies(ecosystem, `${path} injects workspace packages`)
    if (kind?.ecosystem === 'py' && (name === 'pyproject.toml' || name === 'pipfile')) {
      if (pathSource(text)) this.copies(ecosystem, `${path} names a path as a dependency`)
    } else if (kind?.ecosystem === 'py' && kind.manifest && kind.names && localRequirement(text))
      this.copies(ecosystem, `${path} installs a directory of the tree`)
    // which packages below a workspace file are an install's own
    if (kind?.settingsOnly) {
      let globs: string[] | null = null
      try {
        globs = globsOf((parseYaml(text) as { packages?: unknown } | null)?.packages ?? [])
      } catch {}
      this.root(posix.dirname(path), globs)
    }
    if (depth > 0) await this.names(posix.dirname(path), text, ecosystem, depth - 1)
  }

  copies(ecosystem: Ecosystem | undefined, why: string) {
    this.direct.push({ ecosystem, why })
  }

  private real: Promise<string> | undefined
  /** Is the directory `full` lies in inside the tree once links are followed? */
  private async inside(full: string): Promise<boolean> {
    this.real ??= realpath(this.ws)
    const [root, dir] = [await this.real, await realpath(dirname(full)).catch(() => null)]
    return dir !== null && (dir === root || dir.startsWith(root + sep))
  }

  /** `name` as a path of the tree, seen from `dir`; undefined when it leads out of it. */
  private inTree(dir: string, name: string): string | undefined {
    if (name.startsWith('/') || name.length > 300) return undefined
    const path = posix.normalize(posix.join(dir, name))
    return path === '.' || path.startsWith('..') ? undefined : path
  }

  private async named(
    dir: string,
    name: string,
    ecosystem: Ecosystem | undefined,
    depth: number,
    dirs = false,
  ) {
    const path = this.inTree(dir, name)
    if (!path || path.split('/').some((p) => p === '.git' || isNodeModules(p))) return
    if (!(await this.inside(join(this.ws, path)))) return
    const stat = await lstat(join(this.ws, path)).catch(() => null)
    // a directory is counted only where it is named as a dependency: `packages/*` is not one
    if (stat?.isFile() || stat?.isSymbolicLink() || (dirs && stat?.isDirectory()))
      await this.add(path, ecosystem, depth)
  }

  /** Count every word of `text` that is a file of the tree, seen from `dir` or from the top. */
  async names(dir: string, text: string, ecosystem: Ecosystem | undefined, depth: number) {
    for (const m of text.matchAll(LOCAL)) await this.named(dir, m[1] as string, ecosystem, 0, true)
    for (const [word] of text.matchAll(WORD))
      for (const from of new Set([dir, '.'])) await this.named(from, word, ecosystem, depth)
  }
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

/**
 * Does a setup install the tree's own sources as a copy? `pip install .` and `uv sync
 * --no-editable` do; `-e .` links to the tree, which is then read as it is.
 */
export function setupCopiesSources(setup: string): boolean {
  if (/--no-editable\b/.test(setup)) return true
  const words = setup.replace(/[()"']/g, ' ').split(/\s+/)
  return words.some(
    (w, i) =>
      /^(\.{1,2}(\/.*|\[.*)?|file:.*)$/.test(w) &&
      !/^(-e|--editable|cd|-r|-c|--requirement|--constraint|--python|-p|-o)$/.test(
        words[i - 1] ?? '',
      ) &&
      words.slice(0, i).some((p) => /^(install|sync)$/.test(p)),
  )
}

const ecosystemOfLockfile = (lockfile: string): Ecosystem | undefined =>
  installFile(lockfile)?.ecosystem ?? (/\.(txt|in)$/i.test(lockfile) ? 'py' : undefined)

export interface DepsOptions {
  /**
   * The tree is a commit of the repository as checked out (the task's base, the head being
   * onboarded): nothing a run wrote is in it. Only such an install fills the volumes other trees
   * share and writes the repository's package cache.
   */
  base?: boolean
  /**
   * What names the content of a tree that is not the base, when the caller knows it exactly:
   * the commit of an untouched export, or that and what was done to it. Two trees with one name
   * are the same files. Absent: the files are read and hashed.
   */
  tree?: string
}

/** the volumes of the repository's own commits, and those of single trees: no name is both */
const BASE_PREFIX = 'tiller-deps-'

export { RUN_PREFIX }

/** how long a volume seen complete is taken as complete without asking again */
const READY_FOR_MS = 60_000

/**
 * Installed deps live in named volumes, installed once, then mounted read-only into agent +
 * verify containers (bind-mount installs on macOS take minutes).
 *
 * An install runs code of the tree it installs for (lifecycle scripts, a `.pnpmfile.cjs`, a
 * build backend) and could leave anything in the volume. So:
 * - Only an install on a `base` tree fills a volume other trees read (`tiller-deps-…`), named
 *   by everything that decides the install: repository, lockfile, setup, paths, and the install
 *   inputs of the tree ({@link Inputs}).
 * - Any other tree (a run's workspace, an export of its commit, that export with the checks
 *   put back) uses that volume when it is there: same inputs, filled by the repository's own
 *   code, and mounted read-only. It never writes it.
 * - When it is not there, the tree gets a volume of its own (`tiller-rundeps-…`), named by the
 *   tree itself: no other tree reads what this tree's code wrote. The same tree (the export of
 *   one commit, for verification and for a reader's tests) finds it again. Nothing says when
 *   such a volume is done with, so its uses are written down and a worker removes those not
 *   used for some days (`run-volumes.ts`).
 */
const inflight = new Map<string, Promise<DepsMount['volumes']>>()
/** volumes seen complete, and when: asked again after a while (a removed volume is installed again) */
const ready = new WeakMap<Sandbox, Map<string, number>>()
const readyOf = (sandbox: Sandbox) => {
  let m = ready.get(sandbox)
  if (!m) {
    m = new Map()
    ready.set(sandbox, m)
  }
  return m
}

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
  const scanned = await new Inputs(ws, paths).scan()
  const inputs = scanned.found
  let tree: Promise<string> | undefined
  let walked: Promise<string> | undefined
  const volumes: DepsMount['volumes'] = []
  for (const install of installs) {
    // through a link out of the tree it is no file of the tree: nothing of the host is read
    const lock = (await leadsOut(ws, install.lockfile))
      ? 'outside'
      : await fileDigest(join(ws, install.lockfile))
    // a setup that is more than package manager installs may read any of the inputs
    const plain = setupEcosystems(install.setup)
    const lockEcosystem = ecosystemOfLockfile(install.lockfile)
    if (plain && lockEcosystem) plain.add(lockEcosystem)
    const mine = plain?.size ? inputs.filter((i) => !i.ecosystem || plain.has(i.ecosystem)) : inputs
    // and what the setup and a lockfile that is a list name themselves: `-r api/dev.txt`
    const named = new Inputs(ws, paths)
    for (const dir of [
      '.',
      ...[...install.setup.matchAll(/\bcd\s+([^\s;&|()]+)/g)].map((m) => m[1] as string),
    ])
      await named.names(posix.normalize(dir), install.setup, undefined, 2)
    if (/\.(txt|in)$/i.test(install.lockfile)) {
      // the tree's own file: a link out of it or a pipe an agent left there is not read
      const read = await readInside(ws, install.lockfile, HASH_UP_TO)
      if ('refused' in read)
        throw new Error(`${install.lockfile} cannot be read: it is ${read.refused}`)
      const list = read.bytes.toString('utf8')
      await named.names(posix.dirname(install.lockfile), list, undefined, 2)
      if (localRequirement(list))
        named.copies(undefined, `${install.lockfile} installs a directory of the tree`)
    }
    const label = install.label ? `-${install.label.replace(/[^\w.-]/g, '_')}` : ''
    // What is installed where is part of the identity: a profile that adds a path or changes the
    // install must not find the volumes of the old one "ready".
    const what = [repo, install.label, lock, install.setup, install.deps]
    // An install that copies or builds from the sources (a setup of the repository's own, a
    // generate step, a non-editable install): the sources are an input like any other. A base
    // tree's volume is then that tree's, and no other tree has the same files.
    const copies = !plain
      ? "its setup is more than a package manager's install"
      : setupCopiesSources(install.setup)
        ? 'its setup installs the tree as a copy'
        : [...scanned.sources, ...named.sources].find(
            (c) => !plain.size || !c.ecosystem || plain.has(c.ecosystem),
          )?.why
    const key = [...what, [...mine, ...named.found].map((i) => [i.path, i.text])]
    const shared = `${BASE_PREFIX}${slug}-${sha256(JSON.stringify(key)).slice(0, 12)}${label}`
    const start = (base: string, cache: boolean) => {
      let p = inflight.get(base)
      if (!p) {
        p = installDeps(sandbox, profile, ws, base, install, cache ? slug : undefined, log)
        inflight.set(base, p)
        // settled: the marker in the volume says what is there, not this process's memory
        p.catch(() => {}).finally(() => inflight.delete(base))
      }
      return p
    }
    if (opts.base && !copies) {
      volumes.push(...(await start(shared, true)))
      continue
    }
    // under way or done for a base tree: the repository's own install of these inputs
    const found =
      copies || opts.base
        ? undefined
        : ((await inflight.get(shared)?.catch(() => undefined)) ??
          (await readyVolumes(sandbox, profile, ws, shared, install)))
    if (copies) log(`deps: ${install.lockfile}: an install of this tree alone (${copies})`)
    if (found) {
      volumes.push(...found)
      continue
    }
    // No base volume to use: an install for this tree and no other, in a volume that is removed
    // when it is no longer used. For a tree that is not the base, without the package cache
    // (what this install's code could write there, later installs would read). A base tree whose
    // install copies its sources gets such a volume too, with the cache, and one of its own
    // kind: the same files as a run's workspace are not the same tree (what the hash leaves out,
    // a run may have written).
    if (opts.base) walked ??= treeHash(ws, paths)
    else if (!tree) {
      if (!opts.tree) walked ??= treeHash(ws, paths)
      tree = opts.tree ? Promise.resolve(`named:${opts.tree}`) : walked
    }
    const id = opts.base ? `base:${await walked}` : await tree
    const own = sha256(JSON.stringify([...what, id])).slice(0, 32)
    const run = `${RUN_PREFIX}${slug}-${own}${label}`
    // its use is written down (unused ones are removed after some days, `run-volumes.ts`), and
    // what was seen of it being complete is not taken on trust: a worker, of this working dir or
    // of another one on the same host, may have removed it since, so the volume itself is asked
    const names = volumesOf(run, install).map((v) => v.name)
    await runVolumesUsed(sandbox, names)
    for (const name of names) readyOf(sandbox).delete(name)
    volumes.push(...(await start(run, !!opts.base)))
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
  const seen = readyOf(sandbox)
  if (Date.now() - (seen.get(first.name) ?? Number.NEGATIVE_INFINITY) < READY_FOR_MS) return true
  const check = await sandbox.exec({
    image: profile.image,
    cmd: ['test', '-f', `${first.container}/${MARKER}`],
    mounts: [{ host: ws, container: WORKSPACE }],
    volumes: [first],
    network: 'none',
    limits: { timeout_s: 60 },
  })
  if (check.exitCode === 0) seen.set(first.name, Date.now())
  else seen.delete(first.name)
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
      `deps: ${install.lockfile} → volume ${base} (one-off install${cacheSlug === undefined ? ', for this tree alone, without the package cache' : ''})`,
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
  readyOf(sandbox).set(first.name, Date.now())
  return volumes.map((v) => ({ ...v, readonly: true as const }))
}

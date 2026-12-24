/**
 * The files of a repository that a dependency install reads or runs, besides the lockfile the
 * profile names. One list for two readers: the dependency volumes (a tree whose files differ
 * from the base's gets an install of its own, `sandbox/deps.ts`) and verification (a change to
 * one is a change to how the change is checked, `factory/verdict.ts`).
 */

import { stringify } from 'yaml'
import { stableStringify } from '../util/hash.js'
import { parseYaml } from '../util/yaml.js'

export type Ecosystem = 'js' | 'py' | 'go'

export interface InstallFile {
  /** a path it matches */
  example: string
  /**
   * Over the lower-cased path: on a file system that ignores case (a macOS bind mount)
   * `.Pnpmfile.cjs` is the hook file all the same.
   */
  test: RegExp
  /** whose installs read it; absent = every one's */
  ecosystem?: Ecosystem
  /**
   * A dependency manifest or a lockfile: what it says belongs to the change, as the
   * dependencies of a package.json do. It is not put back for the run with the base checks.
   */
  manifest?: true
  /** names other files the install reads (a hook, an included list): those count with it */
  names?: true
  /**
   * Counts for the dependency volumes only: an install reads it, but it is no code and is not
   * put back for the run with the base checks.
   */
  volumesOnly?: true
  /**
   * Only its settings are put back for the run with the base checks; the dependency data in it
   * (`workspaceSettings`) belongs to the change. A reader that cannot tell the two apart takes
   * the whole file for a check file.
   */
  settingsOnly?: true
}

const file = (...names: string[]) =>
  new RegExp(`(^|/)(${names.map((n) => n.replace(/[.]/g, '\\.')).join('|')})$`)

export const INSTALL_FILES: InstallFile[] = [
  // JS: manifests and lockfiles
  { example: 'package.json', test: file('package.json'), ecosystem: 'js', manifest: true },
  {
    example: 'pnpm-lock.yaml',
    test: file(
      ...['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock'],
      ...['bun.lock', 'bun.lockb'],
    ),
    ecosystem: 'js',
    manifest: true,
  },
  // JS: hooks the package manager loads, its settings (they can name a hook), native builds
  { example: '.pnpmfile.cjs', test: /(^|\/)\.pnpmfile\.[cm]?js$/, ecosystem: 'js' },
  {
    example: 'pnpm-workspace.yaml',
    test: /(^|\/)pnpm-workspace\.ya?ml$/,
    ecosystem: 'js',
    names: true,
    settingsOnly: true,
  },
  {
    example: '.npmrc',
    test: file('.npmrc', '.yarnrc', '.yarnrc.yml', '.yarnrc.yaml', 'bunfig.toml', '.bunfig.toml'),
    ecosystem: 'js',
    names: true,
  },
  { example: 'binding.gyp', test: file('binding.gyp', '.corepack.env'), ecosystem: 'js' },
  // environment files a package manager loads on every command, an install too: bun (`.env`,
  // `.env.local`, `.env.<mode>`), Yarn 4 (`.env.yarn`). They hold registry tokens and settings
  // by name; the tests read them as the application does, so they stay the change's.
  {
    example: '.env.yarn',
    test: /(^|\/)\.env(\.(yarn|local|production|development|test)(\.local)?)?$/,
    ecosystem: 'js',
    volumesOnly: true,
  },
  {
    example: '.yarn/plugins/p.cjs',
    test: /(^|\/)\.yarn\/(plugins|releases|patches|sdks)\//,
    ecosystem: 'js',
  },
  // patch-package's and pnpm's usual place, beside a package.json: `patches/x.patch`. Not any
  // directory of that name: `db/patches/002.sql` and `src/patches/index.ts` are the
  // repository's own. A patch elsewhere counts for the volumes where a settings file names it.
  { example: 'patches/a.patch', test: /(^|\/)patches\/[^/]+\.(patch|diff)$/, ecosystem: 'js' },
  // Yarn Plug'n'Play: written by the install from the lockfile, and the change's as that is
  {
    example: '.pnp.cjs',
    test: file('.pnp.cjs', '.pnp.js', '.pnp.loader.mjs', '.pnp.data.json'),
    ecosystem: 'js',
    manifest: true,
  },
  // Python: the project (installing it runs its build backend), settings, lists
  {
    example: 'pyproject.toml',
    test: file('pyproject.toml', 'setup.py', 'setup.cfg', 'manifest.in'),
    ecosystem: 'py',
  },
  {
    example: 'uv.toml',
    test: file('uv.toml', 'pip.conf', 'poetry.toml', '.python-version'),
    ecosystem: 'py',
    names: true,
  },
  {
    example: 'api/requirements-dev.txt',
    test: /(^|\/)((requirements|constraints)[^/]*\.(txt|in)|requirements\/[^/]+\.(txt|in)|pipfile)$/,
    ecosystem: 'py',
    manifest: true,
    names: true,
  },
  {
    example: 'uv.lock',
    test: file('uv.lock', 'poetry.lock', 'pdm.lock', 'pipfile.lock'),
    ecosystem: 'py',
    manifest: true,
  },
  // Go: an install runs no code of the tree; these say which modules, as go.mod does
  {
    example: 'go.mod',
    test: file('go.mod', 'go.sum', 'go.work', 'go.work.sum'),
    ecosystem: 'go',
    manifest: true,
  },
  // which version of a tool runs, whatever the language
  {
    example: 'mise.toml',
    test: /(^|\/)(\.?mise(\.[\w-]+)?\.toml|(\.mise|\.config\/mise|mise)\/config(\.[\w-]+)?\.toml|\.tool-versions|\.nvmrc|\.node-version)$/,
  },
]

/** The entry of the list `path` falls under. */
export const installFile = (path: string): InstallFile | undefined => {
  const lower = path.toLowerCase()
  return INSTALL_FILES.find((f) => f.test.test(lower))
}

/**
 * Is `path` a file an install runs with that verification puts back for the run with the base
 * checks? Every install file but the manifests, the lockfiles and what only the volumes count.
 */
export const installCheckFile = (path: string): boolean => {
  const f = installFile(path)
  return !!f && !f.manifest && !f.volumesOnly
}

/**
 * The keys of a pnpm-workspace.yaml that say which packages and versions: the change's, as the
 * dependencies of a package.json are. Every other key is a setting of the install (`pnpmfile`,
 * `onlyBuiltDependencies`, `patchedDependencies`, `packageExtensions`, the linker): how the
 * change is checked.
 *
 * `catalog` and `overrides` come in two shapes: the map of versions itself, or (pnpm 12) a map
 * with the versions under one key (`entries`, `rules`) and settings beside it (`mode`,
 * `unused`). In the second shape only that key is the change's.
 */
const WORKSPACE_DATA = ['packages', 'catalogs'] as const
const NESTED_DATA: Record<string, string> = { catalog: 'entries', overrides: 'rules' }

export const isSettingsOnly = (path: string): boolean => !!installFile(path)?.settingsOnly

type Map = Record<string, unknown>
const isMap = (v: unknown): v is Map => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The longest workspace file that is read, in characters: it is the change's and parsed in this
 * process. Far above a real one; a longer one is a file that cannot be read.
 */
export const WORKSPACE_MAX = 256 * 1024

/** A workspace file as a map of its top-level keys; null when it is not one (or has a key twice). */
function workspaceMap(text: string): Map | null {
  if (text.length > WORKSPACE_MAX) return null
  try {
    const doc = parseYaml(text)
    if (doc === null || doc === undefined) return {}
    return isMap(doc) ? doc : null
  } catch {
    return null
  }
}

/** A workspace file in its two parts. `nested`: the keys whose versions are under a key of their own. */
function split(map: Map): { settings: Map; data: Map; nested: Set<string> } {
  const [settings, data, nested]: [Map, Map, Set<string>] = [{}, {}, new Set()]
  for (const [key, value] of Object.entries(map)) {
    const inner = NESTED_DATA[key]
    if ((WORKSPACE_DATA as readonly string[]).includes(key)) data[key] = value
    else if (inner === undefined) settings[key] = value
    else if (isMap(value) && isMap(value[inner])) {
      nested.add(key)
      data[key] = value[inner]
      const { [inner]: _, ...rest } = value
      if (Object.keys(rest).length) settings[key] = rest
    } else data[key] = value
  }
  return { settings, data, nested }
}

/** JSON keeps `.inf`, `.nan` and null apart from nothing: say which it was */
const exact = (v: unknown): unknown =>
  typeof v === 'number' && !Number.isFinite(v)
    ? { '!number': String(v) }
    : typeof v === 'bigint'
      ? { '!bigint': String(v) }
      : Array.isArray(v)
        ? v.map(exact)
        : isMap(v)
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, exact(x)]))
          : v

/**
 * The settings of a workspace file, to compare two versions by; `text` null = no file. A file
 * that cannot be read as a map is its text: any change to it is a change of settings.
 */
export function workspaceSettings(text: string | null): string {
  if (text === null) return '{}'
  const map = workspaceMap(text)
  return map ? stableStringify(exact(split(map).settings)) : `unreadable:${text}`
}

/**
 * A workspace file with its settings as in `before` (null = it had none, or was not there) and
 * its dependency data as in `now`. null = no file is left. Where the result says what `before`
 * said, it is `before` byte for byte. A `now` that cannot be read keeps nothing of the change.
 */
export function withSettingsOf(before: string | null, now: string | null): string | null {
  const old = before === null ? {} : workspaceMap(before)
  const mine = now === null ? {} : workspaceMap(now)
  if (!mine || !old) return before
  const [{ settings }, { data, nested }] = [split(old), split(mine)]
  const merged: Map = { ...settings }
  for (const [key, value] of Object.entries(data)) {
    const inner = NESTED_DATA[key]
    // beside settings of the base, or as the change wrote it: under the key of its own
    if (inner !== undefined && (isMap(settings[key]) || nested.has(key)))
      merged[key] = { ...(settings[key] as Map | undefined), [inner]: value }
    else merged[key] = value
  }
  if (before !== null && stableStringify(exact(merged)) === stableStringify(exact(old)))
    return before
  return Object.keys(merged).length || before !== null ? stringify(merged) : null
}

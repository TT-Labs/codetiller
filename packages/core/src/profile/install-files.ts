/**
 * The files of a repository that a dependency install reads or runs, besides the lockfile the
 * profile names. One list for two readers: the dependency volumes (a tree whose files differ
 * from the base's gets an install of its own, `sandbox/deps.ts`) and verification (a change to
 * one is a change to how the change is checked, `factory/verdict.ts`).
 */

import { parse, stringify } from 'yaml'
import { stableStringify } from '../util/hash.js'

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
    // not `.env`: pipenv reads it for `run` and `shell`, no install does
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
 * checks? Every install file but the manifests and lockfiles.
 */
export const installCheckFile = (path: string): boolean => {
  const f = installFile(path)
  return !!f && !f.manifest
}

/**
 * The keys of a pnpm-workspace.yaml that say which packages and versions: the change's, as the
 * dependencies of a package.json are. Every other key is a setting of the install (`pnpmfile`,
 * `onlyBuiltDependencies`, `patchedDependencies`, `packageExtensions`, the linker): how the
 * change is checked.
 */
const WORKSPACE_DATA = new Set(['packages', 'catalog', 'catalogs', 'overrides'])

export const isSettingsOnly = (path: string): boolean => !!installFile(path)?.settingsOnly

/** A workspace file as a map of its top-level keys; null when it is not one (or has a key twice). */
function workspaceMap(text: string): Record<string, unknown> | null {
  try {
    const doc = parse(text) as unknown
    if (doc === null || doc === undefined) return {}
    return typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const part = (map: Record<string, unknown>, data: boolean) =>
  Object.fromEntries(Object.entries(map).filter(([k]) => WORKSPACE_DATA.has(k) === data))

/**
 * The settings of a workspace file, to compare two versions by; `text` null = no file. A file
 * that cannot be read as a map is its text: any change to it is a change of settings.
 */
export function workspaceSettings(text: string | null): string {
  if (text === null) return '{}'
  const map = workspaceMap(text)
  return map ? stableStringify(part(map, false)) : `unreadable:${text}`
}

/**
 * A workspace file with its settings as in `before` (null = it had none, or was not there) and
 * its dependency data as in `now`. null = no file is left. Where the result says what `before`
 * said, it is `before` byte for byte. A `now` that cannot be read keeps nothing of the change.
 */
export function withSettingsOf(before: string | null, now: string | null): string | null {
  const [old, mine] = [
    before === null ? {} : workspaceMap(before),
    now === null ? {} : workspaceMap(now),
  ]
  if (!mine || !old) return before
  const merged = { ...part(old, false), ...part(mine, true) }
  if (before !== null && stableStringify(merged) === stableStringify(old)) return before
  return Object.keys(merged).length || before !== null ? stringify(merged) : null
}

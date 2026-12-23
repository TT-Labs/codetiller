/**
 * The files of a repository that a dependency install reads or runs, besides the lockfile the
 * profile names. One list for two readers: the dependency volumes (a tree whose files differ
 * from the base's gets an install of its own, `sandbox/deps.ts`) and verification (a change to
 * one is a change to how the change is checked, `factory/verdict.ts`).
 */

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
  { example: 'patches/a.patch', test: /(^|\/)patches\//, ecosystem: 'js' },
  // Python: the project (installing it runs its build backend), settings, lists
  {
    example: 'pyproject.toml',
    test: file('pyproject.toml', 'setup.py', 'setup.cfg', 'manifest.in'),
    ecosystem: 'py',
  },
  {
    example: 'uv.toml',
    test: file('uv.toml', 'pip.conf', 'poetry.toml', '.python-version', '.env'),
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
    test: file('mise.toml', '.mise.toml', '.tool-versions', '.nvmrc', '.node-version'),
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

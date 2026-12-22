import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RepoProfile } from '../profile/profile.js'
import { sha256, stableStringify } from '../util/hash.js'
import { estimateTokens } from './context.js'

/**
 * A short map of a repository for the agent's context file: its packages and their layers, where
 * the tests live, how to run one test file. Plain code over the file list at the base commit
 * (`git ls-tree`) and the repository's sandbox profile: free, reproducible, the same map for the
 * same layout. It answers what first runs spent their first tool calls reading (#207).
 */

/** Bump when the map's shape changes: every stored map is refreshed. */
export const REPO_MAP_VERSION = 1

/** the map's own share of the context file; lists are cut to stay under it */
export const REPO_MAP_TOKEN_BUDGET = 700

/** files that declare a package (a unit with its own dependencies) */
const MANIFESTS = [
  'package.json',
  'go.mod',
  'pyproject.toml',
  'setup.py',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'Gemfile',
]

/** files at the top worth naming: an agent reads these first */
const DOCS = /^(README(\.\w+)?|CONTRIBUTING\.md|CLAUDE\.md|AGENTS\.md|ARCHITECTURE\.md)$/i

/** tracked trees that are not the repository's own code */
const SKIP = /(^|\/)(node_modules|vendor|third_party|dist|build|\.git|__pycache__)(\/|$)/

/** a test file by the usual conventions, when the profile has no `test_include` */
const DEFAULT_TEST =
  /(\.(test|spec)\.[cm]?[jt]sx?$|_test\.go$|(^|\/)test_[^/]*\.py$|_test\.py$|(^|\/)tests?\/.*\.\w+$)/

/** a path through a dot directory */
const HIDDEN = /(^|\/)\.[^/]+/

/** source directories whose children are the package's layers */
const SOURCE_ROOTS = new Set(['src', 'lib', 'app', 'internal', 'pkg', 'cmd'])

const MAX_TOP = 14
const MAX_PACKAGES = 12
const MAX_LAYERS = 14
const MAX_TEST_DIRS = 6

/**
 * What the map is made of: everything here and nothing else decides its text. Names, no file
 * counts: a file added to a directory that is there is not a new layout (counts only rank).
 */
export interface RepoLayout {
  version: number
  /** top-level directories, and the docs at the top */
  top: string[]
  docs: string[]
  packages: { dir: string; manifest: string; layers: string[] }[]
  tests: {
    /** the commonest file name endings of the test files (`.test.ts`, `_test.go`); none = no tests */
    conventions: string[]
    /** directories holding the most test files, most first */
    dirs: string[]
    /** a test file, to show how one is run */
    example: string | null
    /** at least half of the test files sit next to a source file of the same name */
    colocated: boolean
  }
  commands: {
    /** the toolchain's test command (`{{files}}` / `{{out}}` as the profile has them) */
    test: string | null
    lockfile: string | null
    build: string | null
    lint: string | null
    checks: { name: string; run: string }[]
  }
}

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1)

const names = (m: Map<string, number>) => [...m.keys()].sort()
/** the keys of `m`, most counted first */
const ranked = (m: Map<string, number>) =>
  [...m].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).map(([k]) => k)

function bump(m: Map<string, number>, key: string) {
  m.set(key, (m.get(key) ?? 0) + 1)
}

/** The test files of the tree: the profile's `test_include` / `test_exclude`, else the conventions. */
function testFiles(paths: string[], profile: RepoProfile | undefined): string[] {
  const include = profile?.test_include ? new RegExp(profile.test_include) : DEFAULT_TEST
  const exclude = profile?.test_exclude ? new RegExp(profile.test_exclude) : null
  return paths.filter((p) => include.test(p) && !exclude?.test(p))
}

/** `.test.ts` of `a/b.test.ts`, `_test.go` of `x_test.go`, `test_*.py` of `test_x.py` */
function convention(path: string): string {
  const name = baseOf(path)
  const dotted = /(\.(test|spec)\.[\w.]+)$/.exec(name)
  if (dotted?.[1]) return dotted[1]
  const suffix = /(_test\.\w+)$/.exec(name)
  if (suffix?.[1]) return suffix[1]
  if (/^test_.*\.py$/.test(name)) return 'test_*.py'
  const ext = /(\.\w+)$/.exec(name)?.[1] ?? ''
  return `tests/*${ext}`
}

/** the source file a colocated test file is next to: `a.test.ts` → `a.ts`, `x_test.go` → `x.go` */
function subjectOf(path: string): string | null {
  const m = /^(.*)(\.(test|spec))(\.[\w.]+)$/.exec(path) ?? /^(.*)(_test)(\.\w+)$/.exec(path)
  if (!m) return null
  return `${m[1]}${m[4] ?? m[3]}`
}

/**
 * The layout of a tree: `paths` are the tracked files at the base commit, repo-relative. The
 * toolchain is the profile's first whose lockfile is in the tree, as the sandbox picks it.
 */
export function repoLayout(allPaths: string[], profile?: RepoProfile): RepoLayout {
  const paths = allPaths.filter((p) => p && !SKIP.test(p)).sort()
  const top = new Map<string, number>()
  const docs: string[] = []
  for (const p of paths) {
    if (p.includes('/')) bump(top, p.slice(0, p.indexOf('/')))
    else if (DOCS.test(p)) docs.push(p)
  }

  const packages: RepoLayout['packages'] = []
  for (const p of paths) {
    const name = baseOf(p)
    if (!MANIFESTS.includes(name)) continue
    const dir = dirOf(p)
    // tooling kept in a dot directory (`.github/`, `.claude/skills/…`) is not the repository's code
    if (HIDDEN.test(dir)) continue
    // a second manifest in the same directory (pyproject.toml next to setup.py) is the same package
    if (packages.some((x) => x.dir === dir)) continue
    packages.push({ dir, manifest: name, layers: [] })
  }
  for (const pkg of packages) {
    const prefix = pkg.dir ? `${pkg.dir}/` : ''
    // nested packages are their own entries, not layers of this one
    const nested = packages.filter((o) => o !== pkg && o.dir.startsWith(prefix)).map((o) => o.dir)
    const inside = paths.filter(
      (p) => p.startsWith(prefix) && !nested.some((d) => p === d || p.startsWith(`${d}/`)),
    )
    const children = new Map<string, number>()
    for (const p of inside) {
      const rest = p.slice(prefix.length)
      if (!rest.includes('/')) continue
      bump(children, rest.slice(0, rest.indexOf('/')))
    }
    // one level deeper where the code sits under a source root (`src/factory`, `internal/api`)
    const layers = new Map<string, number>()
    for (const [child, n] of children) {
      if (!SOURCE_ROOTS.has(child)) {
        // the root's other directories are the top level, already listed
        if (pkg.dir && !HIDDEN.test(child)) layers.set(child, n)
        continue
      }
      let deeper = 0
      for (const p of inside) {
        const rest = p.slice(prefix.length + child.length + 1)
        if (!p.startsWith(`${prefix}${child}/`) || !rest.includes('/')) continue
        bump(layers, `${child}/${rest.slice(0, rest.indexOf('/'))}`)
        deeper++
      }
      if (!deeper) layers.set(child, n)
    }
    pkg.layers = names(layers)
  }
  // the root package first, then by path
  packages.sort((a, b) => (a.dir === '' ? -1 : b.dir === '' ? 1 : a.dir.localeCompare(b.dir)))

  const tests = testFiles(paths, profile)
  const conventions = new Map<string, number>()
  const testDirs = new Map<string, number>()
  for (const t of tests) {
    bump(conventions, convention(t))
    // grouped three levels deep at most: `packages/core/src`, not every leaf directory
    bump(testDirs, dirOf(t).split('/').slice(0, 3).join('/') || '.')
  }
  const fileSet = new Set(paths)
  const colocated = tests.filter((t) => {
    const s = subjectOf(t)
    return s !== null && fileSet.has(s)
  }).length
  const toolchain = profile?.toolchains.find((t) => fileSet.has(t.lockfile))
  return {
    version: REPO_MAP_VERSION,
    top: names(top),
    docs,
    packages,
    tests: {
      conventions: ranked(conventions).slice(0, 3),
      dirs: ranked(testDirs).slice(0, MAX_TEST_DIRS),
      // a short path reads best as an example
      example: [...tests].sort((a, b) => a.length - b.length || a.localeCompare(b))[0] ?? null,
      colocated: tests.length > 0 && colocated * 2 >= tests.length,
    },
    commands: {
      test: toolchain?.test ?? null,
      lockfile: toolchain?.lockfile ?? null,
      build: profile?.build ?? null,
      lint: profile?.lint ?? null,
      checks: profile?.checks ?? [],
    },
  }
}

/** The layout's hash: a changed layout is a new map, the same layout the same one. */
export const layoutFingerprint = (layout: RepoLayout) =>
  sha256(stableStringify(layout)).slice(0, 16)

const more = (n: number) => (n > 0 ? `, … ${n} more` : '')
const list = <T>(items: T[], max: number, show: (x: T) => string) =>
  items.slice(0, max).map(show).join(', ') + more(items.length - max)

/**
 * One test file run by the profile's command: `{{files}}` is the file, `{{out}}` a report path. A
 * command that starts in a package (`cd apps/web && …`) gets the path from there.
 */
export function oneTestCommand(test: string, file: string): string {
  const dir = /^cd\s+(\S+)\s*&&/.exec(test)?.[1]?.replace(/^\.\//, '').replace(/\/+$/, '')
  const path = dir && file.startsWith(`${dir}/`) ? file.slice(dir.length + 1) : file
  return test.replaceAll('{{out}}', '/tmp/report.json').replaceAll('{{files}}', path)
}

/** The map as the agent reads it: a section of its context file. */
export function renderRepoMap(layout: RepoLayout, maxLayers = MAX_LAYERS): string {
  const lines = [
    '## Repository map',
    '',
    'Generated by the factory from the file tree at the base commit (not by a person). A starting point: read a file before relying on it.',
    '',
  ]
  if (layout.top.length) lines.push(`- Top level: ${list(layout.top, MAX_TOP, (t) => `\`${t}/\``)}`)
  if (layout.docs.length)
    lines.push(`- Read first: ${layout.docs.map((d) => `\`${d}\``).join(', ')}`)
  if (layout.packages.length) {
    lines.push(`- Packages (${layout.packages.length}):`)
    for (const pkg of layout.packages.slice(0, MAX_PACKAGES)) {
      const where = pkg.dir ? `\`${pkg.dir}/\`` : 'root'
      const layers = pkg.layers.length ? `: ${list(pkg.layers, maxLayers, (l) => l)}` : ''
      lines.push(`  - ${where} (${pkg.manifest})${layers}`)
    }
    if (layout.packages.length > MAX_PACKAGES)
      lines.push(`  - … ${layout.packages.length - MAX_PACKAGES} more`)
  }
  const { tests, commands } = layout
  if (tests.conventions.length) {
    const conv = tests.conventions.map((c) => `\`${c}\``).join(', ')
    const where = tests.colocated ? 'next to the source file they test' : 'in their own files'
    lines.push(
      `- Tests (${conv}), ${where}; most in: ${tests.dirs.map((d) => `\`${d}\``).join(', ')}`,
    )
  } else {
    lines.push('- Tests: no test files found by the usual names')
  }
  if (commands.test) {
    lines.push(
      `- Test command (as verification runs it, from the repository root): \`${commands.test}\``,
    )
    if (commands.test.includes('{{files}}') && tests.example)
      lines.push(
        `- One test file: \`${oneTestCommand(commands.test, tests.example)}\` (\`{{out}}\` is the report file: read it, or leave out the report flags to see the runner's own output)`,
      )
    else if (!commands.test.includes('{{files}}'))
      lines.push('- The test command runs the whole suite; it takes no file list')
  }
  if (commands.build) lines.push(`- Build: \`${commands.build}\``)
  if (commands.lint) lines.push(`- Lint: \`${commands.lint}\``)
  if (commands.checks.length)
    lines.push(
      `- Verification also runs: ${commands.checks.map((c) => `${c.name} (\`${c.run}\`)`).join(', ')}`,
    )
  return `${lines.join('\n')}\n`
}

/** The map of `layout` within its token budget: layers are cut first, then everything goes. */
function fitted(layout: RepoLayout): string {
  for (const max of [MAX_LAYERS, 8, 4, 0]) {
    const text = renderRepoMap(layout, max)
    if (estimateTokens(text) <= REPO_MAP_TOKEN_BUDGET) return text
  }
  const text = renderRepoMap({ ...layout, packages: layout.packages.slice(0, 4) }, 0)
  return estimateTokens(text) <= REPO_MAP_TOKEN_BUDGET
    ? text
    : `${text.slice(0, REPO_MAP_TOKEN_BUDGET * 4 - 2)}…\n`
}

export interface RepoMap {
  text: string
  sha256: string
  /** of the layout it was made from */
  fingerprint: string
  tokens: number
  /** where it is kept */
  path: string
}

/** Where the maps of `repo` are kept: one file per layout, under the working dir's `.cache`. */
export const repoMapDir = (cacheDir: string, repo: string) =>
  join(cacheDir, 'repo-maps', repo.replace('/', '__'))

/**
 * The map of a repository at a commit, given the tracked files there. Kept per repository, one
 * file per layout fingerprint: the same layout reads the stored map, a changed one (a new
 * package, directory, test command) makes and stores a new one.
 */
export async function repoMapFor(input: {
  cacheDir: string
  repo: string
  paths: string[]
  profile?: RepoProfile
}): Promise<RepoMap> {
  const layout = repoLayout(input.paths, input.profile)
  const fingerprint = layoutFingerprint(layout)
  const dir = repoMapDir(input.cacheDir, input.repo)
  const path = join(dir, `${fingerprint}.md`)
  let text = await readFile(path, 'utf8').catch(() => null)
  if (text === null) {
    text = fitted(layout)
    await mkdir(dir, { recursive: true })
    // written whole or not at all: two runs of the same repository may make it at once
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, text)
    await rename(tmp, path)
  }
  return { text, sha256: sha256(text), fingerprint, tokens: estimateTokens(text), path }
}

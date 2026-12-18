import { lstat, readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve } from 'node:path'
import type { AlertRow } from './dependabot.js'

/**
 * Whether the repository's own code uses a dependency (#138): a plain text scan of the JS/TS
 * sources under a manifest's directory for a static import (`from 'pkg'`, `import 'pkg'`), a
 * `require('pkg')` or a dynamic `import('pkg')` of the package or one of its subpaths. A package
 * nothing imports is one the tests say nothing about: an update of it is a note for the human,
 * never a failure. No parsing: an import in a comment counts too.
 */

/** directories the repository's test and build do not load: installed packages, output, fixtures */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'fixtures', '__fixtures__'])
const SOURCE = /\.[cm]?[jt]sx?$/
/** a file larger than this is generated or bundled, not source */
const MAX_FILE = 2 * 1024 * 1024
/** a tree larger than this is not scanned to its end: it counts as importing the package */
const MAX_FILES = 100_000

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

/** the specifier of `name` or a subpath of it, in any of the forms an import takes */
export function importPattern(name: string): RegExp {
  return new RegExp(
    `(?:\\bfrom\\s*|\\bimport\\s*|\\b(?:require|import)\\s*\\(\\s*)(['"\`])${literal(name)}(?:/[^'"\`\\s]*)?\\1`,
  )
}

/**
 * True when a JS/TS source under `dir` (relative to `workTree`; `.` = the whole tree) imports or
 * requires `name`. Links are not followed; a directory outside the work tree is not read.
 */
export async function importsPackage(
  workTree: string,
  dir: string,
  name: string,
): Promise<boolean> {
  const root = resolve(workTree, dir)
  const rel = relative(resolve(workTree), root)
  if (rel.startsWith('..') || isAbsolute(rel)) return false
  const pattern = importPattern(name)
  let seen = 0
  const walk = async (at: string): Promise<boolean> => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdir(at, { withFileTypes: true })
    } catch {
      return false
    }
    for (const e of entries) {
      if (++seen > MAX_FILES) return true
      const path = join(at, e.name)
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && (await walk(path))) return true
      } else if (e.isFile() && SOURCE.test(e.name)) {
        const size = await lstat(path).then(
          (s) => s.size,
          () => Infinity,
        )
        if (size > MAX_FILE) continue
        const text = await readFile(path, 'utf8').catch(() => '')
        if (pattern.test(text)) return true
      }
    }
    return false
  }
  return walk(root)
}

/** the workspace of a manifest or lockfile path: its directory, `.` for the root */
export const manifestDir = (manifest: string) => posix.dirname(manifest)

/**
 * The npm package of a dependency task's alerts when no source under any of their manifests'
 * directories imports it, with those directories; null when something imports it or the alerts
 * are not of one npm package.
 */
export async function unimportedPackage(
  workTree: string,
  alerts: Pick<AlertRow, 'ecosystem' | 'package' | 'manifest'>[],
): Promise<{ package: string; dirs: string[] } | null> {
  const name = alerts[0]?.package
  if (!name || alerts.some((a) => a.ecosystem !== 'npm' || a.package !== name)) return null
  const dirs = [...new Set(alerts.map((a) => manifestDir(a.manifest)))].sort()
  for (const dir of dirs) if (await importsPackage(workTree, dir, name)) return null
  return { package: name, dirs }
}

/** where a scan looked, for a human: `.` is the repository root */
export const scannedIn = (dirs: string[]) =>
  dirs.map((d) => (d === '.' ? 'the repository root' : `\`${d}/\``)).join(', ')

/** the timeline's word on a package nothing imports */
export const notImportedText = (u: { package: string; dirs: string[] }) =>
  `${u.package} is not imported: no JS/TS source under ${scannedIn(u.dirs)} imports or requires it, so the tests say nothing about the new version (a note, not a failure)`

/** the pull request's word on it */
export const notImportedNote = (u: { package: string; dirs: string[] }) =>
  `> [!NOTE]\n> Nothing in the repository imports \`${u.package}\`: no JS/TS source under ${scannedIn(u.dirs)} imports or requires it. The tests say nothing about the new version; check it by its changelog.`

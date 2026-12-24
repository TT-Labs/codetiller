import type { Dirent } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { linkFree } from '../util/links.js'
import type { AlertRow } from './dependabot.js'
import { detailOf, type Said, type WorkEvent } from './model.js'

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
/** a tree larger than this is not scanned to its end: no answer */
const MAX_FILES = 100_000

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

/** the specifier of `name` or a subpath of it, in any of the forms an import takes */
export function importPattern(name: string): RegExp {
  return new RegExp(
    `(?:\\bfrom\\s*|\\bimport\\s*|\\b(?:require|import)\\s*\\(\\s*)(['"\`])${literal(name)}(?:/[^'"\`\\s]*)?\\1`,
  )
}

/**
 * Whether a JS/TS source under `dir` (relative to `workTree`; `.` = the whole tree) imports or
 * requires `name`. Null = the scan could not run to its end (a directory outside the work tree, one
 * that cannot be read, a file that cannot be read, a tree too large): that is not "nothing
 * imports it". Links are not followed.
 */
export async function importsPackage(
  workTree: string,
  dir: string,
  name: string,
): Promise<boolean | null> {
  const root = resolve(workTree, dir)
  const rel = relative(resolve(workTree), root)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  // the agent may have put a link in its place: what is behind it is not the work tree's
  if (rel && !(await linkFree(resolve(workTree), rel.split(sep).join('/')))) return null
  const pattern = importPattern(name)
  let seen = 0
  const walk = async (at: string): Promise<boolean | null> => {
    let entries: Dirent[]
    try {
      entries = await readdir(at, { withFileTypes: true })
    } catch {
      return null
    }
    for (const e of entries) {
      if (++seen > MAX_FILES) return null
      const path = join(at, e.name)
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue
        const found = await walk(path)
        if (found !== false) return found
      } else if (e.isFile() && SOURCE.test(e.name)) {
        const size = await lstat(path).then(
          (s) => s.size,
          () => null,
        )
        if (size === null) return null
        if (size > MAX_FILE) continue
        const text = await readFile(path, 'utf8').catch(() => null)
        if (text === null) return null
        if (pattern.test(text)) return true
      }
    }
    return false
  }
  return walk(root)
}

/** the workspace of a manifest or lockfile path: its directory, `.` for the root */
export const manifestDir = (manifest: string) => posix.dirname(manifest)

/** what a scan of a dependency task's work tree found */
export interface ImportScan {
  package: string
  /** the alerts' manifest directories it looked in, sorted */
  dirs: string[]
  /** a source under one of them imports the package */
  imported: boolean
}

/**
 * Scans the alerts' manifest directories for their npm package. Null = no answer: the alerts are
 * not of one npm package, or a directory could not be scanned and none of the others imports it.
 */
export async function scanImports(
  workTree: string,
  alerts: Pick<AlertRow, 'ecosystem' | 'package' | 'manifest'>[],
): Promise<ImportScan | null> {
  const name = alerts[0]?.package
  if (!name || alerts.some((a) => a.ecosystem !== 'npm' || a.package !== name)) return null
  const dirs = [...new Set(alerts.map((a) => manifestDir(a.manifest)))].sort()
  let unknown = false
  for (const dir of dirs) {
    const found = await importsPackage(workTree, dir, name).catch(() => null)
    if (found) return { package: name, dirs, imported: true }
    if (found === null) unknown = true
  }
  return unknown ? null : { package: name, dirs, imported: false }
}

/** where a scan looked, for a human: `.` is the repository root */
export const scannedIn = (dirs: string[]) =>
  dirs.map((d) => (d === '.' ? 'the repository root' : `\`${d}/\``)).join(', ')

/** the timeline's word on a package nothing imports */
export const notImportedEvent = (u: { package: string; dirs: string[] }): Said<'not_imported'> => ({
  text: `${u.package} is not imported: no JS/TS source under ${scannedIn(u.dirs)} imports or requires it, so the tests say nothing about the new version (a note, not a failure)`,
  cause: 'not_imported',
  detail: { package: u.package },
})

/** the pull request's word on it */
export const notImportedNote = (u: { package: string; dirs: string[] }) =>
  `> [!NOTE]\n> Nothing in the repository imports \`${u.package}\`: no JS/TS source under ${scannedIn(u.dirs)} imports or requires it. The tests say nothing about the new version; check it by its changelog.`

/** the timeline's word on a package a scan finds imported after an earlier one did not */
export const nowImportedEvent = (u: { package: string; dirs: string[] }): Said<'now_imported'> => ({
  text: `${u.package} is now imported: a JS/TS source under ${scannedIn(u.dirs)} of the delivered change imports or requires it`,
  cause: 'now_imported',
  detail: { package: u.package },
})

/**
 * What the timeline last said of the package's imports: true = not imported, false = now
 * imported, undefined = nothing.
 */
export function lastSaidNotImported(
  events: Pick<WorkEvent, 'cause' | 'detail'>[],
  name: string,
): boolean | undefined {
  const about = (e: Pick<WorkEvent, 'cause' | 'detail'>) =>
    detailOf(e, 'not_imported') ?? detailOf(e, 'now_imported')
  const said = events.findLast((e) => about(e)?.package === name)
  return said && said.cause === 'not_imported'
}

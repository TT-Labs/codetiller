import { basename, posix } from 'node:path'
import {
  compareGoVersions,
  goRangeReadable,
  inGoVulnerableRange,
  isGoVersion,
  isPseudoVersion,
} from './go-versions.js'
import {
  compareVersions,
  githubRangeToSemver,
  inVulnerableRange,
  isVersion,
  parseVersion,
} from './npm-versions.js'
import {
  comparePep440,
  inPipVulnerableRange,
  isPep440,
  parsePep440,
  pipRangeReadable,
} from './pep440.js'
import { type ResolvedReading, readResolved } from './registry-facts.js'
import { goModVersions, type LockReading } from './resolved-go.js'
import {
  normalizeName,
  poetryLockVersions,
  requirementsVersions,
  uvLockVersions,
} from './resolved-python.js'

/**
 * The ecosystems the resolved-version check covers (#84), each with its version order, how it
 * reads GitHub's vulnerable ranges and which files tell the resolved version. npm (#138), Go
 * (go.mod after `go mod tidy`) and pip (requirements files, poetry.lock, uv.lock). The ranges are
 * GitHub's, from the alert, held against the version the files resolve: no scanner, no network.
 */
export interface Ecosystem {
  /** as GitHub names it */
  id: 'npm' | 'go' | 'pip'
  isVersion(version: string): boolean
  /** order of two versions; both must be versions */
  compare(a: string, b: string): number
  rangeReadable(range: string): boolean
  /** an unreadable range holds every version */
  inRange(version: string, range: string): boolean
  /** the files the factory reads, for the advice of a failed check */
  reads: string
  /** what is not checked without registry facts (npm reads the registry; the others do not) */
  noRegistry: string | null
  /**
   * the parts of a version a semver step is told by (#89); null = not a release the step can be
   * told of (not a version, a Go pseudo-version, a Python local version)
   */
  release(version: string): Release | null
  /** whether the check can read the version for an alert on this manifest */
  covers(manifest: string): boolean
  /**
   * what a commit resolves `name` to, from the files the alerts name that it covers; use
   * {@link readResolvedOf}, which also fails closed on the others
   */
  read(
    read: (path: string) => Promise<string | null>,
    manifests: string[],
    name: string,
  ): Promise<ResolvedReading>
}

/**
 * A version as a semver step reads it: major, minor, patch, and whether it is a prerelease.
 * `epoch` = PEP 440's epoch (0 elsewhere).
 */
export interface Release {
  epoch: number
  major: number
  minor: number
  patch: number
  prerelease: boolean
}

const semverRelease = (version: string): Release | null => {
  const v = parseVersion(version)
  return (
    v && {
      epoch: 0,
      major: v.major,
      minor: v.minor,
      patch: v.patch,
      prerelease: v.prerelease.length > 0,
    }
  )
}

const goRelease = (version: string): Release | null => {
  if (isPseudoVersion(version)) return null
  const m = /^v?(.*?)(?:\+incompatible)?$/.exec(version)
  return m?.[1] ? semverRelease(m[1]) : null
}

/** a dev release counts as a prerelease; a local version (`+cpu`) is not a release of the index */
const pipRelease = (version: string): Release | null => {
  const v = parsePep440(version)
  if (!v || v.local.length) return null
  return {
    epoch: v.epoch,
    major: v.release[0] ?? 0,
    minor: v.release[1] ?? 0,
    patch: v.release[2] ?? 0,
    prerelease: v.pre !== null || v.dev !== null,
  }
}

const JS_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]
const PY_LOCKFILES = ['uv.lock', 'poetry.lock']

const dirOf = (path: string) => {
  const d = posix.dirname(path)
  return d === '.' ? '' : d
}
const at = (dir: string, file: string) => (dir ? `${dir}/${file}` : file)
const isRequirements = (path: string) => /\.txt$/.test(basename(path))

/**
 * reads files into a reading: `lockfile` reads one path: `listed` when it lists the package,
 * `read` when it was read without it, else (not there, cannot be read) `none`
 */
function reader(
  read: (path: string) => Promise<string | null>,
  name: string,
  parse: (path: string, text: string, name: string) => LockReading,
) {
  const out: ResolvedReading = { found: [], read: [], unreadable: [] }
  const lockfile = async (path: string): Promise<'listed' | 'read' | 'none'> => {
    let text: string | null
    try {
      text = await read(path)
    } catch (e) {
      const why = String((e as { stderr?: unknown }).stderr || (e as Error).message)
      out.unreadable.push({ path, why: why.replace(/\s+/g, ' ').trim().slice(0, 300) })
      return 'none'
    }
    if (text === null) return 'none'
    const r = parse(path, text, name)
    if ('why' in r) {
      out.unreadable.push({ path, why: r.why })
      return 'none'
    }
    out.read.push(path)
    for (const version of r.versions) out.found.push({ version, from: path })
    return r.versions.length > 0 ? 'listed' : 'read'
  }
  const done = () => {
    out.read = [...new Set(out.read)]
    out.unreadable = out.unreadable.filter(
      (u, i) => out.unreadable.findIndex((o) => o.path === u.path) === i,
    )
    return out
  }
  return { lockfile, done }
}

function pythonFile(path: string, text: string, name: string): LockReading {
  const file = basename(path)
  if (file === 'uv.lock') return uvLockVersions(text, name)
  if (file === 'poetry.lock') return poetryLockVersions(text, name)
  if (file === 'pyproject.toml') return pyprojectPins(text, name)
  return requirementsVersions(text, name)
}

/**
 * pyproject.toml without a lockfile: the requirement strings of `[project]` dependencies,
 * optional dependencies and dependency groups, each of which that names the package must pin it
 * with `==`, as in a requirements file. A file that names the package elsewhere (poetry's
 * `[tool.poetry.dependencies]`, say) and not there cannot tell.
 */
function pyprojectPins(text: string, name: string): LockReading {
  const want = normalizeName(name)
  const strings: string[] = []
  let elsewhere = false
  let table = ''
  let key = ''
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line)
    if (header?.[1]) {
      table = header[1]
      key = ''
      continue
    }
    const kv = /^\s*([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\s*=(?!=)/.exec(line)
    if (kv?.[1]) key = kv[1]
    const values = [...line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map(
      (m) => m[1] ?? m[2] ?? '',
    )
    if (
      (table === 'project' && key === 'dependencies') ||
      table === 'project.optional-dependencies' ||
      table === 'dependency-groups'
    ) {
      strings.push(...values)
      continue
    }
    if (table === 'project' && key === 'name') continue
    const tokens = line.match(/[A-Za-z0-9][A-Za-z0-9._-]*/g) ?? []
    if (tokens.some((t) => normalizeName(t) === want)) elsewhere = true
  }
  const r = requirementsVersions(strings.join('\n'), name, 'pyproject.toml without a lockfile')
  if ('why' in r && elsewhere && /^it does not name /.test(r.why))
    return {
      why: `it names ${name} outside the [project] dependencies (tool.poetry, say), which the check does not read without a lockfile`,
    }
  return r
}

export const ECOSYSTEMS: Record<Ecosystem['id'], Ecosystem> = {
  npm: {
    id: 'npm',
    isVersion,
    compare: compareVersions,
    rangeReadable: (r) => githubRangeToSemver(r) !== null,
    inRange: inVulnerableRange,
    reads:
      'package.json, pnpm-lock.yaml, npm-shrinkwrap.json and package-lock.json (v2/v3), yarn.lock and bun.lock',
    noRegistry: null,
    release: semverRelease,
    covers: (m) => JS_FILES.includes(basename(m)),
    read: readResolved,
  },
  go: {
    id: 'go',
    isVersion: isGoVersion,
    compare: compareGoVersions,
    rangeReadable: goRangeReadable,
    inRange: inGoVulnerableRange,
    reads:
      'the go.mod beside each go.mod or go.sum an alert names, as `go mod tidy` left it (release versions only, no pseudo-versions or replacements by a directory or another module)',
    noRegistry: 'the factory reads no Go module proxy, so not checked for retracted versions',
    release: goRelease,
    covers: (m) => ['go.mod', 'go.sum'].includes(basename(m)),
    async read(read, manifests, name) {
      const r = reader(read, name, (_path, text, n) => goModVersions(text, n))
      for (const m of manifests) await r.lockfile(at(dirOf(m), 'go.mod'))
      return r.done()
    },
  },
  pip: {
    id: 'pip',
    isVersion: isPep440,
    compare: comparePep440,
    rangeReadable: pipRangeReadable,
    inRange: inPipVulnerableRange,
    reads:
      'uv.lock, poetry.lock, requirements files (each line that names the package pinned with ==) and, without a lockfile, == pins in pyproject.toml',
    noRegistry: 'the factory reads no Python package index, so not checked for yanked releases',
    release: pipRelease,
    covers: (m) => isRequirements(m) || [...PY_LOCKFILES, 'pyproject.toml'].includes(basename(m)),
    async read(read, manifests, name) {
      const r = reader(read, name, pythonFile)
      for (const manifest of manifests) {
        if (basename(manifest) !== 'pyproject.toml') {
          await r.lockfile(manifest)
          continue
        }
        // the nearest lockfile in its directory or above that lists the package; a lockfile
        // without it says it is not installed. No lockfile at all: the manifest's own pins
        let found = false
        let locked = false
        for (let dir = dirOf(manifest); !found; dir = dirOf(dir)) {
          for (const lock of PY_LOCKFILES) {
            if (found) continue
            const got = await r.lockfile(at(dir, lock))
            found = got === 'listed'
            locked ||= got !== 'none'
          }
          if (dir === '') break
        }
        if (!locked) await r.lockfile(manifest)
      }
      return r.done()
    },
  },
}

/**
 * What a commit resolves `name` to, from the files the alerts name. A file the ecosystem's check
 * does not read is a file that cannot be read: the check fails closed on it.
 */
export async function readResolvedOf(
  eco: Ecosystem,
  read: (path: string) => Promise<string | null>,
  manifests: string[],
  name: string,
): Promise<ResolvedReading> {
  const out = await eco.read(read, manifests.filter(eco.covers), name)
  const others = manifests.filter((m) => !eco.covers(m))
  return {
    ...out,
    unreadable: [
      ...out.unreadable,
      ...others.map((path) => ({
        path,
        why: `the factory does not read ${basename(path)} for ${eco.id} alerts (it reads ${eco.reads})`,
      })),
    ],
  }
}

/** the ecosystem of the alerts, when the check covers it */
export const ecosystemOf = (id: string): Ecosystem | undefined =>
  Object.hasOwn(ECOSYSTEMS, id) ? ECOSYSTEMS[id as Ecosystem['id']] : undefined

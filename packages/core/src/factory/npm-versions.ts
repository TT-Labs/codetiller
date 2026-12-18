import semver from 'semver'

/**
 * npm versions and ranges for dependency tasks (#138): which versions of a package the factory
 * may move to, given the registry's versions, the deprecated ones and the vulnerable ranges of
 * the advisories. Pure: the registry facts come in as arguments.
 *
 * Parsing, comparison and range membership are the `semver` package's. Every version string is
 * first held against {@link STRICT_VERSION}, so nothing loose (`v1.2`, `=1.2.3`, ` 1.2.3`) passes.
 */

/** major.minor.patch, an optional prerelease and optional build metadata, per semver 2.0.0 */
export const STRICT_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

const MAX_VERSION = 256

/** `version` when it is a strict npm version, else null. */
export function parseVersion(version: string): semver.SemVer | null {
  if (version.length > MAX_VERSION || !STRICT_VERSION.test(version)) return null
  return semver.parse(version, { loose: false })
}

export const isVersion = (version: string) => parseVersion(version) !== null

/** semver precedence: <0, 0, >0. Throws on a version that is not strict. */
export function compareVersions(a: string, b: string): number {
  const va = parseVersion(a)
  const vb = parseVersion(b)
  if (!va || !vb) throw new Error(`not an npm version: ${va ? b : a}`)
  return semver.compare(va, vb)
}

export const isPrerelease = (version: string) => (parseVersion(version)?.prerelease.length ?? 0) > 0

const COMPARATOR = /^(>=|<=|>|<|=)\s*(\S+)$/

/**
 * A GitHub `vulnerable_version_range` (`>= 4.0.0, < 4.17.21`, `< 1.2.3`, `= 2.0.0`: comparators
 * joined by commas, all of which must hold) as a semver range (`>=4.0.0 <4.17.21`). null = not of
 * that form, or a version in it is not strict.
 */
export function githubRangeToSemver(range: string): string | null {
  const parts = range.split(',').map((p) => p.trim())
  const out: string[] = []
  for (const part of parts) {
    const m = COMPARATOR.exec(part)
    if (!m?.[1] || !m[2] || !isVersion(m[2])) return null
    out.push(`${m[1]}${m[2]}`)
  }
  const result = out.join(' ')
  return semver.validRange(result) ? result : null
}

/**
 * Whether `version` lies in the GitHub vulnerable range. Prereleases count as inside when their
 * place in the order is. A range that cannot be read holds every version: what cannot be shown
 * safe is not. Throws on a version that is not strict.
 */
export function inVulnerableRange(version: string, range: string): boolean {
  const v = parseVersion(version)
  if (!v) throw new Error(`not an npm version: ${version}`)
  const r = githubRangeToSemver(range)
  if (r === null) return true
  return semver.satisfies(v, r, { includePrerelease: true })
}

/**
 * The versions the factory may move to, ascending: released (in `versions`, strict), not a
 * prerelease, not deprecated, outside every vulnerable range.
 */
export function allowedVersions(
  versions: Iterable<string>,
  deprecated: Iterable<string>,
  ranges: readonly string[],
): string[] {
  const dep = new Set(deprecated)
  const out = new Set<string>()
  for (const v of versions) {
    if (!isVersion(v) || isPrerelease(v) || dep.has(v)) continue
    if (ranges.some((r) => inVulnerableRange(v, r))) continue
    out.add(v)
  }
  return [...out].sort(compareVersions)
}

export interface Target {
  version: string
  /** the target leaves the current major */
  majorBump: boolean
}

/**
 * The version to move `current` to: the lowest allowed one above it in its major, else the lowest
 * allowed one above it (a major bump), else null. Never a downgrade. null too when `current` is
 * not a strict version.
 */
export function chooseTarget(current: string, allowed: readonly string[]): Target | null {
  const cur = parseVersion(current)
  if (!cur) return null
  const above = allowed
    .filter((v) => {
      const p = parseVersion(v)
      return p !== null && semver.gt(p, cur)
    })
    .sort(compareVersions)
  const same = above.find((v) => parseVersion(v)?.major === cur.major)
  if (same) return { version: same, majorBump: false }
  const first = above[0]
  return first ? { version: first, majorBump: true } : null
}

import semver from 'semver'
import { parseVersion } from './npm-versions.js'

/**
 * Go module versions, for the resolved-version check of Go dependency tasks (#84): semantic
 * versions with a `v` prefix (`v1.2.3`, `v2.0.0+incompatible`). A pseudo-version
 * (`v0.0.0-20210101000000-abcdef123456`) names a commit, not a release: it is no version the
 * check can hold against an advisory's ranges, so it is not one here (the check fails closed on
 * it). GitHub writes the ranges of Go advisories without the prefix (`< 0.17.0`); either form is
 * read. Pure.
 */

/** the commit part of the three pseudo-version forms (Go's `module.IsPseudoVersion`) */
const PSEUDO =
  /^v?\d+\.\d+\.\d+-(?:[0-9A-Za-z-]+\.)*(?:0\.)?\d{14}-[0-9a-f]{12}(?:\+incompatible)?$/

export const isPseudoVersion = (version: string) => PSEUDO.test(version)

/** the version as the npm `semver` package reads it: no `v`, no `+incompatible` */
function bare(version: string): semver.SemVer | null {
  if (isPseudoVersion(version)) return null
  const m = /^v?(.*?)(?:\+incompatible)?$/.exec(version)
  return m?.[1] ? parseVersion(m[1]) : null
}

/** a Go release version (`v` optional, as in GitHub's ranges), not a pseudo-version */
export const isGoVersion = (version: string) => bare(version) !== null

/** semver precedence; `+incompatible` does not count. Throws on what is not a Go release version. */
export function compareGoVersions(a: string, b: string): number {
  const va = bare(a)
  const vb = bare(b)
  if (!va || !vb) throw new Error(`not a Go module version: ${va ? b : a}`)
  return semver.compare(va, vb)
}

const COMPARATOR = /^(>=|<=|>|<|=)\s*(\S+)$/

function comparators(range: string): [string, semver.SemVer][] | null {
  const out: [string, semver.SemVer][] = []
  for (const part of range.split(',').map((p) => p.trim())) {
    const m = COMPARATOR.exec(part)
    const v = m?.[2] ? bare(m[2]) : null
    if (!m?.[1] || !v) return null
    out.push([m[1], v])
  }
  return out.length ? out : null
}

export const goRangeReadable = (range: string) => comparators(range) !== null

/**
 * Whether `version` lies in the GitHub vulnerable range. Prereleases count where their place in
 * the order is. A range that cannot be read holds every version. Throws on a version that is not
 * a Go release version.
 */
export function inGoVulnerableRange(version: string, range: string): boolean {
  const v = bare(version)
  if (!v) throw new Error(`not a Go module version: ${version}`)
  const parts = comparators(range)
  if (!parts) return true
  return parts.every(([op, bound]) => {
    const c = semver.compare(v, bound)
    return op === '>='
      ? c >= 0
      : op === '<='
        ? c <= 0
        : op === '>'
          ? c > 0
          : op === '<'
            ? c < 0
            : c === 0
  })
}

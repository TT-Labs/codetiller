/**
 * PEP 440 versions, for the resolved-version check of Python dependency tasks (#84): parsing,
 * ordering, and membership in a GitHub vulnerable range. Pure.
 *
 * Own code, not a library: the check needs parsing and the total order of PEP 440 (epoch,
 * release, pre-, post- and dev-releases, local labels), which the PEP specifies exactly and
 * `packaging`'s `Version` implements; specifiers (`~=`, `==1.*`, the exclusion rules of `<`/`>`)
 * are not needed, because GitHub's ranges are plain comparators held against the order.
 */

const PATTERN =
  /^\s*v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|b|c|rc|alpha|beta|pre|preview)[-_.]?(\d+)?)?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d+)?)?(?:[-_.]?(dev)[-_.]?(\d+)?)?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?\s*$/i

const MAX_VERSION = 256

export interface Pep440 {
  epoch: number
  /** the release segment, trailing zeros dropped (1.0.0 == 1.0 == 1) */
  release: number[]
  /** a, b or rc (c, alpha, beta, pre and preview normalized), with its number */
  pre: ['a' | 'b' | 'rc', number] | null
  post: number | null
  dev: number | null
  /** the local label's parts, numbers as numbers; [] = none */
  local: (number | string)[]
}

const PRE: Record<string, 'a' | 'b' | 'rc'> = {
  a: 'a',
  alpha: 'a',
  b: 'b',
  beta: 'b',
  c: 'rc',
  rc: 'rc',
  pre: 'rc',
  preview: 'rc',
}

const num = (s: string | undefined) => (s === undefined ? 0 : Number(s))

/** a PEP 440 version, else null */
export function parsePep440(version: string): Pep440 | null {
  if (version.length > MAX_VERSION) return null
  const m = PATTERN.exec(version)
  if (!m?.[2]) return null
  const release = m[2].split('.').map(Number)
  while (release.length > 1 && release.at(-1) === 0) release.pop()
  const preLabel = m[3]?.toLowerCase()
  const numbers = [m[1], ...m[2].split('.'), m[4], m[5], m[7], m[9]]
  if (numbers.some((n) => n !== undefined && !Number.isSafeInteger(Number(n)))) return null
  return {
    epoch: num(m[1]),
    release,
    pre: preLabel ? [PRE[preLabel] as 'a' | 'b' | 'rc', num(m[4])] : null,
    post: m[5] !== undefined ? Number(m[5]) : m[6] ? num(m[7]) : null,
    dev: m[8] ? num(m[9]) : null,
    local: m[10]
      ? m[10]
          .toLowerCase()
          .split(/[-_.]/)
          .map((p) => (/^\d+$/.test(p) ? Number(p) : p))
      : [],
  }
}

export const isPep440 = (version: string) => parsePep440(version) !== null

const cmp = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0)

/** [rank, number]: a dev-only release before every prerelease, a final release after them */
function preKey(v: Pep440): [number, number] {
  if (v.pre) return [{ a: 1, b: 2, rc: 3 }[v.pre[0]], v.pre[1]]
  if (v.post === null && v.dev !== null) return [0, 0]
  return [4, 0]
}

function compareParsed(a: Pep440, b: Pep440, local: boolean): number {
  let c = cmp(a.epoch, b.epoch)
  if (c) return c
  for (let i = 0; i < Math.max(a.release.length, b.release.length); i++) {
    c = cmp(a.release[i] ?? 0, b.release[i] ?? 0)
    if (c) return c
  }
  const [pa, pb] = [preKey(a), preKey(b)]
  c = cmp(pa[0], pb[0]) || cmp(pa[1], pb[1])
  if (c) return c
  // no post-release sorts before any; no dev-release after any
  c = cmp(a.post ?? -1, b.post ?? -1)
  if (c) return c
  c = cmp(a.dev ?? Number.POSITIVE_INFINITY, b.dev ?? Number.POSITIVE_INFINITY)
  if (c || !local) return c
  // a local label sorts after none; numeric parts after alphanumeric ones
  for (let i = 0; i < Math.max(a.local.length, b.local.length); i++) {
    const [x, y] = [a.local[i], b.local[i]]
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    if (typeof x !== typeof y) return typeof x === 'number' ? 1 : -1
    c = typeof x === 'number' ? cmp(x, y as number) : x < y ? -1 : x > y ? 1 : 0
    if (c) return c
  }
  return 0
}

/** PEP 440 order: <0, 0, >0. Throws on a string that is not a PEP 440 version. */
export function comparePep440(a: string, b: string): number {
  const va = parsePep440(a)
  const vb = parsePep440(b)
  if (!va || !vb) throw new Error(`not a PEP 440 version: ${va ? b : a}`)
  return compareParsed(va, vb, true)
}

const COMPARATOR = /^(>=|<=|>|<|=)\s*(\S+)$/

/** a GitHub vulnerable range (`>= 2.0, < 2.31.0`) as comparators; null = not of that form */
function comparators(range: string): [string, Pep440][] | null {
  const out: [string, Pep440][] = []
  for (const part of range.split(',').map((p) => p.trim())) {
    const m = COMPARATOR.exec(part)
    const v = m?.[2] ? parsePep440(m[2]) : null
    if (!m?.[1] || !v) return null
    out.push([m[1], v])
  }
  return out.length ? out : null
}

export const pipRangeReadable = (range: string) => comparators(range) !== null

/**
 * Whether `version` lies in the GitHub vulnerable range, by PEP 440 order; pre-, post- and
 * dev-releases count where their place in the order is. A local label (`2.0.1+ubuntu1`) is a
 * build of its public version and is held against the range as that version. A range that cannot
 * be read holds every version. Throws on a version that is not PEP 440.
 */
export function inPipVulnerableRange(version: string, range: string): boolean {
  const v = parsePep440(version)
  if (!v) throw new Error(`not a PEP 440 version: ${version}`)
  const parts = comparators(range)
  if (!parts) return true
  return parts.every(([op, bound]) => {
    const c = compareParsed(v, bound, false)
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

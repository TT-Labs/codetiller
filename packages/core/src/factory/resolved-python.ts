import { parse as parseToml } from 'smol-toml'
import { isPep440 } from './pep440.js'
import type { LockReading } from './resolved-go.js'

/**
 * The version(s) a Python lockfile resolves a package to (#84): a pip requirements file
 * (`requirements*.txt`, pinned with `==`), poetry.lock and uv.lock. Names compare normalized
 * (PEP 503: case and runs of `-`, `_`, `.` do not count). Fails closed: an unpinned requirement,
 * a package from a directory, a URL or git rather than an index, and text that does not parse
 * (the lockfiles are read by a TOML parser, as uv and poetry read them) each say why the version cannot be told. Pure: the caller reads the file.
 */

export const normalizeName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-')

export const REQUIREMENT = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(\[[^\]]*\])?\s*(.*)$/

/**
 * requirements.txt: each line that names the package must pin it, `name==1.2.3` (extras,
 * environment markers and `--hash` options allowed). Several pins (one per marker) are each a
 * version. A file that does not name the package cannot tell: unlike a lockfile, it lists what
 * the project asks for, not everything that is installed, so a dependency of another package may
 * still bring the vulnerable version in (and `-r`, `-c` includes are not followed). `what` names
 * the file in that reason.
 */
export function requirementsVersions(
  text: string,
  name: string,
  what = 'a requirements file',
): LockReading {
  const want = normalizeName(name)
  const versions: string[] = []
  let includes = false
  for (const line of text.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const content = line.replace(/(^|\s)#.*$/, '').trim()
    if (!content) continue
    if (content.startsWith('-')) {
      if (/^(-r|-c|--requirement|--constraint)\b/.test(content)) includes = true
      if (/^(-e|--editable)\b/.test(content) && content.includes(`egg=`)) {
        const egg = /egg=([A-Za-z0-9._-]+)/.exec(content)?.[1]
        if (egg && normalizeName(egg) === want)
          return { why: `it installs ${name} editable from ${content.split(/\s+/)[1] ?? ''}` }
      }
      continue
    }
    const m = REQUIREMENT.exec(content)
    if (!m?.[1] || normalizeName(m[1]) !== want) continue
    const spec = (m[3] ?? '')
      .replace(/;.*$/, '')
      .replace(/\s--?[a-z][a-z-]*(?:[=\s]\S+)?/gi, '')
      .trim()
    if (spec.startsWith('@'))
      return { why: `it installs ${name} from a URL: ${spec.slice(1).trim()}` }
    const pin = /^==\s*([^\s,*]+)$/.exec(spec)
    if (!pin?.[1] || !isPep440(pin[1]))
      return { why: `it does not pin ${name} with == to one version: ${content}` }
    versions.push(pin[1])
  }
  if (!versions.length)
    return {
      why: `it does not name ${name}${includes ? ' (it includes other files with -r or -c, which the check does not follow)' : ''}: ${what} lists what the project asks for, not everything that is installed, so whether ${name} is still installed, and at which version, cannot be told`,
    }
  return { versions: [...new Set(versions)] }
}

type Toml = Record<string, unknown>

const isTable = (v: unknown): v is Toml => typeof v === 'object' && v !== null && !Array.isArray(v)

/** a parsed value as plain data: a date as a tagged string, so two dates do not compare alike */
function plain(v: unknown): unknown {
  if (v instanceof Date) return { '<date>': v.toISOString() }
  if (Array.isArray(v)) return v.map(plain)
  if (isTable(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))
  if (typeof v === 'bigint' || (typeof v === 'number' && !Number.isFinite(v)))
    throw new Error(`a number it cannot hold: ${String(v)}`)
  return v
}

/**
 * A TOML lockfile (uv.lock, poetry.lock) as a TOML parser reads it, the way uv and poetry do:
 * quoted keys, dotted keys, multi-line strings and inline tables are what TOML says they are.
 * Every reader of these files starts here, so no two of them read a file differently. Throws on
 * what the parser rejects (a key given twice too).
 */
export function lockToml(text: string): Toml {
  return plain(parseToml(text)) as Toml
}

/** each `[[package]]` of a parsed lockfile; throws when `package` is not an array of tables */
export function lockedPackages(data: Toml): Toml[] {
  const packages = data.package ?? []
  if (!Array.isArray(packages) || !packages.every(isTable))
    throw new Error('package is not an array of tables')
  return packages
}

/** a TOML basic or literal string's value; null = not one */
export function tomlString(raw: string | undefined): string | null {
  const basic = /^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(raw ?? '')
  if (basic?.[1] !== undefined) {
    try {
      return JSON.parse(`"${basic[1]}"`) as string
    } catch {
      return null
    }
  }
  return /^'([^']*)'\s*(?:#.*)?$/.exec(raw ?? '')?.[1] ?? null
}

function fromLock(
  text: string,
  name: string,
  is: (data: Toml) => boolean,
  kind: string,
  from: (p: Toml) => string | null,
): LockReading {
  let data: Toml
  let packages: Toml[]
  try {
    data = lockToml(text)
    packages = lockedPackages(data)
  } catch (e) {
    return { why: `it does not parse: ${(e as Error).message.split('\n')[0]}` }
  }
  if (!is(data)) return { why: `it is not a ${kind}` }
  const want = normalizeName(name)
  const versions: string[] = []
  for (const p of packages) {
    // a package without a name may be the one asked about
    if (typeof p.name !== 'string') return { why: 'it holds a package without a name' }
    if (normalizeName(p.name) !== want) continue
    const notIndex = from(p)
    if (notIndex) return { why: `it locks ${name} ${notIndex}, not a release from an index` }
    if (typeof p.version !== 'string' || !isPep440(p.version))
      return {
        why: `it locks ${name} at ${typeof p.version === 'string' ? p.version : 'no version'}, which is not a PEP 440 version`,
      }
    versions.push(p.version)
  }
  return { versions: [...new Set(versions)] }
}

/** poetry.lock: `[[package]]` with `name` and `version`; a `[package.source]` of type git, directory, file or url is no index */
export function poetryLockVersions(text: string, name: string): LockReading {
  return fromLock(
    text,
    name,
    (data) => isTable(data.metadata),
    'poetry.lock (no [metadata])',
    (p) => {
      if (p.source === undefined) return null
      const type = isTable(p.source) ? p.source.type : undefined
      if (typeof type !== 'string') return 'from a source it cannot read'
      return ['git', 'directory', 'file', 'url'].includes(type) ? `from a ${type} source` : null
    },
  )
}

/** uv.lock: `[[package]]` with `name`, `version` and `source = { registry = … }` */
export function uvLockVersions(text: string, name: string): LockReading {
  return fromLock(
    text,
    name,
    (data) => 'version' in data,
    'uv.lock (no version at its top)',
    (p) => {
      if (!isTable(p.source)) return 'without a source'
      const kinds = Object.keys(p.source)
      if (kinds.length === 1 && kinds[0] === 'registry') return null
      return kinds.length ? `from a ${kinds[0]} source` : 'without a source'
    },
  )
}

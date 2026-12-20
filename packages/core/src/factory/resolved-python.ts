import { isPep440 } from './pep440.js'
import type { LockReading } from './resolved-go.js'

/**
 * The version(s) a Python lockfile resolves a package to (#84): a pip requirements file
 * (`requirements*.txt`, pinned with `==`), poetry.lock and uv.lock. Names compare normalized
 * (PEP 503: case and runs of `-`, `_`, `.` do not count). Fails closed: an unpinned requirement,
 * a package from a directory, a URL or git rather than an index, and text that does not parse
 * each say why the version cannot be told. Pure: the caller reads the file.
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

export interface Table {
  /** the table's name, '' = the root; `package` for each `[[package]]` */
  name: string
  keys: Map<string, string>
}

/** how deep `[` and `{` nest at the end of `text`, strings and comments skipped */
function depth(text: string, start: number): number {
  let d = start
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '#') break
    if (c === '"' || c === "'") {
      for (i++; i < text.length && text[i] !== c; i++) if (c === '"' && text[i] === '\\') i++
      continue
    }
    if (c === '[' || c === '{') d++
    else if (c === ']' || c === '}') d--
  }
  return d
}

/**
 * The tables of a TOML lockfile, each key's value as its raw text. Enough TOML for the files
 * poetry and uv write (tables, arrays of tables, keys whose values span lines in arrays, inline
 * tables or multi-line strings); anything else throws.
 */
export function tomlTables(text: string): Table[] {
  const tables: Table[] = [{ name: '', keys: new Map() }]
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim()
    if (!line || line.startsWith('#')) continue
    const header =
      /^\[\[\s*([A-Za-z0-9_.-]+)\s*\]\]\s*(?:#.*)?$/.exec(line) ??
      /^\[\s*([A-Za-z0-9_.-]+)\s*\]\s*(?:#.*)?$/.exec(line)
    if (header?.[1]) {
      tables.push({ name: header[1], keys: new Map() })
      continue
    }
    const kv = /^([A-Za-z0-9_-]+|"[^"]*")\s*=\s*(.*)$/.exec(line)
    if (!kv?.[1] || !kv[2]?.trim()) throw new Error(`not a TOML line: ${line.slice(0, 80)}`)
    let value = kv[2]
    const triple = /^("""|''')/.exec(value)?.[1]
    if (triple) {
      while (value.indexOf(triple, 3) < 0) {
        i++
        if (i >= lines.length) throw new Error('unclosed string')
        value += `\n${lines[i]}`
      }
    } else {
      for (let d = depth(value, 0); d > 0; ) {
        i++
        if (i >= lines.length) throw new Error('unclosed array or table')
        const next = lines[i] ?? ''
        value += `\n${next}`
        d = depth(next, d)
      }
    }
    tables.at(-1)?.keys.set(kv[1].replace(/^"(.*)"$/, '$1'), value.trim())
  }
  return tables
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

interface LockedPackage {
  name: string | null
  version: string | null
  keys: Map<string, string>
  /** the keys of its sub-tables (`[package.source]`), by sub-table name */
  sub: Map<string, Map<string, string>>
}

function lockedPackages(tables: Table[]): LockedPackage[] {
  const out: LockedPackage[] = []
  for (const t of tables) {
    if (t.name === 'package')
      out.push({
        name: tomlString(t.keys.get('name')),
        version: tomlString(t.keys.get('version')),
        keys: t.keys,
        sub: new Map(),
      })
    else if (t.name.startsWith('package.')) out.at(-1)?.sub.set(t.name.slice(8), t.keys)
  }
  return out
}

function fromLock(
  text: string,
  name: string,
  is: (tables: Table[]) => boolean,
  kind: string,
  from: (p: LockedPackage) => string | null,
): LockReading {
  let tables: Table[]
  try {
    tables = tomlTables(text)
  } catch (e) {
    return { why: `it does not parse: ${(e as Error).message}` }
  }
  if (!is(tables)) return { why: `it is not a ${kind}` }
  const want = normalizeName(name)
  const versions: string[] = []
  for (const p of lockedPackages(tables)) {
    if (p.name === null || normalizeName(p.name) !== want) continue
    const notIndex = from(p)
    if (notIndex) return { why: `it locks ${name} ${notIndex}, not a release from an index` }
    if (p.version === null || !isPep440(p.version))
      return {
        why: `it locks ${name} at ${p.version ?? 'no version'}, which is not a PEP 440 version`,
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
    (tables) => tables.some((t) => t.name === 'metadata'),
    'poetry.lock (no [metadata])',
    (p) => {
      const type = tomlString(p.sub.get('source')?.get('type'))
      return type && ['git', 'directory', 'file', 'url'].includes(type)
        ? `from a ${type} source`
        : null
    },
  )
}

/** uv.lock: `[[package]]` with `name`, `version` and `source = { registry = … }` */
export function uvLockVersions(text: string, name: string): LockReading {
  return fromLock(
    text,
    name,
    (tables) => tables[0]?.keys.has('version') === true,
    'uv.lock (no version at its top)',
    (p) => {
      const source = p.keys.get('source') ?? ''
      if (/^\{\s*registry\s*=/.test(source)) return null
      const kind = /^\{\s*([A-Za-z-]+)\s*=/.exec(source)?.[1]
      return kind ? `from a ${kind} source` : 'without a source'
    },
  )
}

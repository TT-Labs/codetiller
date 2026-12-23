import { basename } from 'node:path'
import { isScalar, parseAllDocuments, visit } from 'yaml'
import { compareVersions, isVersion } from './npm-versions.js'

/**
 * The version(s) a JavaScript lockfile resolves a package to (#138), read from the lockfile's text:
 * pnpm-lock.yaml (v6 and v9), package-lock.json and npm-shrinkwrap.json (v2/v3), yarn.lock (classic and berry) and the
 * text bun.lock. Pure: the caller reads the file.
 *
 * Result: the distinct versions, ascending ([] = the lockfile has no such package); null = a
 * lockfile this cannot read (bun.lockb, package-lock.json v1, another name, text that does not
 * parse, and text the package manager may read another way: a JSON key given twice, a YAML
 * anchor, alias, merge key or tag). Only strict npm versions count: a `workspace:`, `file:` or
 * git resolution does not.
 */
export function resolvedVersions(path: string, text: string, name: string): string[] | null {
  let found: string[] | null
  try {
    switch (basename(path)) {
      case 'pnpm-lock.yaml':
        found = fromPnpm(text, name)
        break
      case 'package-lock.json':
      case 'npm-shrinkwrap.json':
        found = fromPackageLock(text, name)
        break
      case 'yarn.lock':
        found = /^__metadata:/m.test(text) ? fromYarnBerry(text, name) : fromYarnClassic(text, name)
        break
      case 'bun.lock':
        found = fromBun(text, name)
        break
      default:
        return null
    }
  } catch {
    return null
  }
  if (found === null) return null
  return [...new Set(found.filter(isVersion))].sort(compareVersions)
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** `name@rest` → [name, rest]; the `@` of a scope is not the separator. */
export function splitAt(spec: string): [string, string] | null {
  const i = spec.indexOf('@', 1)
  return i > 0 ? [spec.slice(0, i), spec.slice(i + 1)] : null
}

/**
 * The documents of a YAML lockfile (pnpm-lock.yaml, Yarn Berry's yarn.lock), read plainly. Throws
 * on an anchor, an alias, a merge key (`<<`) or a tag: no package manager writes them, and YAML
 * readers differ on them (pnpm's merges `<<` into the entry, this one keeps it as a key), so a
 * file that holds one may install what is not read here.
 */
export function lockYaml(text: string): unknown[] {
  const docs = parseAllDocuments(text)
  if (!Array.isArray(docs)) throw new Error('not YAML')
  return docs.map((doc) => {
    if (doc.errors.length > 0) throw new Error(doc.errors[0]?.message ?? 'not YAML')
    visit(doc, {
      Alias() {
        throw new Error('a YAML alias')
      },
      Node(_key, node) {
        if (node.anchor) throw new Error('a YAML anchor')
        if (node.tag) throw new Error(`a YAML tag (${node.tag})`)
      },
      Pair(_key, pair) {
        if (isScalar(pair.key) && pair.key.value === '<<') throw new Error('a YAML merge key')
      },
    })
    return doc.toJSON() as unknown
  })
}

/**
 * pnpm-lock.yaml: the keys of `packages:` (and v9's `snapshots:`), `/name@1.2.3(peer@1.0.0)` in
 * v6 and `name@1.2.3` in v9. A lockfile may hold more than one YAML document (pnpm's config
 * dependencies come first).
 */
function fromPnpm(text: string, name: string): string[] | null {
  const out: string[] = []
  let read = false
  for (const data of lockYaml(text)) {
    if (!isObject(data)) continue
    for (const section of ['packages', 'snapshots']) {
      const pkgs = data[section]
      if (!isObject(pkgs)) continue
      read = true
      for (const key of Object.keys(pkgs)) {
        const plain = key.replace(/^\//, '').replace(/\(.*$/, '')
        const parts = splitAt(plain)
        if (parts && parts[0] === name) out.push(parts[1])
      }
    }
    if ('lockfileVersion' in data) read = true
  }
  return read ? out : null
}

/**
 * JSON, refused when an object gives a key twice (escapes read: `"a"` and `"\u0061"` are one
 * key). JSON.parse keeps the last of them without a word, and not every reader of the file does.
 */
export function parseJson(text: string): unknown {
  // valid JSON from here on: the scan below only has to find each object's keys
  const data: unknown = JSON.parse(text)
  let i = 0
  const space = () => {
    while (/\s/.test(text[i] ?? '')) i++
  }
  const string = (): string => {
    const start = i++
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1
    return JSON.parse(text.slice(start, ++i)) as string
  }
  const value = (): void => {
    space()
    const open = text[i]
    if (open === '"') {
      string()
    } else if (open === '{' || open === '[') {
      const keys = new Set<string>()
      i++
      space()
      if (text[i] === '}' || text[i] === ']') {
        i++
        return
      }
      do {
        if (open === '{') {
          space()
          const key = string()
          if (keys.has(key)) throw new Error(`the key ${JSON.stringify(key)} is given twice`)
          keys.add(key)
          space()
          i++
        }
        value()
        space()
      } while (text[i++] === ',')
    } else {
      // a number, true, false or null
      while (i < text.length && !/[\s,\]}]/.test(text[i] ?? '')) i++
    }
  }
  value()
  return data
}

/** the versions the legacy `dependencies` tree of a package-lock.json locks `name` at; null = not such a tree */
function legacyVersions(deps: unknown, name: string, out: string[] = []): string[] | null {
  if (!isObject(deps)) return null
  for (const [key, entry] of Object.entries(deps)) {
    if (!isObject(entry) || typeof entry.version !== 'string') return null
    // an alias is written in the version: `npm:real@1.2.3`
    const alias = entry.version.startsWith('npm:') ? splitAt(entry.version.slice(4)) : null
    const [real, version] = alias ?? [key, entry.version]
    if (real === name) out.push(version)
    if (entry.dependencies !== undefined && !legacyVersions(entry.dependencies, name, out))
      return null
  }
  return out
}

/**
 * package-lock.json v2/v3, parsed: `packages['node_modules/<name>']`, nested ones
 * (`node_modules/a/node_modules/<name>`) too. An alias's entry names the package it installs.
 * npm 7 and later install from `packages`; a v2 file also carries the legacy `dependencies` tree,
 * which npm 6 installs from. So that tree must lock the package at the same versions as
 * `packages` does, and a v3 file must not have one: a lockfile that says two things cannot tell.
 */
export function packageLockVersions(
  data: unknown,
  name: string,
): { versions: string[] } | { why: string } {
  if (!isObject(data) || !isObject(data.packages)) return { why: 'it has no packages' }
  const v = data.lockfileVersion
  if (v !== 2 && v !== 3) return { why: `its lockfileVersion is ${JSON.stringify(v)}, not 2 or 3` }
  const out: string[] = []
  for (const [key, entry] of Object.entries(data.packages)) {
    if (!isObject(entry) || typeof entry.version !== 'string') continue
    const i = key.lastIndexOf('node_modules/')
    if (i < 0 || (i > 0 && key[i - 1] !== '/')) continue
    const installed = key.slice(i + 'node_modules/'.length)
    const real = typeof entry.name === 'string' ? entry.name : installed
    if (real === name) out.push(entry.version)
  }
  if (data.dependencies !== undefined) {
    if (v !== 2) return { why: 'it is of lockfileVersion 3 and has a legacy dependencies tree' }
    const legacy = legacyVersions(data.dependencies, name)
    if (!legacy) return { why: 'its legacy dependencies tree cannot be read' }
    const [a, b] = [[...new Set(out)].sort(), [...new Set(legacy)].sort()]
    if (a.join('\n') !== b.join('\n'))
      return {
        why: `packages locks ${name} at ${a.join(', ') || 'no version'}, the legacy dependencies tree at ${b.join(', ') || 'no version'}`,
      }
  }
  return { versions: out }
}

function fromPackageLock(text: string, name: string): string[] | null {
  const read = packageLockVersions(parseJson(text), name)
  return 'versions' in read ? read.versions : null
}

const unquote = (s: string) => s.trim().replace(/^"(.*)"$/, '$1')

/** the package a yarn descriptor installs: `lodash@^4`, `alias@npm:real@^1` → `real` */
export function descriptorName(descriptor: string): string | null {
  const parts = splitAt(unquote(descriptor))
  if (!parts) return null
  const [own, range] = parts
  if (range.startsWith('npm:')) {
    const aliased = splitAt(range.slice('npm:'.length))
    if (aliased) return aliased[0]
  }
  return own
}

/**
 * yarn.lock v1: entries start at column 0 with their descriptors (`lodash@^4.17.20, lodash@^4.17.21:`)
 * and carry an indented `version "4.17.21"`.
 */
function fromYarnClassic(text: string, name: string): string[] {
  const out: string[] = []
  let current = false
  for (const line of text.split(/\r?\n/)) {
    if (line === '' || line.startsWith('#')) continue
    if (!/^\s/.test(line)) {
      const header = line.replace(/:\s*$/, '')
      const first = header.split(',')[0] ?? ''
      current = descriptorName(first) === name
      continue
    }
    if (!current) continue
    const m = /^ {2}version:? +"?([^"\s]+)"?\s*$/.exec(line)
    if (m?.[1]) out.push(m[1])
  }
  return out
}

/**
 * The version a Yarn Berry resolution of the registry installs: `lodash@npm:4.17.21` → 4.17.21,
 * and for a patch the version it patches (`lodash@patch:lodash@npm%3A4.17.21#…`). Null = not one.
 */
export function berryVersion(resolution: string): string | null {
  const locator = splitAt(resolution)?.[1] ?? ''
  if (locator.startsWith('npm:')) return locator.slice(4)
  if (!locator.startsWith('patch:')) return null
  try {
    const patched = splitAt(decodeURIComponent(locator.slice(6).split('#')[0] ?? ''))?.[1]
    return patched?.startsWith('npm:') ? patched.slice(4) : null
  } catch {
    return null
  }
}

/**
 * yarn.lock of Yarn Berry (YAML, with `__metadata:`): an entry's `resolution` names what it
 * installs (`lodash@npm:4.17.21`, or a `patch:` of it); `workspace:`, `link:` and the like are no
 * registry version. Yarn installs the resolution, so the version is read from it, and an entry
 * whose `version` says another cannot be read.
 */
function fromYarnBerry(text: string, name: string): string[] | null {
  const [data, ...more] = lockYaml(text)
  if (!isObject(data) || more.length) return null
  const out: string[] = []
  for (const [key, entry] of Object.entries(data)) {
    if (key === '__metadata' || !isObject(entry)) continue
    const { resolution, version } = entry
    if (typeof resolution !== 'string') continue
    const parts = splitAt(resolution)
    if (!parts || parts[0] !== name) continue
    if (!parts[1].startsWith('npm:') && !parts[1].startsWith('patch:')) continue
    const locked = berryVersion(resolution)
    if (locked === null || version !== locked) return null
    out.push(locked)
  }
  return out
}

/** JSON with trailing commas (bun.lock's form) to JSON: drops a comma before `}` or `]`. */
export function stripTrailingCommas(text: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      out += c
      if (c === '\\') out += text[++i] ?? ''
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') inString = true
    if (c === ',') {
      const next = text.slice(i + 1).match(/^\s*(.)/s)?.[1]
      if (next === '}' || next === ']') continue
    }
    out += c
  }
  return out
}

/**
 * bun.lock: `packages` maps an install path to an array whose first element is the package's
 * identifier, `lodash@4.17.21` (an alias's names the real package).
 */
function fromBun(text: string, name: string): string[] | null {
  const data: unknown = parseJson(stripTrailingCommas(text))
  if (!isObject(data) || !isObject(data.packages)) return null
  const out: string[] = []
  for (const entry of Object.values(data.packages)) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue
    const parts = splitAt(entry[0])
    if (parts && parts[0] === name) out.push(parts[1])
  }
  return out
}

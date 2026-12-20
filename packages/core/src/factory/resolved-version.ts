import { basename } from 'node:path'
import { parse, parseAllDocuments } from 'yaml'
import { compareVersions, isVersion } from './npm-versions.js'

/**
 * The version(s) a JavaScript lockfile resolves a package to (#138), read from the lockfile's text:
 * pnpm-lock.yaml (v6 and v9), package-lock.json and npm-shrinkwrap.json (v2/v3), yarn.lock (classic and berry) and the
 * text bun.lock. Pure: the caller reads the file.
 *
 * Result: the distinct versions, ascending ([] = the lockfile has no such package); null = a
 * lockfile this cannot read (bun.lockb, package-lock.json v1, another name, text that does not
 * parse). Only strict npm versions count: a `workspace:`, `file:` or git resolution does not.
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
 * pnpm-lock.yaml: the keys of `packages:` (and v9's `snapshots:`), `/name@1.2.3(peer@1.0.0)` in
 * v6 and `name@1.2.3` in v9. A lockfile may hold more than one YAML document (pnpm's config
 * dependencies come first).
 */
function fromPnpm(text: string, name: string): string[] | null {
  const docs = parseAllDocuments(text)
  if (!Array.isArray(docs)) return null
  const out: string[] = []
  let read = false
  for (const doc of docs) {
    if (doc.errors.length > 0) return null
    const data: unknown = doc.toJSON()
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
 * package-lock.json v2/v3: `packages['node_modules/<name>']`, nested ones
 * (`node_modules/a/node_modules/<name>`) too. An alias's entry names the package it installs.
 */
function fromPackageLock(text: string, name: string): string[] | null {
  const data: unknown = JSON.parse(text)
  if (!isObject(data) || !isObject(data.packages)) return null
  const out: string[] = []
  for (const [key, entry] of Object.entries(data.packages)) {
    if (!isObject(entry) || typeof entry.version !== 'string') continue
    const i = key.lastIndexOf('node_modules/')
    if (i < 0 || (i > 0 && key[i - 1] !== '/')) continue
    const installed = key.slice(i + 'node_modules/'.length)
    const real = typeof entry.name === 'string' ? entry.name : installed
    if (real === name) out.push(entry.version)
  }
  return out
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
 * yarn.lock of Yarn Berry (YAML, with `__metadata:`): an entry's `resolution` names what it
 * installs (`lodash@npm:4.17.21`, or a `patch:` of it); `workspace:`, `link:` and the like are no
 * registry version.
 */
function fromYarnBerry(text: string, name: string): string[] | null {
  const data: unknown = parse(text)
  if (!isObject(data)) return null
  const out: string[] = []
  for (const [key, entry] of Object.entries(data)) {
    if (key === '__metadata' || !isObject(entry)) continue
    const { resolution, version } = entry
    if (typeof resolution !== 'string' || typeof version !== 'string') continue
    const parts = splitAt(resolution)
    if (!parts || parts[0] !== name) continue
    if (parts[1].startsWith('npm:') || parts[1].startsWith('patch:')) out.push(version)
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
  const data: unknown = JSON.parse(stripTrailingCommas(text))
  if (!isObject(data) || !isObject(data.packages)) return null
  const out: string[] = []
  for (const entry of Object.values(data.packages)) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue
    const parts = splitAt(entry[0])
    if (parts && parts[0] === name) out.push(parts[1])
  }
  return out
}

import { basename, posix } from 'node:path'
import { isScalar, parseAllDocuments, visit } from 'yaml'
import { globHas } from '../sandbox/deps.js'
import { compareVersions, isVersion } from './npm-versions.js'

/** One entry of a lockfile under the package's name. */
interface Entry {
  /** as the lockfile names it, for the reason it cannot be read */
  entry: string
  /** null = not a version of the registry (git, a URL, a tarball, a directory) */
  version: string | null
}

/** A lockfile with an entry whose version cannot be told; `versions` = those of its other entries. */
export interface UnreadableEntry {
  why: string
  versions: string[]
}

/**
 * The version(s) a JavaScript lockfile resolves a package to (#138), read from the lockfile's text:
 * pnpm-lock.yaml (v6 and v9), package-lock.json and npm-shrinkwrap.json (v2/v3), yarn.lock (classic and berry) and the
 * text bun.lock. Pure: the caller reads the file.
 *
 * Result: the distinct versions, ascending ([] = the lockfile has no such package); null = a
 * lockfile this cannot read (bun.lockb, package-lock.json v1, pnpm-lock.yaml before v6, another name, text that does not
 * parse, and text the package manager may read another way: a JSON key given twice, a YAML
 * anchor, alias, merge key or tag). Only strict npm versions of the registry count: an entry of
 * the package from git, a URL, a tarball or a directory is an {@link UnreadableEntry}, never
 * "not there". The repository's own package of that name (a workspace) is no entry of it.
 */
export function resolvedVersions(
  path: string,
  text: string,
  name: string,
  /** the package.json beside an npm lockfile: its overrides are in no lockfile */
  manifest: string | null = null,
): string[] | UnreadableEntry | null {
  let found: Entry[] | null
  try {
    switch (basename(path)) {
      case 'pnpm-lock.yaml':
        found = fromPnpm(text, name)
        break
      case 'package-lock.json':
      case 'npm-shrinkwrap.json':
        found = fromPackageLock(text, name, manifest)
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
  const known = found.flatMap((e) => (e.version !== null && isVersion(e.version) ? e.version : []))
  const versions = [...new Set(known)].sort(compareVersions)
  const odd = found.filter((e) => e.version === null || !isVersion(e.version))
  if (!odd.length) return versions
  const entries = [...new Set(odd.map((e) => e.entry.replace(/\s+/g, ' ').slice(0, 200)))]
  return {
    why: `its ${entries.length > 1 ? 'entries' : 'entry'} ${entries.slice(0, 3).join(', ')} of ${name} ${entries.length > 1 ? 'are' : 'is'} not a version from the registry: which version it installs cannot be told`,
    versions,
  }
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

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies']

/**
 * pnpm-lock.yaml: the keys of `packages:` (and v9's `snapshots:`), `/name@1.2.3(peer@1.0.0)` in
 * v6 and `name@1.2.3` in v9. A package from elsewhere is `name@https://…` or `name@file:…` in v9;
 * in v6 its key is the address alone and its `name` says what it is. A `link:` has no entry at
 * all, only the dependency that names it. A directory that is an importer is a workspace package,
 * the repository's own. A lockfile may hold more than one YAML document (pnpm's config
 * dependencies come first).
 */
function fromPnpm(text: string, name: string): Entry[] | null {
  const out: Entry[] = []
  let read = false
  for (const data of lockYaml(text)) {
    if (!isObject(data)) continue
    // `/lodash/4.17.21`, `/a/1.0.0_b@2.0.0`: keys of another form
    if (Number.parseFloat(String(data.lockfileVersion)) < 6) return null
    const importers = isObject(data.importers) ? data.importers : { '.': data }
    const own = (from: string, dir: string) =>
      Object.hasOwn(importers, posix.join(from, dir).replace(/(.)\/$/, '$1'))
    /** the links to `name` among the dependencies of `holder`, relative to `from` */
    const links = (holder: unknown, from: string) => {
      if (!isObject(holder)) return
      for (const field of DEP_FIELDS) {
        const deps = holder[field]
        const dep = isObject(deps) && Object.hasOwn(deps, name) ? deps[name] : undefined
        const to = isObject(dep) ? dep.version : dep
        if (typeof to === 'string' && to.startsWith('link:') && !own(from, to.slice(5)))
          out.push({ entry: `${name}@${to}`, version: null })
      }
    }
    for (const [dir, importer] of Object.entries(importers)) links(importer, dir)
    for (const section of ['packages', 'snapshots']) {
      const pkgs = data[section]
      if (!isObject(pkgs)) continue
      read = true
      for (const [key, entry] of Object.entries(pkgs)) {
        links(entry, '.')
        const plain = key.replace(/^\//, '').replace(/\(.*$/, '')
        const parts = splitAt(plain)
        const named = isObject(entry) && entry.name === name ? plain : null
        const version = parts?.[0] === name ? parts[1] : named
        if (version === null) continue
        // a workspace package pnpm copies in (`injected`)
        if (version.startsWith('file:') && own('.', version.slice(5))) continue
        out.push({ entry: key, version })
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

/** a spec that names a tarball or a directory, not a range of the registry */
const SOURCE_SPEC = /^(https?|file|link):/
/** where a forge serves an archive of a repository: no registry has its tarballs there */
const ARCHIVE = /^https?:\/\/(codeload\.github\.com|github\.com|bitbucket\.org)\/|\/-\/archive\//

/** The sources a package.json's `overrides` give `name`: `{lodash: "https://…"}`, `{a: {"lodash@^4": …}}`. */
function overrideSources(overrides: unknown, name: string, of = ''): string[] {
  if (!isObject(overrides)) return []
  return Object.entries(overrides).flatMap(([key, value]) => {
    // `.` = the package the object is for
    const pkg = key === '.' ? of : (splitAt(key)?.[0] ?? key)
    if (typeof value !== 'string') return overrideSources(value, name, pkg)
    return pkg === name && SOURCE_SPEC.test(value) ? [value] : []
  })
}

/**
 * {@link packageLockVersions}, with the entries that are not from the registry. npm keeps the
 * version such a package gives itself, so its `resolved` tells: git, a file, a forge's archive, or
 * the very URL that a manifest of the lockfile or an override of the package.json beside it
 * (`manifest`; npm does not lock overrides) asks for. Any other URL is a registry's, on whatever
 * host. A link is the repository's own package only when the root's `workspaces` take it in.
 */
function fromPackageLock(text: string, name: string, manifest: string | null): Entry[] | null {
  const data = parseJson(text)
  const read = packageLockVersions(data, name)
  const all = isObject(data) && isObject(data.packages) ? data.packages : {}
  const packages = Object.entries(all)
  const asked = new Set(
    overrideSources(manifest === null ? null : overridesOf(manifest), name).map(plainUrl),
  )
  for (const [, entry] of packages)
    for (const field of DEP_FIELDS) {
      const deps = isObject(entry) ? entry[field] : undefined
      const spec = isObject(deps) && Object.hasOwn(deps, name) ? deps[name] : undefined
      if (typeof spec === 'string' && SOURCE_SPEC.test(spec)) asked.add(plainUrl(spec))
    }
  const own = workspacesOf(all[''])
  const odd: Entry[] = []
  const good: Entry[] = []
  for (const [key, entry] of packages) {
    if (!isObject(entry) || !key.includes('node_modules/')) continue
    const real = typeof entry.name === 'string' ? entry.name : key.split('node_modules/').at(-1)
    if (real !== name) continue
    const from = typeof entry.resolved === 'string' ? entry.resolved : null
    if (entry.link === true) {
      if (from === null || !own(from))
        odd.push({ entry: `${key} (a link to ${from ?? 'no place it names'})`, version: null })
    } else if (
      from === null
        ? asked.size > 0
        : /^(git[+:@]|file:)/.test(from) || ARCHIVE.test(from) || asked.has(plainUrl(from))
    )
      odd.push({ entry: `${key} (${from ?? [...asked].join(', ')})`, version: null })
    else if (typeof entry.version === 'string') good.push({ entry: key, version: entry.version })
  }
  // before `read`: the two trees of a v2 file differ on such an entry, which would not name it
  if (odd.length) return [...odd, ...good]
  return 'versions' in read
    ? read.versions.map((v) => ({ entry: `${name}@${v}`, version: v }))
    : null
}

const plainUrl = (spec: string) => spec.replace(/#.*$/, '')

function overridesOf(manifest: string): unknown {
  const pkg: unknown = JSON.parse(manifest)
  return isObject(pkg) ? pkg.overrides : undefined
}

/** Is a directory a workspace of the lockfile's root entry (or the root itself)? */
function workspacesOf(root: unknown): (dir: string) => boolean {
  const field = isObject(root) ? root.workspaces : undefined
  const list = isObject(field) ? field.packages : field
  const globs = Array.isArray(list) ? list.filter((g) => typeof g === 'string') : []
  return (dir) =>
    dir === '' ||
    (globs.some((g) => globHas('', g, dir)) &&
      !globs.some((g) => g.startsWith('!') && globHas('', g.slice(1), dir)))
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
 * and carry an indented `version "4.17.21"`. For a package from git, a URL or a directory that is
 * the version it gives itself: its descriptor (`lodash@git+https://…`, `lodash@user/repo`) tells.
 */
function fromYarnClassic(text: string, name: string): Entry[] {
  const out: Entry[] = []
  let current = false
  let odd: string | undefined
  for (const line of text.split(/\r?\n/)) {
    if (line === '' || line.startsWith('#')) continue
    if (!/^\s/.test(line)) {
      const descriptors = line.replace(/:\s*$/, '').split(',').map(unquote)
      current = descriptorName(descriptors[0] ?? '') === name
      odd = descriptors.find((d) => /^(?!npm:).*[:/]/.test(splitAt(d)?.[1] ?? ''))
      continue
    }
    if (!current) continue
    const m = /^ {2}version:? +"?([^"\s]+)"?\s*$/.exec(line)
    if (m?.[1]) out.push({ entry: odd ?? `${name}@${m[1]}`, version: odd ? null : m[1] })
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
 * installs (`lodash@npm:4.17.21`, or a `patch:` of it); `workspace:` is the repository's own
 * package, `link:`, `file:`, git and the like are no registry version. Yarn installs the resolution, so the version is read from it, and an entry
 * whose `version` says another cannot be read.
 */
function fromYarnBerry(text: string, name: string): Entry[] | null {
  const [data, ...more] = lockYaml(text)
  if (!isObject(data) || more.length) return null
  const out: Entry[] = []
  for (const [key, entry] of Object.entries(data)) {
    if (key === '__metadata' || !isObject(entry)) continue
    const { resolution, version } = entry
    if (typeof resolution !== 'string') continue
    const parts = splitAt(resolution)
    if (!parts || parts[0] !== name) continue
    if (parts[1].startsWith('workspace:')) continue
    const locked = berryVersion(resolution)
    if (locked !== null && version !== locked) return null
    out.push({ entry: resolution, version: locked })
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
 * identifier, `lodash@4.17.21` (an alias's names the real package); `lodash@workspace:…` and
 * `lodash@root:` are the repository's own.
 */
function fromBun(text: string, name: string): Entry[] | null {
  const data: unknown = parseJson(stripTrailingCommas(text))
  if (!isObject(data) || !isObject(data.packages)) return null
  const out: Entry[] = []
  for (const entry of Object.values(data.packages)) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue
    const parts = splitAt(entry[0])
    if (parts?.[0] !== name || /^(workspace|root):/.test(parts[1])) continue
    out.push({ entry: entry[0], version: parts[1] })
  }
  return out
}

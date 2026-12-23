import { posix } from 'node:path'
import semver from 'semver'
import { isVersion } from './npm-versions.js'
import { statements, words } from './resolved-go.js'
import {
  lockedPackages,
  lockToml,
  normalizeName,
  REQUIREMENT,
  tomlString,
} from './resolved-python.js'
import {
  berryVersion,
  descriptorName,
  lockYaml,
  packageLockVersions,
  parseJson,
  splitAt,
  stripTrailingCommas,
} from './resolved-version.js'

/*
 * Is a dependency task's change only the bump of the alerted package (#89)? Pure: each changed
 * file's text at base and at head, with the alerted package taken out, must be the same. What is
 * left is anything else the change did: a new dependency, another package bumped, an
 * `overrides`/`resolutions`/`replace`, an index, a lockfile entry of another package. On top of
 * that the alerted package must still come from where it came from (a lockfile's `resolved` URL,
 * a pnpm tarball, a yarn patch), and a tarball URL must be its own: the package's tarball of the
 * locked version, not another package's on the same host. Every reader takes the alerted package
 * out through `scrub`, which hands each entry it drops to the reader to check: an entry under the
 * package's name must be the package itself from the registry (a plain range, a strict version),
 * never an alias (`npm:evil@^1`, `evil@1.0.0`), `link:`, `file:`, git or a tarball of its own. Whatever cannot be read is a problem, never a pass.
 * A lockfile is read the way its package manager reads it (TOML by a TOML parser), and one the
 * package manager may read another way (a JSON key given twice, a YAML anchor, alias, merge key
 * or tag, a package-lock.json whose two trees disagree) cannot be read.
 */

/** one file the change touches; null = not there */
export interface FileChange {
  path: string
  base: string | null
  head: string | null
}

export interface BumpInput {
  /** the alerts' ecosystem as GitHub names it (npm, go, pip) */
  ecosystem: string
  /** the alerted package */
  package: string
  /** the files the alerts name */
  manifests: string[]
  /** the lockfiles the resolved-version check read, at base or head */
  lockfiles: string[]
  changes: FileChange[]
}

const DEP_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** JSON with every object's keys in order: a reordering is no change */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (isObject(v))
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(v[k])}`)
      .join(',')}}`
  return JSON.stringify(v) ?? 'null'
}

/** maps that force a version on the whole tree: never taken out, of any package */
const PINS = new Set(['overrides', 'resolutions'])

/**
 * `v` without the keys (anywhere) that `drop` names. Each dropped entry goes to `dropped`, with
 * the path of keys to it: what leaves the comparison is what the reader must check instead, so
 * nothing under the alerted package's name leaves unchecked.
 */
function scrub(
  v: unknown,
  drop: (key: string, value: unknown, path: string[]) => boolean,
  dropped: (key: string, value: unknown, path: string[]) => void,
  path: string[] = [],
): unknown {
  if (Array.isArray(v)) return v.map((x, i) => scrub(x, drop, dropped, [...path, String(i)]))
  if (!isObject(v)) return v
  // what overrides or resolutions say stays, of the alerted package too: any change there fails
  if (path.some((p) => PINS.has(p))) return v
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k, x]) => {
        if (PINS.has(k) || !drop(k, x, path)) return true
        dropped(k, x, path)
        return false
      })
      .map(([k, x]) => [k, scrub(x, drop, dropped, [...path, k])]),
  )
}

/** the first thing wrong with the alerted package's entries in a file, if any */
class Wrong {
  first: string | undefined
  add(what: string) {
    this.first ??= what
  }
  get result(): { wrong?: string } {
    return this.first ? { wrong: this.first } : {}
  }
}

/** a version as a lockfile writes it, peer suffix (`4.17.21(react@18.0.0)`) dropped */
const lockedVersion = (v: unknown) =>
  typeof v === 'string' && isVersion(v.replace(/\(.*$/, '')) ? v.replace(/\(.*$/, '') : null

const where = (path: string[], key: string) => [...path, key].join('.')

/** `peerDependenciesMeta`, `dependenciesMeta`: flags (`optional`), no version or source */
const isMeta = (path: string[]) => /Meta$/.test(path.at(-1) ?? '')

/** where a URL points (scheme and host), else the text up to its first `:` */
function origin(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return url.includes(':') ? `${url.slice(0, url.indexOf(':'))}:` : url
  }
}

/**
 * Is `url` the registry tarball of `name` at `version`: its path (after any prefix of a mirror)
 * ends in `/<name>/-/<basename>-<version>.tgz`, a scope's `/` also written `%2f`? Query and
 * fragment (yarn's `#sha1`) do not count. A same-host tarball of another package, or of another
 * version, is not it.
 */
export function isOwnTarball(url: string, name: string, version: string): boolean {
  let path: string
  try {
    path = decodeURIComponent(new URL(url).pathname)
  } catch {
    return false
  }
  const base = name.split('/').at(-1) ?? name
  if (!path.endsWith(`/${name}/-/${base}-${version}.tgz`)) return false
  // what is in front of the name (a mirror's path) holds no scope: `/@evil/lodash/-/lodash-…`
  // (also `/@evil%2flodash/…`, `/%40evil/lodash/…`) is @evil/lodash's, not lodash's
  const head = path.slice(0, path.length - `/${name}/-/${base}-${version}.tgz`.length)
  return !head.split('/').some((seg) => seg.startsWith('@'))
}

/**
 * Is `head` the URL of `base` with only the version of its file changed (`…/lodash-4.17.20.tgz`
 * → `…/lodash-4.17.21.tgz`): same origin, same path up to the file (decoded)? Query and
 * fragment do not count.
 */
export function sameTarballPath(
  base: { url: string; version: string },
  head: { url: string; version: string },
): boolean {
  try {
    const b = new URL(base.url)
    const h = new URL(head.url)
    // a scope's `/` written `%2f` on one side only is the same path
    const bp = decodeURIComponent(b.pathname)
    const hp = decodeURIComponent(h.pathname)
    const from = `-${base.version}.tgz`
    if (b.origin !== h.origin || !bp.endsWith(from)) return false
    return `${bp.slice(0, -from.length)}-${head.version}.tgz` === hp
  } catch {
    return false
  }
}

/** a locked copy of the alerted package that names its tarball */
interface Tarball {
  version: string
  url: string
}

/**
 * A tarball URL of the alerted package: it must be its own (of that version, under no other
 * scope), and is kept to hold against base ({@link sameTarballPath}).
 */
const ownTarball = (
  wrong: Wrong,
  tarballs: Tarball[],
  pkg: string,
  version: string,
  url: string,
) => {
  tarballs.push({ version, url })
  if (!isOwnTarball(url, pkg, version))
    wrong.add(`${pkg} ${version} is locked to ${url}, not its own tarball on the registry`)
}

/** a spec under the package's name must be a plain range of the registry, not an alias or a source */
const plainSpec = (wrong: Wrong, pkg: string, at: string, spec: unknown, npmPrefix = false) => {
  const range = npmPrefix && typeof spec === 'string' ? spec.replace(/^npm:(?=[^@])/, '') : spec
  if (!plainRange(range))
    wrong.add(
      `${at}: ${pkg} is asked for as ${JSON.stringify(spec)}, not a version range of the registry`,
    )
}

/** what a file is, as the check holds it against base */
interface Reading {
  /** the file with the alerted package taken out */
  rest: string
  /** where each locked copy of the alerted package comes from */
  sources: string[]
  /** what is wrong with the alerted package's own entry at this commit (a spec of another kind) */
  wrong?: string
  /** the tarball URLs of the alerted package's copies: at head each must be a base one's, bumped */
  tarballs?: Tarball[]
  /**
   * the files of the alerted package's copies (uv.lock's sdist and wheels): at head each must
   * come from a host the base ones came from
   */
  artifacts?: string[]
  /**
   * what the alerted package's own entries ask for, `name@spec` (npm family) or `name` (uv,
   * poetry): at head none may be new, else a non-frozen install brings it in from the registry
   * with nothing else in the lockfile to show it
   */
  deps?: string[]
}

/** the maps of an entry that ask for other packages */
const DEP_MAPS = ['dependencies', 'optionalDependencies', 'peerDependencies', 'requires'] as const

/** `name@spec` for each package an entry's maps ask for (a nested installed entry is no spec) */
const depsOf = (entry: unknown): string[] =>
  isObject(entry)
    ? DEP_MAPS.flatMap((m) => {
        const map = entry[m]
        return isObject(map)
          ? Object.entries(map).flatMap(([n, spec]) =>
              typeof spec === 'string' ? [`${n}@${spec}`] : [],
            )
          : []
      })
    : []

type Reader = (text: string, pkg: string) => Reading

/** a plain version range of the registry: no alias, URL, path, git or tag */
const plainRange = (spec: unknown) =>
  typeof spec === 'string' && !/[:/@]/.test(spec) && semver.validRange(spec) !== null

const packageJson: Reader = (text, pkg) => {
  const data: unknown = parseJson(text)
  if (!isObject(data)) throw new Error('not a JSON object')
  const specs: unknown[] = []
  const out = { ...data }
  for (const section of DEP_SECTIONS) {
    const deps = out[section]
    if (!isObject(deps) || !(pkg in deps)) continue
    specs.push(deps[pkg])
    out[section] = { ...deps, [pkg]: '<version>' }
  }
  const bad = specs.find((s) => !plainRange(s))
  return {
    rest: stable(out),
    sources: [],
    ...(bad === undefined ? {} : { wrong: `${pkg} is asked for as ${JSON.stringify(bad)}` }),
  }
}

/**
 * package-lock.json / npm-shrinkwrap.json. Under the alerted package's name: an installed entry
 * (`packages['…node_modules/<pkg>']`, a legacy `dependencies.<pkg>`) must be the package itself
 * (no other `name`, no `link`, a strict `version`, its own tarball when `resolved` names one); a
 * spec (`dependencies`, `requires`, … `.<pkg>`) must be a plain range. The file must be one the
 * resolved-version check reads ({@link packageLockVersions}): v2 or v3, its legacy tree locking
 * the package at the versions `packages` does.
 */
const packageLock: Reader = (text, pkg) => {
  const data: unknown = parseJson(text)
  if (!isObject(data)) throw new Error('not a JSON object')
  const read = packageLockVersions(data, pkg)
  if ('why' in read) throw new Error(read.why)
  const sources: string[] = []
  const tarballs: Tarball[] = []
  const deps: string[] = []
  const wrong = new Wrong()
  const isPkg = (key: string, value: unknown) =>
    key === pkg ||
    key.endsWith(`node_modules/${pkg}`) ||
    (key.includes('node_modules/') && isObject(value) && value.name === pkg)
  const rest = scrub(data, isPkg, (key, value, path) => {
    if (isMeta(path)) return
    const at = where(path, key)
    if (!isObject(value)) return plainSpec(wrong, pkg, at, value)
    sources.push(typeof value.resolved === 'string' ? origin(value.resolved) : 'none')
    deps.push(...depsOf(value))
    const version = lockedVersion(value.version)
    if (value.link === true || (value.name !== undefined && value.name !== pkg) || !version) {
      wrong.add(
        `${at} is ${JSON.stringify({ name: value.name, version: value.version, link: value.link, resolved: value.resolved })}, not ${pkg} itself from the registry`,
      )
      return
    }
    if (typeof value.resolved === 'string')
      ownTarball(wrong, tarballs, pkg, version, value.resolved)
  })
  return { rest: stable(rest), sources, tarballs, deps, ...wrong.result }
}

/** the package a pnpm `packages`/`snapshots` key names: `/name@1.2.3(peer@1)` or `name@1.2.3` */
const pnpmName = (key: string) => splitAt(key.replace(/^\//, '').replace(/\(.*$/, ''))?.[0]

/**
 * pnpm-lock.yaml. Under the alerted package's name: an importer's or snapshot's dependency must
 * be a plain `specifier` and a strict `version` (not `evil@1.0.0`, `link:`, `file:`, a URL); a
 * `packages`/`snapshots` entry of it must be a strict version from the registry (`integrity`
 * only, or its own `tarball`; no `type: git`/`directory`).
 */
const pnpmLock: Reader = (text, pkg) => {
  const sources: string[] = []
  const tarballs: Tarball[] = []
  const deps: string[] = []
  const wrong = new Wrong()
  const rest: unknown[] = []
  const plain = (key: string) => key.replace(/^\//, '').replace(/\(.*$/, '')
  for (const data of lockYaml(text)) {
    // an entry of `packages`/`snapshots` (not, say, a `patchedDependencies` key, which stays)
    const named = (key: string, path: string[]) =>
      path.length === 1 &&
      (path[0] === 'packages' || path[0] === 'snapshots') &&
      key !== pkg &&
      pnpmName(key) === pkg
    rest.push(
      scrub(
        data,
        (key, _value, path) => key === pkg || named(key, path),
        (key, value, path) => {
          if (isMeta(path)) return
          const at = where(path, key)
          if (key !== pkg) {
            // a `packages`/`snapshots` entry: `<pkg>@<version>`
            const version = lockedVersion(splitAt(plain(key))?.[1])
            // v9 keeps what it asks for in `snapshots`, v6 in `packages`
            deps.push(...depsOf(value))
            if (!version) return wrong.add(`${at}: not a version of ${pkg} from the registry`)
            const r = isObject(value) && isObject(value.resolution) ? value.resolution : null
            if (path.at(-1) !== 'packages') return
            sources.push(
              typeof r?.tarball === 'string'
                ? origin(r.tarball)
                : typeof r?.type === 'string'
                  ? `${r.type}:`
                  : 'registry',
            )
            if (!r || typeof r.type === 'string' || (r.tarball === undefined && !r.integrity))
              return wrong.add(
                `${at} resolves to ${JSON.stringify(r)}, not ${pkg} from the registry`,
              )
            if (typeof r.tarball === 'string') ownTarball(wrong, tarballs, pkg, version, r.tarball)
            return
          }
          // a dependency: `{specifier, version}` (importers) or a version (snapshots, v5 importers)
          if (isObject(value)) {
            if ('specifier' in value) plainSpec(wrong, pkg, at, value.specifier)
            if (!lockedVersion(value.version))
              wrong.add(
                `${at}: ${pkg} resolves to ${JSON.stringify(value.version)}, not a version of it from the registry`,
              )
            return
          }
          if (!lockedVersion(value) && !plainRange(value))
            wrong.add(
              `${at}: ${pkg} resolves to ${JSON.stringify(value)}, not a version of it from the registry`,
            )
        },
      ),
    )
  }
  return { rest: stable(rest), sources, tarballs, deps, ...wrong.result }
}

/** yarn's descriptors of an entry header: `lodash@^4, "lodash@^4.17.21":` → each unquoted */
const descriptors = (header: string) =>
  header
    .replace(/:\s*$/, '')
    .split(',')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))

/** an alerted entry's own keys that hold a value, and those that open a dependency block */
const YARN_VALUES = new Set(['version', 'resolved', 'integrity', 'languageName', 'linkType'])
const YARN_BLOCKS = new Set(['dependencies', 'optionalDependencies'])

/**
 * The body of a yarn.lock v1 entry, read strictly: each line is one of the entry's own keys
 * (two spaces in, `version "…"` or `"version" "…"`, yarn reads both) with a value, a dependency
 * block's header (`dependencies:`), or a line of that block (four spaces or more in). Anything
 * else (an unknown key, another indentation, a value that is not one word or one quoted string)
 * and any key given twice, quoted or not, is a problem: yarn takes the last of a key, the check
 * takes neither.
 */
export function yarnEntry(body: string[]): {
  values: Map<string, string>
  problems: string[]
  /** `name@spec` of each line of its dependency blocks */
  deps: string[]
} {
  const values = new Map<string, string>()
  const deps: string[] = []
  const seen = new Map<string, number>()
  const problems: string[] = []
  let inBlock = false
  for (const line of body) {
    if (/^ {4,}\S/.test(line)) {
      if (!inBlock) {
        problems.push(`a line outside a dependency block: ${line.trim()}`)
        continue
      }
      const d =
        /^ {4,}(?:"((?:[^"\\]|\\.)*)"|([^\s"]+)) +(?:"((?:[^"\\]|\\.)*)"|([^\s"]+))\s*$/.exec(line)
      const name = d?.[1] ?? d?.[2]
      const spec = d?.[3] ?? d?.[4]
      if (name === undefined || spec === undefined)
        problems.push(`a dependency line it cannot read: ${line.trim()}`)
      else deps.push(`${name}@${spec}`)
      continue
    }
    const m = /^ {2}(?:"((?:[^"\\]|\\.)*)"|([^\s":]+)):?(?:[ \t]+(.*?))?\s*$/.exec(line)
    const key = m?.[1] ?? m?.[2]
    if (!m || key === undefined) {
      problems.push(`a line it cannot read: ${line.trim()}`)
      inBlock = false
      continue
    }
    seen.set(key, (seen.get(key) ?? 0) + 1)
    const raw = m[3]
    if (YARN_BLOCKS.has(key)) {
      inBlock = raw === undefined
      if (!inBlock) problems.push(`${key} is not a block: ${line.trim()}`)
      continue
    }
    inBlock = false
    if (!YARN_VALUES.has(key)) {
      problems.push(`an unknown key ${JSON.stringify(key)}`)
      continue
    }
    const v = raw === undefined ? null : /^"((?:[^"\\]|\\.)*)"$|^([^\s"]+)$/.exec(raw)
    const text = v?.[1] ?? v?.[2]
    if (text === undefined) problems.push(`${key} has no value it can read: ${line.trim()}`)
    else if (!values.has(key)) values.set(key, text)
  }
  const twice = [...seen].filter(([, n]) => n > 1).map(([k]) => k)
  if (twice.length) problems.unshift(`${twice.join(', ')} given more than once`)
  return { values, problems, deps }
}

/**
 * yarn.lock v1: entries by their header. An entry of the alerted package (by its first
 * descriptor) must ask for it by plain ranges only (`lodash@^4`, not `lodash@npm:evil@^1`, a URL or
 * git), lock a strict version and resolve to its own tarball; a dependency line of another entry
 * that names it must be a plain range. Those leave the rest.
 */
function yarnClassic(text: string, pkg: string): Reading {
  const blocks: string[][] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || line.startsWith('#')) continue
    if (!/^\s/.test(line)) blocks.push([line])
    else if (blocks.length) blocks.at(-1)?.push(line)
    else throw new Error('an indented line before any entry')
  }
  const sources: string[] = []
  const tarballs: Tarball[] = []
  const deps: string[] = []
  const wrong = new Wrong()
  const rest: string[] = []
  for (const [header = '', ...body] of blocks) {
    const descs = descriptors(header)
    if (descs.some((d) => splitAt(d)?.[0] === pkg || descriptorName(d) === pkg)) {
      for (const d of descs) {
        const [name, range] = splitAt(d) ?? []
        if (name !== pkg || !plainRange(range))
          wrong.add(`entry ${header.replace(/:\s*$/, '')}: ${d} is not ${pkg} by a version range`)
      }
      const entry = header.replace(/:\s*$/, '')
      const own = yarnEntry(body)
      deps.push(...own.deps)
      for (const problem of own.problems) wrong.add(`entry ${entry}: ${problem}`)
      const value = (key: string) => own.values.get(key)
      const resolved = value('resolved')
      const version = lockedVersion(value('version'))
      sources.push(resolved ? origin(resolved) : 'none')
      if (!version) wrong.add(`entry ${entry}: no version of ${pkg}`)
      else if (resolved) ownTarball(wrong, tarballs, pkg, version, resolved)
      continue
    }
    const kept = body.filter((l) => {
      const m = /^\s+"?((?:@[^/\s"]+\/)?[^@\s"]+)"?\s+"?([^"]*)"?\s*$/.exec(l)
      if (m?.[1] !== pkg) return true
      plainSpec(wrong, pkg, `entry ${header.replace(/:\s*$/, '')}`, m[2])
      return false
    })
    rest.push([header, ...kept].join('\n'))
  }
  return { rest: rest.sort().join('\n\n'), sources, tarballs, deps, ...wrong.result }
}

/**
 * yarn.lock of Yarn Berry. An entry whose key or resolution names the alerted package must be it
 * from the registry: every descriptor `<pkg>@npm:<range>`, the resolution `<pkg>@npm:<version>`
 * (not `patch:`, `link:`, `file:`, git or another package) and its `version` that same version
 * (yarn installs the resolution, whatever `version` says); a dependency of it elsewhere
 * (`lodash: "npm:^4"`) must be a plain range. Those leave the rest.
 */
function yarnBerry(text: string, pkg: string): Reading {
  const [data, ...more] = lockYaml(text)
  if (!isObject(data) || more.length) throw new Error('not one YAML document')
  const sources: string[] = []
  const deps: string[] = []
  const wrong = new Wrong()
  const entryOf = (key: string, entry: unknown) =>
    isObject(entry) &&
    'resolution' in entry &&
    (descriptors(key).some((d) => splitAt(d)?.[0] === pkg) ||
      (typeof entry.resolution === 'string' && splitAt(entry.resolution)?.[0] === pkg))
  const rest = scrub(
    data,
    (key, value) => key === pkg || entryOf(key, value),
    (key, value, path) => {
      if (isMeta(path)) return
      if (key === pkg && !isObject(value))
        return plainSpec(wrong, pkg, `${where(path, key)}`, value, true)
      if (!isObject(value)) return
      const resolution = String(value.resolution ?? '')
      const [name, locator] = splitAt(resolution) ?? []
      const protocol = locator?.includes(':') ? locator.slice(0, locator.indexOf(':')) : ''
      sources.push(protocol ? `${protocol}:` : 'none')
      deps.push(...depsOf(value))
      if (name !== pkg || protocol !== 'npm' || !lockedVersion(locator?.slice(4)))
        wrong.add(
          `entry ${key}: resolves to ${JSON.stringify(resolution)}, not ${pkg}@npm:<version>`,
        )
      else if (value.version !== berryVersion(resolution))
        wrong.add(
          `entry ${key}: version ${JSON.stringify(value.version)} is not the version it resolves to (${resolution})`,
        )
      for (const d of descriptors(key)) {
        const [dn, range] = splitAt(d) ?? []
        if (dn !== pkg || !range?.startsWith('npm:') || !plainRange(range.slice(4)))
          wrong.add(`entry ${key}: ${d} is not ${pkg} by a version range of the registry`)
      }
    },
  )
  return { rest: stable(rest), sources, deps, ...wrong.result }
}

/**
 * The package a bun install path installs: its last package name, a scope taken with the name
 * after it (`qs/lodash` → lodash, `qs/@types/lodash` → @types/lodash, `@types/lodash` →
 * @types/lodash, never lodash).
 */
export function lastPackage(path: string): string {
  const parts = path.split('/')
  const last = parts.at(-1) ?? ''
  const before = parts.at(-2)
  return before?.startsWith('@') ? `${before}/${last}` : last
}

/**
 * bun.lock: `packages` maps an install path (`lodash`, `qs/lodash`, `@acme/util`) to
 * `[identifier, registry, info, integrity]`. Every entry installed at the alerted package's name,
 * and every entry whose identifier names it, must be the package itself, `<pkg>@<version>` from
 * the default registry (`""`): an alias (`["evil@4.17.21", …]` under `lodash`), a URL, git or
 * another registry is not. Such entries leave the rest; nothing else may change.
 */
const bunLock: Reader = (text, pkg) => {
  const data: unknown = parseJson(stripTrailingCommas(text))
  if (!isObject(data)) throw new Error('not a JSON object')
  const sources: string[] = []
  const deps: string[] = []
  const wrong = new Wrong()
  const atPkg = (key: string) => lastPackage(key) === pkg
  const ofPkg = (value: unknown) =>
    Array.isArray(value) && typeof value[0] === 'string' && splitAt(value[0])?.[0] === pkg
  const installed = (key: string, entry: unknown) => {
    // what it asks for: the third element, `{ dependencies, optionalDependencies, … }`
    if (Array.isArray(entry)) deps.push(...depsOf(entry[2]))
    const [id, registry] = Array.isArray(entry) ? entry : []
    sources.push(typeof registry === 'string' && registry ? origin(registry) : 'default')
    const [name, version] = (typeof id === 'string' && splitAt(id)) || []
    if (name !== pkg || !version || !isVersion(version) || registry !== '')
      wrong.add(
        `${key} installs ${JSON.stringify(id ?? entry)}${typeof registry === 'string' && registry ? ` from ${registry}` : ''}, not ${pkg}@<version> from the default registry`,
      )
  }
  const { packages, ...others } = data
  // `packages`: an install path of the package, or an entry that names it
  const keptPackages = isObject(packages)
    ? Object.fromEntries(
        Object.entries(packages).filter(([key, entry]) => {
          if (!atPkg(key) && !ofPkg(entry)) return true
          installed(key, entry)
          return false
        }),
      )
    : packages
  // everywhere else (and in the info of other packages): a dependency on it, a plain range
  const rest = scrub(
    { ...others, packages: keptPackages },
    (key) => key === pkg,
    (key, value, path) => {
      if (!isMeta(path)) plainSpec(wrong, pkg, `${where(path, key)}`, value)
    },
  )
  return { rest: stable(rest), sources, deps, ...wrong.result }
}

/** the module of `pkg` among a go.mod's requirements: itself, or the longest path it is under */
const goModule = (pkg: string, paths: string[]) =>
  paths
    .filter((p) => pkg === p || pkg.startsWith(`${p}/`))
    .sort((a, b) => b.length - a.length)[0] ?? pkg

const goMod: Reader = (text, pkg) => {
  const lines = statements(text)
  const module = goModule(
    pkg,
    lines.filter(([d]) => d === 'require').map(([, rest]) => words(rest)[0] ?? ''),
  )
  const rest = lines.map(([d, r]) =>
    d === 'require' && words(r)[0] === module ? `require ${module} <version>` : `${d} ${r}`,
  )
  return { rest: rest.sort().join('\n'), sources: [] }
}

/** go.sum: every line of another module stays as it was */
const goSum: Reader = (text, pkg) => {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const module = goModule(
    pkg,
    lines.map((l) => l.split(/\s+/)[0] ?? ''),
  )
  const rest = [...new Set(lines.filter((l) => l.split(/\s+/)[0] !== module))].sort()
  return { rest: rest.join('\n'), sources: [] }
}

/**
 * A requirement that names the package, split into its version specifier and the shape around
 * it: the name (normalized), the extras, the environment marker and any option other than
 * `--hash` (hashes change with the version). The shape must stay; only the specifier may move.
 * Null = it names another package.
 */
const requirementOf = (text: string, pkg: string): { spec: string; shape: string } | null => {
  const m = REQUIREMENT.exec(text.trim())
  if (!m?.[1] || normalizeName(m[1]) !== normalizeName(pkg)) return null
  const extras = (m[2] ?? '')
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((e) => normalizeName(e.trim()))
    .filter(Boolean)
    .sort()
  let rest = (m[3] ?? '').replace(/(^|\s)--hash[=\s]\S+/g, ' ')
  const options = [...rest.matchAll(/(?:^|\s)(--?[a-z][a-z-]*(?:[=\s]\S+)?)/gi)].map((o) =>
    (o[1] ?? '').trim(),
  )
  for (const o of options) rest = rest.replace(o, ' ')
  const semi = rest.indexOf(';')
  const spec = (semi < 0 ? rest : rest.slice(0, semi)).trim()
  const marker =
    semi < 0
      ? ''
      : rest
          .slice(semi + 1)
          .replace(/\s+/g, ' ')
          .trim()
  const shape = [
    `${normalizeName(m[1])}[${extras.join(',')}]<spec>`,
    ...(marker ? [`; ${marker}`] : []),
    ...options,
  ].join(' ')
  return { spec, shape }
}
const plainPip = (spec: string) => !spec.includes('@') && !/^-/.test(spec)

/**
 * requirements.txt: in each logical line that names the package only the version specifier may
 * move (extras, marker and options stay); nothing else moves.
 */
const requirements: Reader = (text, pkg) => {
  let wrong: string | undefined
  const lines = text
    .replace(/\\\r?\n/g, ' ')
    .split(/\r?\n/)
    .map((l) => l.replace(/(^|\s)#.*$/, '').trim())
    .filter(Boolean)
    .map((l) => {
      const r = l.startsWith('-') ? null : requirementOf(l, pkg)
      if (!r) return l
      if (!plainPip(r.spec)) wrong = `${pkg} is asked for as ${l}`
      return r.shape
    })
  return { rest: lines.sort().join('\n'), sources: [], ...(wrong ? { wrong } : {}) }
}

/**
 * pyproject.toml: line by line, each requirement string that names the package (and a poetry
 * `name = "…"` dependency line of it) stands for the bump; every other line stays as it was.
 */
const pyproject: Reader = (text, pkg) => {
  let wrong: string | undefined
  const want = normalizeName(pkg)
  const lines = text.split(/\r?\n/).map((line) => {
    const key = /^\s*(["']?)([A-Za-z0-9._-]+)\1\s*=\s*(.*)$/.exec(line)
    if (key?.[2] && normalizeName(key[2]) === want) {
      const value = (key[3] ?? '').replace(/\s*#.*$/, '')
      const version =
        tomlString(value) ?? tomlString(/^\{\s*version\s*=\s*(.*?)\s*\}$/.exec(value)?.[1])
      if (version === null || !plainPip(version)) wrong = `${pkg} is asked for as ${line.trim()}`
      return `<${want}> = <version>`
    }
    return line.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (all, a, b) => {
      const r = requirementOf(a ?? b ?? '', pkg)
      if (!r) return all
      if (!plainPip(r.spec)) wrong = `${pkg} is asked for as ${all}`
      return JSON.stringify(r.shape)
    })
  })
  return { rest: lines.join('\n'), sources: [], ...(wrong ? { wrong } : {}) }
}

/**
 * Is `file` (an sdist or a wheel) a file of `name` at `version`: `<name>-<version>` then `-…`
 * (a wheel's tags) or `.tar.gz`/`.zip` (an sdist), the name compared normalized (wheels write
 * `_` for `-`)? `requests-2.32.0.post1.tar.gz` is not a file of 2.32.0.
 */
export function isDistFile(file: string, name: string, version: string): boolean {
  for (let i = file.indexOf('-'); i > 0; i = file.indexOf('-', i + 1)) {
    if (normalizeName(file.slice(0, i)) !== normalizeName(name)) continue
    const after = file.slice(i + 1)
    if (!after.toLowerCase().startsWith(version.toLowerCase())) continue
    return /^(-.+\.whl|\.tar\.gz|\.tar\.bz2|\.tgz|\.zip|\.tar)$/i.test(after.slice(version.length))
  }
  return false
}

/** `value` under a key that names the package (poetry's `requests = ">=2"`), its versions out */
const unversion = (value: unknown): unknown => {
  if (typeof value === 'string') return '<version>'
  if (Array.isArray(value)) return value.map(unversion)
  if (!isObject(value)) return value
  const { version: _version, ...rest } = value
  return rest
}

/**
 * A lockfile's data with the version out of every mention of the package: an inline table that
 * names it (`{ name = "requests", specifier = ">=2.31" }`) loses `version` and `specifier`, a
 * key that is its name keeps what is not a version. What else a mention says (a marker, a
 * source, extras) stays in the comparison.
 */
function unmention(v: unknown, want: string): unknown {
  if (Array.isArray(v)) return v.map((x) => unmention(x, want))
  if (!isObject(v)) return v
  const { version, specifier, ...others } = v
  const mention = typeof v.name === 'string' && normalizeName(v.name) === want
  return Object.fromEntries(
    Object.entries(mention ? others : v).map(([k, x]) => [
      k,
      normalizeName(k) === want ? unversion(x) : unmention(x, want),
    ]),
  )
}

/**
 * uv.lock / poetry.lock, as a TOML parser reads them ({@link lockToml}, the same reading the
 * resolved-version check takes): the alerted package's `[[package]]` tables out, and the version
 * of every mention of it in others. Its own files must be its own: in uv.lock each `sdist.url`
 * and `wheels[].url` (kept, for head to come from a host base came from) and in poetry.lock each
 * `files[].file` names `<name>-<version>` of the version the table locks.
 */
function tomlLock(text: string, pkg: string, kind: 'uv' | 'poetry'): Reading {
  const want = normalizeName(pkg)
  const { package: packages, ...others } = lockToml(text)
  const sources: string[] = []
  const artifacts: string[] = []
  const deps: string[] = []
  const versions: string[] = []
  const wrong = new Wrong()
  /** the names in an array of inline tables (`[{ name = "idna" }, …]`), normalized */
  const named = (value: unknown): string[] => {
    if (value === undefined) return []
    const names = Array.isArray(value)
      ? value.map((d) => (isObject(d) && typeof d.name === 'string' ? normalizeName(d.name) : null))
      : [null]
    if (names.includes(null)) wrong.add(`${pkg}: a dependency of it cannot be read`)
    return names.filter((n) => n !== null)
  }
  /** each array a table of groups holds (`[package.optional-dependencies]`), its names */
  const groups = (value: unknown): string[] => {
    if (value === undefined) return []
    if (!isObject(value)) return named(null)
    return Object.values(value).flatMap(named)
  }
  /** a file of the package: its name (uv: the last part of its URL) is `<name>-<version>`'s */
  const ownFile = (f: unknown, key: 'url' | 'file', name: string, version: string) => {
    const file = isObject(f) ? f[key] : undefined
    if (typeof file !== 'string')
      return wrong.add(`${pkg} ${version}: a file of it has no ${key} that can be read`)
    let base = file
    if (kind === 'uv') {
      artifacts.push(file)
      try {
        base = decodeURIComponent(new URL(file).pathname.split('/').at(-1) ?? '')
      } catch {
        base = ''
      }
    }
    if (!isDistFile(base, name, version))
      wrong.add(`${pkg} ${version} is locked to ${file}, not a file of ${pkg} ${version}`)
  }
  const list = (v: unknown): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : [null])
  const kept = lockedPackages({ package: packages }).filter((p) => {
    if (typeof p.name !== 'string') throw new Error('a package without a name')
    if (normalizeName(p.name) !== want) return true
    const version = typeof p.version === 'string' ? p.version : ''
    versions.push(version)
    if (kind === 'uv') {
      sources.push(p.source === undefined ? 'none' : stable(p.source))
      // what it asks for: `dependencies = [{ name = … }]`, and the optional and dev groups
      deps.push(...named(p.dependencies))
      deps.push(...groups(p['optional-dependencies']), ...groups(p['dev-dependencies']))
      const files = [...(p.sdist === undefined ? [] : [p.sdist]), ...list(p.wheels)]
      for (const f of files) ownFile(f, 'url', p.name, version)
    } else {
      sources.push(p.source === undefined ? 'pypi' : stable(p.source))
      // what it asks for: `[package.dependencies]` names one per key
      if (p.dependencies !== undefined && !isObject(p.dependencies)) named(null)
      else deps.push(...Object.keys(p.dependencies ?? {}).map(normalizeName))
      for (const f of list(p.files)) ownFile(f, 'file', p.name, version)
    }
    return false
  })
  const rest: Record<string, unknown> = { ...others, package: kept }
  if (kind === 'poetry' && isObject(rest.metadata)) {
    // poetry's hash of the pyproject.toml changes with it
    const { 'content-hash': _hash, ...metadata } = rest.metadata
    // an older poetry.lock keeps the files apart, `[metadata.files]`, by package name
    if (isObject(metadata.files))
      metadata.files = Object.fromEntries(
        Object.entries(metadata.files).filter(([name, files]) => {
          if (normalizeName(name) !== want) return true
          for (const f of list(files)) {
            const file = isObject(f) ? f.file : undefined
            if (typeof file !== 'string' || !versions.some((v) => isDistFile(file, pkg, v)))
              wrong.add(`${pkg} is locked to ${String(file)}, not a file of a version it locks`)
          }
          return false
        }),
      )
    rest.metadata = metadata
  }
  return { rest: stable(unmention(rest, want)), sources, artifacts, deps, ...wrong.result }
}

/** how each kind of file is read, by its name; undefined = not one the bump may touch */
function readerOf(ecosystem: string, path: string): Reader | undefined {
  const name = posix.basename(path)
  if (ecosystem === 'npm')
    return {
      'package.json': packageJson,
      'package-lock.json': packageLock,
      'npm-shrinkwrap.json': packageLock,
      'pnpm-lock.yaml': pnpmLock,
      'yarn.lock': (t: string, p: string) =>
        /^__metadata:/m.test(t) ? yarnBerry(t, p) : yarnClassic(t, p),
      'bun.lock': bunLock,
    }[name]
  if (ecosystem === 'go') return { 'go.mod': goMod, 'go.sum': goSum }[name]
  if (ecosystem === 'pip') {
    if (name === 'pyproject.toml') return pyproject
    if (name === 'uv.lock') return (t, p) => tomlLock(t, p, 'uv')
    if (name === 'poetry.lock') return (t, p) => tomlLock(t, p, 'poetry')
    if (name.endsWith('.txt')) return requirements
  }
  return undefined
}

const MANIFEST: Record<string, string> = {
  npm: 'package.json',
  go: 'go.mod',
  pip: 'pyproject.toml',
}

const dirOf = (path: string) => {
  const d = posix.dirname(path)
  return d === '.' ? '' : d
}

/**
 * May the bump touch this file at all? An alert's own file; the ecosystem's manifest beside an
 * alert's file; a lockfile the resolved-version check read; go.sum beside a go.mod it read.
 */
function mayTouch(input: BumpInput, path: string): boolean {
  if (input.manifests.includes(path) || input.lockfiles.includes(path)) return true
  const name = posix.basename(path)
  if (name === MANIFEST[input.ecosystem] && input.manifests.some((m) => dirOf(m) === dirOf(path)))
    return true
  return (
    input.ecosystem === 'go' &&
    name === 'go.sum' &&
    input.lockfiles.includes(posix.join(dirOf(path), 'go.mod'))
  )
}

/**
 * What the change does besides the bump of the alerted package, one line each; [] = nothing.
 * Every changed file must be one the bump may touch ({@link mayTouch}), there before and after,
 * and the same at base and head once the alerted package is taken out; at head the package must
 * be asked for with a plain version (no alias, URL, path or git) and come from a source it came
 * from at base.
 */
export function bumpProblems(input: BumpInput): string[] {
  const out: string[] = []
  const { ecosystem, package: pkg } = input
  for (const c of input.changes) {
    const read = readerOf(ecosystem, c.path)
    if (!read || !mayTouch(input, c.path)) {
      out.push(`${c.path}: a file the alerts do not name`)
      continue
    }
    if (c.base === null || c.head === null) {
      out.push(`${c.path}: ${c.base === null ? 'added' : 'deleted'} by the change`)
      continue
    }
    let base: Reading
    let head: Reading
    try {
      base = read(c.base, pkg)
      head = read(c.head, pkg)
    } catch (e) {
      out.push(`${c.path}: cannot be read (${(e as Error).message.slice(0, 120)})`)
      continue
    }
    if (head.wrong) out.push(`${c.path}: ${head.wrong}`)
    if (base.rest !== head.rest) out.push(`${c.path}: changes more than the version of ${pkg}`)
    const from = new Set(base.sources)
    const elsewhere = [...new Set(head.sources.filter((s) => !from.has(s)))]
    if (elsewhere.length)
      out.push(
        from.size
          ? `${c.path}: locks ${pkg} from ${elsewhere.join(', ')}, not from where it came from at base (${[...from].join(', ')})`
          : `${c.path}: locks ${pkg}, which it did not lock at base`,
      )
    // a tarball at head is a base copy's URL with only the version of its file changed
    const unlike = (head.tarballs ?? []).find(
      (h) => !(base.tarballs ?? []).some((b) => sameTarballPath(b, h)),
    )
    if (unlike)
      out.push(
        base.tarballs?.length
          ? `${c.path}: ${pkg} ${unlike.version} is locked to ${unlike.url}, which is not where ${pkg} was at base (${base.tarballs.map((b) => b.url).join(', ')}) with the version changed`
          : `${c.path}: ${pkg} ${unlike.version} is locked to ${unlike.url}, and no copy at base names a tarball to compare it with`,
      )
    // what the alerted package asks for at head it asked for at base: a dependency added only
    // under its entry is installed from the registry by a non-frozen install
    const asked = new Set(base.deps ?? [])
    for (const d of [...new Set(head.deps ?? [])].filter((d) => !asked.has(d)))
      out.push(`${c.path}: ${pkg} at head asks for ${d}, which it did not at base`)
    // a file (uv.lock's sdist and wheels) at head comes from a host the base ones came from
    const hosts = new Set((base.artifacts ?? []).map(origin))
    const away = (head.artifacts ?? []).filter((a) => !hosts.has(origin(a)))
    if (away.length)
      out.push(
        `${c.path}: ${pkg} is locked to ${away.join(', ')}, not from a host it came from at base (${[...hosts].join(', ') || 'none'})`,
      )
  }
  return out
}

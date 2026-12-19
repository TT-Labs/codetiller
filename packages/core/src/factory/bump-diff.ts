import { posix } from 'node:path'
import semver from 'semver'
import { parse, parseAllDocuments } from 'yaml'
import { isVersion } from './npm-versions.js'
import { statements, words } from './resolved-go.js'
import {
  normalizeName,
  REQUIREMENT,
  type Table,
  tomlString,
  tomlTables,
} from './resolved-python.js'
import { descriptorName, splitAt, stripTrailingCommas } from './resolved-version.js'

/*
 * Is a dependency task's change only the bump of the alerted package (#89)? Pure: each changed
 * file's text at base and at head, with the alerted package taken out, must be the same. What is
 * left is anything else the change did: a new dependency, another package bumped, an
 * `overrides`/`resolutions`/`replace`, an index, a lockfile entry of another package. On top of
 * that the alerted package must still come from where it came from (a lockfile's `resolved` URL,
 * a pnpm tarball, a yarn patch), and a tarball URL must be its own: the package's tarball of the
 * locked version, not another package's on the same host. Whatever cannot be read is a problem, never a pass.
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

/** `v` without the keys (anywhere) that `drop` names */
function scrub(v: unknown, drop: (key: string, value: unknown) => boolean): unknown {
  if (Array.isArray(v)) return v.map((x) => scrub(x, drop))
  if (!isObject(v)) return v
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k, x]) => !drop(k, x))
      .map(([k, x]) => [k, scrub(x, drop)]),
  )
}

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
  return path.endsWith(`/${name}/-/${base}-${version}.tgz`)
}

/** what is wrong with the alerted package's locked copies at a commit, if anything */
const notOwn = (pkg: string, copies: { version: string; url: string }[]) => {
  const bad = copies.find((c) => !isOwnTarball(c.url, pkg, c.version))
  return bad
    ? {
        wrong: `${pkg} ${bad.version} is locked to ${bad.url}, not its own tarball on the registry`,
      }
    : {}
}

/** what a file is, as the check holds it against base */
interface Reading {
  /** the file with the alerted package taken out */
  rest: string
  /** where each locked copy of the alerted package comes from */
  sources: string[]
  /** what is wrong with the alerted package's own entry at this commit (a spec of another kind) */
  wrong?: string
}

type Reader = (text: string, pkg: string) => Reading

/** a plain version range of the registry: no alias, URL, path, git or tag */
const plainRange = (spec: unknown) =>
  typeof spec === 'string' && !/[:/@]/.test(spec) && semver.validRange(spec) !== null

const packageJson: Reader = (text, pkg) => {
  const data: unknown = JSON.parse(text)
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

/** package-lock.json / npm-shrinkwrap.json */
const packageLock: Reader = (text, pkg) => {
  const data: unknown = JSON.parse(text)
  if (!isObject(data)) throw new Error('not a JSON object')
  const sources: string[] = []
  const copies: { version: string; url: string }[] = []
  const isPkg = (key: string, value: unknown) =>
    key === pkg ||
    key.endsWith(`node_modules/${pkg}`) ||
    (key.includes('node_modules/') && isObject(value) && value.name === pkg)
  const collect = (v: unknown) => {
    if (!isObject(v)) return
    for (const [k, x] of Object.entries(v)) {
      if (isPkg(k, x) && isObject(x) && typeof x.version === 'string') {
        sources.push(typeof x.resolved === 'string' ? origin(x.resolved) : 'none')
        if (typeof x.resolved === 'string') copies.push({ version: x.version, url: x.resolved })
      }
      collect(x)
    }
  }
  collect(data.packages)
  collect(data.dependencies)
  return { rest: stable(scrub(data, isPkg)), sources, ...notOwn(pkg, copies) }
}

/** the package a pnpm `packages`/`snapshots` key names: `/name@1.2.3(peer@1)` or `name@1.2.3` */
const pnpmName = (key: string) => splitAt(key.replace(/^\//, '').replace(/\(.*$/, ''))?.[0]

const pnpmLock: Reader = (text, pkg) => {
  const docs = parseAllDocuments(text)
  if (!Array.isArray(docs)) throw new Error('not YAML')
  const sources: string[] = []
  const copies: { version: string; url: string }[] = []
  const rest: unknown[] = []
  for (const doc of docs) {
    if (doc.errors.length) throw new Error(doc.errors[0]?.message ?? 'not YAML')
    const data: unknown = doc.toJSON()
    if (isObject(data) && isObject(data.packages))
      for (const [key, entry] of Object.entries(data.packages)) {
        if (pnpmName(key) !== pkg) continue
        const r = isObject(entry) && isObject(entry.resolution) ? entry.resolution : {}
        const version = splitAt(key.replace(/^\//, '').replace(/\(.*$/, ''))?.[1] ?? ''
        if (typeof r.tarball === 'string') copies.push({ version, url: r.tarball })
        sources.push(
          typeof r.tarball === 'string'
            ? origin(r.tarball)
            : typeof r.type === 'string'
              ? `${r.type}:`
              : 'registry',
        )
      }
    rest.push(scrub(data, (key) => key === pkg || (key.includes('@') && pnpmName(key) === pkg)))
  }
  return { rest: stable(rest), sources, ...notOwn(pkg, copies) }
}

/** yarn.lock v1: entries by their header, the alerted package's entries and dependency lines out */
function yarnClassic(text: string, pkg: string): Reading {
  const blocks: string[][] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || line.startsWith('#')) continue
    if (!/^\s/.test(line)) blocks.push([line])
    else if (blocks.length) blocks.at(-1)?.push(line)
    else throw new Error('an indented line before any entry')
  }
  const sources: string[] = []
  const copies: { version: string; url: string }[] = []
  const rest: string[] = []
  for (const [header = '', ...body] of blocks) {
    const first = header.replace(/:\s*$/, '').split(',')[0] ?? ''
    if (descriptorName(first) === pkg) {
      const resolved = body.map((l) => /^\s+resolved:? +"?([^"\s]+)"?/.exec(l)?.[1]).find(Boolean)
      sources.push(resolved ? origin(resolved) : 'none')
      const version = body.map((l) => /^\s+version:? +"?([^"\s]+)"?/.exec(l)?.[1]).find(Boolean)
      if (resolved) copies.push({ version: version ?? '', url: resolved })
      continue
    }
    const kept = body.filter((l) => {
      const name = /^\s+"?((?:@[^/\s"]+\/)?[^@\s"]+)"?\s/.exec(l)?.[1]
      return name !== pkg
    })
    rest.push([header, ...kept].join('\n'))
  }
  return { rest: rest.sort().join('\n\n'), sources, ...notOwn(pkg, copies) }
}

/** yarn.lock of Yarn Berry: entries whose resolution is the alerted package out */
function yarnBerry(text: string, pkg: string): Reading {
  const data: unknown = parse(text)
  if (!isObject(data)) throw new Error('not YAML')
  const sources: string[] = []
  const ofPkg = (key: string, entry: unknown) => {
    const resolution = isObject(entry) ? entry.resolution : undefined
    const named =
      typeof resolution === 'string'
        ? splitAt(resolution)?.[0]
        : descriptorName(key.split(',')[0] ?? '')
    return named === pkg
  }
  for (const [key, entry] of Object.entries(data)) {
    if (key === '__metadata' || !ofPkg(key, entry)) continue
    const resolution = isObject(entry) ? String(entry.resolution ?? '') : ''
    const protocol = splitAt(resolution)?.[1]?.split(':')[0]
    sources.push(protocol ? `${protocol}:` : 'none')
  }
  const rest = scrub(
    data,
    (key, value) => key === pkg || (isObject(value) && 'resolution' in value && ofPkg(key, value)),
  )
  return { rest: stable(rest), sources }
}

/**
 * bun.lock: `packages` maps an install path (`lodash`, `qs/lodash`, `@acme/util`) to
 * `[identifier, registry, info, integrity]`. Every entry installed at the alerted package's name,
 * and every entry whose identifier names it, must be the package itself, `<pkg>@<version>` from
 * the default registry (`""`): an alias (`["evil@4.17.21", …]` under `lodash`), a URL, git or
 * another registry is not. Such entries leave the rest; nothing else may change.
 */
const bunLock: Reader = (text, pkg) => {
  const data: unknown = JSON.parse(stripTrailingCommas(text))
  if (!isObject(data)) throw new Error('not a JSON object')
  const sources: string[] = []
  let wrong: string | undefined
  const atPkg = (key: string) => key === pkg || key.endsWith(`/${pkg}`)
  const ofPkg = (value: unknown) =>
    Array.isArray(value) && typeof value[0] === 'string' && splitAt(value[0])?.[0] === pkg
  const installs = (key: string, value: unknown) => atPkg(key) || ofPkg(value)
  if (isObject(data.packages))
    for (const [key, entry] of Object.entries(data.packages)) {
      if (!installs(key, entry)) continue
      const [id, registry] = Array.isArray(entry) ? entry : []
      sources.push(typeof registry === 'string' && registry ? origin(registry) : 'default')
      const [name, version] = (typeof id === 'string' && splitAt(id)) || []
      if (name !== pkg || !version || !isVersion(version) || registry !== '')
        wrong ??= `${key} installs ${JSON.stringify(id ?? entry)}${typeof registry === 'string' && registry ? ` from ${registry}` : ''}, not ${pkg}@<version> from the default registry`
    }
  const rest = scrub(data, (key, value) => key === pkg || ofPkg(value))
  // an install path of the package under `packages` leaves too (its value is checked above)
  if (isObject(rest) && isObject(rest.packages))
    rest.packages = Object.fromEntries(Object.entries(rest.packages).filter(([key]) => !atPkg(key)))
  return { rest: stable(rest), sources, ...(wrong ? { wrong } : {}) }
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

/** a requirement string that names the package; its spec must be a plain one (no URL) */
const requirementOf = (text: string, pkg: string): { spec: string } | null => {
  const m = REQUIREMENT.exec(text.trim())
  if (!m?.[1] || normalizeName(m[1]) !== normalizeName(pkg)) return null
  return { spec: (m[3] ?? '').trim() }
}
const plainPip = (spec: string) => !spec.includes('@') && !/^-/.test(spec)

/** requirements.txt: each logical line that names the package is the bump; nothing else moves */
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
      const spec = r.spec.replace(/\s--hash[=\s]\S+/g, '').trim()
      if (!plainPip(spec)) wrong = `${pkg} is asked for as ${l}`
      return `<${normalizeName(pkg)}>`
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
      return `"<${want}>"`
    })
  })
  return { rest: lines.join('\n'), sources: [], ...(wrong ? { wrong } : {}) }
}

/** uv.lock / poetry.lock: the alerted package's tables out, and every mention of it in others */
function tomlLock(text: string, pkg: string, kind: 'uv' | 'poetry'): Reading {
  const want = normalizeName(pkg)
  const tables = tomlTables(text)
  const sources: string[] = []
  const kept: Table[] = []
  let skipping = false
  for (const t of tables) {
    if (t.name === 'package') {
      const name = tomlString(t.keys.get('name'))
      skipping = name !== null && normalizeName(name) === want
      if (skipping) sources.push(kind === 'uv' ? (t.keys.get('source') ?? 'none') : 'pypi')
    } else if (!t.name.startsWith('package.')) skipping = false
    if (skipping) {
      if (kind === 'poetry' && t.name === 'package.source')
        sources[sources.length - 1] = stable(Object.fromEntries(t.keys))
      continue
    }
    kept.push(t)
  }
  // an inline table that names the package (`{ name = "requests", … }`) is a mention of it
  const unmention = (value: string) =>
    value.replace(/\{[^{}]*\}\s*,?/g, (all) => {
      const name = tomlString(/\bname\s*=\s*("[^"]*"|'[^']*')/.exec(all)?.[1])
      return name !== null && normalizeName(name) === want ? '' : all
    })
  const rest = kept.map((t) => {
    const keys = [...t.keys.entries()]
      .filter(([k]) => normalizeName(k) !== want)
      // poetry's hash of the pyproject.toml changes with it
      .filter(([k]) => !(kind === 'poetry' && t.name === 'metadata' && k === 'content-hash'))
      .map(([k, v]) => `${k}=${unmention(v).replace(/\s+/g, ' ')}`)
      .sort()
    return `[${t.name}]\n${keys.join('\n')}`
  })
  return { rest: rest.join('\n'), sources }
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
  }
  return out
}

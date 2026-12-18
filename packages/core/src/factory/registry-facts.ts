import { basename, posix } from 'node:path'
import type { Sandbox } from '../sandbox/sandbox.js'
import type { AlertRow, DependabotAlert } from './dependabot.js'
import {
  allowedVersions,
  chooseTarget,
  compareVersions,
  githubRangeToSemver,
  inVulnerableRange,
  isVersion,
  parseVersion,
  type Target,
} from './npm-versions.js'
import { resolvedVersions } from './resolved-version.js'

/**
 * Registry facts for a dependency task (#138): before the first run of a task made of Dependabot
 * alerts, the factory reads which versions of the package exist and which are deprecated, from
 * the registry through the registry proxy, and picks the version to move to. The agent has no
 * network: it would guess, and its guess was once a deprecated release (T-22, lodash 4.18.0).
 *
 * Only version strings (each one checked) and whether a version is deprecated leave the registry's
 * answer; the deprecation message, the readme and everything else a publisher writes are dropped.
 * Anything that stands in the way (another ecosystem, no registry proxy, a registry that does not
 * answer) is "no registry facts", never a failed run.
 */

export interface RegistryFacts {
  ecosystem: 'npm'
  package: string
  /** the version the base commit resolves the package to (the highest vulnerable one, if several) */
  current: string
  /** the files `current` was read from */
  from: string[]
  /** null = no version is allowed above `current` */
  target: Target | null
  /** other allowed versions above `current`: the highest of each major, ascending, at most 5 */
  alternatives: string[]
  /** versions above `current` that would be allowed but are deprecated, ascending, at most 10 */
  deprecated: string[]
}

export type RegistryFactsResult = { facts: RegistryFacts } | { none: string }

export interface RegistryFactsDeps {
  sandbox: Sandbox
  /** the task's sandbox image: what runs the registry request (it needs node, as npm does) */
  image: string
  /** a file at the task's base commit; null = not there */
  read(path: string): Promise<string | null>
  /** the alert as GitHub has it now, for a row from before ranges were kept; absent = cannot ask */
  alert?(number: number): Promise<Pick<DependabotAlert, 'number' | 'range' | 'patched'>>
  /** an alert read again, for the caller to keep */
  refreshed?(alert: Pick<DependabotAlert, 'number' | 'range' | 'patched'>): void
  log?: (m: string) => void
}

/** the abbreviated metadata (versions and their install fields), else the full document */
export const NPM_ACCEPT = 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*'

/** the most the registry's answer may be: package metadata of a large package is a few MB */
const MAX_DOCUMENT = 64 * 1024 * 1024
const MAX_ALTERNATIVES = 5
const MAX_DEPRECATED = 10

/** npm package names: optional scope, lower case for new ones (older ones may have capitals) */
const NPM_NAME = /^(?:@[A-Za-z0-9][A-Za-z0-9._~-]*\/)?[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/

/** what runs in the container: one GET, the body to stdout; the URL comes in through the env */
const FETCH = `
fetch(process.env.TILLER_REGISTRY_URL, { headers: { accept: process.env.TILLER_ACCEPT } })
  .then(async (r) => {
    if (!r.ok) {
      process.stderr.write('HTTP ' + r.status)
      process.exitCode = 3
      return
    }
    process.stdout.write(await r.text())
  })
  .catch((e) => {
    process.stderr.write(String((e && e.cause && e.cause.code) || (e && e.message) || e))
    process.exitCode = 4
  })
`

const JS_LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock']
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The registry's package document read down to what the factory uses: the version keys that are
 * strict npm versions and which of them are deprecated. A string = why it cannot be used.
 */
export function readRegistryDocument(
  text: string,
  name: string,
): { versions: string[]; deprecated: string[] } | string {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    return 'the registry did not answer with JSON'
  }
  if (!isObject(doc) || !isObject(doc.versions)) return 'the registry document has no versions'
  if (typeof doc.name === 'string' && doc.name !== name)
    return 'the registry document is of another package'
  const versions: string[] = []
  const deprecated: string[] = []
  for (const [version, entry] of Object.entries(doc.versions)) {
    if (!isVersion(version)) continue
    versions.push(version)
    // the message is the publisher's text: only that there is one counts
    const d = isObject(entry) ? entry.deprecated : undefined
    if (d === true || (typeof d === 'string' && d.length > 0)) deprecated.push(version)
  }
  if (!versions.length) return 'the registry document names no valid version'
  return { versions: versions.sort(compareVersions), deprecated: deprecated.sort(compareVersions) }
}

/** the package's URL under the registry: a scoped name keeps its `@`, its `/` is encoded */
export function packageUrl(registry: string, name: string): string {
  return `${registry.replace(/\/?$/, '/')}${name.replace('/', '%2f')}`
}

const dirOf = (path: string) => {
  const d = posix.dirname(path)
  return d === '.' ? '' : d
}
const at = (dir: string, file: string) => (dir ? `${dir}/${file}` : file)

/**
 * The versions the base commit resolves `name` to, from the files the alerts name: a lockfile is
 * read itself; for a package.json, the nearest lockfile in its directory or above, else an exact
 * version in the manifest.
 */
async function resolvedAtBase(
  read: RegistryFactsDeps['read'],
  manifests: string[],
  name: string,
): Promise<{ version: string; from: string }[]> {
  const out: { version: string; from: string }[] = []
  const lockfile = async (path: string) => {
    const text = await read(path)
    const found = text === null ? null : resolvedVersions(path, text, name)
    for (const version of found ?? []) out.push({ version, from: path })
    return (found ?? []).length > 0
  }
  for (const manifest of manifests) {
    const file = basename(manifest)
    if (JS_LOCKFILES.includes(file)) {
      await lockfile(manifest)
      continue
    }
    if (file !== 'package.json') continue
    let found = false
    for (let dir = dirOf(manifest); !found; dir = dirOf(dir)) {
      for (const lock of JS_LOCKFILES) if (!found) found = await lockfile(at(dir, lock))
      if (dir === '') break
    }
    if (found) continue
    const text = await read(manifest)
    let pkg: unknown
    try {
      pkg = text === null ? null : JSON.parse(text)
    } catch {
      pkg = null
    }
    if (!isObject(pkg)) continue
    for (const field of DEPENDENCY_FIELDS) {
      const deps = pkg[field]
      const spec = isObject(deps) ? deps[name] : undefined
      if (typeof spec === 'string' && isVersion(spec)) out.push({ version: spec, from: manifest })
    }
  }
  return out
}

/** The registry facts for the alerts of one task (one package of one ecosystem). */
export async function registryFacts(
  deps: RegistryFactsDeps,
  alerts: AlertRow[],
): Promise<RegistryFactsResult> {
  try {
    return await factsOf(deps, alerts)
  } catch (e) {
    return { none: (e as Error).message.replace(/\s+/g, ' ').slice(0, 300) }
  }
}

async function factsOf(deps: RegistryFactsDeps, alerts: AlertRow[]): Promise<RegistryFactsResult> {
  const first = alerts[0]
  if (!first) return { none: 'the task names no Dependabot alert' }
  const name = first.package
  if (first.ecosystem !== 'npm' || alerts.some((a) => a.ecosystem !== 'npm'))
    return { none: `the factory reads no registry of ${first.ecosystem} packages yet` }
  if (alerts.some((a) => a.package !== name))
    return { none: 'the alerts of the task are of more than one package' }
  if (!NPM_NAME.test(name) || name.length > 214)
    return { none: `${name} is not an npm package name` }

  // the vulnerable ranges; a row from before they were kept asks GitHub again
  const ranges: string[] = []
  for (const a of alerts) {
    let range = a.vulnerable_range
    if (range === null) {
      if (!deps.alert)
        return {
          none: `the vulnerable range of alert ${a.number} is not known (alert from before it was kept)`,
        }
      try {
        const now = await deps.alert(a.number)
        range = now.range
        deps.refreshed?.(now)
      } catch (e) {
        return {
          none: `the vulnerable range of alert ${a.number} is not known (alert from before it was kept) and GitHub could not be asked: ${(e as Error).message}`,
        }
      }
    }
    if (githubRangeToSemver(range) === null)
      return { none: `the vulnerable range of alert ${a.number} cannot be read: ${range}` }
    ranges.push(range)
  }

  const manifests = [...new Set(alerts.map((a) => a.manifest))].sort()
  const resolved = await resolvedAtBase(deps.read, manifests, name)
  if (!resolved.length)
    return { none: `no version of ${name} found at the base commit in ${manifests.join(', ')}` }
  const versions = [...new Set(resolved.map((r) => r.version))].sort(compareVersions)
  const vulnerable = versions.filter((v) => ranges.some((r) => inVulnerableRange(v, r)))
  const current = (vulnerable.at(-1) ?? versions.at(-1)) as string
  const from = [...new Set(resolved.filter((r) => r.version === current).map((r) => r.from))]

  const access = await deps.sandbox.installAccess?.()
  if (!access) return { none: 'no registry proxy (the factory reads registries only through it)' }
  const registry = access.env.npm_config_registry
  if (!registry) return { none: 'the registry proxy serves no npm registry' }
  const res = await deps.sandbox.exec({
    image: deps.image,
    cmd: ['node', '-e', FETCH],
    network: access.network,
    // the address and nothing else: no credential, no registry settings beyond it
    env: { TILLER_REGISTRY_URL: packageUrl(registry, name), TILLER_ACCEPT: NPM_ACCEPT },
    limits: { timeout_s: 120, memory: '1g' },
  })
  if (res.timedOut) return { none: 'the registry did not answer in time' }
  if (res.exitCode !== 0)
    return {
      none: `the registry request failed (exit ${res.exitCode}): ${res.stderr.trim().slice(-200) || 'no output'}`,
    }
  if (res.stdout.length > MAX_DOCUMENT) return { none: 'the registry document is too large' }
  const doc = readRegistryDocument(res.stdout, name)
  if (typeof doc === 'string') return { none: doc }

  const allowed = allowedVersions(doc.versions, doc.deprecated, ranges)
  const target = chooseTarget(current, allowed)
  const above = (v: string) => compareVersions(v, current) > 0
  // the highest allowed version of each major above the current one, the target's aside
  const byMajor = new Map<number, string>()
  for (const v of allowed)
    if (above(v) && v !== target?.version) byMajor.set(parseVersion(v)?.major ?? -1, v)
  const alternatives = [...byMajor.values()].sort(compareVersions).slice(0, MAX_ALTERNATIVES)
  // what would be allowed but for its deprecation: what the agent might otherwise reach for
  const deprecatedSet = new Set(doc.deprecated)
  const deprecated = allowedVersions(doc.versions, [], ranges)
    .filter((v) => deprecatedSet.has(v) && above(v))
    .slice(0, MAX_DEPRECATED)
  deps.log?.(`registry facts: ${name} ${current} → ${target?.version ?? 'nothing allowed'}`)
  return {
    facts: { ecosystem: 'npm', package: name, current, from, target, alternatives, deprecated },
  }
}

/** The facts as the timeline shows them. */
export function describeFacts(r: RegistryFactsResult): string {
  if ('none' in r) return `no registry facts: ${r.none}`
  const f = r.facts
  return [
    `registry facts for ${f.package} (${f.ecosystem}):`,
    `- current: ${f.current} (${f.from.join(', ')})`,
    f.target
      ? `- target: ${f.target.version}${f.target.majorBump ? ' (major bump)' : ''}`
      : '- target: none: no released version above the current one is outside the vulnerable ranges and not deprecated',
    ...(f.alternatives.length ? [`- also allowed: ${f.alternatives.join(', ')}`] : []),
    ...(f.deprecated.length ? [`- deprecated: ${f.deprecated.join(', ')}`] : []),
  ].join('\n')
}

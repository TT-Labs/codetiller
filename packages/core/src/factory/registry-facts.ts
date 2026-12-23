import { basename, posix } from 'node:path'
import type { Sandbox } from '../sandbox/sandbox.js'
import type { Db } from '../store/db.js'
import type { AlertRow, DependabotAlert } from './dependabot.js'
import type { FactoryDeps } from './deps.js'
import type { WorkItem } from './model.js'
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
import type { TaskRepo } from './repo.js'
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

/** one version the base commit resolves the package to that a vulnerable range holds */
export interface VersionTarget {
  current: string
  /** the files it was read from */
  from: string[]
  /** the lowest allowed version above it, in its own major if there is one; null = none */
  target: Target | null
}

export interface RegistryFacts {
  ecosystem: 'npm'
  package: string
  /** every version the base commit resolves the package to, ascending */
  resolved: string[]
  /**
   * each resolved version inside a vulnerable range, with a target of its own, ascending. Empty =
   * none is: the alerts look fixed already.
   */
  targets: VersionTarget[]
  /** other allowed versions above the lowest vulnerable one: the highest of each major, at most 5 */
  alternatives: string[]
  /** versions above the lowest vulnerable one that would be allowed but are deprecated, at most 10 */
  deprecated: string[]
  /**
   * every version the registry marks deprecated (prereleases too) at or above the lowest resolved
   * version, ascending: what the resolved-version check after the lockfile step holds a version
   * against. Absent = the registry was not read (the alerts looked fixed), or facts recorded
   * before it was kept.
   */
  allDeprecated?: string[]
  /**
   * set when no JS/TS source under these directories (the alerts' manifests') imports the
   * package, scanned in the work tree at the start of the run: the tests say nothing about it
   */
  notImported?: string[]
}

/**
 * `none`: why there are no facts; `permanent` = it stays so for this task (another ecosystem, no
 * registry proxy), else it may pass (the registry did not answer) and the facts are read again.
 */
export type RegistryFactsResult = { facts: RegistryFacts } | { none: string; permanent: boolean }

/** the resolved versions that no version is allowed for: the task cannot be done as asked */
export const blocked = (f: RegistryFacts) => f.targets.filter((t) => t.target === null)

/** none of the resolved versions is vulnerable */
export const looksFixed = (f: RegistryFacts) => f.targets.length === 0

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

/**
 * the most the registry's answer may be. The abbreviated document of a package with thousands of
 * versions is around a megabyte; past this the container is stopped.
 */
export const MAX_DOCUMENT = 8 * 1024 * 1024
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

// bun.lockb is never read (binary), but it is a lockfile: there, it is one that cannot be read
// npm-shrinkwrap.json (package-lock's format) wins over package-lock.json where both are
const JS_LOCKFILES = [
  'pnpm-lock.yaml',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]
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

/** What the lockfiles of a commit say about a package (#138). */
export interface ResolvedReading {
  /** each version and the file it was read from */
  found: { version: string; from: string }[]
  /** the lockfiles that were there and were read (whether they list the package or not) */
  read: string[]
  /** the lockfiles that are there but could not be read, and why */
  unreadable: { path: string; why: string }[]
}

const unreadableWhy = (path: string) =>
  basename(path) === 'bun.lockb'
    ? 'bun.lockb is binary: the factory reads the text bun.lock only'
    : 'it does not parse, or is a format the factory does not read (package-lock.json v1 or pnpm-lock.yaml before v6, say)'

/**
 * The versions a commit resolves `name` to, from the files the alerts name: a lockfile is read
 * itself; for a package.json, the nearest lockfile in its directory or above that lists the
 * package, else an exact version in the manifest. `read` reads a file at that commit: null = not
 * there; it throws when the file is there but cannot be read.
 */
export async function readResolved(
  read: (path: string) => Promise<string | null>,
  manifests: string[],
  name: string,
): Promise<ResolvedReading> {
  const out: ResolvedReading = { found: [], read: [], unreadable: [] }
  const lockfile = async (path: string) => {
    let text: string | null
    let beside: string | null = null
    try {
      text = await read(path)
      if (text !== null && /^(package-lock|npm-shrinkwrap)\.json$/.test(basename(path)))
        beside = await read(at(dirOf(path), 'package.json'))
    } catch (e) {
      const why = String((e as { stderr?: unknown }).stderr || (e as Error).message)
      out.unreadable.push({ path, why: why.replace(/\s+/g, ' ').trim().slice(0, 300) })
      return false
    }
    if (text === null) return false
    const found = resolvedVersions(path, text, name, beside)
    if (found === null) {
      out.unreadable.push({ path, why: unreadableWhy(path) })
      return false
    }
    // an entry that cannot be read: the other versions the file holds are still told
    const odd = !Array.isArray(found)
    if (odd) out.unreadable.push({ path, why: found.why })
    else out.read.push(path)
    const versions = odd ? found.versions : found
    for (const version of versions) out.found.push({ version, from: path })
    return odd || versions.length > 0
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
    const text = await read(manifest).catch(() => null)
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
      if (typeof spec === 'string' && isVersion(spec))
        out.found.push({ version: spec, from: manifest })
    }
  }
  // a file named by more than one alert is read more than once
  out.read = [...new Set(out.read)]
  out.unreadable = out.unreadable.filter(
    (u, i) => out.unreadable.findIndex((o) => o.path === u.path) === i,
  )
  return out
}

/** the versions a commit resolves `name` to; a file that cannot be read counts as not there */
export async function resolvedAt(
  read: (path: string) => Promise<string | null>,
  manifests: string[],
  name: string,
): Promise<{ version: string; from: string }[]> {
  return (await readResolved(read, manifests, name)).found
}

/** The registry facts for the alerts of one task (one package of one ecosystem). */
export async function registryFacts(
  deps: RegistryFactsDeps,
  alerts: AlertRow[],
): Promise<RegistryFactsResult> {
  try {
    return await factsOf(deps, alerts)
  } catch (e) {
    return { none: (e as Error).message.replace(/\s+/g, ' ').slice(0, 300), permanent: false }
  }
}

/**
 * {@link registryFacts} of a task's alerts, read at its base commit in its repository `repo`; an
 * alert GitHub is asked again about is kept with the task's.
 */
export function taskRegistryFacts(
  deps: Pick<FactoryDeps, 'items' | 'sandbox' | 'tracker'>,
  item: Pick<WorkItem, 'id' | 'repo' | 'source' | 'base_commit'>,
  o: { repo: Pick<TaskRepo, 'git'>; image: string; log: (m: string) => void },
): Promise<RegistryFactsResult> {
  const { alerts } = deps.items
  const api = deps.tracker?.dependabot
  const alert = api?.alert?.bind(api)
  return registryFacts(
    {
      sandbox: deps.sandbox,
      image: o.image,
      read: (path) => o.repo.git(['show', `${item.base_commit}:${path}`]).catch(() => null),
      alert: alert && ((n) => alert(item.repo, n)),
      refreshed: (a) => alerts.setRange(item.repo, item.source, a),
      log: o.log,
    },
    alerts.forItem(item.id),
  )
}

const stays = (none: string) => ({ none, permanent: true })
const passes = (none: string) => ({ none, permanent: false })

async function factsOf(deps: RegistryFactsDeps, alerts: AlertRow[]): Promise<RegistryFactsResult> {
  const first = alerts[0]
  if (!first) return stays('the task names no Dependabot alert')
  const name = first.package
  if (first.ecosystem !== 'npm' || alerts.some((a) => a.ecosystem !== 'npm'))
    return stays(`the factory reads no registry of ${first.ecosystem} packages yet`)
  if (alerts.some((a) => a.package !== name))
    return stays('the alerts of the task are of more than one package')
  if (!NPM_NAME.test(name) || name.length > 214) return stays(`${name} is not an npm package name`)

  // the vulnerable ranges; a row from before they were kept asks GitHub again
  const ranges: string[] = []
  for (const a of alerts) {
    let range = a.vulnerable_range
    if (range === null) {
      if (!deps.alert)
        return stays(
          `the vulnerable range of alert ${a.number} is not known (alert from before it was kept)`,
        )
      try {
        const now = await deps.alert(a.number)
        range = now.range
        deps.refreshed?.(now)
      } catch (e) {
        return passes(
          `the vulnerable range of alert ${a.number} is not known (alert from before it was kept) and GitHub could not be asked: ${(e as Error).message}`,
        )
      }
    }
    if (githubRangeToSemver(range) === null)
      return stays(`the vulnerable range of alert ${a.number} cannot be read: ${range}`)
    ranges.push(range)
  }

  const manifests = [...new Set(alerts.map((a) => a.manifest))].sort()
  const found = await resolvedAt(deps.read, manifests, name)
  if (!found.length)
    return stays(`no version of ${name} found at the base commit in ${manifests.join(', ')}`)
  const resolved = [...new Set(found.map((r) => r.version))].sort(compareVersions)
  const vulnerable = resolved.filter((v) => ranges.some((r) => inVulnerableRange(v, r)))
  const fromOf = (v: string) => [
    ...new Set(found.filter((r) => r.version === v).map((r) => r.from)),
  ]
  // nothing to move: the registry has nothing to say
  if (!vulnerable.length)
    return {
      facts: {
        ecosystem: 'npm',
        package: name,
        resolved,
        targets: [],
        alternatives: [],
        deprecated: [],
      },
    }

  const access = await deps.sandbox.installAccess?.()
  if (!access) return stays('no registry proxy (the factory reads registries only through it)')
  const registry = access.env.npm_config_registry
  if (!registry) {
    await access.close?.()
    return stays('the registry proxy serves no npm registry')
  }
  const res = await deps.sandbox
    .exec({
      image: deps.image,
      cmd: ['node', '-e', FETCH],
      network: access.network,
      // the address and nothing else: no credential, no registry settings beyond it
      env: { TILLER_REGISTRY_URL: packageUrl(registry, name), TILLER_ACCEPT: NPM_ACCEPT },
      limits: { timeout_s: 120, memory: '1g' },
      maxOutput: MAX_DOCUMENT,
    })
    // what the read was given (on a docker host its own network) ends with it
    .finally(() => access.close?.())
  if (res.overflow)
    return stays(`the registry document is too large (over ${MAX_DOCUMENT / 1024 / 1024} MB)`)
  if (res.timedOut) return passes('the registry did not answer in time')
  // an image without node (a Python image, say) stays so: no use reading again before each run
  if (
    res.exitCode === 127 ||
    (res.exitCode !== 0 && /command not found|executable file not found/i.test(res.stderr))
  )
    return stays('the image has no node')
  if (res.exitCode !== 0)
    return passes(
      `the registry request failed (exit ${res.exitCode}): ${res.stderr.trim().slice(-200) || 'no output'}`,
    )
  const doc = readRegistryDocument(res.stdout, name)
  if (typeof doc === 'string') return passes(doc)

  const allowed = allowedVersions(doc.versions, doc.deprecated, ranges)
  // what the check after the lockfile step needs: none below what the lockfile resolves to
  const lowestResolved = resolved[0] as string
  // each vulnerable version moves within its own major: a package resolved at two majors is
  // required at each by different dependents, and one target for all would break one of them
  const targets = vulnerable.map((current) => ({
    current,
    from: fromOf(current),
    target: chooseTarget(current, allowed),
  }))
  const lowest = vulnerable[0] as string
  const above = (v: string) => compareVersions(v, lowest) > 0
  const chosen = new Set(targets.map((t) => t.target?.version))
  // the highest allowed version of each major above the lowest vulnerable one, targets aside
  const byMajor = new Map<number, string>()
  for (const v of allowed)
    if (above(v) && !chosen.has(v)) byMajor.set(parseVersion(v)?.major ?? -1, v)
  const alternatives = [...byMajor.values()].sort(compareVersions).slice(0, MAX_ALTERNATIVES)
  // what would be allowed but for its deprecation: what the agent might otherwise reach for
  const deprecatedSet = new Set(doc.deprecated)
  const deprecated = allowedVersions(doc.versions, [], ranges)
    .filter((v) => deprecatedSet.has(v) && above(v))
    .slice(0, MAX_DEPRECATED)
  deps.log?.(
    `registry facts: ${targets.map((t) => `${name} ${t.current} → ${t.target?.version ?? 'nothing allowed'}`).join(', ')}`,
  )
  return {
    facts: {
      ecosystem: 'npm',
      package: name,
      resolved,
      targets,
      alternatives,
      deprecated,
      allDeprecated: doc.deprecated.filter((v) => compareVersions(v, lowestResolved) >= 0),
    },
  }
}

const targetText = (t: VersionTarget) =>
  t.target
    ? `${t.target.version}${t.target.majorBump ? ' (major bump)' : ''}`
    : 'none allowed (every released version above it is deprecated, a prerelease or vulnerable)'

/** The facts as the timeline shows them. */
export function describeFacts(r: RegistryFactsResult): string {
  if ('none' in r)
    return `no registry facts: ${r.none}${r.permanent ? '' : ' (read again before the next run)'}`
  const f = r.facts
  if (looksFixed(f))
    return [
      `registry facts for ${f.package} (${f.ecosystem}):`,
      `- resolved: ${f.resolved.join(', ')}, none of them inside a vulnerable range: the alerts look fixed already`,
    ].join('\n')
  return [
    `registry facts for ${f.package} (${f.ecosystem}):`,
    ...f.targets.map((t) => `- ${t.current} (${t.from.join(', ')}) → ${targetText(t)}`),
    ...(f.alternatives.length ? [`- also allowed: ${f.alternatives.join(', ')}`] : []),
    ...(f.deprecated.length ? [`- deprecated: ${f.deprecated.join(', ')}`] : []),
  ].join('\n')
}

export type FactsStatus = 'facts' | 'waiting' | 'retry' | 'none'

export interface FactsRecord {
  item_id: string
  /** the commit the facts were read at */
  base: string
  status: FactsStatus
  facts: RegistryFacts | null
  reason: string | null
  at: string
}

/** The registry facts of each task, the last time they were read (`work_registry_facts`). */
export class FactsRecords {
  constructor(private readonly db: Db) {}

  get(itemId: string): FactsRecord | undefined {
    const row = this.db.one<Omit<FactsRecord, 'facts'> & { facts: string | null }>(
      'SELECT * FROM work_registry_facts WHERE item_id = ?',
      itemId,
    )
    return (
      row && { ...row, facts: row.facts === null ? null : (JSON.parse(row.facts) as RegistryFacts) }
    )
  }

  set(itemId: string, base: string, status: FactsStatus, r: RegistryFactsResult) {
    this.db.run(
      `INSERT INTO work_registry_facts (item_id, base, status, facts, reason, at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (item_id) DO UPDATE SET base = excluded.base, status = excluded.status,
         facts = excluded.facts, reason = excluded.reason, at = excluded.at`,
      itemId,
      base,
      status,
      'facts' in r ? JSON.stringify(r.facts) : null,
      'none' in r ? r.none : null,
      this.db.now(),
    )
  }
}

import { z } from 'zod'
import type { Db } from '../store/db.js'
import type { GitHubApi } from './github.js'
import { scannedIn } from './import-scan.js'
import type { RegistryFacts } from './registry-facts.js'

/**
 * Dependabot alerts as a task source (#84). A task is made from the alert's fields alone:
 * package, ecosystem, manifest path, vulnerable range, first patched version, advisory ids and
 * severity. The advisory's summary and description are free text anyone can write, so they never
 * reach a task. Each field is checked against what such a value looks like; an alert with one
 * that does not is not imported, and the intake says why.
 */
export const ALERT_STATES = ['open', 'dismissed', 'fixed', 'auto_dismissed'] as const
export type AlertState = (typeof ALERT_STATES)[number]

export interface DependabotAlert {
  number: number
  state: AlertState
  ecosystem: string
  package: string
  manifest: string
  /** e.g. `>= 4.0.0, < 4.17.21` */
  range: string
  /** null = no patched version yet */
  patched: string | null
  ghsa: string
  cve: string | null
  severity: 'low' | 'medium' | 'high' | 'critical'
  /** the alert on GitHub; null when GitHub sent none of the expected form */
  url: string | null
}

const field = (re: RegExp) => z.string().regex(re)

/** The fields read from GitHub's answer, each to the shape it has; everything else is dropped. */
const AlertSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(ALERT_STATES),
  html_url: z.string().nullish(),
  dependency: z.object({
    package: z.object({
      ecosystem: field(/^[a-z][a-z0-9_-]{0,31}$/),
      name: field(/^[A-Za-z0-9@_][A-Za-z0-9@/._:+~-]{0,213}$/),
    }),
    manifest_path: field(/^[A-Za-z0-9_.@+-][A-Za-z0-9_.@+/ -]{0,299}$/),
  }),
  security_advisory: z.object({
    ghsa_id: field(/^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/),
    cve_id: field(/^CVE-\d{4}-\d{4,7}$/).nullish(),
  }),
  security_vulnerability: z.object({
    severity: z.enum(['low', 'medium', 'high', 'critical']),
    vulnerable_version_range: field(/^[A-Za-z0-9 <>=!~^*|,.+_()[\]-]{1,200}$/),
    first_patched_version: z.object({ identifier: field(/^[A-Za-z0-9.+_~-]{1,100}$/) }).nullish(),
  }),
})

const ALERT_URL =
  /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/security\/dependabot\/\d+$/

/** One alert as GitHub sends it, read by field; a string = why it is not used. */
export function readAlert(raw: unknown): DependabotAlert | string {
  const r = AlertSchema.safeParse(raw)
  const number = (raw as { number?: unknown } | null)?.number
  const which = typeof number === 'number' ? `Dependabot alert ${number}` : 'a Dependabot alert'
  if (!r.success) {
    const where = [...new Set(r.error.issues.map((i) => i.path.join('.')))].join(', ')
    return `${which} is not imported: unexpected ${where}`
  }
  const a = r.data
  const url = a.html_url && ALERT_URL.test(a.html_url) ? a.html_url : null
  return {
    number: a.number,
    state: a.state,
    ecosystem: a.dependency.package.ecosystem,
    package: a.dependency.package.name,
    manifest: a.dependency.manifest_path,
    range: a.security_vulnerability.vulnerable_version_range,
    patched: a.security_vulnerability.first_patched_version?.identifier ?? null,
    ghsa: a.security_advisory.ghsa_id,
    cve: a.security_advisory.cve_id ?? null,
    severity: a.security_vulnerability.severity,
    url,
  }
}

/** Reads the alerts of a repository (the factory's credential, on the host). */
export class DependabotAlerts {
  constructor(private readonly api: GitHubApi) {}

  /** the open alerts; one that cannot be read is in `problems`, not in `alerts` */
  async open(repo: string): Promise<{ alerts: DependabotAlert[]; problems: string[] }> {
    // this endpoint pages by cursor only: `page=` is refused
    const raw = await this.api.listByCursor<unknown>(`/repos/${repo}/dependabot/alerts?state=open`)
    const alerts: DependabotAlert[] = []
    const problems: string[] = []
    for (const r of raw) {
      const a = readAlert(r)
      if (typeof a === 'string') problems.push(a)
      else if (a.state === 'open') alerts.push(a)
    }
    return { alerts: alerts.sort((a, b) => a.number - b.number), problems }
  }

  /** one alert as it is now, whatever its state; throws when it cannot be read */
  async alert(repo: string, number: number): Promise<DependabotAlert> {
    const raw = await this.api.call<unknown>('GET', `/repos/${repo}/dependabot/alerts/${number}`)
    const a = readAlert(raw)
    if (typeof a === 'string') throw new Error(a)
    if (a.number !== number) throw new Error(`Dependabot alert ${number}: GitHub sent another`)
    return a
  }

  /** the state of one alert, whatever it is now */
  async state(repo: string, number: number): Promise<AlertState> {
    const r = await this.api.call<{ state?: unknown }>(
      'GET',
      `/repos/${repo}/dependabot/alerts/${number}`,
    )
    const s = z.enum(ALERT_STATES).safeParse(r.state)
    if (!s.success) throw new Error(`Dependabot alert ${number}: unknown state`)
    return s.data
  }
}

/**
 * Alerts that go into one task: same package of the same ecosystem in one repository, whatever
 * manifest or lockfile each was raised for. Dependabot raises an advisory once per file that
 * names the package (`apps/web/package.json` and `pnpm-lock.yaml`, `go.mod` and `go.sum`); those
 * files resolve to one lockfile, so one task changes them all and no two pull requests edit it.
 */
export interface AlertGroup {
  ecosystem: string
  package: string
  /** every manifest and lockfile path of the alerts, sorted */
  manifests: string[]
  /** by number */
  alerts: DependabotAlert[]
}

/** What alerts are grouped by; the manifest plays no part (a task from before keeps matching). */
export const groupKey = (a: Pick<DependabotAlert, 'ecosystem' | 'package'>) =>
  JSON.stringify([a.ecosystem, a.package])

/** Alerts grouped by package and ecosystem, groups in the order of their first alert. */
export function groupAlerts(alerts: DependabotAlert[]): AlertGroup[] {
  const groups = new Map<string, AlertGroup>()
  for (const a of [...alerts].sort((x, y) => x.number - y.number)) {
    const key = groupKey(a)
    let g = groups.get(key)
    if (!g) {
      g = { ecosystem: a.ecosystem, package: a.package, manifests: [], alerts: [] }
      groups.set(key, g)
    }
    g.alerts.push(a)
    if (!g.manifests.includes(a.manifest)) g.manifests = [...g.manifests, a.manifest].sort()
  }
  return [...groups.values()]
}

const alertLine = (a: DependabotAlert, withPath: boolean) =>
  [
    `- Alert ${a.number}: ${a.ghsa}${a.cve ? ` (${a.cve})` : ''}, severity ${a.severity}${withPath ? `, in \`${a.manifest}\`` : ''};`,
    `vulnerable \`${a.range}\`,`,
    a.patched ? `first patched \`${a.patched}\`` : 'no patched version yet',
  ].join(' ')

const listed = (xs: string[]) =>
  xs.length < 2 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`

/**
 * The task for a group of alerts: built from their fields alone, never from advisory text. No
 * `#N` in it (an alert's number would link an issue): the title becomes a commit subject and a
 * pull request title. The title names no file: the body lists every manifest and lockfile.
 */
export function alertTask(g: AlertGroup): { title: string; body: string } {
  const n = g.alerts.length
  const many = g.manifests.length > 1
  return {
    title: `Update vulnerable ${g.package} (${g.ecosystem})`,
    body: [
      `Dependabot reports ${n === 1 ? 'a known vulnerability' : `${n} known vulnerabilities`} in the ${g.ecosystem} package \`${g.package}\`, as required by ${listed(g.manifests.map((m) => `\`${m}\``))}.`,
      '',
      ...g.alerts.map((a) => alertLine(a, many)),
      '',
      'Update the package to a version that none of these affect, with the smallest change that does it. Edit the manifest only (`package.json`, `go.mod`, `pyproject.toml`; for a package that is only a dependency of a dependency, an override there): you have no network, so after your run the factory writes the lockfile through the registry proxy, commits it and verifies the result. Do not write lockfile entries by hand. The dependencies installed in your workspace stay the old ones until then. If no such version exists, or the update breaks the build, stop and say so.',
    ].join('\n'),
  }
}

/** heading of the registry facts in a task's text; everything from it on is the factory's */
export const REGISTRY_FACTS_HEADING = '## Registry facts'

/**
 * The registry facts as lines of the task: version strings the factory checked and a deprecated
 * flag, never text from the registry.
 */
export function registryFactsSection(f: RegistryFacts): string {
  const v = (x: string) => `\`${x}\``
  const head = [
    REGISTRY_FACTS_HEADING,
    '',
    'The factory read these from the repository and the npm registry before the run (you have no network to check them):',
    '',
    `- package: ${v(f.package)}`,
    `- resolved at the base commit: ${f.resolved.map(v).join(', ')}`,
  ]
  if (!f.targets.length)
    return [
      ...head,
      '',
      `None of these versions is inside a vulnerable range of the alerts: they look fixed already. Do not upgrade anything. Stop and report it: say which versions are resolved, and end with \`TILLER: NEEDS_HUMAN\`.`,
    ].join('\n')
  const line = (t: RegistryFacts['targets'][number]) =>
    `- current version: ${v(t.current)} (resolved in ${t.from.map(v).join(', ')}) → ${
      t.target
        ? `target: ${v(t.target.version)}, major bump: ${t.target.majorBump ? "yes (it leaves the current major; check the package's breaking changes)" : 'no'}`
        : 'target: none (no allowed version above it)'
    }`
  return [
    ...head,
    ...f.targets.map(line),
    `- other allowed versions: ${f.alternatives.length ? f.alternatives.map(v).join(', ') : 'none'}`,
    ...(f.deprecated.length ? [`- deprecated, do not use: ${f.deprecated.map(v).join(', ')}`] : []),
    ...(f.notImported
      ? [
          `- imported by the repository's code: no (no JS/TS source under ${scannedIn(f.notImported)} imports or requires it), so its tests say nothing about the new version`,
        ]
      : []),
    '',
    'Allowed means released, not a prerelease, not deprecated and outside every vulnerable range above. Move each current version to its own target.',
    ...(f.targets.length > 1
      ? [
          'The package is resolved at more than one vulnerable version: each one is required by different dependents, so move each within its own line as listed (an override per version range, say). Do not move them all to one version.',
        ]
      : []),
    'Take another allowed version only if a target breaks the build, and say why; never a version that is not listed as allowed.',
  ].join('\n')
}

/** `body` without its registry facts section */
export function withoutRegistryFacts(body: string): string {
  const at = body.indexOf(`\n\n${REGISTRY_FACTS_HEADING}\n`)
  return at < 0 ? body : body.slice(0, at)
}

/** `body` with its registry facts section (made again if there was one) */
export function withRegistryFacts(body: string, f: RegistryFacts): string {
  return `${withoutRegistryFacts(body)}\n\n${registryFactsSection(f)}`
}

export interface AlertRow {
  repo: string
  source: string
  number: number
  item_id: string
  ecosystem: string
  package: string
  manifest: string
  at: string
  /** GitHub's vulnerable range; null = a row from before it was kept */
  vulnerable_range: string | null
  /** null = no patched version, or a row from before it was kept */
  first_patched: string | null
}

/**
 * Which alerts (by repository and number) became which task: one open task per alert at most, a
 * later one once the earlier task was cancelled or failed.
 */
export class Alerts {
  constructor(private readonly db: Db) {}

  /** every alert of `source` in the repository that is part of a task */
  of(repo: string, source: string): AlertRow[] {
    return this.db.all<AlertRow>(
      'SELECT * FROM work_alerts WHERE repo = ? AND source = ? ORDER BY number',
      repo,
      source,
    )
  }

  /** the alerts a task was made of, by number */
  forItem(itemId: string): AlertRow[] {
    return this.db.all<AlertRow>(
      'SELECT * FROM work_alerts WHERE item_id = ? ORDER BY number',
      itemId,
    )
  }

  /**
   * The earlier tasks of this task's alerts that failed or were cancelled: an alert is in a new
   * task only once its earlier task ended like that. By task, then alert number.
   */
  endedBefore(itemId: string) {
    return this.db.all<{ number: number; item_id: string; state: string }>(
      `SELECT DISTINCT o.number, o.item_id, i.state FROM work_alerts a
         JOIN work_alerts o ON o.repo = a.repo AND o.source = a.source AND o.number = a.number
           AND o.item_id <> a.item_id
         JOIN work_items i ON i.id = o.item_id
       WHERE a.item_id = ? AND i.state IN ('FAILED', 'CANCELLED')
       ORDER BY o.item_id, o.number`,
      itemId,
    )
  }

  /**
   * `alerts` of `source` became part of the task. A code scanning alert keeps its rule id in
   * `package`, its tool in `ecosystem` and its path in `manifest`, and no range.
   */
  add(
    itemId: string,
    repo: string,
    source: string,
    alerts: (Pick<DependabotAlert, 'number' | 'ecosystem' | 'package' | 'manifest'> &
      Partial<Pick<DependabotAlert, 'range' | 'patched'>>)[],
  ) {
    for (const a of alerts)
      this.db.run(
        `INSERT INTO work_alerts (repo, source, number, item_id, ecosystem, package, manifest, at,
           vulnerable_range, first_patched)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        repo,
        source,
        a.number,
        itemId,
        a.ecosystem,
        a.package,
        a.manifest,
        this.db.now(),
        a.range ?? null,
        a.patched ?? null,
      )
  }

  /** the range and first patched version of an alert read again (a row from before they were kept) */
  setRange(repo: string, source: string, a: Pick<DependabotAlert, 'number' | 'range' | 'patched'>) {
    this.db.run(
      `UPDATE work_alerts SET vulnerable_range = ?, first_patched = ?
       WHERE repo = ? AND source = ? AND number = ?`,
      a.range,
      a.patched,
      repo,
      source,
      a.number,
    )
  }
}

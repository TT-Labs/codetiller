import type { AlertRow } from './dependabot.js'
import { looksFixed, type RegistryFacts, type ResolvedReading } from './registry-facts.js'
import { type Ecosystem, ecosystemOf } from './resolved-ecosystems.js'
import { RESOLVED } from './verify-text.js'

/**
 * The resolved-version check of a dependency task (#138, #84): after the lockfile step, the
 * version(s) the lockfile at the new head resolves the package to, against the alerts' vulnerable
 * ranges and (npm) the registry facts read at the task's base. npm, Go and pip alerts; others are
 * skipped, not proven. The base is checked too: an alert whose range holds none of the versions
 * the base resolves may be stale, which the check says without failing. It fails closed: a version inside a vulnerable
 * range, a deprecated version the change brought in, an alert whose range cannot be read, and a
 * lockfile that cannot be read each fail verification. An allowed version other than the target
 * passes with a note. Pure: the caller reads the lockfiles and the stored rows.
 */
export interface ResolvedCheck {
  /** `skipped` = not a task the check can say anything about (the line says why) */
  status: 'pass' | 'fail' | 'skipped'
  /** the result in words, one line per resolved version, alert or file it concerns */
  lines: string[]
  /** a failure: what the agent (and the human) is told; its first line is the verdict */
  message?: string
  /**
   * each resolved version that changed from base to head, with its semver step ({@link
   * resolvedSteps}); absent = skipped. [] = nothing changed (a stale alert, a removed package)
   */
  steps?: ResolvedStep[]
  /** the lockfiles the check read at base or head; absent = skipped */
  lockfiles?: string[]
}

/** how far a resolved version moved, as `merge_only` names it */
export type SemverStep = 'patch' | 'minor' | 'major'

/** one resolved version that changed from base to head (#89); `from` null = none at base */
export interface ResolvedStep {
  package: string
  /** null = the file did not resolve the package at base */
  from: string | null
  /** null = the file no longer resolves the version at head, nor any above it */
  to: string | null
  step: SemverStep
}

/**
 * The semver step from one version to another. Whatever cannot be told counts as major: no
 * version on either side, a version the ecosystem cannot read as a release, a prerelease on
 * either side, another epoch, a step down. Below 1.0.0 a minor step counts as major too (0.x
 * minors break), and below 0.1.0 every step does (0.0.x: each release may break).
 */
export function semverStep(eco: Ecosystem, from: string | null, to: string | null): SemverStep {
  if (from === null || to === null) return 'major'
  const a = eco.release(from)
  const b = eco.release(to)
  if (!a || !b || a.prerelease || b.prerelease || a.epoch !== b.epoch) return 'major'
  if (eco.compare(to, from) < 0) return 'major'
  if (a.major !== b.major) return 'major'
  if (a.major === 0 && a.minor === 0) return 'major'
  if (a.minor !== b.minor) return a.major === 0 ? 'major' : 'minor'
  return 'patch'
}

/**
 * The resolved versions that changed from base to head, file by file, every step kept. From the
 * head: each version a file resolves that it did not at base, measured from the highest version
 * the same file resolved at base below it (else its highest: a step down; none at all: `from`
 * null). From the base: each version a file resolved that it no longer does, measured to the
 * lowest version the file resolves at head at or above it (none: `to` null). Base {1.2.3, 2.0.0}
 * → head {2.0.1} is 2.0.0 → 2.0.1 and 1.2.3 → 2.0.1. Pure.
 */
export function resolvedSteps(
  eco: Ecosystem,
  name: string,
  base: { version: string; from: string }[],
  head: { version: string; from: string }[],
): ResolvedStep[] {
  const out = new Map<string, ResolvedStep>()
  const add = (from: string | null, to: string | null) =>
    out.set(`${from}\0${to}`, { package: name, from, to, step: semverStep(eco, from, to) })
  const known = (v: string) => eco.isVersion(v)
  const sorted = (vs: string[]) =>
    [...new Set(vs)].sort((x, y) => {
      const rx = known(x)
      const ry = known(y)
      return rx && ry ? eco.compare(x, y) : rx ? 1 : ry ? -1 : x.localeCompare(y)
    })
  const files = [...new Set([...base, ...head].map((f) => f.from))].sort()
  for (const file of files) {
    const before = sorted(base.filter((b) => b.from === file).map((b) => b.version))
    const after = sorted(head.filter((h) => h.from === file).map((h) => h.version))
    for (const to of after.filter((v) => !before.includes(v))) {
      const below = known(to) ? before.filter((v) => known(v) && eco.compare(v, to) < 0) : []
      add(below.at(-1) ?? before.at(-1) ?? null, to)
    }
    for (const from of before.filter((v) => !after.includes(v))) {
      const above = known(from) ? after.filter((v) => known(v) && eco.compare(v, from) >= 0) : []
      add(from, above[0] ?? null)
    }
  }
  return [...out.values()]
}

/** the check applies to a Dependabot task (one it cannot read is skipped, with the reason) */
export const checksResolved = (source: string, alerts: AlertRow[]) =>
  source === 'dependabot' && alerts.length > 0

const COVERED = 'it reads npm, Go and pip lockfiles'

/**
 * Why the check can say nothing about the task's alerts (an ecosystem it does not cover, more
 * than one package), else their ecosystem. A manifest of a covered ecosystem that the check does
 * not read is no reason to skip: the reading fails closed on it (`readResolvedOf`).
 */
export function coverage(alerts: AlertRow[]): { ecosystem: Ecosystem } | { skip: string } {
  const first = alerts[0]
  if (!first) return { skip: 'the task names no Dependabot alert' }
  if (alerts.some((a) => a.ecosystem !== first.ecosystem))
    return { skip: 'the alerts of the task are of more than one ecosystem' }
  if (alerts.some((a) => a.package !== first.package))
    return { skip: 'the alerts of the task are of more than one package' }
  const ecosystem = ecosystemOf(first.ecosystem)
  if (!ecosystem)
    return { skip: `the alerts are of ${first.ecosystem} packages, not proven (${COVERED})` }
  return { ecosystem }
}

export const skipped = (why: string): ResolvedCheck => ({
  status: 'skipped',
  lines: [`resolved-version check skipped: ${why}`],
})

export function checkResolved(input: {
  /** the task's alerts, their ranges fetched again where the stored one was missing or unreadable */
  alerts: AlertRow[]
  /** the registry facts read at the task's current base; null = none (always, but for npm) */
  facts: RegistryFacts | null
  /** the lockfiles at the new head */
  head: ResolvedReading
  /** the versions the base commit resolves the package to, and where */
  base: { version: string; from: string }[]
}): ResolvedCheck {
  const { alerts, head, base } = input
  const covered = coverage(alerts)
  if ('skip' in covered) return skipped(covered.skip)
  const eco = covered.ecosystem
  const facts = eco.id === 'npm' ? input.facts : null
  const name = alerts[0]?.package ?? ''
  const compareVersions = eco.compare
  const readable = (a: AlertRow): a is AlertRow & { vulnerable_range: string } =>
    a.vulnerable_range !== null && eco.rangeReadable(a.vulnerable_range)
  const ranged = alerts.filter(readable)
  // an alert whose range is not known holds every version: a human decides
  const unranged = alerts.filter((a) => !readable(a))
  const unrangedText = (a: AlertRow) =>
    a.vulnerable_range === null
      ? `the vulnerable range of alert #${a.number} is not stored and could not be fetched again`
      : `the vulnerable range of alert #${a.number} cannot be read: ${a.vulnerable_range}`

  const targets = (facts?.targets ?? []).flatMap((t) => (t.target ? [t.target.version] : []))
  // every deprecated version from the lowest the base resolved; facts recorded before that set
  // was kept have the listed ones only
  const deprecated = new Set(facts?.allDeprecated ?? facts?.deprecated ?? [])
  const lowest = facts?.resolved[0]
  const unknown = !facts
    ? (eco.noRegistry ?? 'no registry facts, so not checked for deprecation')
    : !facts.allDeprecated && looksFixed(facts)
      ? 'the registry was not read, so not checked for deprecation'
      : null
  const partial =
    facts && !facts.allDeprecated && !looksFixed(facts)
      ? ' (deprecation checked against the listed deprecated versions only: registry facts from before the full list was kept)'
      : ''
  const atBase = new Set(base.map((b) => `${b.version}\0${b.from}`))

  const lines: string[] = []
  const bad: string[] = []
  const versions = [...new Set(head.found.map((f) => f.version))].sort(compareVersions)
  for (const v of versions) {
    // a deprecated copy counts only where the change brought it in
    const introduced = head.found.some(
      (f) => f.version === v && !atBase.has(`${f.version}\0${f.from}`),
    )
    const isDeprecated = deprecated.has(v)
    const reasons = [
      ...(isDeprecated && introduced ? ['deprecated on the registry'] : []),
      ...ranged
        .filter((a) => eco.inRange(v, a.vulnerable_range))
        .map((a) => `inside the vulnerable range ${a.vulnerable_range} of alert #${a.number}`),
      ...unranged.map((a) => `the vulnerable range of alert #${a.number} cannot be read`),
    ]
    if (reasons.length) {
      bad.push(v)
      lines.push(`resolved ${name} ${v}: not allowed (${reasons.join('; ')})`)
      continue
    }
    const notes = [
      ...(isDeprecated
        ? ['deprecated on the registry, but the base commit already resolved it there']
        : []),
      ...(unknown ? [`outside the vulnerable ranges; ${unknown}`] : []),
      ...(!unknown && lowest && compareVersions(v, lowest) < 0
        ? ['below the versions the registry facts cover, so not checked for deprecation']
        : []),
    ]
    const what = targets.includes(v)
      ? 'allowed (target)'
      : targets.length
        ? `allowed, not the target (target: ${targets.join(', ')})`
        : 'allowed'
    lines.push(
      `resolved ${name} ${v}: ${what}${notes.length ? ` (${notes.join('; ')})` : ''}${partial}`,
    )
  }
  if (!versions.length && head.read.length && !head.unreadable.length)
    lines.push(`${name} is in none of ${head.read.join(', ')}: removed`)
  const unlocked = !versions.length && !head.read.length && !head.unreadable.length
  const manifests = [...new Set(alerts.map((a) => a.manifest))].sort()
  if (unlocked)
    lines.push(
      `no lockfile at the new head was read for ${manifests.join(', ')} and none pins ${name}: which version resolves cannot be told`,
    )
  lines.push(...head.unreadable.map((u) => `cannot read ${u.path}: ${u.why}`))
  lines.push(...unranged.map((a) => `${unrangedText(a)}: every version counts as vulnerable`))
  lines.push(...staleLines(eco, name, ranged, base))

  const steps = resolvedSteps(eco, name, base, head.found)
  if (!bad.length && !unranged.length && !head.unreadable.length && !unlocked)
    return { status: 'pass', lines, steps }
  const headline = [
    ...(unranged.length
      ? [
          `cannot read the vulnerable range of alert ${unranged.map((a) => `#${a.number}`).join(', ')}; a human decides`,
        ]
      : []),
    ...(head.unreadable.length
      ? [`cannot read ${head.unreadable.map((u) => u.path).join(', ')}`]
      : []),
    ...(unlocked ? [`no lockfile tells which version of ${name} resolves`] : []),
    ...(bad.length && !unranged.length
      ? [`${name} resolved to ${bad.join(', ')}, which is not allowed`]
      : []),
  ].join('; ')
  const to = targets.length
    ? `the target (${targets.join(', ')}) or another allowed version from the task's registry facts`
    : eco.id === 'npm'
      ? 'a version that is neither deprecated nor inside a vulnerable range of the alerts'
      : 'a version outside every vulnerable range of the alerts'
  const advice = [
    ...(unranged.length
      ? [
          `The vulnerable range of ${unranged.map((a) => `alert #${a.number}`).join(', ')} is not known, so no version of ${name} can be shown to be outside it. A human decides: check the alert on GitHub, then verify again or accept the change.`,
        ]
      : []),
    ...(head.unreadable.length || unlocked
      ? [
          `The factory reads ${eco.reads}. A lockfile it cannot read cannot show which version of ${name} resolves, so the change cannot pass this check.`,
        ]
      : []),
    ...(bad.length && !unranged.length
      ? [
          `A version inside a vulnerable range of the alerts${eco.id === 'npm' ? ', or a deprecated version the change brings in,' : ''} is not allowed. Change what the manifest asks for so that ${name} resolves to ${to}; the factory writes the lockfile again after your next commit. A package that only a dependency needs is held in the manifest too (an override, a constraint): when a manifest changed, an edit of the lockfile itself is not kept.`,
        ]
      : []),
  ]
  const message = [
    `verification failed: ${headline}`,
    '',
    RESOLVED,
    ...lines.map((l) => `- ${l}`),
    ...advice.flatMap((a) => ['', a]),
  ].join('\n')
  return { status: 'fail', lines, message, steps }
}

/**
 * The base against the alerts: each alert's range should hold a version the base commit
 * resolves, else the alert may be stale (fixed on the default branch since, or raised against
 * another file). A note, never a failure.
 */
function staleLines(
  eco: Ecosystem,
  name: string,
  alerts: (AlertRow & { vulnerable_range: string })[],
  base: { version: string; from: string }[],
): string[] {
  if (!alerts.length) return []
  const versions = [...new Set(base.map((b) => b.version))]
    .filter((v) => eco.isVersion(v))
    .sort(eco.compare)
  if (!versions.length)
    return [
      `no version of ${name} was read at the base commit: whether the alerts held it is not known`,
    ]
  return alerts
    .filter((a) => !versions.some((v) => eco.inRange(v, a.vulnerable_range)))
    .map(
      (a) =>
        `alert #${a.number}: its vulnerable range ${a.vulnerable_range} holds none of the versions the base commit resolves (${versions.join(', ')}): the alert may be stale`,
    )
}

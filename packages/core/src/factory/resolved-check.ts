import type { AlertRow } from './dependabot.js'
import { compareVersions, githubRangeToSemver, inVulnerableRange } from './npm-versions.js'
import { looksFixed, type RegistryFacts, type ResolvedReading } from './registry-facts.js'
import { RESOLVED } from './verify-text.js'

/**
 * The resolved-version check of a dependency task (#138): after the lockfile step, the version(s)
 * the lockfile at the new head resolves the package to, against the alerts' vulnerable ranges and
 * the registry facts read at the task's base. It fails closed: a version inside a vulnerable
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
}

/** the check applies to a Dependabot task whose alerts are all npm */
export const checksResolved = (source: string, alerts: AlertRow[]) =>
  source === 'dependabot' && alerts.length > 0 && alerts.every((a) => a.ecosystem === 'npm')

const skipped = (why: string): ResolvedCheck => ({
  status: 'skipped',
  lines: [`resolved-version check skipped: ${why}`],
})

const READS = 'pnpm-lock.yaml, package-lock.json (v2/v3), yarn.lock and bun.lock'

export function checkResolved(input: {
  /** the task's alerts, their ranges fetched again where the stored one was missing or unreadable */
  alerts: AlertRow[]
  /** the registry facts read at the task's current base; null = none */
  facts: RegistryFacts | null
  /** the lockfiles at the new head */
  head: ResolvedReading
  /** the versions the base commit resolves the package to, and where */
  base: { version: string; from: string }[]
}): ResolvedCheck {
  const { alerts, facts, head, base } = input
  const first = alerts[0]
  if (!first) return skipped('the task names no Dependabot alert')
  const name = first.package
  if (alerts.some((a) => a.package !== name))
    return skipped('the alerts of the task are of more than one package')
  const readable = (a: AlertRow): a is AlertRow & { vulnerable_range: string } =>
    a.vulnerable_range !== null && githubRangeToSemver(a.vulnerable_range) !== null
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
  const covered = facts?.resolved[0]
  const unknown = !facts
    ? 'no registry facts, so not checked for deprecation'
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
        .filter((a) => inVulnerableRange(v, a.vulnerable_range))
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
      ...(!unknown && covered && compareVersions(v, covered) < 0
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

  if (!bad.length && !unranged.length && !head.unreadable.length && !unlocked)
    return { status: 'pass', lines }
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
    : 'a version that is neither deprecated nor inside a vulnerable range of the alerts'
  const advice = [
    ...(unranged.length
      ? [
          `The vulnerable range of ${unranged.map((a) => `alert #${a.number}`).join(', ')} is not known, so no version of ${name} can be shown to be outside it. A human decides: check the alert on GitHub, then verify again or accept the change.`,
        ]
      : []),
    ...(head.unreadable.length || unlocked
      ? [
          `The factory reads ${READS}. A lockfile it cannot read cannot show which version of ${name} resolves, so the change cannot pass this check.`,
        ]
      : []),
    ...(bad.length && !unranged.length
      ? [
          `A version inside a vulnerable range of the alerts, or a deprecated version the change brings in, is not allowed. Change what the manifest asks for so that ${name} resolves to ${to}; the factory writes the lockfile again after your next commit.`,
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
  return { status: 'fail', lines, message }
}

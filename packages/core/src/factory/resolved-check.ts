import type { AlertRow } from './dependabot.js'
import { compareVersions, githubRangeToSemver, inVulnerableRange } from './npm-versions.js'
import { looksFixed, type RegistryFacts } from './registry-facts.js'
import { RESOLVED } from './verify-text.js'

/**
 * The resolved-version check of a dependency task (#138): after the lockfile step, the version(s)
 * the lockfile at the new head resolves the package to, against the alerts' vulnerable ranges and
 * the registry facts read before the run. A deprecated version, or one inside a vulnerable range,
 * fails verification; an allowed version other than the target passes with a note. Pure: the
 * caller reads the lockfiles and the stored rows.
 */
export interface ResolvedCheck {
  /** `skipped` = nothing could be checked (the lines say why) */
  status: 'pass' | 'fail' | 'skipped'
  /** the result in words, one line per resolved version or skipped part */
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

export function checkResolved(
  alerts: AlertRow[],
  /** the registry facts recorded for the task; null = none (deprecation is then not known) */
  facts: RegistryFacts | null,
  /** the versions the lockfile(s) at the new head resolve the package to, and where */
  found: { version: string; from: string }[],
): ResolvedCheck {
  const first = alerts[0]
  if (!first) return skipped('the task names no Dependabot alert')
  const name = first.package
  if (alerts.some((a) => a.package !== name))
    return skipped('the alerts of the task are of more than one package')
  const ranged = alerts.filter(
    (a): a is AlertRow & { vulnerable_range: string } =>
      a.vulnerable_range !== null && githubRangeToSemver(a.vulnerable_range) !== null,
  )
  const why = (a: AlertRow) =>
    a.vulnerable_range === null
      ? 'no stored vulnerable range'
      : `its vulnerable range cannot be read: ${a.vulnerable_range}`
  const unranged = alerts.filter((a) => !ranged.some((r) => r === a))
  if (!ranged.length)
    return skipped(unranged.map((a) => `alert #${a.number}: ${why(a)}`).join('; '))
  const manifests = [...new Set(alerts.map((a) => a.manifest))].sort()
  const versions = [...new Set(found.map((f) => f.version))].sort(compareVersions)
  if (!versions.length)
    return skipped(`no version of ${name} found at the new head in ${manifests.join(', ')}`)

  const targets = (facts?.targets ?? []).flatMap((t) => (t.target ? [t.target.version] : []))
  // the full set the registry named; facts recorded before it was kept have the listed ones only
  const deprecated = new Set(facts?.allDeprecated ?? facts?.deprecated ?? [])
  const unknown = !facts
    ? 'no registry facts, so not checked for deprecation'
    : !facts.allDeprecated && looksFixed(facts)
      ? 'the registry was not read, so not checked for deprecation'
      : null
  const partial =
    facts && !facts.allDeprecated && !looksFixed(facts)
      ? ' (deprecation checked against the listed deprecated versions only: registry facts from before the full list was kept)'
      : ''
  const bad: string[] = []
  const lines = versions.map((v) => {
    const reasons = [
      ...(deprecated.has(v) ? ['deprecated on the registry'] : []),
      ...ranged
        .filter((a) => inVulnerableRange(v, a.vulnerable_range))
        .map((a) => `inside the vulnerable range ${a.vulnerable_range} of alert #${a.number}`),
    ]
    if (reasons.length) {
      bad.push(v)
      return `resolved ${name} ${v}: not allowed (${reasons.join('; ')})`
    }
    if (unknown) return `resolved ${name} ${v}: allowed (outside the vulnerable ranges; ${unknown})`
    if (targets.includes(v)) return `resolved ${name} ${v}: allowed (target)${partial}`
    if (!targets.length) return `resolved ${name} ${v}: allowed${partial}`
    return `resolved ${name} ${v}: allowed, not the target (target: ${targets.join(', ')})${partial}`
  })
  lines.push(
    ...unranged.map((a) => `resolved-version check of alert #${a.number} skipped: ${why(a)}`),
  )
  if (!bad.length) return { status: 'pass', lines }
  const to = targets.length
    ? `the target (${targets.join(', ')}) or another allowed version from the task's registry facts`
    : 'a version that is neither deprecated nor inside a vulnerable range of the alerts'
  const message = [
    `verification failed: ${name} resolved to ${bad.join(', ')}, which is not allowed`,
    '',
    RESOLVED,
    ...lines.map((l) => `- ${l}`),
    '',
    `A deprecated version, or one inside a vulnerable range of the alerts, is not allowed. Change what the manifest asks for so that ${name} resolves to ${to}; the factory writes the lockfile again after your next commit.`,
  ].join('\n')
  return { status: 'fail', lines, message }
}

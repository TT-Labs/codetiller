import { unproven, type Verification } from './verdict.js'

// headings of the lists under the verdict line (a human and the agent read them; what the
// factory itself needs is in the entry's `verdict`)
const REMOVED = 'No longer run (passed before this change):'
const GONE = 'No longer run, not counted as a failure (replaced in the same file, or accepted):'
const SENSITIVE = 'This change modifies how it is checked:'
const UNPROVEN = 'Added tests that also pass without this change (no evidence for it):'
const BASE_CHECKS = 'Fails with the checks as they were before this change:'
const CHECKS = 'Failed checks (they passed before this change):'
const OUTPUT = 'Output of '
/** the heading of the resolved-version check of a dependency task; the web's status view finds it */
export const RESOLVED = 'Resolved version, checked against the alerts and the registry facts:'

const list = (items: string[], max = 10) => [
  ...items.slice(0, max).map((f) => `- ${f}`),
  ...(items.length > max ? [`- … ${items.length - max} more`] : []),
]

export function verificationSummary(v: Verification): string {
  const base = v.baseChecks && v.baseChecks.status !== 'pass' ? v.baseChecks : null
  const flags = [
    ...(v.gone.length ? ['', GONE, ...list(v.gone)] : []),
    ...(v.sensitive.length ? ['', SENSITIVE, ...list(v.sensitive, 20)] : []),
    ...(unproven(v).length ? ['', UNPROVEN, ...list(unproven(v))] : []),
    ...(v.resolved?.length ? ['', RESOLVED, ...list(v.resolved)] : []),
  ]
  if (v.status === 'error')
    return [`verification error: ${v.error ?? 'test suite produced no report'}`, ...flags].join(
      '\n',
    )
  const known = v.known ? `, ${v.known} already failing at base` : ''
  if (v.status === 'pass')
    return [`verification passed: ${v.total} tests${known}`, ...flags].join('\n')
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
  const what = [
    ...(v.failed.length ? [`${v.failed.length} of ${v.total} tests newly failing`] : []),
    ...(v.removed.length ? [`${count(v.removed.length, 'test', 'tests')} no longer run`] : []),
    ...(v.checks.length ? [`${count(v.checks.length, 'check', 'checks')} failed`] : []),
    ...(base
      ? [
          base.status === 'error'
            ? 'no test report with the checks as they were before this change'
            : `${count(base.failed.length, 'test fails', 'tests fail')} with the checks as they were before this change`,
        ]
      : []),
  ].join(', ')
  return [
    `verification failed: ${what}${known}`,
    ...list(v.failed),
    ...(v.removed.length ? ['', REMOVED, ...list(v.removed)] : []),
    ...(base?.failed.length ? ['', BASE_CHECKS, ...list(base.failed)] : []),
    ...(v.checks.length ? ['', CHECKS, ...list(v.checks.map((c) => c.name))] : []),
    ...flags,
    // what each failed check printed, for whoever fixes it; after the lists, which end here
    ...v.checks.flatMap((c) => ['', `${OUTPUT}${c.name} (the end):`, '```', c.output, '```']),
  ].join('\n')
}

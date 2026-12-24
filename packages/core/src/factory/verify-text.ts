import { baseCheckNames, type Proof, unproven, unstableName, type Verification } from './verdict.js'

// headings of the lists under the verdict line (a human and the agent read them; what the
// factory itself needs is in the entry's `verdict`)
const REMOVED = 'No longer run (passed before this change):'
const GONE = 'No longer run, not counted as a failure (replaced in the same file, or accepted):'
const SENSITIVE = 'This change modifies how it is checked:'
const UNPROVEN = 'Added tests that also pass without this change (no evidence for it):'
const BASE_CHECKS = 'Fails with the checks as they were before this change:'
const CHECKS = 'Failed checks (they passed before this change):'
/** known-unstable tests that failed and also passed, with `verify.unstable: report` */
export const UNSTABLE =
  'Known unstable, not counted (they failed and passed again; verify.unstable: report):'
const OUTPUT = 'Output of '
/** the heading of the resolved-version check of a dependency task; the web's status view finds it */
export const RESOLVED = 'Resolved version, checked against the alerts and the registry facts:'

/** the proof line of a security task's verdict (#84); the web's status view may find it */
export const PROOF = 'Proof:'

/** the line that says whether the change proves the fix, by the kind of task */
export function proofLine(proof: Proof, source: string): string | null {
  if (proof === 'not_applicable') return null
  const why =
    source === 'dependabot'
      ? proof === 'proven'
        ? 'the resolved-version check passed'
        : 'the resolved-version check did not pass'
      : proof === 'proven'
        ? 'an added test fails without this change and passes with it'
        : 'no added test fails without this change and passes with it'
  return `${PROOF} ${proof} (${why})`
}

const list = (items: string[], max = 10) => [
  ...items.slice(0, max).map((f) => `- ${f}`),
  ...(items.length > max ? [`- … ${items.length - max} more`] : []),
]

/** `source` = the task's source: what a {@link Verification.proof} line says depends on it */
export function verificationSummary(v: Verification, source = ''): string {
  const base = v.baseChecks && v.baseChecks.status !== 'pass' ? v.baseChecks : null
  const proof = v.proof ? proofLine(v.proof, source) : null
  const apart = (v.unstable ?? []).filter((u) => !u.counted)
  const flags = [
    ...(proof ? ['', proof] : []),
    ...(apart.length ? ['', UNSTABLE, ...list(apart.map(unstableName))] : []),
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
  // a failing test known to be unstable says so where it is named. Keyed by id alone, not by
  // suite and id: `failed` holds ids only, so the same id failing in another suite reads as one
  const counted = new Map(
    (v.unstable ?? []).filter((u) => u.counted).map((u) => [u.id, unstableName(u)]),
  )
  const flaky = v.failed.filter((id) => counted.has(id)).length
  const failing = ({ failed, checks }: NonNullable<Verification['baseChecks']>) => {
    const parts = [
      ...(failed.length || !checks.length ? [count(failed.length, 'test', 'tests')] : []),
      ...(checks.length ? [count(checks.length, 'check', 'checks')] : []),
    ]
    return `${parts.join(' and ')} ${failed.length + checks.length === 1 ? 'fails' : 'fail'}`
  }
  const what = [
    ...(v.failed.length
      ? [
          `${v.failed.length} of ${v.total} tests newly failing${flaky ? ` (${flaky} known unstable)` : ''}`,
        ]
      : []),
    ...(v.removed.length ? [`${count(v.removed.length, 'test', 'tests')} no longer run`] : []),
    ...(v.checks.length ? [`${count(v.checks.length, 'check', 'checks')} failed`] : []),
    ...(base
      ? [
          base.status === 'error'
            ? 'no test report with the checks as they were before this change'
            : `${failing(base)} with the checks as they were before this change`,
        ]
      : []),
  ].join(', ')
  return [
    `verification failed: ${what}${known}`,
    ...list(v.failed.map((id) => counted.get(id) ?? id)),
    ...(v.removed.length ? ['', REMOVED, ...list(v.removed)] : []),
    ...(base && baseCheckNames(base).length
      ? ['', BASE_CHECKS, ...list(baseCheckNames(base))]
      : []),
    ...(v.checks.length ? ['', CHECKS, ...list(v.checks.map((c) => c.name))] : []),
    ...flags,
    // what each failed check printed, for whoever fixes it; after the lists, which end here
    ...v.checks.flatMap((c) => ['', `${OUTPUT}${c.name} (the end):`, '```', c.output, '```']),
    // (not twice when a check that fails either way printed the same)
    ...(base?.checks ?? [])
      .filter((c) => !v.checks.some((o) => o.name === c.name && o.output === c.output))
      .flatMap((c) => [
        '',
        `${OUTPUT}${c.name} with the checks as they were before this change (the end):`,
        '```',
        c.output,
        '```',
      ]),
  ].join('\n')
}

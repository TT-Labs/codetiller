import { backsCriterion, type Verification } from './verdict.js'

/**
 * Verdict of a timeline `verification` entry, read back from the text {@link verificationSummary}
 * and the factory write (events store text only). `none` = no verdict: skipped or unrecognised.
 */
export function verificationVerdict(text: string | null): Verification['status'] | 'none' {
  if (text?.startsWith('verification passed')) return 'pass'
  if (text?.startsWith('verification failed')) return 'fail'
  if (text?.startsWith('verification error')) return 'error'
  return 'none'
}

// headings of the lists under the verdict line; the UI and the PR read the text back by them
const REMOVED = 'No longer run (passed before this change):'
const GONE = 'No longer run, not counted as a failure (replaced in the same file, or accepted):'
const SENSITIVE = 'This change modifies how it is checked:'
const UNPROVEN = 'Added tests that also pass without this change (no evidence for it):'
const BASE_CHECKS = 'Fails with the checks as they were before this change:'
const CHECKS = 'Failed checks (they passed before this change):'
const OUTPUT = 'Output of '

const list = (items: string[], max = 10) => [
  ...items.slice(0, max).map((f) => `- ${f}`),
  ...(items.length > max ? [`- … ${items.length - max} more`] : []),
]

/** ids of the added tests that pass against the base code */
const unproven = (v: Verification) =>
  v.tests
    .filter((t) => !backsCriterion(t))
    .map((t) => `${t.suite === 'main' ? '' : `${t.suite}: `}${t.id}`)

export function verificationSummary(v: Verification): string {
  const base = v.baseChecks && v.baseChecks.status !== 'pass' ? v.baseChecks : null
  const flags = [
    ...(v.gone.length ? ['', GONE, ...list(v.gone)] : []),
    ...(v.sensitive.length ? ['', SENSITIVE, ...list(v.sensitive, 20)] : []),
    ...(unproven(v).length ? ['', UNPROVEN, ...list(unproven(v))] : []),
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

/** The lists of a verification text, as {@link verificationSummary} wrote them. */
export function verificationDetails(text: string | null) {
  const out = {
    failing: [] as string[],
    removed: [] as string[],
    gone: [] as string[],
    sensitive: [] as string[],
    unproven: [] as string[],
    baseChecks: [] as string[],
    checks: [] as string[],
  }
  let into: string[] | null = out.failing
  for (const line of (text ?? '').split('\n').slice(1)) {
    if (line === REMOVED) into = out.removed
    else if (line === GONE) into = out.gone
    else if (line === SENSITIVE) into = out.sensitive
    else if (line === UNPROVEN) into = out.unproven
    else if (line === BASE_CHECKS) into = out.baseChecks
    else if (line === CHECKS) into = out.checks
    // what a check printed is not a list, whatever its lines start with
    else if (line.startsWith(OUTPUT)) into = null
    else if (line.startsWith('- ')) into?.push(line.slice(2))
  }
  return out
}

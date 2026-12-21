import { type ProofDeps, type ProofOutcome, type ProofResult, proveFindings } from './proof.js'
import type { StoredProof, StoredProofCheck, StoredReview } from './pulls.js'
import {
  fenced,
  numberedFindings,
  orderedFindings,
  type ProvenTest,
  type Reader,
  type ReviewFinding,
  type ReviewReport,
  readerName,
} from './review.js'

/*
 * A proven finding in the fix round (`review.prove_after_fix`): its test goes to the agent with
 * the finding, and on the head of the run that answers it the factory runs the test again, as the
 * reader's tests ran (`proof.ts`: a fresh export, a fresh container, no network, no credentials).
 * A test that passes there closes the finding; one that does not keeps it open whatever the
 * agent's summary says, and an open proven finding holds back the merge decision. The agent may
 * refuse a test (`Refuse test <path>: <reason>`): the finding stays open, and the refusal and the
 * test go to the human.
 */

const same = (a: ReviewFinding, b: ReviewFinding) => JSON.stringify(a) === JSON.stringify(b)

/** the number (1-based, concerns first, as `sent` keeps them) of `report.findings[index]` */
export function findingNumber(report: ReviewReport, index: number): number | undefined {
  const f = report.findings[index]
  if (!f) return undefined
  const n = orderedFindings(report).indexOf(f)
  return n < 0 ? undefined : n + 1
}

/** was the finding a proof is of sent to the agent from its reading? */
export const wasSent = (reading: StoredReview, proof: StoredProof): boolean => {
  if (!reading.report || !reading.sent?.length) return false
  const n = findingNumber(reading.report, proof.finding)
  return n !== undefined && reading.sent.includes(n)
}

/**
 * The proven tests of `findings` (findings of `report`, matched by value: the reading may have
 * been read back from the store), each with the finding object it goes under. A proof without
 * its test kept is left out.
 */
export function provenTests(
  report: ReviewReport,
  proofs: StoredProof[],
  findings: ReviewFinding[],
): ProvenTest[] {
  const used = new Set<number>()
  return findings.flatMap((f) => {
    const i = report.findings.findIndex((x, j) => !used.has(j) && (x === f || same(x, f)))
    if (i < 0) return []
    used.add(i)
    const p = proofs.find((x) => x.finding === i && x.state === 'proven')
    if (!p || p.test_content === null) return []
    return [
      {
        finding: f,
        test: p.test_path,
        test_name: p.test_name,
        detail: p.detail ?? '',
        content: p.test_content,
      },
    ]
  })
}

/** A proven finding with its reading: what is run again, or what is open. */
export interface ProvenFinding {
  proof: StoredProof
  reader: Reader
  /** the finding's title, as the reader wrote it */
  title: string
}

const titleOf = (reading: StoredReview, proof: StoredProof) =>
  reading.report?.findings[proof.finding]?.title ?? `finding ${proof.finding + 1}`

/** what a proof's test did when it ran again on `head`; undefined = it did not run there */
const checkAt = (
  checks: Pick<StoredProofCheck, 'run_id' | 'finding' | 'head' | 'outcome'>[],
  p: StoredProof,
  head: string,
) => checks.find((c) => c.run_id === p.run_id && c.finding === p.finding && c.head === head)

/**
 * Which proven findings outlive the reading they are of. `afterFix` (`review.prove_after_fix`):
 * off, none does, as no test runs again past its reading; a finding counts at its reading's head
 * only. `everyHead` (`review.prove_every_head`), with `afterFix` on: `true`, every one, sent to
 * the agent or not; `false`, only those sent to it.
 */
export interface ProvenRules {
  afterFix: boolean
  everyHead: boolean
}

/** does `p` stay with the task past its own reading's head? */
const carried = (reading: StoredReview, p: StoredProof, rules: ProvenRules) =>
  rules.afterFix && (rules.everyHead || wasSent(reading, p))

/**
 * The proven findings whose test runs again at `head`: of a reading of another commit, not run at
 * `head` already, and carried past their reading (`rules`: every one, or those sent to the agent).
 * A pass on an earlier head does not spare it: a later change can bring the failure back, so
 * every new head runs every such test.
 */
export function toRecheck(
  readings: StoredReview[],
  proofs: StoredProof[],
  checks: Pick<StoredProofCheck, 'run_id' | 'finding' | 'head' | 'outcome'>[],
  head: string,
  rules: ProvenRules,
): ProvenFinding[] {
  return proofs.flatMap((p) => {
    const reading = readings.find((r) => r.run_id === p.run_id)
    if (!reading || p.state !== 'proven' || reading.head === head) return []
    if (checkAt(checks, p, head) || !carried(reading, p, rules)) return []
    return [{ proof: p, reader: reading.reader, title: titleOf(reading, p) }]
  })
}

/**
 * The proven findings open at `head`: one a reading of `head` proved, and one carried past its
 * reading (`rules`: every one, or only one sent to the agent) whose test did not pass when it ran
 * again on `head` itself (it failed there, or it never ran there: fails closed). A pass on another
 * head says nothing of this one. With `everyHead` off, a proven finding that was not sent belongs
 * to the reading it is of, which a later reading replaces; with `afterFix` off, every one does.
 */
export function openProven(
  readings: StoredReview[],
  proofs: StoredProof[],
  checks: Pick<StoredProofCheck, 'run_id' | 'finding' | 'head' | 'outcome'>[],
  head: string,
  rules: ProvenRules,
): ProvenFinding[] {
  return proofs.flatMap((p) => {
    const reading = readings.find((r) => r.run_id === p.run_id)
    if (!reading || p.state !== 'proven') return []
    const open =
      reading.head === head ||
      (carried(reading, p, rules) && checkAt(checks, p, head)?.outcome !== 'passed')
    return open ? [{ proof: p, reader: reading.reader, title: titleOf(reading, p) }] : []
  })
}

/** What a proven test did on the head that answers its finding. */
export interface Rechecked extends ProvenFinding {
  outcome: ProofOutcome
  detail: string
  /** the agent's refusal of the test in this run's summary; undefined = none */
  refusal?: string
}

/**
 * Where the reader's test is put to run again when the head has a file at its path already (the
 * agent adopted it, or wrote its own): beside it, under a name of the same kind of test file.
 */
export function besidePath(path: string): string {
  const js = /\.(test|spec)\.([cm]?[jt]sx?)$/.exec(path)
  if (js) return `${path.slice(0, js.index)}.tiller-proof${js[0]}`
  const suffix = /_test\.(go|py)$/.exec(path)
  if (suffix) return `${path.slice(0, suffix.index)}_tiller_proof${suffix[0]}`
  const ext = /\.[A-Za-z0-9]+$/.exec(path)
  if (ext) return `${path.slice(0, ext.index)}_tiller_proof${ext[0]}`
  return `${path}_tiller_proof`
}

/**
 * Run each of `checks` again at `head`, unchanged: the test as the reader wrote it, alone, as
 * `proveFindings` runs a reader's tests, each file in a run of its own, a pass counting only when
 * the runner's exit code agrees (`rerun`). A test the agent adopted unchanged at its own path is run where it is, once the file
 * in the export is checked to be that test; where the head has another file at the path, the
 * reader's test runs beside it ({@link besidePath}). `refusals`: the agent's, by test path.
 */
export async function recheckProofs(
  deps: ProofDeps,
  head: string,
  checks: ProvenFinding[],
  refusals: Map<string, string> = new Map(),
): Promise<{ results: Rechecked[]; log: string }> {
  const done = new Map<ProvenFinding, Pick<Rechecked, 'outcome' | 'detail'>>()
  /**
   * what goes to `proveFindings`: one run per test file (and content), so that the runner's exit
   * code, which a pass needs, speaks of that file alone; findings whose tests share a file share
   * the run, and a failure of one keeps the others open too
   */
  const batches: {
    path: string
    content: string
    check: ProvenFinding
    /** the head has this very test at its path: run there */
    present: boolean
  }[][] = []
  for (const c of checks) {
    const { test_path: path, test_content: content } = c.proof
    if (content === null) {
      done.set(c, { outcome: 'not_run', detail: 'the test as the reader wrote it is not kept' })
      continue
    }
    const atHead = await deps.repo.git(['show', `${head}:${path}`]).catch(() => undefined)
    const present = atHead !== undefined && atHead.trimEnd() === content.trimEnd()
    const run = atHead === undefined || present ? path : besidePath(path)
    const batch = batches.find((b) =>
      b.every((x) => x.path === run && x.content === content && x.present === present),
    )
    const entry = { path: run, content, check: c, present }
    if (batch) batch.push(entry)
    else batches.push([entry])
  }
  let log = ''
  for (const batch of batches) {
    const findings = batch.map(
      (b): ReviewFinding => ({
        kind: 'quality',
        weight: 'change',
        file: '',
        title: b.check.title,
        detail: '',
        scenario: undefined,
        test: b.path,
        ...(b.check.proof.test_name ? { test_name: b.check.proof.test_name } : {}),
        ...(b.check.proof.assertion ? { assertion: b.check.proof.assertion } : {}),
      }),
    )
    const files = [...new Map(batch.map((b) => [b.path, b])).values()].map((b) => ({
      path: b.path,
      content: b.content,
    }))
    const present = new Set(batch.filter((b) => b.present).map((b) => b.path))
    const proved = await proveFindings(deps, head, files, findings, { rerun: true, present }).catch(
      (e: Error): { results: ProofResult[]; log: string } => ({
        log: `the test run could not be made: ${e.message}\n`,
        results: batch.map((b, finding) => ({
          finding,
          test: b.path,
          test_name: b.check.proof.test_name,
          assertion: b.check.proof.assertion,
          state: 'claimed',
          reason: 'no_report',
          outcome: 'no_report',
          detail: `the test run could not be made: ${e.message.slice(0, 300)}`,
        })),
      }),
    )
    log += proved.log
    for (const [i, b] of batch.entries()) {
      const r = proved.results.find((x) => x.finding === i)
      const beside = b.path !== b.check.proof.test_path ? ` (run as ${b.path})` : ''
      done.set(
        b.check,
        r
          ? { outcome: r.outcome, detail: `${r.detail}${beside}` }
          : { outcome: 'not_run', detail: 'the test was not run' },
      )
    }
  }
  return {
    results: checks.map((c) => {
      const refusal = refusals.get(c.proof.test_path)
      return {
        ...c,
        ...(done.get(c) ?? { outcome: 'not_run' as const, detail: 'the test was not run' }),
        ...(refusal ? { refusal } : {}),
      }
    }),
    log,
  }
}

const oneLine = (s: string, max = 300) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

const testOf = (p: Pick<StoredProof, 'test_path' | 'test_name'>) =>
  `\`${p.test_path}\`${p.test_name ? ` › \`${p.test_name}\`` : ''}`

/** a refused test: the agent's reason and the test as the reader wrote it */
export function refusalText(f: ProvenFinding, refusal: string): string {
  return [
    `The agent refused the test of the ${readerName(f.reader)}'s proven finding "${f.title}", ${testOf(f.proof)}: ${refusal}`,
    '',
    'The finding stays open while the test fails. The test, as the reader wrote it:',
    '',
    fenced(f.proof.test_content ?? '(not kept)', f.proof.test_path),
  ].join('\n')
}

/** The timeline's entry for the proven tests run again at `head`, refusals with their test. */
export function recheckedText(head: string, results: Rechecked[]): string {
  const closed = results.filter((r) => r.outcome === 'passed').length
  const open = results.length - closed
  const lines = results.map((r) => {
    const what =
      r.outcome === 'passed'
        ? 'passes: closed'
        : `${r.outcome === 'failed' ? 'still fails' : `did not pass (${r.outcome})`}: stays open`
    return `- [${readerName(r.reader)}] ${r.title}: test ${testOf(r.proof)} ${what}${r.outcome === 'passed' ? '' : ` (${oneLine(r.detail)})`}`
  })
  const refused = results.flatMap((r) => (r.refusal ? ['', refusalText(r, r.refusal)] : []))
  return [
    `proven findings checked again on ${head.slice(0, 7)}: ${closed} closed, ${open} open`,
    ...lines,
    ...refused,
  ].join('\n')
}

/**
 * The pull request's section on proven findings that are still open after their test ran again
 * (the caller picks them): each with its test, and where the agent refused the test, its reason
 * and the test. Empty when there is none.
 */
export function provenSection(open: ProvenFinding[]): string {
  if (!open.length) return ''
  const out = [
    '## Proven findings still open',
    '',
    'A reader proved these findings with a test that failed on the branch. The factory ran each test again, unchanged, on a later commit: it did not pass. Each stays open, and holds back the merge decision, until its test passes on a later head; a human may decide otherwise.',
  ]
  for (const f of open) {
    out.push('', `- [${readerName(f.reader)}] ${f.title}: test ${testOf(f.proof)}`)
    if (f.proof.refusal) out.push('', refusalText(f, f.proof.refusal))
  }
  return out.join('\n')
}

/** A reading's proof of one finding as the task page and `tiller task review --findings` show it. */
export interface ProofStatus {
  /** the finding's place in the reading's report (0-based, as the reader wrote them) */
  finding: number
  state: StoredProof['state']
  test_path: string
  test_name: string | null
  /** why it is not proven; null when it is */
  reason: StoredProof['reason']
  /** what was seen on the branch (the failure message, the refusal, the runner's end) */
  detail: string | null
  result_on_branch: ProofOutcome
  /** what the test did when it ran again after a fix; null = not run yet */
  result_after_fix: ProofOutcome | null
  /** the commit `result_after_fix` is of; null = not run yet */
  after_fix_head: string | null
  /** the agent's reason for refusing the test; null = not refused */
  refusal: string | null
  /** proven and still open at `head`, as the merge decision counts it ({@link openProven}) */
  open: boolean
}

/**
 * The proofs of `reading`, by finding, each with whether it is open at `head` (the task's head;
 * the reading's own when the task has none). `readings`, `proofs`, `checks`: all of the task's.
 */
export function proofStatus(
  reading: StoredReview,
  readings: StoredReview[],
  proofs: StoredProof[],
  checks: Pick<StoredProofCheck, 'run_id' | 'finding' | 'head' | 'outcome'>[],
  head: string,
  rules: ProvenRules,
): ProofStatus[] {
  const open = openProven(readings, proofs, checks, head, rules).map((f) => f.proof)
  return proofs
    .filter((p) => p.run_id === reading.run_id)
    .sort((a, b) => a.finding - b.finding)
    .map((p) => ({
      finding: p.finding,
      state: p.state,
      test_path: p.test_path,
      test_name: p.test_name,
      reason: p.reason,
      detail: p.detail,
      result_on_branch: p.result_on_branch,
      result_after_fix: p.result_after_fix,
      after_fix_head: p.after_fix_head,
      refusal: p.refusal,
      open: open.some((o) => o.run_id === p.run_id && o.finding === p.finding),
    }))
}

/**
 * A reading's findings, numbered as `numberedFindings` numbers them, each with its proof under
 * it: proven (open or fixed) or claimed, the test, what it did on the branch and after the fix.
 * Without any proof (the reading did not prove) the findings alone.
 */
export function proofStatusLines(report: ReviewReport, proofs: ProofStatus[]): string[] {
  const numbered = numberedFindings(report)
  if (!proofs.length) return numbered
  return orderedFindings(report).flatMap((f, i) => {
    const p = proofs.find((x) => x.finding === report.findings.indexOf(f))
    const line = numbered[i] as string
    if (!p) return [line, '   claimed: no test, a claim in words']
    const state =
      p.state !== 'proven'
        ? 'claimed'
        : p.open
          ? 'proven, still open'
          : p.result_after_fix === 'passed'
            ? 'proven, fixed'
            : 'proven'
    const why = p.reason ? ` (${p.reason})` : ''
    const after = p.result_after_fix
      ? `${p.result_after_fix}${p.after_fix_head ? ` at ${p.after_fix_head.slice(0, 7)}` : ''}`
      : 'not run yet'
    return [
      line,
      `   ${state}: test ${testOf(p)}`,
      `   on the branch: ${p.result_on_branch}${why}${p.detail ? `: ${oneLine(p.detail, 400)}` : ''}`,
      `   after the fix: ${after}`,
      ...(p.refusal ? [`   refused by the agent: ${oneLine(p.refusal, 400)}`] : []),
    ]
  })
}

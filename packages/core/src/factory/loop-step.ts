import { UserError } from '../util/errors.js'
import type { FactoryBase } from './base.js'
import type { FactoryDeps } from './deps.js'
import type { WorkItems } from './items.js'
import type { EventCause, WorkItem, WorkRun } from './model.js'
import type { Readers } from './readers.js'
import {
  findingIds,
  findingsMessage,
  parseRefusals,
  pickFindings,
  provesAfterFix,
  REVIEW_DEFAULTS,
  type Reader,
  type ReviewFinding,
  type ReviewLevel,
  type ReviewSettings,
  readerName,
  roundCost,
  roundFindings,
  sendsDeep,
  sentFindings,
} from './review.js'
import {
  answeredOutcome,
  type Candidate,
  countsNow,
  expectedRoundCost,
  loopSection,
  nextRound,
  parseFindingAnswers,
  raisedIn,
  rowsOf,
  stopText,
} from './review-loop.js'

/** `{ [key]: value }`, or nothing when the value is undefined */
const optional = <K extends string, V>(key: K, value: V | undefined) =>
  (value === undefined ? {} : { [key]: value }) as { [P in K]?: V }

/**
 * how the timeline says findings a person sent (not a round: not counted, not capped); the entry
 * carries its cause (`findings_by_hand`), which is what tells it
 */
const SENT_BY_HAND = 'findings of the second reader sent to the agent by hand'
/**
 * the same for the deep reader's findings (`review.deep_send`, cause `deep_findings_by_hand`): not
 * a round of the second reader, so the run that answers them is read in full
 * (`answersSentFindings` does not count it)
 */
const DEEP_SENT_BY_HAND = 'findings of the deep reader sent to the agent by hand'

/**
 * The review loop around the agent, on the task: which findings of the readers (`readers.ts`) go
 * back to it, what became of those sent, and why the loop stops. The rules are `review-loop.ts`'s.
 */
export class LoopStep {
  private readonly deps: FactoryDeps
  private readonly items: WorkItems

  constructor(
    private readonly base: FactoryBase,
    private readonly readers: Readers,
  ) {
    this.deps = base.deps
    this.items = base.items
  }

  /**
   * Findings of the task's latest reading of `reader` (the second reader's unless said) a person
   * chose to send to the agent (`which`: by number, concerns first, or `all`, `concerns`, `notes`),
   * as the agent's message and the timeline's line; `Factory.sendReview` queues them. Refused: the
   * deep reader's with `review.deep_send` off; no findings; `reading` (the run id of the reading
   * the person saw) is not the latest; the reading is of another commit than the branch's `head`
   * (the agent committed after it, and may have worked on them already).
   */
  async findingsToSend(
    id: string,
    which: 'all' | ReviewLevel | number[],
    opts: { reading: string; head: string; person?: string; reader?: Reader },
  ): Promise<{
    message: string
    note: string
    cause: EventCause
    reading: string
    sent: number[]
  }> {
    const reader = opts.reader ?? 'second'
    const name = readerName(reader)
    const item = this.items.get(id)
    const settings = item
      ? await this.readers.reviewFor(item).catch(() => this.readers.operatorReviewFor(item))
      : (this.deps.review ?? REVIEW_DEFAULTS)
    if (reader === 'deep' && !sendsDeep(settings))
      throw new UserError(
        "the deep reader's findings are not sent by hand here (review.deep_send is off)",
      )
    const reading = this.items.pulls.review(id, reader)
    if (!reading?.report?.findings.length)
      throw new UserError(`the ${name} has no findings on this task`)
    if (opts.reading !== reading.run_id)
      throw new UserError(`the ${name} has read the change again since: look at its new reading`)
    if (reading.head !== opts.head)
      throw new UserError(
        `the ${name} read ${reading.head.slice(0, 7)}, the branch is at ${opts.head.slice(0, 7)} since: its findings may be worked on already`,
      )
    const findings = pickFindings(reading.report, which)
    // a proven finding goes with its test, as in the automatic round
    const proven = provesAfterFix(settings) ? this.readers.provenOf(reading, findings) : []
    const from = { person: opts.person }
    return {
      message:
        reader === 'deep'
          ? findingsMessage([], from, findings, proven)
          : findingsMessage(findings, from, [], proven),
      note: `${reader === 'deep' ? DEEP_SENT_BY_HAND : SENT_BY_HAND}: ${sentFindings(findings)}`,
      cause: reader === 'deep' ? 'deep_findings_by_hand' : 'findings_by_hand',
      reading: reading.run_id,
      sent: findingIds(findings),
    }
  }

  /**
   * The review loop's step at a verified `head` (`review-loop.ts`): which findings go back to the
   * agent as the next round, or why the loop stops. Only with `fix: auto`, for an agent run's
   * change while there is no pull request. A finding counts by `review.counts`; one the agent
   * refused is never sent again; the round limit, the task's budget and a round that changed
   * nothing or failed verification (`halted`, or the last round's state) stop it. Every finding of
   * the readings is kept with what became of it: sent, open (counts, not sent) or a note.
   */
  loop(
    item: WorkItem,
    head: string,
    settings: ReviewSettings,
    read: Awaited<ReturnType<Readers['secondRead']>> | { verdict: 'error'; report: null },
    at: { agentRun: boolean; prOpen: boolean; rounds: number },
    halted: 'no_change' | 'budget' | undefined,
    log: (m: string) => void,
  ): { findings: ReviewFinding[]; deep: ReviewFinding[]; send: Candidate[] } {
    const none = { findings: [], deep: [], send: [] }
    if (!read || !settings.enabled || settings.fix !== 'auto' || !at.agentRun || at.prOpen)
      return none
    const { items } = this
    const loops = items.loops
    // what the level would send on the readers' verdicts, whatever the rounds left
    const all = roundFindings({ ...settings, max_rounds: Number.MAX_SAFE_INTEGER }, read, {
      ...at,
      rounds: 0,
    })
    const readings = {
      second: read.report ? items.pulls.review(item.id) : undefined,
      deep: 'deep' in read && read.deep ? items.pulls.review(item.id, 'deep') : undefined,
    }
    // a finding is proven by a proof of its id, whichever reading of the task made it
    const provenIds = new Set(
      items.pulls
        .itemProofs(item.id)
        .filter((p) => p.state === 'proven')
        .map((p) => p.finding_id),
    )
    // the loop's row of each finding of a reading of this head, if any: the row of its id
    const rows = loops.findings(item.id)
    const rowOf = (reader: Reader, f: ReviewFinding) =>
      readings[reader]?.head === head ? rowsOf(rows, [f])[0] : undefined
    const candidate =
      (reader: Reader) =>
      (f: ReviewFinding): Candidate[] => {
        const reading = readings[reader]
        if (!reading?.report || f.id === undefined) return []
        const row = rowOf(reader, f)
        return [
          {
            reader,
            finding: { ...f, id: f.id },
            reading: reading.run_id,
            proven: provenIds.has(f.id),
            ...(row ? { row } : {}),
          },
        ]
      }
    const candidates = [
      ...all.findings.flatMap(candidate('second')),
      ...all.deep.flatMap(candidate('deep')),
    ]
    const last = loops.rounds(item.id).at(-1)
    const stopped =
      halted ??
      (last?.state === 'no_change' || last?.state === 'verification_failed'
        ? last.state
        : undefined)
    const verdicts = 'verdicts' in read ? read.verdicts : undefined
    const next = nextRound({
      settings,
      candidates,
      rounds: at.rounds,
      spent: loops.spent(item.id),
      expected: expectedRoundCost(loops.roundCosts(item.id), roundCost(settings)),
      ...(stopped ? { halted: stopped } : {}),
      readerFailed: (verdicts?.second ?? read.verdict) === 'error' || verdicts?.deep === 'error',
    })
    const send = 'send' in next ? next.send : []
    // every finding of the readings of this head, with what the loop made of it
    for (const reader of ['second', 'deep'] as const) {
      const reading = readings[reader]
      if (!reading?.report || reading.head !== head) continue
      for (const f of reading.report.findings) {
        const id = f.id
        if (id === undefined) continue
        if (send.some((c) => c.reader === reader && c.finding.id === id)) continue
        const c = candidates.find((x) => x.reader === reader && x.finding.id === id)
        const counted = c !== undefined && countsNow(c, settings)
        // a stored open or refused finding keeps its outcome (`setFinding`)
        loops.setFinding(
          item.id,
          { reader, finding: { ...f, id }, reading: reading.run_id },
          counted
            ? {
                counts: true,
                outcome: 'open',
                reason: 'stop' in next ? `not sent: ${stopText(next.stop)}` : null,
              }
            : { counts: false, outcome: 'note' },
          rowOf(reader, f)?.id,
        )
      }
    }
    if ('stop' in next) {
      // said when it stops, not again by each later delivery that finds it stopped
      const stoppedNow = loops.setStop(item.id, head, next.stop)
      if (stoppedNow && (at.rounds || next.stop !== 'no_findings')) {
        const text = `review loop stopped after ${at.rounds} round${at.rounds === 1 ? '' : 's'}: ${stopText(next.stop)}`
        items.event(item.id, 'factory', 'review', text)
        log(text)
      }
      return none
    }
    return {
      findings: send.filter((c) => c.reader === 'second').map((c) => c.finding),
      deep: send.filter((c) => c.reader === 'deep').map((c) => c.finding),
      send,
    }
  }

  /**
   * The run `run` delivered `head` while a round of the review loop was open: it answered that
   * round. Each finding sent in it is refused (the agent's `Refuse finding <n>` line, or its
   * `Refuse test <path>` of a proven one), fixed or open: a proven one by what its test did when it
   * ran again on `head`, any other by whether the reader's reading of `head` still raises it (a
   * finding of the same id). An unproven one the reader no longer raises is fixed
   * only with the test the agent named, a file of `head` the round added or changed; else it is
   * fixed without a test. Returns `no_change` when the round changed nothing: the loop ends there.
   */
  async answerRound(
    item: WorkItem,
    run: WorkRun,
    head: string,
    summary: string,
    settings: ReviewSettings,
  ): Promise<'no_change' | undefined> {
    const { items } = this
    const round = items.loops.open(item.id)
    if (!round) return undefined
    const state = head === round.head ? 'no_change' : 'answered'
    items.loops.answer(item.id, round.n, run.id, head, state)
    const answers = parseFindingAnswers(summary)
    const testRefusals = parseRefusals(summary)
    const checks = items.pulls.proofChecks(item.id)
    const rechecks = provesAfterFix(settings)
    const repo = this.base.paths.repo(item.id)
    // what the round added or changed (a deleted file is not there at `head`)
    const changed =
      state === 'answered'
        ? new Set(await this.readers.changedPaths(item.id, round.head, head).catch(() => []))
        : new Set<string>()
    const problemOf = async (path: string): Promise<string | undefined> => {
      if (!changed.has(path))
        return `the test the agent named, \`${path}\`, is not added or changed by the round`
      const there = await repo
        .git(['cat-file', '-e', `${head}:${path}`])
        .then(() => true)
        .catch(() => false)
      return there ? undefined : `the test the agent named, \`${path}\`, is not in the head`
    }
    const counted = { fixed: 0, fixed_no_test: 0, refused: 0, open: 0 }
    // a finding's proofs by its id, whichever reading of the task made them
    const allProofs = items.pulls.itemProofs(item.id)
    const headOf = new Map(this.readers.allReadings(item.id).map((r) => [r.run_id, r.head]))
    for (const f of items.loops.sentIn(item.id, round.n)) {
      const proofs = allProofs.filter((p) => p.finding_id === f.finding_id && p.state === 'proven')
      // the one it was sent with (its reading's), else the newest
      const proof = proofs.find((p) => p.run_id === f.reading) ?? proofs.at(-1)
      // passed: every proof of it that ran again on `head` passed, at least one did, and no
      // reading of `head` itself proved it again
      const ran = proofs.flatMap((p) => {
        const c = checks.find(
          (x) => x.run_id === p.run_id && x.finding_id === p.finding_id && x.head === head,
        )
        return c ? [c] : []
      })
      const proofPassed =
        ran.length > 0 &&
        ran.every((c) => c.outcome === 'passed') &&
        !proofs.some((p) => headOf.get(p.run_id) === head)
      const reading = items.pulls.review(item.id, f.reader)
      const now = reading?.head === head ? reading.report : null
      const number = f.number ?? 0
      const refusal =
        answers.refused.get(number) ??
        proofs.map((p) => testRefusals.get(p.test_path)).find((r) => r !== undefined)
      const named = answers.fixed.get(number) ?? null
      // a proven finding is settled by its test where the test ran again (`prove_after_fix`)
      const settledByProof = Boolean(proof && rechecks)
      const o = answeredOutcome({
        ...(refusal ? { refusal } : {}),
        ...(settledByProof ? { proofPassed } : {}),
        ...(now ? { stillRaised: raisedIn(f, now.findings) } : {}),
        ...(settledByProof
          ? {}
          : {
              test: named
                ? { path: named, ...optional('problem', await problemOf(named)) }
                : { path: null },
            }),
      })
      counted[o.outcome]++
      items.loops.setOutcome(f.id, o.outcome, {
        test: o.outcome === 'fixed' ? (named ?? proof?.test_path ?? null) : null,
        reason: o.reason,
      })
    }
    const fixed = counted.fixed + counted.fixed_no_test
    items.event(
      item.id,
      'factory',
      'review',
      `review round ${round.n} answered at ${head.slice(0, 7)}: ${fixed} fixed${counted.fixed_no_test ? ` (${counted.fixed_no_test} without a test)` : ''}, ${counted.refused} refused, ${counted.open} open${state === 'no_change' ? '; the round changed nothing' : ''}`,
      { runId: run.id },
    )
    return state === 'no_change' ? 'no_change' : undefined
  }

  /**
   * The answer to an open round of the review loop ended it before it was read: it failed
   * verification (a human takes over, as after any failed verification), or it left the branch
   * at the base commit (`no_change`). The round's findings stay open, and the loop stops for the
   * task.
   */
  async roundEnded(
    item: WorkItem,
    run: WorkRun,
    why: 'verification_failed' | 'no_change',
    log: (m: string) => void,
  ) {
    const { items } = this
    const round = items.loops.open(item.id)
    if (!round) return
    const head = await this.base.paths
      .repo(item.id)
      .head()
      .catch(() => round.head)
    items.loops.answer(item.id, round.n, run.id, head, why)
    for (const f of items.loops.sentIn(item.id, round.n))
      items.loops.setOutcome(f.id, 'open', {
        reason:
          why === 'no_change'
            ? "the round's answer left no change on the branch"
            : "the round's change failed verification",
      })
    items.loops.setStop(item.id, head, why)
    const text = `review loop stopped after round ${round.n}: ${stopText(why)}${why === 'verification_failed' ? '; a human takes over' : ''}`
    items.event(item.id, 'factory', 'review', text, { runId: run.id })
    log(text)
  }

  /** the pull request's section on the review loop; empty when no round ran and nothing counted */
  loopText(id: string): string {
    const l = this.items.loops.summary(id)
    if (!l || (!l.rounds.length && l.findings.every((f) => f.outcome === 'note'))) return ''
    return loopSection({ ...l, ...(l.stop ? { stop: l.stop } : { stop: undefined }) })
  }

  /** Review rounds that already went back to the agent for this task (`work_review_rounds`). */
  reviewRounds(id: string): number {
    return this.items.loops.rounds(id).length
  }
}

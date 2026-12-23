import type { Db } from '../store/db.js'
import type { ProofOutcome } from './proof.js'
import {
  ANSWER_DASH,
  ANSWER_SEP,
  ANSWER_START,
  answerPath,
  answerWords,
  barePath,
  blocking,
  type Classify,
  type LoopCounts,
  pathLike,
  type Reader,
  type ReviewFinding,
  type ReviewSettings,
  readerName,
} from './review.js'

/*
 * The review loop (`review.fix: auto`): after a passing verification the readers read, the
 * findings that count go back to the agent in one message, the agent fixes each with a test or
 * refuses it, and the answer is verified and read again (a round reading: the round's change
 * against the findings it was sent to answer). It ends when no finding counts, at
 * `review.max_rounds`, at `review.budget_usd` (a round that would cross it does not start, and
 * within a round no reading is made once it is spent), when a round changed nothing, or when a round's
 * verification fails. Rounds, findings and outcomes are kept as data (`work_review_rounds`,
 * `work_review_findings`, `work_review_loops`), never parsed back from the timeline's text.
 */

/** What became of a finding the loop weighed: see `work_review_findings` in schema.sql. */
export type FindingOutcome = 'sent' | 'fixed' | 'fixed_no_test' | 'refused' | 'open' | 'note'
/**
 * `superseded`: no run answered the round before the next one was sent. Only a round the upgrade
 * to schema 13 made from the timeline is ever in it; the loop answers a round before it sends the
 * next.
 */
export type RoundState = 'sent' | 'answered' | 'no_change' | 'verification_failed' | 'superseded'
/** Why the loop stopped (or did not start) at a head. */
export const LOOP_STOPS = [
  'no_findings',
  'max_rounds',
  'budget',
  'no_change',
  'verification_failed',
  'reader_failed',
] as const
export type LoopStop = (typeof LOOP_STOPS)[number]

export interface StoredRound {
  item_id: string
  n: number
  /** the commit read whose findings were sent */
  head: string
  state: RoundState
  /** the agent run that answered; null = none yet */
  run_id: string | null
  /** the head that run delivered; null = none yet */
  answer_head: string | null
  created_at: string
  updated_at: string
  /** the round's `enqueued` entry (work_events.id); null = none recorded */
  event_id: number | null
}

export interface StoredLoopFinding {
  /** the row */
  id: number
  item_id: string
  /** the finding (`work_findings.id`): the row follows it across readings by this id */
  finding_id: number
  /** reader, file and title ({@link titleKey}) */
  key: string
  reader: Reader
  /** `verification` or `quality` for a concern, `note` for a note */
  tag: string
  title: string
  file: string
  line: number | null
  detail: string
  scenario: string | null
  counts: boolean
  outcome: FindingOutcome
  /** the round it was last sent in; null = never sent */
  round: number | null
  /** its number in that round's message; null = never sent */
  number: number | null
  /** the reading it was last seen in */
  reading: string
  /** the test the fix names; null = none */
  test: string | null
  /** the agent's reason for a refusal, or why a finding stays open */
  reason: string | null
  created_at: string
  updated_at: string
}

export interface StoredLoopStop {
  item_id: string
  head: string
  stop: LoopStop
  rounds: number
  cost_usd: number
  at: string
}

/** A round with what it cost: the run that answered it and the readings of the head it delivered. */
export interface RoundCost extends StoredRound {
  run_cost_usd: number
  readings_cost_usd: number
}

/**
 * Reader, file and title, lower-cased with whitespace folded: the words a finding is matched on
 * across readings, with its line. The detail is left out: a round reading appends to it what is
 * still missing.
 */
export const titleKey = (reader: Reader, f: Pick<ReviewFinding, 'file' | 'title'>): string =>
  [reader, f.file.trim(), f.title.replace(/\s+/g, ' ').trim().toLowerCase()].join('\u0000')

/**
 * How far (in lines) a finding of a later reading may be from a stored one and still be the same
 * finding: the round's change moves code, but two findings of the same title a screen apart are two.
 */
export const LINE_SLACK = 10

/** how far a finding is from a stored one; undefined = not the same finding */
function distance(
  row: Pick<StoredLoopFinding, 'key' | 'line'>,
  reader: Reader,
  f: ReviewFinding,
): number | undefined {
  if (row.key !== titleKey(reader, f)) return undefined
  // a line on one side only: nothing tells them apart, the words are the same
  if (row.line === null || f.line === undefined)
    return row.line === (f.line ?? null) ? 0 : LINE_SLACK
  const d = Math.abs(row.line - f.line)
  return d <= LINE_SLACK ? d : undefined
}

/**
 * The stored finding each of a reading's findings is, if any: same reader, file and title, and
 * the line within {@link LINE_SLACK} (the nearest wins). One to one: two findings of a reading are
 * never the same stored one, so two concerns of the same title at lines 3 and 9 stay two. What
 * gives a recorded reading's findings their ids (`finding-ids.ts`); everything after follows
 * the ids.
 */
export function matchFindings<R extends Pick<StoredLoopFinding, 'key' | 'line'>>(
  rows: R[],
  reader: Reader,
  findings: ReviewFinding[],
): (R | undefined)[] {
  const pairs: { i: number; r: number; d: number }[] = []
  for (const [i, f] of findings.entries())
    for (const [r, row] of rows.entries()) {
      const d = distance(row, reader, f)
      if (d !== undefined) pairs.push({ i, r, d })
    }
  pairs.sort((a, b) => a.d - b.d || a.i - b.i || a.r - b.r)
  const out: (R | undefined)[] = findings.map(() => undefined)
  const used = new Set<number>()
  for (const p of pairs) {
    if (out[p.i] !== undefined || used.has(p.r)) continue
    out[p.i] = rows[p.r]
    used.add(p.r)
  }
  return out
}

/**
 * Does a finding start a round? Always with `counts: all` (every finding the level sends). With
 * `evidence`: one a reader proved with a test, one that names a failing case (`scenario`), and a
 * concern by weight where the weight is the evidence the reader is asked for: the deep reader's
 * (adversarial: its `change` is an input that gets past a guard) and any reader's under
 * `classify: weight` (its prompts ask for no failing case).
 */
export const counts = (
  f: ReviewFinding,
  proven: boolean,
  s: { counts: LoopCounts; classify: Classify },
  reader: Reader = 'second',
): boolean =>
  s.counts === 'all' ||
  proven ||
  Boolean(f.scenario) ||
  ((reader === 'deep' || s.classify === 'weight') && blocking(f))

/**
 * The agent's answers to the numbered findings of a round, from its summary: `Fixed finding <n>:
 * <test path>` (the path also in backticks, or left out) and `Refuse finding <n>: <reason>`, each
 * on a line of its own, also as a list item (numbered or not), a quote, in emphasis or in
 * backticks. A path in backticks is the test, whatever words stand around it. A dash stands for
 * the colon only before a fix's test path; a refusal needs its colon. A later line for
 * the same number wins; a refusal wins over a fix of the same number.
 */
export function parseFindingAnswers(summary: string): {
  fixed: Map<number, string | null>
  refused: Map<number, string>
} {
  const fixed = new Map<number, string | null>()
  const refused = new Map<number, string>()
  const fix = new RegExp(
    String.raw`^${ANSWER_START}fix(?:ed)?\s+finding\s+#?(\d+)\b(?:${ANSWER_SEP}(.*)|${ANSWER_DASH}(.*)|[*_\`]*[ \t]*)$`,
    'gim',
  )
  for (const m of summary.matchAll(fix)) {
    const words = answerWords(m[2] ?? m[3] ?? '')
    // in backticks the path is taken as it stands
    const quoted = /`([^`]+)`/.exec(words)?.[1]
    const path = quoted ? answerPath(quoted) : barePath(/\S+/.exec(words)?.[0] ?? '')
    // after a dash only a path makes it an answer: `Fix finding 6 - not yet` is prose
    if (m[3] !== undefined && !pathLike(path)) continue
    fixed.set(Number(m[1]), path || null)
  }
  const refuse = new RegExp(
    String.raw`^${ANSWER_START}refuse(?:d)?\s+finding\s+#?(\d+)\b${ANSWER_SEP}(\S.*)$`,
    'gim',
  )
  for (const m of summary.matchAll(refuse)) refused.set(Number(m[1]), answerWords(m[2] as string))
  return { fixed, refused }
}

/** A finding the readers raised at a head, with where it is from. */
export interface Candidate {
  reader: Reader
  /** the finding, with its id (`ReviewFinding.id`) */
  finding: ReviewFinding & { id: number }
  /** the reading's run id */
  reading: string
  proven: boolean
  /** the loop's row of the same finding id; undefined = the loop has not weighed it yet */
  row?: Pick<StoredLoopFinding, 'id' | 'outcome' | 'counts'>
}

/**
 * What the next round is expected to cost: the mean of the task's earlier rounds (each its write
 * runs and the readings of the head its answer delivered, {@link RoundCost}), or `fallback`
 * (`review.round_cost_usd`) when it has none.
 */
export function expectedRoundCost(
  rounds: Pick<RoundCost, 'run_cost_usd' | 'readings_cost_usd'>[],
  fallback: number,
): number {
  if (!rounds.length) return fallback
  const sum = rounds.reduce((a, r) => a + r.run_cost_usd + r.readings_cost_usd, 0)
  return sum / rounds.length
}

/**
 * Does the loop send another round, or why does it stop? `candidates`: the findings the readers'
 * verdicts and `review.level` would send, each with the stored finding it is: one the agent
 * refused is never sent again, one still open that counted counts again; `rounds`: rounds sent so
 * far; `spent`: what the task's readings and round runs cost; `expected`: what the next round is
 * expected to cost ({@link expectedRoundCost}): a round whose expected cost would take `spent`
 * past `budget_usd` does not start; `halted`: the last round ended the loop, or the budget was
 * spent within this one (a reading left out); `readerFailed`: a reader failed and left nothing to
 * send.
 */
export function nextRound(i: {
  settings: Pick<ReviewSettings, 'counts' | 'classify' | 'max_rounds' | 'budget_usd'>
  candidates: Candidate[]
  rounds: number
  spent: number
  expected: number
  halted?: 'no_change' | 'verification_failed' | 'budget'
  readerFailed?: boolean
}): { send: Candidate[] } | { stop: LoopStop } {
  if (i.halted) return { stop: i.halted }
  const send = i.candidates.filter((c) => c.row?.outcome !== 'refused' && countsNow(c, i.settings))
  if (!send.length) return { stop: i.readerFailed ? 'reader_failed' : 'no_findings' }
  if (i.rounds >= i.settings.max_rounds) return { stop: 'max_rounds' }
  if (i.spent >= i.settings.budget_usd || i.spent + i.expected > i.settings.budget_usd)
    return { stop: 'budget' }
  return { send }
}

/**
 * Does a candidate count now: by itself ({@link counts}), or as a finding that counted before and
 * is still open (a proven one whose test still fails is not proven again by a round reading)?
 */
export const countsNow = (c: Candidate, s: { counts: LoopCounts; classify: Classify }) =>
  counts(c.finding, c.proven, s, c.reader) || Boolean(c.row?.counts && c.row.outcome === 'open')

/**
 * The outcome of a sent finding once the run that answered its round is delivered: refused when
 * the agent refused it (by its number, or the test of a proven one); for a proven one, what its
 * test did when it ran again on the new head; else whether the reader's reading of the new head
 * still raises it. No reading of the new head (the reader failed) = open.
 */
export function answeredOutcome(i: {
  refusal?: string
  /** a proven finding: did its test pass on the new head; undefined = not proven */
  proofPassed?: boolean
  /** the reader's reading of the new head still has it; undefined = no reading */
  stillRaised?: boolean
  /**
   * an unproven finding the reader no longer raises: the test the agent named (`Fixed finding`),
   * and why it does not count as the fix's test (undefined = it is in the head and in the round's
   * change); `path` null = none named
   */
  test?: { path: string | null; problem?: string }
}): { outcome: 'fixed' | 'fixed_no_test' | 'refused' | 'open'; reason: string | null } {
  if (i.refusal) return { outcome: 'refused', reason: i.refusal }
  if (i.proofPassed !== undefined)
    return i.proofPassed
      ? { outcome: 'fixed', reason: null }
      : { outcome: 'open', reason: 'its test still does not pass' }
  if (i.stillRaised === undefined)
    return { outcome: 'open', reason: 'the answer was not read: the reader failed' }
  if (i.stillRaised)
    return { outcome: 'open', reason: 'the reader still raises it after the round' }
  if (!i.test?.path) return { outcome: 'fixed_no_test', reason: 'the agent named no test' }
  return i.test.problem
    ? { outcome: 'fixed_no_test', reason: i.test.problem }
    : { outcome: 'fixed', reason: null }
}

/** why a fixed finding is open again: its proven test failed when it ran again at `head` */
export const reopenReason = (head: string): string =>
  `its proven test fails again at ${head.slice(0, 7)}`

/**
 * Did a re-run give a result of the test itself? `failed` and `passed` did; `no_report` and
 * `not_run` (the run could not be made: sandbox, profile, dependencies, no report) and `errored`
 * (outside the test's call: setup, collection) did not, and reopen nothing.
 */
export const rerunGaveResult = (outcome: ProofOutcome): boolean =>
  outcome === 'passed' || outcome === 'failed'

/**
 * The loop's fixed findings (`fixed`, `fixed_no_test`) that are open again at `head`
 * (`review.reopen_on_failed_rerun`): each whose finding (by its id) has a proven test that ran
 * again at `head` and failed, with the reason. A re-run that gave no result of the test
 * ({@link rerunGaveResult}) reopens nothing: it still holds the merge, as any proof not passed. A finding with several proofs is reopened
 * once, by the first that did not pass; an open, refused or sent finding is left as it is (the
 * round that answers a sent one settles it by the same test).
 */
export function toReopen(
  rows: StoredLoopFinding[],
  rechecked: { finding_id: number; outcome: ProofOutcome }[],
  head: string,
): { row: StoredLoopFinding; reason: string }[] {
  const out: { row: StoredLoopFinding; reason: string }[] = []
  for (const r of rechecked) {
    if (r.outcome !== 'failed') continue
    for (const row of rows)
      if (
        row.finding_id === r.finding_id &&
        (row.outcome === 'fixed' || row.outcome === 'fixed_no_test') &&
        !out.some((o) => o.row.id === row.id)
      )
        out.push({ row, reason: reopenReason(head) })
  }
  return out
}

/** the comment on an open pull request for a finding reopened ({@link toReopen}) */
export const reopenedText = (row: StoredLoopFinding, reason: string): string =>
  `**Finding reopened.** [${readerName(row.reader)}, ${row.tag}]${where(row)} ${row.title}: ${reason}. The review rounds section of this pull request says it was fixed${row.round ? ` in round ${row.round}` : ''}; it is open again, as the merge decision counts it, until its test passes on a later head.`

const STOP_TEXT: Record<LoopStop, string> = {
  no_findings: 'no finding that counts (review.counts) is left',
  max_rounds: 'the round limit (review.max_rounds) was reached',
  budget: "the task's review budget (review.budget_usd) is spent",
  no_change: 'the last round changed nothing',
  verification_failed: "the last round's change failed verification",
  reader_failed: 'a reader failed',
}

export const stopText = (s: LoopStop) => STOP_TEXT[s]

const usd = (n: number) => `$${n.toFixed(2)}`
const where = (f: StoredLoopFinding) =>
  f.file ? ` \`${f.file}${f.line ? `:${f.line}` : ''}\`` : ''

/**
 * Open and refused first, as a person decides on them, then fixed, then sent and not answered;
 * the notes come apart.
 */
const ORDER: Record<FindingOutcome, number> = {
  open: 0,
  refused: 1,
  fixed_no_test: 2,
  sent: 3,
  fixed: 4,
  note: 5,
}

export const byOutcome = (findings: StoredLoopFinding[]) =>
  [...findings].sort((a, b) => ORDER[a.outcome] - ORDER[b.outcome])

/** the line of one finding of the loop, for the pull request */
function findingLine(f: StoredLoopFinding): string {
  const head = `[${readerName(f.reader)}, ${f.tag}]${where(f)} ${f.title}`
  const fc = f.scenario ? ` (failing case: ${f.scenario})` : ''
  switch (f.outcome) {
    case 'refused':
      return `- **refused** ${head}${fc}: ${f.reason ?? '(no reason given)'}`
    case 'open':
      return `- **open** ${head}${fc}${f.reason ? `: ${f.reason}` : ''}`
    case 'sent':
      return `- **sent, not answered** ${head}${fc}`
    case 'fixed_no_test':
      return `- **fixed (no test)** in round ${f.round ?? '?'} ${head}: ${f.reason ?? 'no test'}`
    case 'fixed':
      return `- **fixed** in round ${f.round ?? '?'} ${head}${f.test ? `, test \`${f.test}\`` : ', no test named'}`
    case 'note':
      return `- ${head}${f.detail ? `: ${f.detail}` : ''}`
  }
}

/**
 * The pull request's section on the review loop: rounds run and their cost, why it stopped, each
 * finding that counted with its outcome (open and refused first: they are the person's to decide),
 * then the notes that did not start a round. Empty when the loop never weighed anything.
 */
export function loopSection(l: {
  rounds: RoundCost[]
  findings: StoredLoopFinding[]
  stop?: StoredLoopStop
  /** what the task's readings and round runs cost so far */
  cost_usd: number
}): string {
  if (!l.rounds.length && !l.findings.length && !l.stop) return ''
  const counted = byOutcome(l.findings.filter((f) => f.outcome !== 'note'))
  const notes = l.findings.filter((f) => f.outcome === 'note')
  const n = l.rounds.length
  const out = [
    '## Review rounds before this pull request',
    '',
    `${n} round${n === 1 ? '' : 's'} with the agent · ${usd(l.cost_usd)} for readings and round runs${l.stop ? ` · stopped: ${stopText(l.stop.stop)}` : ''}`,
  ]
  if (n)
    out.push(
      '',
      ...l.rounds.map(
        (r) =>
          `- round ${r.n}: findings of ${r.head.slice(0, 7)} → ${r.answer_head ? r.answer_head.slice(0, 7) : 'not answered'} (${r.state.replace('_', ' ')}), run ${usd(r.run_cost_usd)}, readings ${usd(r.readings_cost_usd)}`,
      ),
    )
  if (counted.length) out.push('', '### Findings', '', ...counted.map(findingLine))
  if (notes.length)
    out.push(
      '',
      '### Notes that did not start a round',
      '',
      'No failing case and no proof: style, naming, ideas. For you to weigh.',
      '',
      ...notes.map(findingLine),
    )
  return out.join('\n')
}

type FindingRow = Omit<StoredLoopFinding, 'counts'> & { counts: number }

/**
 * The write runs of round `r` (a `work_review_rounds` row): the task's runs started since it was
 * sent, up to the run that answered it (by sequence), every one while it is open; never one
 * started once the next round was sent (that one's runs, where no run answered `r`).
 */
const ROUND_RUNS = `WHERE w.item_id = r.item_id AND w.started_at >= r.created_at
  AND (r.run_id IS NULL OR w.seq <= (SELECT seq FROM work_runs WHERE id = r.run_id))
  AND NOT EXISTS (SELECT 1 FROM work_review_rounds x
                  WHERE x.item_id = r.item_id AND x.n > r.n AND w.started_at >= x.created_at)`

/** What the factory keeps about a task's review loop. */
export class ReviewLoops {
  constructor(private readonly db: Db) {}

  /** a task's rounds, oldest first */
  rounds(itemId: string): StoredRound[] {
    return this.db.all<StoredRound>(
      'SELECT * FROM work_review_rounds WHERE item_id = ? ORDER BY n',
      itemId,
    )
  }

  /**
   * a task's rounds with what each cost: every write run of the round (from its sending to the
   * run that answered it, or since, while it is open: runs that failed, were cut off or asked a
   * question too) and the readings of the head its answer delivered
   */
  roundCosts(itemId: string): RoundCost[] {
    return this.db.all<RoundCost>(
      `SELECT r.*,
         COALESCE((SELECT SUM(w.cost_usd) FROM work_runs w ${ROUND_RUNS}), 0) AS run_cost_usd,
         COALESCE((SELECT SUM(cost_usd) FROM work_reviews v
                   WHERE v.item_id = r.item_id AND r.answer_head IS NOT NULL AND v.head = r.answer_head), 0)
           AS readings_cost_usd
       FROM work_review_rounds r WHERE r.item_id = ? ORDER BY r.n`,
      itemId,
    )
  }

  /** the round sent and not answered yet; undefined = none */
  open(itemId: string): StoredRound | undefined {
    return this.db.one<StoredRound>(
      "SELECT * FROM work_review_rounds WHERE item_id = ? AND state = 'sent' ORDER BY n DESC LIMIT 1",
      itemId,
    )
  }

  /** round `n`, sent from `head`; `eventId` = its `enqueued` entry (work_events.id) */
  addRound(itemId: string, n: number, head: string, eventId: number | null = null) {
    const now = this.db.now()
    this.db.run(
      `INSERT OR REPLACE INTO work_review_rounds (item_id, n, head, state, run_id, answer_head, created_at, updated_at, event_id)
       VALUES (?, ?, ?, 'sent', NULL, NULL, ?, ?, ?)`,
      itemId,
      n,
      head,
      now,
      now,
      eventId,
    )
  }

  /** the run that answered round `n`, the head it delivered and how the round ended */
  answer(itemId: string, n: number, runId: string, head: string, state: RoundState) {
    this.db.run(
      'UPDATE work_review_rounds SET run_id = ?, answer_head = ?, state = ?, updated_at = ? WHERE item_id = ? AND n = ?',
      runId,
      head,
      state,
      this.db.now(),
      itemId,
      n,
    )
  }

  /** what the task's readings and every write run of its rounds ({@link roundCosts}) cost */
  spent(itemId: string): number {
    return (
      this.db.one<{ usd: number }>(
        `SELECT COALESCE((SELECT SUM(cost_usd) FROM work_reviews WHERE item_id = ?), 0)
              + COALESCE((SELECT SUM(w.cost_usd) FROM work_review_rounds r JOIN work_runs w ON 1 ${ROUND_RUNS.replace('WHERE', 'AND')}
                          WHERE r.item_id = ?), 0) AS usd`,
        itemId,
        itemId,
      )?.usd ?? 0
    )
  }

  findings(itemId: string): StoredLoopFinding[] {
    return this.db
      .all<FindingRow>('SELECT * FROM work_review_findings WHERE item_id = ? ORDER BY id', itemId)
      .map((r) => ({ ...r, counts: r.counts === 1 }))
  }

  /**
   * A finding as the loop weighed it: a new row, or the row of the same finding id (`id`, the
   * row's) updated. Returns the row's id. A refused finding stays refused, with
   * the agent's reason; an open one is never taken down to a note (it stays open, counted, with
   * its reason): only a round that sends it again, or answers it, moves it on.
   */
  setFinding(
    itemId: string,
    c: Pick<Candidate, 'reader' | 'finding' | 'reading'>,
    o: {
      counts: boolean
      outcome: FindingOutcome
      round?: number | null
      number?: number | null
      test?: string | null
      reason?: string | null
    },
    id?: number,
  ): number {
    const f = c.finding
    const now = this.db.now()
    const values = {
      item_id: itemId,
      key: titleKey(c.reader, f),
      reader: c.reader,
      tag: blocking(f) ? f.kind : 'note',
      title: f.title,
      file: f.file,
      line: f.line ?? null,
      detail: f.detail,
      scenario: f.scenario ?? null,
      counts: o.counts ? 1 : 0,
      outcome: o.outcome,
      round: o.round ?? null,
      number: o.number ?? null,
      reading: c.reading,
      finding_id: c.finding.id,
      test: o.test ?? null,
      reason: o.reason ?? null,
      now,
    }
    if (id !== undefined) {
      const kept = "outcome = 'refused' OR (outcome = 'open' AND @outcome = 'note')"
      this.db.run(
        `UPDATE work_review_findings SET
           tag = @tag, line = @line, detail = @detail, scenario = @scenario,
           counts = CASE WHEN ${kept} THEN counts ELSE @counts END,
           reason = CASE WHEN ${kept} THEN reason ELSE @reason END,
           outcome = CASE WHEN ${kept} THEN outcome ELSE @outcome END,
           round = COALESCE(@round, round),
           number = CASE WHEN @round IS NULL THEN number ELSE @number END,
           test = COALESCE(@test, test),
           reading = @reading, finding_id = @finding_id, updated_at = @now
         WHERE id = @id AND item_id = @item_id`,
        { ...values, id },
      )
      return id
    }
    this.db.run(
      `INSERT INTO work_review_findings
         (item_id, key, reader, tag, title, file, line, detail, scenario, counts, outcome, round,
          number, reading, finding_id, test, reason, created_at, updated_at)
       VALUES (@item_id, @key, @reader, @tag, @title, @file, @line, @detail, @scenario, @counts,
               @outcome, @round, @number, @reading, @finding_id, @test, @reason, @now, @now)`,
      values,
    )
    return this.db.one<{ id: number }>('SELECT last_insert_rowid() AS id')?.id ?? 0
  }

  /** what became of a finding sent in a round */
  setOutcome(
    id: number,
    outcome: FindingOutcome,
    o: { test?: string | null; reason?: string | null } = {},
  ) {
    this.db.run(
      'UPDATE work_review_findings SET outcome = ?, test = COALESCE(?, test), reason = ?, updated_at = ? WHERE id = ?',
      outcome,
      o.test ?? null,
      o.reason ?? null,
      this.db.now(),
      id,
    )
  }

  /** the findings sent in round `n` */
  sentIn(itemId: string, n: number): StoredLoopFinding[] {
    return this.findings(itemId)
      .filter((f) => f.round === n && f.outcome === 'sent')
      .sort((a, b) => (a.number ?? 0) - (b.number ?? 0))
  }

  stop(itemId: string): StoredLoopStop | undefined {
    return this.db.one<StoredLoopStop>('SELECT * FROM work_review_loops WHERE item_id = ?', itemId)
  }

  /**
   * Why the loop stopped at `head`; replaces an earlier stop of the task. The same stop after the
   * same rounds, found again by a later delivery, is the stop it was: its time stays. False =
   * nothing new stopped.
   */
  setStop(itemId: string, head: string, stop: LoopStop): boolean {
    const rounds = this.rounds(itemId).length
    const before = this.stop(itemId)
    const again = before !== undefined && before.stop === stop && before.rounds === rounds
    this.db.run(
      `INSERT OR REPLACE INTO work_review_loops (item_id, head, stop, rounds, cost_usd, at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      itemId,
      head,
      stop,
      rounds,
      this.spent(itemId),
      again ? before.at : this.db.now(),
    )
    return !again
  }

  /** the loop as the task page and the pull request show it; undefined = it never ran */
  summary(itemId: string) {
    const rounds = this.roundCosts(itemId)
    const findings = this.findings(itemId)
    const stop = this.stop(itemId)
    if (!rounds.length && !findings.length && !stop) return undefined
    return {
      rounds,
      findings: byOutcome(findings),
      stop: stop ?? null,
      cost_usd: this.spent(itemId),
    }
  }
}

/** does a reading still raise a stored finding: one of `findings` has its id */
export const raisedIn = (
  row: Pick<StoredLoopFinding, 'finding_id'>,
  findings: ReviewFinding[],
): boolean => findings.some((f) => f.id === row.finding_id)

/** the loop's row of each finding (by its id); undefined = none yet */
export const rowsOf = <R extends Pick<StoredLoopFinding, 'finding_id'>>(
  rows: R[],
  findings: ReviewFinding[],
): (R | undefined)[] => findings.map((f) => rows.find((r) => r.finding_id === f.id))

import { z } from 'zod'
import { type Db, fromJson, toJson } from '../store/db.js'
import { FindingIds } from './finding-ids.js'
import type { CiCheck, CiStatus } from './forge.js'
import type { WorkItem } from './model.js'
import type { ClaimReason, ProofOutcome, ProofResult, ProofState } from './proof.js'
import {
  type Reader,
  type ReviewReport,
  ReviewReportSchema,
  type ReviewScope,
  type ReviewVerdict,
} from './review.js'

// what a forge left out of a check (no link, no job) is absent; an entry that cannot be read at
// all is left out, and the ones that can stay
const CiChecks = z
  .array(
    z
      .object({ name: z.string(), url: z.string().nullish(), job: z.number().nullish() })
      .transform(
        (c): CiCheck => ({
          name: c.name,
          url: c.url ?? null,
          ...(typeof c.job === 'number' ? { job: c.job } : {}),
        }),
      )
      .nullable()
      .catch(null),
  )
  .transform((checks) => checks.filter((c) => c !== null))

/** `behind`: the branch the PR targets moved on since the task branched or last merged it; `conflict`: it no longer merges */
export type PrSyncState = 'current' | 'behind' | 'conflict'

export interface PrRef {
  number: number
  url: string
}

export interface StoredCi {
  item_id: string
  /** the commit CI speaks about */
  head: string
  state: CiStatus['state']
  failing: CiCheck[]
  total: number
  /** the commit whose failure was last handed to the agent */
  sent_head: string | null
  attempts: number
  checked_at: string
}

export interface StoredReview {
  run_id: string
  item_id: string
  /** the commit that was read */
  head: string
  /** `second` = the second reader; `deep` = the deep reader of a change to a `review.deep` path */
  reader: Reader
  verdict: ReviewVerdict
  report: ReviewReport | null
  cost_usd: number | null
  turns: number | null
  duration_s: number | null
  created_at: string
  /** the whole change, or only a round's (see `work_reviews.scope`) */
  scope: ReviewScope
  /** the ids (`work_findings.id`) of its findings sent to the agent; null = none */
  sent: number[] | null
  /**
   * the commit it diffed against (`base..head`): where `head` left the task's base branch, or for
   * a round the head the reading before it read; null = a reading from before it was kept
   */
  base: string | null
}

/** A head a setting left unread after the pull request opened (`work_reading_skips`). */
export interface ReadingSkip {
  /** its `review` entry on the timeline (`cause` reading_skipped) */
  event_id: number
  item_id: string
  head: string
  /** `both`: neither reader read the head; `deep`: only the deep reading was skipped */
  readers: 'both' | 'deep'
  /** why, naming the setting (`review.after_pr_budget_usd …`) */
  reason: string
  at: string
}

/** A reader's test for one finding and what it showed (`work_proofs`). */
export interface StoredProof {
  /** the reading (work_reviews.run_id) */
  run_id: string
  item_id: string
  /** the finding's id (`work_findings.id`, the `id` of the finding in the reading's report) */
  finding_id: number
  state: ProofState
  test_path: string
  test_name: string | null
  assertion: string | null
  /** the test as the reader wrote it; null when it is kept as a file (`artifact`) */
  test_content: string | null
  artifact: string | null
  result_on_branch: ProofOutcome
  /** null = not run after a fix (yet) */
  result_after_fix: ProofOutcome | null
  /** why it is not proven; null when it is */
  reason: ClaimReason | null
  detail: string | null
  created_at: string
  updated_at: string
  /** the commit `result_after_fix` is of; null = not run after a fix (yet) */
  after_fix_head: string | null
  /** the agent's reason for refusing the test; null = not refused */
  refusal: string | null
  /** the refusal the pull request was given (its body or a comment); null = none */
  refusal_said: string | null
}

/** What a proven test did on one head after a fix (`work_proof_checks`). */
export interface StoredProofCheck {
  run_id: string
  /** as in {@link StoredProof} */
  finding_id: number
  head: string
  outcome: ProofOutcome
  detail: string | null
  at: string
}

const SentIds = z.array(z.number().int().positive())

type StoredRow = Omit<StoredReview, 'report' | 'sent'> & {
  report: string | null
  sent: string | null
}

const stored = (row: StoredRow): StoredReview => ({
  ...row,
  report: fromJson(row.report, ReviewReportSchema, 'review report'),
  sent: fromJson(row.sent, SentIds, 'findings sent') ?? null,
})

/** What the factory keeps about a task's pull request: where it is, how it stands, who read it. */
export class Pulls {
  private readonly ids: FindingIds

  constructor(private readonly db: Db) {
    this.ids = new FindingIds(db)
  }

  pr(itemId: string): PrRef | undefined {
    return this.db.one<PrRef>('SELECT number, url FROM work_prs WHERE item_id = ?', itemId)
  }

  /**
   * `target`: the branch the PR was opened against; null = the repository's default branch. A
   * task's row written again keeps its `created_at`: what `review.after_pr_budget_usd` counts from
   * ({@link readingCostSincePr}).
   */
  setPr(itemId: string, pr: PrRef, target: string | null = null) {
    this.db.run(
      `INSERT INTO work_prs (item_id, number, url, created_at, target) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (item_id) DO UPDATE SET
           number = excluded.number, url = excluded.url, target = excluded.target`,
      itemId,
      pr.number,
      pr.url,
      this.db.now(),
      target,
    )
  }

  /**
   * The branch the task's PR targets, as recorded when it was opened: null = the repository's
   * default branch; undefined = the task has no PR.
   */
  target(itemId: string): string | null | undefined {
    const row = this.db.one<{ target: string | null }>(
      'SELECT target FROM work_prs WHERE item_id = ?',
      itemId,
    )
    return row ? row.target : undefined
  }

  /** `head` was pushed by the factory to the task's branch */
  addPush(itemId: string, head: string) {
    this.db.run(
      'INSERT OR IGNORE INTO work_pushes (item_id, head, pushed_at) VALUES (?, ?, ?)',
      itemId,
      head,
      this.db.now(),
    )
  }

  /**
   * Whether the factory pushed `head` to the task's branch, from the heads it recorded pushing;
   * undefined = it recorded no push of the task at all (a pull request from before pushes were
   * recorded).
   *
   * compat: remove in release 0.4.0: undefined, for a pull request from before; no push recorded is
   * then a head the factory did not push.
   */
  pushed(itemId: string, head: string): boolean | undefined {
    const heads = this.db
      .all<{ head: string }>('SELECT head FROM work_pushes WHERE item_id = ?', itemId)
      .map((r) => r.head)
    return heads.length ? heads.includes(head) : undefined
  }

  /** Open items that have a PR, with it: what the PR sync watches. */
  open(): { item: WorkItem; pr: PrRef }[] {
    return this.db
      .all<WorkItem & { pr_number: number; pr_url: string }>(
        `SELECT i.*, p.number AS pr_number, p.url AS pr_url FROM work_items i
         JOIN work_prs p ON p.item_id = i.id
         WHERE i.state NOT IN ('COMPLETED', 'CANCELLED') ORDER BY i.created_at`,
      )
      .map(({ pr_number, pr_url, ...item }) => ({ item, pr: { number: pr_number, url: pr_url } }))
  }

  /** How the task's PR stands against the branch it targets (last sync); undefined = not checked yet. */
  state(itemId: string): { sync: PrSyncState; checked_at: string } | undefined {
    return this.db.one('SELECT sync, checked_at FROM work_pr_state WHERE item_id = ?', itemId)
  }

  setState(itemId: string, sync: PrSyncState) {
    this.db.run(
      'INSERT OR REPLACE INTO work_pr_state (item_id, sync, checked_at) VALUES (?, ?, ?)',
      itemId,
      sync,
      this.db.now(),
    )
  }

  /**
   * The sync read the comments and reviews of the task's PR, and a person last wrote there at `at`
   * (ISO; null = nobody did). The latest such time is kept: what counts as activity of a PR_OPEN
   * task (`WorkItems.lastActivity`).
   */
  setActivity(itemId: string, at: string | null) {
    this.db.run(
      `INSERT INTO work_pr_activity (item_id, at) VALUES (?, ?)
       ON CONFLICT(item_id) DO UPDATE SET at = COALESCE(MAX(at, excluded.at), at, excluded.at)`,
      itemId,
      at,
    )
  }

  /** the tasks whose PR's comments and reviews a sync has read at least once ({@link setActivity}) */
  activityRead(): Set<string> {
    return new Set(
      this.db
        .all<{ item_id: string }>('SELECT item_id FROM work_pr_activity')
        .map((r) => r.item_id),
    )
  }

  /** One reader's latest reading of the task's change; undefined = none yet. */
  review(itemId: string, reader: Reader = 'second'): StoredReview | undefined {
    const row = this.db.one<StoredRow>(
      'SELECT * FROM work_reviews WHERE item_id = ? AND reader = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      itemId,
      reader,
    )
    return row && stored(row)
  }

  /**
   * What the task's readings (both readers, every scope) recorded since its pull request opened
   * cost (USD): `work_reviews.cost_usd` of the rows created after the task's `work_prs` row. 0 =
   * none, or no pull request. On a database upgraded from before `review.after_pr_budget_usd`,
   * only the readings from the upgrade on count (`factory_marks` `after_pr_budget_usd`): the
   * readings before it were made without the cap. A reading that ran (turns or a duration
   * recorded) without a recorded cost counts `unknownCost` (`review.after_pr_unknown_cost_usd`);
   * one that never ran counts 0. The pull request's row keeps the time it was first recorded
   * (`setPr`), so a row written again does not start the sum over.
   */
  readingCostSincePr(itemId: string, unknownCost = 0): number {
    return (
      this.db.one<{ usd: number | null }>(
        `SELECT SUM(CASE
                  WHEN r.cost_usd IS NOT NULL THEN r.cost_usd
                  WHEN r.turns IS NOT NULL OR r.duration_s > 0 THEN ?
                  ELSE 0 END) AS usd FROM work_reviews r
           JOIN work_prs p ON p.item_id = r.item_id
           LEFT JOIN factory_marks m ON m.key = 'after_pr_budget_usd'
          WHERE r.item_id = ? AND r.created_at > p.created_at
            AND (m.at IS NULL OR r.created_at >= m.at)`,
        unknownCost,
        itemId,
      )?.usd ?? 0
    )
  }

  /**
   * A setting left `head` unread (`work_reading_skips`): `readers` which of the readings were
   * skipped, `reason` why, naming the setting; `eventId` its `review` entry on the timeline.
   */
  addReadingSkip(
    itemId: string,
    skip: Pick<ReadingSkip, 'head' | 'readers' | 'reason'>,
    eventId: number,
  ) {
    this.db.run(
      'INSERT INTO work_reading_skips (event_id, item_id, head, readers, reason, at) VALUES (?, ?, ?, ?, ?, ?)',
      eventId,
      itemId,
      skip.head,
      skip.readers,
      skip.reason,
      this.db.now(),
    )
  }

  /** The latest time a setting left `head` unread; undefined = none did. */
  readingSkip(itemId: string, head: string): ReadingSkip | undefined {
    return this.db.one<ReadingSkip>(
      'SELECT * FROM work_reading_skips WHERE item_id = ? AND head = ? ORDER BY event_id DESC LIMIT 1',
      itemId,
      head,
    )
  }

  /**
   * The heads other than `except` that neither reader read because a setting left them unread
   * (`readers` both), recorded at or after `since`, latest first.
   */
  unreadSince(itemId: string, since: string, except: string): string[] {
    return this.db
      .all<{ head: string }>(
        `SELECT head FROM work_reading_skips
          WHERE item_id = ? AND readers = 'both' AND at >= ? AND head != ?
          ORDER BY event_id DESC`,
        itemId,
        since,
        except,
      )
      .map((r) => r.head)
  }

  /** Every reading of one reader of the task's change, oldest first. */
  reviews(itemId: string, reader: Reader = 'second'): StoredReview[] {
    return this.db
      .all<StoredRow>(
        'SELECT * FROM work_reviews WHERE item_id = ? AND reader = ? ORDER BY created_at, rowid',
        itemId,
        reader,
      )
      .map(stored)
  }

  /**
   * `reader` omitted = the second reader; `scope` omitted = a full reading. A finding of the
   * report without an id gets the task's (`finding-ids.ts`); one with an id keeps it.
   */
  addReview(
    r: Omit<StoredReview, 'created_at' | 'reader' | 'scope' | 'sent' | 'base'> & {
      reader?: Reader
      scope?: ReviewScope
      base?: string | null
    },
  ) {
    this.db.run(
      `INSERT OR REPLACE INTO work_reviews
         (run_id, item_id, head, reader, verdict, report, cost_usd, turns, duration_s, created_at, scope, base)
       VALUES (@run_id, @item_id, @head, @reader, @verdict, @report, @cost_usd, @turns, @duration_s, @created_at, @scope, @base)`,
      {
        reader: 'second',
        scope: 'full',
        ...r,
        base: r.base ?? null,
        report: toJson(this.withIds(r.item_id, r.reader ?? 'second', r.run_id, r.report)),
        created_at: this.db.now(),
      },
    )
  }

  private withIds(itemId: string, reader: Reader, runId: string, report: ReviewReport | null) {
    if (!report?.findings.some((f) => f.id === undefined)) return report
    return this.ids.assign(itemId, reader, runId, report)
  }

  /**
   * Findings of a reading (by their ids) that went to the agent: added to those sent from it
   * before, so two sends before the run that answers them are both on record.
   */
  setSent(runId: string, sent: number[]) {
    const row = this.db.one<{ sent: string | null }>(
      'SELECT sent FROM work_reviews WHERE run_id = ?',
      runId,
    )
    const before = row ? (fromJson(row.sent, SentIds, 'findings sent') ?? []) : []
    const all = [...new Set([...before, ...sent])].sort((a, b) => a - b)
    this.db.run('UPDATE work_reviews SET sent = ? WHERE run_id = ?', toJson(all), runId)
  }

  /** what every reading of the task cost so far, the deep reader's included */
  reviewCost(itemId: string): number {
    return (
      this.db.one<{ usd: number }>(
        'SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM work_reviews WHERE item_id = ?',
        itemId,
      )?.usd ?? 0
    )
  }

  /**
   * Keep what a reading's tests showed: one row per finding of `result`, replacing an earlier row
   * of the same reading and finding. `test`: the reader's test, as its content or as the path of
   * the file it is kept in.
   */
  addProof(
    runId: string,
    itemId: string,
    result: ProofResult,
    test: { content: string } | { artifact: string },
  ) {
    const now = this.db.now()
    this.db.run(
      `INSERT OR REPLACE INTO work_proofs
         (run_id, item_id, finding_id, state, test_path, test_name, assertion, test_content, artifact,
          result_on_branch, result_after_fix, reason, detail, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      runId,
      itemId,
      result.finding_id,
      result.state,
      result.test,
      result.test_name,
      result.assertion,
      'content' in test ? test.content : null,
      'artifact' in test ? test.artifact : null,
      result.outcome,
      result.reason ?? null,
      result.detail,
      now,
      now,
    )
  }

  /**
   * What the same test did once the finding was answered, on `at.head` (kept per head in
   * `work_proof_checks`, the latest run on a head replacing an earlier one), and the agent's
   * refusal of it (`at.refusal`; absent = the one on record stays); false = no such proof.
   */
  setProofAfterFix(
    runId: string,
    findingId: number,
    outcome: ProofOutcome,
    at: { head?: string; refusal?: string | null; detail?: string } = {},
  ): boolean {
    const refusal = at.refusal === undefined ? 'refusal' : '?'
    if (at.head)
      this.db.run(
        `INSERT OR REPLACE INTO work_proof_checks (run_id, finding_id, item_id, head, outcome, detail, at)
         SELECT run_id, finding_id, item_id, ?, ?, ?, ? FROM work_proofs WHERE run_id = ? AND finding_id = ?`,
        at.head,
        outcome,
        at.detail ?? null,
        this.db.now(),
        runId,
        findingId,
      )
    return (
      this.db.run(
        `UPDATE work_proofs SET result_after_fix = ?, after_fix_head = ?, refusal = ${refusal}, updated_at = ? WHERE run_id = ? AND finding_id = ?`,
        outcome,
        at.head ?? null,
        ...(at.refusal === undefined ? [] : [at.refusal]),
        this.db.now(),
        runId,
        findingId,
      ) > 0
    )
  }

  /** The pull request was given `refusal` of this proof: in the body it opened with, or a comment. */
  setRefusalSaid(runId: string, findingId: number, refusal: string) {
    this.db.run(
      'UPDATE work_proofs SET refusal_said = ?, updated_at = ? WHERE run_id = ? AND finding_id = ?',
      refusal,
      this.db.now(),
      runId,
      findingId,
    )
  }

  /** The proofs of one reading, by finding id. */
  proofs(runId: string): StoredProof[] {
    return this.db.all<StoredProof>(
      'SELECT * FROM work_proofs WHERE run_id = ? ORDER BY finding_id',
      runId,
    )
  }

  /** Every proof of a task's readings, oldest reading first. */
  itemProofs(itemId: string): StoredProof[] {
    return this.db.all<StoredProof>(
      'SELECT * FROM work_proofs WHERE item_id = ? ORDER BY created_at, run_id, finding_id',
      itemId,
    )
  }

  /** What each proven test of a task's readings did when it ran again after a fix, per head. */
  proofChecks(itemId: string): StoredProofCheck[] {
    return this.db.all<StoredProofCheck>(
      'SELECT run_id, finding_id, head, outcome, detail, at FROM work_proof_checks WHERE item_id = ? ORDER BY at',
      itemId,
    )
  }

  /** The repository's CI on the task's PR, as last seen; undefined = never looked at. */
  ci(itemId: string): StoredCi | undefined {
    const row = this.db.one<Omit<StoredCi, 'failing'> & { failing: string }>(
      'SELECT * FROM work_ci WHERE item_id = ?',
      itemId,
    )
    return (
      row && { ...row, failing: fromJson(row.failing, CiChecks, 'list of failing CI checks') ?? [] }
    )
  }

  /** what CI says now; what was already handed to the agent stays */
  setCi(itemId: string, ci: Pick<StoredCi, 'head' | 'state' | 'failing' | 'total'>) {
    this.db.run(
      `INSERT INTO work_ci (item_id, head, state, failing, total, checked_at)
       VALUES (@item_id, @head, @state, @failing, @total, @at)
       ON CONFLICT(item_id) DO UPDATE SET head = @head, state = @state, failing = @failing, total = @total, checked_at = @at`,
      { item_id: itemId, ...ci, failing: JSON.stringify(ci.failing), at: this.db.now() },
    )
  }

  /** the failure of this commit went to the agent */
  ciSent(itemId: string, head: string) {
    this.db.run(
      'UPDATE work_ci SET sent_head = ?, attempts = attempts + 1 WHERE item_id = ?',
      head,
      itemId,
    )
  }

  /** Was this PR comment already handed to the agent? */
  feedbackSeen(itemId: string, source: string, externalId: number): boolean {
    return Boolean(
      this.db.one(
        'SELECT 1 FROM work_feedback WHERE item_id = ? AND source = ? AND external_id = ?',
        itemId,
        source,
        externalId,
      ),
    )
  }

  recordFeedback(itemId: string, source: string, externalId: number) {
    this.db.run(
      'INSERT INTO work_feedback (item_id, source, external_id, at) VALUES (?, ?, ?, ?)',
      itemId,
      source,
      externalId,
      this.db.now(),
    )
  }
}

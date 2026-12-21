import type { Db } from '../store/db.js'
import type { Reader, ReviewFinding, ReviewReport } from './review.js'
import { matchFindings, titleKey } from './review-loop.js'

/*
 * One id per finding of a task, across its readings (`work_findings`). A recorded reading's
 * findings get theirs before anything refers to them: a finding a round reading carries over
 * from the reading before keeps the id it has; any other is the finding of an earlier reading of
 * the same reader, file and title whose line is nearest, within `LINE_SLACK` (`matchFindings`),
 * and takes its id, or is new and gets one. Each id is given once per reading, so two findings of
 * the same title in one reading are two. Proofs (`work_proofs`, `work_proof_checks`), the findings
 * sent from a reading (`work_reviews.sent`) and the review loop's rows (`work_review_findings`)
 * name a finding by its id, never by its place in a report: a round report lists its findings in
 * another order than the reading before it.
 */

interface FindingRow {
  id: number
  key: string
  line: number | null
}

/** The task's finding ids: see the comment at the top of this file. */
export class FindingIds {
  constructor(private readonly db: Db) {}

  /**
   * `report` (of `reader`, recorded as the reading `reading` of task `itemId`) with an id on each
   * finding, and on each resolved finding of a round reading that has none. A finding that has
   * one keeps it. Where each finding was last seen is kept with its id.
   */
  assign(itemId: string, reader: Reader, reading: string, report: ReviewReport): ReviewReport {
    const now = this.db.now()
    const rows = this.db.all<FindingRow>(
      'SELECT id, key, line FROM work_findings WHERE item_id = ? AND reader = ? ORDER BY id',
      itemId,
      reader,
    )
    const kept = new Set(report.findings.flatMap((f) => (f.id === undefined ? [] : [f.id])))
    const fresh = report.findings.filter((f) => f.id === undefined)
    const free = rows.filter((r) => !kept.has(r.id))
    const matched = matchFindings(free, reader, fresh)
    const ids = new Map<ReviewFinding, number>()
    for (const [i, f] of fresh.entries()) {
      const row = matched[i]
      ids.set(
        f,
        row ? row.id : this.add(itemId, reader, reading, titleKey(reader, f), f.line ?? null, now),
      )
    }
    const findings = report.findings.map((f) =>
      f.id === undefined ? { ...f, id: ids.get(f) as number } : f,
    )
    for (const f of findings)
      this.db.run(
        'UPDATE work_findings SET line = ?, reading = ?, updated_at = ? WHERE id = ? AND item_id = ?',
        f.line ?? null,
        reading,
        now,
        f.id,
        itemId,
      )
    if (!report.round) return { ...report, findings }
    // a resolved finding is one of the reading before: it has its id already (one from before ids
    // were given is matched, never made new)
    const resolvedRows = matchFindings(rows, reader, report.round.resolved)
    const resolved = report.round.resolved.map((f, i) => {
      const id = f.id ?? resolvedRows[i]?.id
      return id === undefined ? f : { ...f, id }
    })
    return { ...report, findings, round: { ...report.round, resolved } }
  }

  private add(
    itemId: string,
    reader: Reader,
    reading: string,
    key: string,
    line: number | null,
    now: string,
  ): number {
    this.db.run(
      `INSERT INTO work_findings (item_id, reader, key, line, reading, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      itemId,
      reader,
      key,
      line,
      reading,
      now,
      now,
    )
    return this.db.one<{ id: number }>('SELECT last_insert_rowid() AS id')?.id ?? 0
  }
}

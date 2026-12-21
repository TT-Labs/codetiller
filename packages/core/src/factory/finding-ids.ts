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
    const idOf = (f: ReviewFinding) => (f.id === undefined ? [] : [f.id])
    // taken: the ids the report carries already, an open finding's and a resolved one's
    const taken = new Set([
      ...report.findings.flatMap(idOf),
      ...(report.round?.resolved ?? []).flatMap(idOf),
    ])
    // a resolved finding is one of the reading before: it has its id already (one from before ids
    // were given is matched, never made new); its id is taken for the rest of the reading
    let resolved = report.round?.resolved
    if (resolved) {
      const bare = resolved.filter((f) => f.id === undefined)
      const matchedResolved = matchFindings(
        rows.filter((r) => !taken.has(r.id)),
        reader,
        bare,
      )
      const resolvedIds = new Map<ReviewFinding, number>()
      for (const [i, f] of bare.entries()) {
        const row = matchedResolved[i]
        if (row) {
          resolvedIds.set(f, row.id)
          taken.add(row.id)
        }
      }
      resolved = resolved.map((f) => {
        const id = f.id ?? resolvedIds.get(f)
        return id === undefined ? f : { ...f, id }
      })
    }
    // a new finding is one of an earlier reading only where that finding's id is not taken: each
    // id goes to one finding of a reading at most, so a new finding never takes the id of one the
    // round resolved
    const fresh = report.findings.filter((f) => f.id === undefined)
    const matched = matchFindings(
      rows.filter((r) => !taken.has(r.id)),
      reader,
      fresh,
    )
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
    if (!report.round || !resolved) return { ...report, findings }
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

import type Database from 'better-sqlite3'

/*
 * Migration 13 → 14, frozen: findings were named by their place, which a round report changes
 * (it lists the open findings concerns first, then what the round brought): `work_proofs.finding`
 * and `work_proof_checks.finding` by the 0-based place in the reading's report,
 * `work_reviews.sent` by the 1-based number concerns first, `work_review_findings.finding` by the
 * place in the reading it was last seen in. Each finding gets an id (`work_findings`), carried in
 * the report, and every one of these names it by that id (`finding_id`). The readings are taken
 * oldest first, each reader on its own: a finding of a later reading of the same reader, file and
 * title whose line is nearest, within 10 lines, is the finding of the earlier one and keeps its
 * id, one id once per reading (what the review loop matched findings by). A place that names no
 * finding (a report that cannot be read) gets an id of its own. Nothing here is shared with the
 * code that gives ids today: a migration does what it did when it was released.
 */

const LINE_SLACK = 10

interface Finding {
  id?: number
  kind?: string
  weight?: string
  file?: string
  line?: number
  title?: string
}

interface Report {
  findings?: Finding[]
  round?: { resolved?: Finding[] }
}

interface Row {
  id: number
  key: string
  line: number | null
}

const columnsOf = (db: Database.Database, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)

const keyOf = (reader: string, f: Finding) =>
  [reader, (f.file ?? '').trim(), (f.title ?? '').replace(/\s+/g, ' ').trim().toLowerCase()].join(
    '\u0000',
  )

const lineOf = (f: Finding) => (typeof f.line === 'number' ? f.line : null)

/** the row each finding is: same key, nearest line within the slack, each row once */
function match(rows: Row[], reader: string, findings: Finding[]): (Row | undefined)[] {
  const pairs: { i: number; r: number; d: number }[] = []
  for (const [i, f] of findings.entries())
    for (const [r, row] of rows.entries()) {
      if (row.key !== keyOf(reader, f)) continue
      const line = lineOf(f)
      let d: number | undefined
      if (row.line === null || line === null) d = row.line === line ? 0 : LINE_SLACK
      else if (Math.abs(row.line - line) <= LINE_SLACK) d = Math.abs(row.line - line)
      if (d !== undefined) pairs.push({ i, r, d })
    }
  pairs.sort((a, b) => a.d - b.d || a.i - b.i || a.r - b.r)
  const out: (Row | undefined)[] = findings.map(() => undefined)
  const used = new Set<number>()
  for (const p of pairs) {
    if (out[p.i] !== undefined || used.has(p.r)) continue
    out[p.i] = rows[p.r]
    used.add(p.r)
  }
  return out
}

const blocking = (f: Finding) => (f.weight ?? 'change') === 'change' || f.kind === 'verification'

function parse(text: string | null): Report | undefined {
  if (!text) return undefined
  try {
    const r = JSON.parse(text) as unknown
    return r && typeof r === 'object' ? (r as Report) : undefined
  } catch {
    return undefined
  }
}

export function findingIds(db: Database.Database) {
  const now = new Date().toISOString()
  const add = db.prepare(
    `INSERT INTO work_findings (item_id, reader, key, line, reading, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  const newId = (item: string, reader: string, key: string, line: number | null, reading: string) =>
    Number(add.run(item, reader, key, line, reading, now, now).lastInsertRowid)
  const seen = db.prepare(
    'UPDATE work_findings SET line = ?, reading = ?, updated_at = ? WHERE id = ?',
  )

  // the readings, oldest first: each finding of a report gets its id
  const readings = db
    .prepare(
      'SELECT run_id, item_id, reader, report, sent FROM work_reviews ORDER BY created_at, rowid',
    )
    .all() as {
    run_id: string
    item_id: string
    reader: string
    report: string | null
    sent: string | null
  }[]
  /** per reading, the id of each place of its report */
  const places = new Map<string, number[]>()
  const readerOf = new Map<string, { item: string; reader: string }>()
  const rows = new Map<string, Row[]>()
  const write = db.prepare('UPDATE work_reviews SET report = ?, sent = ? WHERE run_id = ?')
  for (const r of readings) {
    readerOf.set(r.run_id, { item: r.item_id, reader: r.reader })
    const report = parse(r.report)
    const findings = Array.isArray(report?.findings) ? report.findings : []
    const known = rows.get(`${r.item_id}\u0000${r.reader}`) ?? []
    rows.set(`${r.item_id}\u0000${r.reader}`, known)
    // a round's resolved findings are of the reading before: their ids first, and taken, so that
    // no finding of this reading takes the id of one the round resolved
    const resolved = Array.isArray(report?.round?.resolved) ? report.round.resolved : []
    const resolvedRows = match(known, r.reader, resolved)
    const taken = new Set(resolvedRows.flatMap((row) => (row ? [row.id] : [])))
    const matched = match(
      known.filter((row) => !taken.has(row.id)),
      r.reader,
      findings,
    )
    const ids = findings.map((f, i) => {
      const row = matched[i]
      if (row) {
        row.line = lineOf(f)
        seen.run(row.line, r.run_id, now, row.id)
        return row.id
      }
      const key = keyOf(r.reader, f)
      const id = newId(r.item_id, r.reader, key, lineOf(f), r.run_id)
      known.push({ id, key, line: lineOf(f) })
      return id
    })
    places.set(r.run_id, ids)
    if (!report) {
      if (r.sent !== null) write.run(r.report, null, r.run_id)
      continue
    }
    for (const [i, f] of findings.entries()) f.id = ids[i]
    for (const [i, f] of resolved.entries()) {
      const row = resolvedRows[i]
      if (row) f.id = row.id
    }
    // `sent`: the numbers, concerns first, become the ids of those findings
    const ordered = [...findings.filter(blocking), ...findings.filter((f) => !blocking(f))]
    let sent: string | null = null
    if (r.sent !== null) {
      let numbers: unknown
      try {
        numbers = JSON.parse(r.sent)
      } catch {
        numbers = []
      }
      const sentIds = (Array.isArray(numbers) ? numbers : []).flatMap((n) => {
        const id = typeof n === 'number' ? ordered[n - 1]?.id : undefined
        return id === undefined ? [] : [id]
      })
      sent = JSON.stringify([...new Set(sentIds)].sort((a, b) => a - b))
    }
    write.run(JSON.stringify(report), sent, r.run_id)
  }

  /** the id of place `finding` of reading `run`; a place that names no finding gets one */
  const made = new Map<string, number>()
  const idOf = (
    run: string,
    finding: number,
    fallback: { item: string; reader: string; key: string; line: number | null },
  ) => {
    const id = places.get(run)?.[finding]
    if (id !== undefined) return id
    const memo = `${run}\u0000${finding}`
    const had = made.get(memo)
    if (had !== undefined) return had
    const fresh = newId(fallback.item, fallback.reader, fallback.key, fallback.line, run)
    made.set(memo, fresh)
    return fresh
  }

  // proofs and their checks: the place becomes the id. Negative first, so no two rows of a
  // reading ever share a key on the way (the ids are positive, the places 0 and up).
  for (const table of ['work_proofs', 'work_proof_checks']) {
    if (!columnsOf(db, table).includes('finding')) continue
    db.exec(`UPDATE ${table} SET finding = -1 - finding`)
    const pairs = db.prepare(`SELECT DISTINCT run_id, item_id, finding FROM ${table}`).all() as {
      run_id: string
      item_id: string
      finding: number
    }[]
    const set = db.prepare(`UPDATE ${table} SET finding = ? WHERE run_id = ? AND finding = ?`)
    for (const p of pairs) {
      const place = -1 - p.finding
      const id = idOf(p.run_id, place, {
        item: p.item_id,
        reader: readerOf.get(p.run_id)?.reader ?? 'second',
        key: '',
        line: null,
      })
      set.run(id, p.run_id, p.finding)
    }
    db.exec(`ALTER TABLE ${table} RENAME COLUMN finding TO finding_id`)
  }

  // the review loop's rows: the place in the reading they were last seen in becomes the id
  if (columnsOf(db, 'work_review_findings').includes('finding')) {
    const loopRows = db
      .prepare('SELECT id, item_id, reader, key, line, reading, finding FROM work_review_findings')
      .all() as {
      id: number
      item_id: string
      reader: string
      key: string
      line: number | null
      reading: string
      finding: number
    }[]
    const set = db.prepare('UPDATE work_review_findings SET finding = ? WHERE id = ?')
    for (const l of loopRows)
      set.run(
        idOf(l.reading, l.finding, { item: l.item_id, reader: l.reader, key: l.key, line: l.line }),
        l.id,
      )
    db.exec('ALTER TABLE work_review_findings RENAME COLUMN finding TO finding_id')
  }
}

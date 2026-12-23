import { expect, it } from 'vitest'
import type { Sandbox } from '../sandbox/sandbox.js'
import { checkEventRows } from './event-rows.testing.js'
import type { RereadCandidate } from './reread.js'
import { type RereadResult, renderRereadSummary, rereadSummary } from './reread.js'
import { answerWith, RATE_LIMIT_TEXT, taskWithPr } from './test-support.testing.js'

checkEventRows()

const result = (was: string, now: RereadResult['verdict'], actedOn = false): RereadResult =>
  ({
    candidate: { reading: { verdict: was }, actedOn },
    verdict: now,
    classify: null,
    run_id: null,
    cost_usd: 0.5,
    text: '',
  }) as RereadResult

it('a reading that could not be read again is in no comparison, only in the count and the cost', () => {
  const s = rereadSummary([
    result('ok', 'concerns'),
    result('ok', 'error'),
    result('notes', 'error', true),
    result('notes', 'concerns', true),
  ])
  expect(s).toMatchObject({
    readings: 4,
    cost_usd: 2,
    errors: 2,
    ok: { readings: 1, falseAlarms: 1 },
    notes: { readings: 1, actedOn: 1, actedOnNowConcerns: 1 },
  })
  // the rates are over the readings compared
  expect(renderRereadSummary(s)).toContain('(false alarms) 1 (100%)')
  expect(renderRereadSummary(s)).toContain('of those now concerns 1 (100%)')
})

it('--reread: recorded notes and ok readings of a period, read again at their head; nothing is recorded', async () => {
  const report = {
    summary: '',
    findings: [
      {
        kind: 'quality',
        weight: 'note',
        file: 'a.txt',
        title: 'conflict markers committed',
        scenario: 'a build that reads a.txt → fails on <<<<<<<',
      },
    ],
  }
  const { items, factory, item, repo, prompts } = await taskWithPr(answerWith(report))
  const head = await repo.head()
  const sql = items.store.sql
  const reading = (run_id: string, verdict: string, at: string, more = {}) => {
    items.pulls.addReview({
      item_id: item.id,
      head,
      run_id,
      verdict: verdict as 'ok',
      report: { summary: '', findings: [] },
      cost_usd: 0.5,
      turns: 3,
      duration_s: 10,
      ...more,
    })
    sql.run('UPDATE work_reviews SET created_at = ? WHERE run_id = ?', at, run_id)
  }
  const said = (text: string, at: string) => {
    items.event(item.id, 'human', 'message', text)
    sql.run(
      'UPDATE work_events SET at = ? WHERE id = (SELECT MAX(id) FROM work_events WHERE item_id = ?)',
      at,
      item.id,
    )
  }
  reading('R-old', 'notes', '2026-11-20T10:00:00.000Z') // before the period
  reading('R-notes', 'notes', '2026-12-01T10:00:00.000Z')
  said('the build fails: conflict markers in a.txt', '2026-12-01T11:00:00.000Z')
  reading('R-ok', 'ok', '2026-12-02T10:00:00.000Z')
  reading('R-concerns', 'concerns', '2026-12-02T11:00:00.000Z')
  reading('R-round', 'notes', '2026-12-02T12:00:00.000Z', { scope: 'round' })
  reading('R-deep', 'notes', '2026-12-02T13:00:00.000Z', { reader: 'deep' })
  const { candidates, rounds } = factory.rereadCandidates({ since: '2026-12-01T00:00:00.000Z' })
  expect(rounds).toBe(1)
  expect(candidates.map((c) => [c.reading.run_id, c.reading.verdict, c.actedOn])).toEqual([
    ['R-notes', 'notes', true],
    ['R-ok', 'ok', false],
  ])
  expect(
    factory.rereadCandidates({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-02T00:00:00.000Z',
    }).candidates.length,
  ).toBe(1)
  expect(factory.rereadCandidates({ since: '2026-12-01', repo: 'other/repo' }).candidates).toEqual(
    [],
  )
  const readings = () => sql.all('SELECT run_id FROM work_reviews').length
  const recorded = readings()
  const events = items.events(item.id).length
  const [notes, ok] = [
    await factory.reread(candidates[0] as RereadCandidate),
    await factory.reread(candidates[1] as RereadCandidate),
  ]
  // the task as the reading saw it: not what the human said after it
  expect(prompts.at(-2)).not.toContain('conflict markers in a.txt')
  expect(prompts.at(-1)).toContain('conflict markers in a.txt')
  expect([notes?.verdict, ok?.verdict]).toEqual(['concerns', 'concerns'])
  expect(notes).toMatchObject({ classify: 'scenario', cost_usd: 0.04 })
  // nothing on the task
  expect(readings()).toBe(recorded)
  expect(items.events(item.id).length).toBe(events)
  // a head that is gone is an error of that reading, not of the batch
  const gone = { ...(candidates[0] as RereadCandidate) }
  gone.reading = { ...gone.reading, head: 'f'.repeat(40) }
  const failed = await factory.reread(gone, 'weight')
  expect(failed).toMatchObject({ verdict: 'error', classify: 'weight', run_id: null })
  expect(failed.text).toMatch(/^could not be read again: /)
})

it("--reread: a reading the model API's rate limit cut off says so, with the retry-after, for the batch to wait", async () => {
  const report = { summary: '', findings: [] }
  const { items, factory, item, repo } = await taskWithPr(answerWith(report))
  const head = await repo.head()
  items.pulls.addReview({
    item_id: item.id,
    head,
    run_id: 'R-ok',
    verdict: 'ok',
    report,
    cost_usd: 0.5,
    turns: 3,
    duration_s: 10,
  })
  const [candidate] = factory.rereadCandidates({ since: '2000-01-01' }).candidates
  const deps = (factory as unknown as { deps: { sandbox: Sandbox } }).deps
  const inner = deps.sandbox
  let left = 1
  deps.sandbox = {
    ...inner,
    exec: async (req) => {
      const reading = req.mounts?.some((m) => m.container === '/tiller/prompt.md')
      if (!reading || left === 0) return inner.exec(req)
      left--
      const result = { type: 'result', subtype: 'success', is_error: true, result: RATE_LIMIT_TEXT }
      return {
        exitCode: 1,
        timedOut: false,
        stdout: JSON.stringify(result),
        stderr: '',
        duration_s: 1,
      }
    },
  }
  const cut = await factory.reread(candidate as RereadCandidate)
  expect(cut).toMatchObject({ verdict: 'error', rateLimited: {} })
  expect(cut.text).toContain("the model API's rate limit")
  // the next reading succeeds, and says nothing of a rate limit
  const read = await factory.reread(candidate as RereadCandidate)
  expect(read.verdict).toBe('ok')
  expect(read.rateLimited).toBeUndefined()
})

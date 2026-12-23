import { expect, it } from 'vitest'
import { type RereadResult, renderRereadSummary, rereadSummary } from './reread.js'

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

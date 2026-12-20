import { afterEach, expect, it, vi } from 'vitest'
import {
  ago,
  benchmarkLabel,
  duration,
  importNotice,
  pct,
  pp,
  signedPct,
  sourceLinkLabel,
  stripAnsi,
  usd,
  when,
} from './format'

afterEach(() => vi.useRealTimers())

it('formats shares, deltas and money; nothing is a dash', () => {
  expect(pct(0.3333)).toBe('33.3%')
  expect(pp(0.05)).toBe('+5.0 pp')
  expect(pp(-0.125)).toBe('-12.5 pp')
  expect(usd(1.239)).toBe('$1.24')
  expect(usd(0.0041, 3)).toBe('$0.004')
  expect(usd(null)).toBe('—')
  expect(usd(undefined)).toBe('—')
  expect(signedPct(0.15)).toBe('+15%')
  expect(signedPct(-0.5)).toBe('-50%')
  expect(signedPct(null)).toBe('—')
})

it('durations read as minutes and seconds', () => {
  expect(duration(42.4)).toBe('42s')
  expect(duration(125)).toBe('2m 5s')
  expect(duration(0)).toBe('0s')
  expect(duration(null)).toBe('—')
})

it('says how long ago, then the date', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-15T12:00:00Z'))
  expect(ago(null)).toBe('never')
  expect(ago('2026-12-15T11:59:48Z')).toBe('12s ago')
  expect(ago('2026-12-15T11:55:00Z')).toBe('5 min ago')
  expect(ago('2026-12-15T09:00:00Z')).toBe('3 h ago')
  // a time in the future (clock skew) is now, not a negative age
  expect(ago('2026-12-15T12:00:30Z')).toBe('0s ago')
  // older than a day: the date, as `when` writes it
  expect(ago('2026-12-01T09:00:00Z')).toBe(when('2026-12-01T09:00:00Z'))
  expect(when('2026-12-01T09:00:00Z')).toMatch(/1/)
})

it('strips terminal colours, keeps the text', () => {
  const esc = String.fromCharCode(27)
  expect(stripAnsi(`${esc}[31mFAIL${esc}[0m a.test.ts ${esc}[1;32m✓${esc}[m`)).toBe(
    'FAIL a.test.ts ✓',
  )
  expect(stripAnsi('plain [31m text')).toBe('plain [31m text')
})

it('a benchmark is called by its name, else by its id', () => {
  expect(benchmarkLabel({ name: 'base', id: 'base-1a2b' })).toBe('base')
  expect(benchmarkLabel({ name: null, id: 'base-1a2b' })).toBe('base-1a2b')
})

it('says what an import made and what it cancelled', () => {
  expect(importNotice({ imported: [], closed: [] })).toBe('Nothing new to import.')
  expect(importNotice({ imported: ['T-4', 'T-5'], closed: [] })).toBe('Imported T-4, T-5.')
  expect(importNotice({ imported: [], closed: ['T-2'] })).toBe(
    'Nothing new to import. Cancelled T-2: their alerts are fixed or dismissed.',
  )
  expect(importNotice({ imported: ['T-4'], closed: ['T-2', 'T-3'] })).toBe(
    'Imported T-4. Cancelled T-2, T-3: their alerts are fixed or dismissed.',
  )
})

it("labels a task's external link by its source", () => {
  expect(sourceLinkLabel('dependabot')).toBe('Alert')
  expect(sourceLinkLabel('code-scanning')).toBe('Alert')
  expect(sourceLinkLabel('github')).toBe('Issue')
})

import { expect, it } from 'vitest'
import { findingsText, parseWhich } from './task.js'

it('`task review --send` takes all, a level, or finding numbers', () => {
  expect(parseWhich('all')).toBe('all')
  expect(parseWhich('concerns')).toBe('concerns')
  expect(parseWhich('notes')).toBe('notes')
  expect(parseWhich('1, 3')).toEqual([1, 3])
  for (const bad of ['0', '1,x', '', 'some', '-1'])
    expect(() => parseWhich(bad)).toThrow(/--send takes all, concerns, notes or finding numbers/)
})

it('`task review --findings` prints each finding with its proof when the reading proved', () => {
  const at = { run_id: 'rv-1', head: 'abcdef123', verdict: 'concerns', created_at: 't' }
  const report = {
    summary: '',
    findings: [
      {
        id: 7,
        kind: 'quality' as const,
        weight: 'change' as const,
        file: 'a.ts',
        title: 'open',
        detail: '',
      },
      {
        id: 8,
        kind: 'quality' as const,
        weight: 'change' as const,
        file: '',
        title: 'words',
        detail: '',
      },
    ],
  }
  const proof = {
    finding_id: 7,
    run_id: 'rv-1',
    head: 'abcdef123',
    state: 'proven' as const,
    test_path: 'a.proof.test.ts',
    test_name: null,
    reason: null,
    detail: 'expected 1',
    result_on_branch: 'failed' as const,
    result_after_fix: null,
    after_fix_head: null,
    refusal: null,
    open: true,
  }
  expect(findingsText({ ...at, report }, [proof])).toBe(
    [
      'reading rv-1 of abcdef1 (concerns, t)',
      '',
      '1. [quality] `a.ts` open',
      '   proven, still open: test `a.proof.test.ts`',
      '   on the branch at abcdef1: failed: expected 1',
      '   after the fix: not run yet',
      '2. [quality] words',
      '   claimed: no test, a claim in words',
    ].join('\n'),
  )
  expect(findingsText({ ...at, report }, [])).toBe(
    'reading rv-1 of abcdef1 (concerns, t)\n\n1. [quality] `a.ts` open\n2. [quality] words',
  )
  expect(findingsText({ ...at, report: { summary: '', findings: [] } }, [])).toMatch(/no findings$/)
})

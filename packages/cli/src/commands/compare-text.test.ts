import { compareRuns } from '@codetiller/core'
import { expect, it } from 'vitest'
import { renderComparison } from './compare-text.js'

const rows = (spec: Record<string, string[]>) =>
  Object.entries(spec).flatMap(([task_id, outs]) =>
    outs.map((outcome) => ({ task_id, outcome, cost_usd: 0.1, duration_s: 10 })),
  )

const a = rows({ t1: ['fail', 'fail'], t2: ['fail', 'fail'], t3: ['success', 'success'] })
const b = rows({
  t1: ['success', 'success'],
  t2: ['success', 'success'],
  t3: ['success', 'success'],
})

it('prints both sides, the delta and what to do about it', () => {
  const text = renderComparison({
    a: 'base',
    b: 'with-skill',
    split: 'holdout',
    ids: { a: 'base-1a2b', b: 'with-skill-3c4d' },
    all: compareRuns(a, b),
    sub: null,
  })
  const lines = text.split('\n')
  expect(lines[0]).toBe('split holdout · 3 paired tasks · base-1a2b vs with-skill-3c4d')
  expect(text).toMatch(/^success\s+33\.3%\s+100\.0%\s+\+66\.7 pp/m)
  expect(text).toMatch(/^runs\s+6\s+6\s*$/m)
  expect(text).toContain('tasks improved   2 · worse 0')
  expect(text).toMatch(/^recommendation {3}(PROMOTE with-skill|KEEP base)/m)
  expect(text).not.toContain('solvable from the issue')
})

it('adds the table without the underspecified tasks when there is one', () => {
  const solvable = (r: { task_id: string }) => r.task_id !== 't3'
  const text = renderComparison({
    a: 'base',
    b: 'with-skill',
    split: 'all',
    ids: { a: 'A', b: 'B' },
    all: compareRuns(a, b),
    sub: compareRuns(a.filter(solvable), b.filter(solvable)),
  })
  expect(text).toContain('solvable from the issue · 2 tasks (1 labelled underspecified left out)')
  // the second table has no per-run metrics
  expect(text.match(/^success /gm)).toHaveLength(2)
  expect(text.match(/^per run /gm) ?? []).toHaveLength(1)
})

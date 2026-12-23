import { expect, it } from 'vitest'
import { markersRemain } from './messages.js'

it('markersRemain: names the files with conflict markers, at most ten', () => {
  expect(markersRemain(['a.ts', 'b.ts'])).toBe(
    'verification failed: conflict markers remain in a.ts, b.ts',
  )
  const many = Array.from({ length: 12 }, (_, i) => `f${i}`)
  expect(markersRemain(many)).toMatch(/f8, f9$/)
})

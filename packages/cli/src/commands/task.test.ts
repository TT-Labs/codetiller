import { expect, it } from 'vitest'
import { parseWhich } from './task.js'

it('`task review --send` takes all, a level, or finding numbers', () => {
  expect(parseWhich('all')).toBe('all')
  expect(parseWhich('concerns')).toBe('concerns')
  expect(parseWhich('notes')).toBe('notes')
  expect(parseWhich('1, 3')).toEqual([1, 3])
  for (const bad of ['0', '1,x', '', 'some', '-1'])
    expect(() => parseWhich(bad)).toThrow(/--send takes all, concerns, notes or finding numbers/)
})

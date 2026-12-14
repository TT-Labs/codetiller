import Database from 'better-sqlite3'
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { Db, fromJson, onUnreadable, toJson } from './db.js'

const notes: string[] = []
const restore = onUnreadable((m) => notes.push(m))
afterEach(() => {
  notes.length = 0
})

const Shape = z.object({ name: z.string(), n: z.number().default(0) })

it('reads a JSON column in the shape this build knows, defaults filled in', () => {
  expect(fromJson('{"name":"a"}', Shape, 'thing')).toEqual({ name: 'a', n: 0 })
  expect(fromJson(null, Shape, 'thing')).toBeNull()
  expect(fromJson('', Shape, 'thing')).toBeNull()
  expect(notes).toEqual([])
})

it('a value of another shape, or not JSON, is absent and said once per kind', () => {
  expect(fromJson('{"name":7}', Shape, 'odd thing')).toBeNull()
  expect(fromJson('{"name":8}', Shape, 'odd thing')).toBeNull()
  expect(fromJson('{not json', Shape, 'broken thing')).toBeNull()
  expect(notes).toHaveLength(2)
  expect(notes[0]).toMatch(/a stored odd thing cannot be read and is treated as absent \(name: /)
  expect(notes[1]).toMatch(/a stored broken thing cannot be read/)
})

it('writes null for nothing', () => {
  expect(toJson(null)).toBeNull()
  expect(toJson(undefined)).toBeNull()
  expect(toJson([])).toBe('[]')
})

it('typed queries, one prepared statement per SQL text, one clock', () => {
  const raw = new Database(':memory:')
  raw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, at TEXT)')
  const db = new Db(raw, () => '2026-12-15T00:00:00.000Z')
  expect(db.run('INSERT INTO t (at) VALUES (?)', db.now())).toBe(1)
  expect(db.run('INSERT INTO t (at) VALUES (@at)', { at: db.now() })).toBe(1)
  expect(db.one<{ id: number }>('SELECT id FROM t WHERE id = ?', 2)).toEqual({ id: 2 })
  expect(db.one('SELECT id FROM t WHERE id = ?', 9)).toBeUndefined()
  expect(db.all<{ at: string }>('SELECT at FROM t')).toEqual([
    { at: '2026-12-15T00:00:00.000Z' },
    { at: '2026-12-15T00:00:00.000Z' },
  ])
  expect(db.run('DELETE FROM t WHERE id > ?', 5)).toBe(0)
  restore()
})

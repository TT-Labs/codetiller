import { expect, it } from 'vitest'
import { Db } from '../store/db.js'
import { Store } from '../store/store.js'
import { McpWrites, mcpSettings, mcpWriteAllowed, utcDay } from './mcp-settings.js'

it('reads server.mcp; absent is off, with reads only, 50 writes a day and create_task issue', () => {
  const off = { enabled: false, tools: ['read'], write_calls_per_day: 50, create_task: 'issue' }
  expect(mcpSettings(undefined)).toEqual(off)
  expect(mcpSettings(null)).toEqual(off)
  expect(mcpSettings({})).toEqual(off)
  expect(mcpSettings({ enabled: true })).toEqual({ ...off, enabled: true })
  expect(
    mcpSettings({ enabled: true, tools: ['read', 'write', 'write'], write_calls_per_day: 5 }),
  ).toEqual({
    enabled: true,
    tools: ['read', 'write'],
    write_calls_per_day: 5,
    create_task: 'issue',
  })
  for (const mode of ['issue', 'local', 'off'])
    expect(mcpSettings({ create_task: mode }).create_task).toBe(mode)
  // nothing at all may be called: a valid, if odd, choice
  expect(mcpSettings({ enabled: true, tools: [] }).tools).toEqual([])
})

it('a broken server.mcp is an error naming the key, not a guess', () => {
  expect(() => mcpSettings('on')).toThrow(/server\.mcp must be a map/)
  expect(() => mcpSettings([])).toThrow(/server\.mcp must be a map/)
  expect(() => mcpSettings({ enable: true })).toThrow(/server\.mcp: unknown key enable/)
  expect(() => mcpSettings({ enabled: 'yes' })).toThrow(
    /server\.mcp\.enabled must be true or false/,
  )
  expect(() => mcpSettings({ tools: 'read' })).toThrow(
    /server\.mcp\.tools must be a list of read, write/,
  )
  expect(() => mcpSettings({ tools: ['admin'] })).toThrow(/server\.mcp\.tools/)
  for (const n of [0, -1, 1.5, '50', null])
    expect(() => mcpSettings({ write_calls_per_day: n })).toThrow(
      /server\.mcp\.write_calls_per_day must be a positive integer/,
    )
  for (const v of ['github', true, null, ['issue']])
    expect(() => mcpSettings({ create_task: v })).toThrow(
      /server\.mcp\.create_task must be one of issue, local, off/,
    )
})

it('an MCP client writes to create, enqueue, cancel, import and sync only', () => {
  for (const path of [
    '/api/tasks',
    '/api/tasks/T-1/enqueue',
    '/api/tasks/T-1/cancel',
    '/api/tasks/import',
    '/api/tasks/sync',
  ])
    expect([path, mcpWriteAllowed('POST', path)]).toEqual([path, true])
  for (const path of [
    '/api/tasks/T-1/verify',
    '/api/tasks/T-1/complete',
    '/api/tasks/T-1/update',
    '/api/tasks/T-1/park',
    '/api/tasks/T-1/unpark',
    '/api/tasks/T-1/ci',
    '/api/tasks/T-1/review/send',
    '/api/tasks/T-1/split',
    '/api/tasks/T-1/attempts',
    '/api/tasks/T-1/pick',
    '/api/tasks/T-1/enqueue/x',
    '/api/tasks/',
    '/api/tasks/../tasks/T-1/enqueue',
  ])
    expect([path, mcpWriteAllowed('POST', path)]).toEqual([path, false])
  for (const [method, path] of [
    ['PUT', '/api/tasks/settings'],
    ['PUT', '/api/tasks/T-1/experiment'],
    ['PUT', '/api/tasks/T-1/model'],
    ['DELETE', '/api/tasks/T-1/cancel'],
    ['PUT', '/api/tasks/T-1/enqueue'],
  ] as const)
    expect([method, path, mcpWriteAllowed(method, path)]).toEqual([method, path, false])
})

it('counts writes per token and UTC day, up to the limit and not past it', () => {
  const store = new Store(':memory:', '/tmp/unused')
  let now = '2026-12-22T23:59:59.000Z'
  const writes = new McpWrites(new Db(store.db, () => now))
  expect(writes.today('a')).toBe(0)
  expect([writes.take('a', 2), writes.take('a', 2), writes.take('a', 2)]).toEqual([
    true,
    true,
    false,
  ])
  // a refused write is not counted
  expect(writes.today('a')).toBe(2)
  // another token has its own
  expect(writes.take('b', 2)).toBe(true)
  // a raised limit lets more through the same day
  expect(writes.take('a', 3)).toBe(true)
  expect(writes.take('a', 0)).toBe(false)
  // the next UTC day starts again
  now = '2026-12-23T00:00:00.000Z'
  expect(utcDay(now)).toBe('2026-12-23')
  expect(writes.today('a')).toBe(0)
  expect(writes.take('a', 2)).toBe(true)
  store.close()
})

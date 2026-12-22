import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { UserError } from '../util/errors.js'
import { WorkerLock } from './worker-lock.js'

const file = () => join(mkdtempSync(join(tmpdir(), 'tiller-lock-')), 'cache', 'worker.lock')
/** a process that is certainly alive and is not this one */
const OTHER = process.ppid
const holder = (pid: number, host = 'here') => ({ pid, host, since: '' })

it('a second worker of the same working directory is refused while the first lives', () => {
  const f = file()
  const first = new WorkerLock(f, holder(OTHER))
  first.claim(new Date('2026-12-22T10:00:00Z'))
  // idempotent for the holder
  first.claim()
  const second = new WorkerLock(f, holder(process.pid))
  expect(() => second.claim()).toThrow(UserError)
  expect(() => second.claim()).toThrow(`process ${OTHER}, since 2026-12-22T10:00:00.000Z`)
  // a refused worker does not remove the holder's file
  second.release()
  expect(JSON.parse(readFileSync(f, 'utf8'))).toMatchObject({ pid: OTHER, host: 'here' })
  first.release()
  expect(existsSync(f)).toBe(false)
  second.claim()
  expect(JSON.parse(readFileSync(f, 'utf8'))).toMatchObject({ pid: process.pid })
})

it('a file a killed worker left is taken over: process gone, same process again, or another host', () => {
  for (const left of [
    // no such process (pid 2^22 is above any default pid_max; on macOS above the limit too)
    holder(4_194_304),
    // a restarted container starts again as the same pid
    holder(process.pid),
    // a container that was replaced: its processes cannot be asked about from here
    holder(OTHER, 'gone'),
  ]) {
    const f = file()
    new WorkerLock(f, left).claim()
    const next = new WorkerLock(f, holder(process.pid))
    next.claim()
    expect(JSON.parse(readFileSync(f, 'utf8'))).toMatchObject({ pid: process.pid, host: 'here' })
  }
})

it('a file that cannot be read is no holder', () => {
  const f = file()
  new WorkerLock(f, holder(OTHER)).claim()
  writeFileSync(f, 'not json')
  const next = new WorkerLock(f, holder(process.pid))
  next.claim()
  expect(JSON.parse(readFileSync(f, 'utf8'))).toMatchObject({ pid: process.pid })
})

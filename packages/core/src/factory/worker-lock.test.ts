import { existsSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { UserError } from '../util/errors.js'
import { WorkerLock, type WorkerLockOptions } from './worker-lock.js'

const file = () => join(mkdtempSync(join(tmpdir(), 'tiller-lock-')), 'cache', 'worker.lock')
/** a process that is certainly alive and is not this one */
const OTHER = process.ppid
/** no such process: above any default pid_max */
const GONE = 4_194_304
const who = (pid: number, host = 'here', o: WorkerLockOptions = {}): WorkerLockOptions => ({
  me: { pid, host },
  // no real waiting in a test
  sleep: () => {},
  ...o,
})
const holderOf = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as { pid: number; host: string }
const age = (f: string, ms: number) => {
  const t = new Date(Date.now() - ms)
  utimesSync(f, t, t)
}

it('a second worker of the same working directory is refused while the first lives', () => {
  const f = file()
  const first = new WorkerLock(f, who(OTHER))
  first.claim()
  // idempotent for the holder
  first.claim()
  const second = new WorkerLock(f, who(process.pid))
  expect(() => second.claim()).toThrow(UserError)
  expect(() => second.claim()).toThrow(`process ${OTHER} on here`)
  // the refusal says how to get out when no worker runs
  expect(() => second.claim()).toThrow(`remove ${f}`)
  // a refused worker does not remove the holder's file
  second.release()
  expect(holderOf(f)).toMatchObject({ pid: OTHER, host: 'here' })
  first.release()
  expect(existsSync(f)).toBe(false)
  second.claim()
  expect(holderOf(f)).toMatchObject({ pid: process.pid })
  second.release()
})

it('a file a killed worker left is taken over when its process is gone', () => {
  const f = file()
  new WorkerLock(f, who(GONE)).claim()
  const next = new WorkerLock(f, who(process.pid))
  next.claim()
  expect(holderOf(f)).toMatchObject({ pid: process.pid, host: 'here' })
  next.release()
})

it('a live process id is not a holder when the file has not been touched for long: the id was given again', () => {
  const f = file()
  new WorkerLock(f, who(OTHER)).claim()
  age(f, 31_000)
  const next = new WorkerLock(f, who(process.pid))
  next.claim()
  expect(holderOf(f)).toMatchObject({ pid: process.pid })
  next.release()
})

it('a holder a process id cannot settle is watched for a beat: another host, or the same process id', () => {
  for (const left of [who(OTHER, 'elsewhere'), who(process.pid)]) {
    // no beat while the starter watches: the holder is gone
    const quiet = file()
    new WorkerLock(quiet, left).claim()
    let slept = 0
    const next = new WorkerLock(
      quiet,
      who(process.pid, 'here', {
        sleep: (ms) => {
          slept += ms
        },
      }),
    )
    next.claim()
    expect(slept).toBe(12_000)
    expect(holderOf(quiet)).toMatchObject({ pid: process.pid, host: 'here' })
    next.release()

    // a beat while the starter watches: a worker lives there
    const beating = file()
    new WorkerLock(beating, left).claim()
    const refused = new WorkerLock(
      beating,
      who(process.pid, 'here', { sleep: () => age(beating, -5000) }),
    )
    expect(() => refused.claim()).toThrow(UserError)
    expect(holderOf(beating)).toMatchObject(left.me as object)
  }
})

it('the holder touches its file, and stops when it gives the lock back', async () => {
  const f = file()
  const lock = new WorkerLock(f, who(process.pid, 'here', { beatMs: 10 }))
  lock.claim()
  age(f, 20_000)
  await new Promise((r) => setTimeout(r, 60))
  expect(Date.now() - statSync(f).mtimeMs).toBeLessThan(5000)
  lock.release()
  expect(existsSync(f)).toBe(false)
})

it("a file that is no holder's is judged by its age: fresh it may be a worker starting, old it is nothing", () => {
  const fresh = file()
  new WorkerLock(fresh, who(OTHER)).claim()
  writeFileSync(fresh, '')
  // watched without a change: nobody is writing it
  const a = new WorkerLock(fresh, who(process.pid))
  a.claim()
  expect(holderOf(fresh)).toMatchObject({ pid: process.pid })
  a.release()

  const changing = file()
  new WorkerLock(changing, who(OTHER)).claim()
  writeFileSync(changing, '')
  const b = new WorkerLock(
    changing,
    who(process.pid, 'here', { sleep: () => writeFileSync(changing, '{"pid":1,"host":"x"}') }),
  )
  expect(() => b.claim()).toThrow(UserError)
})

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { UserError } from '../util/errors.js'

interface Holder {
  pid: number
  host: string
  since: string
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // no such process; a process of another user (EPERM) is still a process
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const read = (file: string): Holder | undefined => {
  try {
    const h = JSON.parse(readFileSync(file, 'utf8')) as Partial<Holder>
    return typeof h.pid === 'number' && typeof h.host === 'string'
      ? { pid: h.pid, host: h.host, since: String(h.since ?? '') }
      : undefined
  } catch {
    return undefined
  }
}

/**
 * One worker per working directory. A worker that starts takes every RUNNING task for a run its
 * predecessor was killed in, fails it and removes the containers: next to a live worker that ends
 * the live worker's runs. So a worker holds this file while it works, and a second one is refused
 * before it touches anything.
 *
 * The file names the holder's process and host. It is left behind by a killed worker; it is then
 * taken over when that process is gone, when it is this process (a restarted container starts
 * again as the same pid), or when the host differs (a container that was replaced).
 */
export class WorkerLock {
  private held = false

  constructor(
    private readonly file: string,
    private readonly me: Holder = { pid: process.pid, host: hostname(), since: '' },
  ) {}

  /** Take the lock, or throw a {@link UserError} naming the worker that holds it. Idempotent. */
  claim(now = new Date()) {
    if (this.held) return
    mkdirSync(dirname(this.file), { recursive: true })
    const body = JSON.stringify({ ...this.me, since: now.toISOString() })
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // exclusive create: of two workers starting at once, one gets it
        writeFileSync(this.file, body, { flag: 'wx' })
        this.held = true
        return
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
      const holder = read(this.file)
      const live =
        holder && holder.host === this.me.host && holder.pid !== this.me.pid && alive(holder.pid)
      if (live)
        throw new UserError(
          `a worker is already running in this working directory (process ${holder.pid}, since ${holder.since}): stop it first, or let it run the queue`,
        )
      rmSync(this.file, { force: true })
    }
    throw new UserError('could not take the worker lock: another worker is starting')
  }

  /** Give the lock back; only the holder removes the file. */
  release() {
    if (!this.held) return
    this.held = false
    const holder = read(this.file)
    if (holder?.pid === this.me.pid && holder.host === this.me.host)
      rmSync(this.file, { force: true })
  }
}

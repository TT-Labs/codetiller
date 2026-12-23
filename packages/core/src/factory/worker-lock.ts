import {
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { UserError } from '../util/errors.js'

interface Holder {
  pid: number
  host: string
  since: string
}

export interface WorkerLockOptions {
  /** who claims: this process on this host */
  me?: { pid: number; host: string }
  /** how often the holder touches the file */
  beatMs?: number
  /** a file not touched for this long has no live holder, whatever its process id says */
  staleMs?: number
  /** how long a starter watches a file it cannot judge otherwise, for a beat */
  watchMs?: number
  now?: () => number
  /** block for a while (the claim is made once, at start-up, before anything runs) */
  sleep?: (ms: number) => void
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

const block = (ms: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

interface Seen {
  raw: string
  holder?: Holder
  mtime: number
}

const look = (file: string): Seen | undefined => {
  try {
    const raw = readFileSync(file, 'utf8')
    const mtime = statSync(file).mtimeMs
    try {
      const h = JSON.parse(raw) as Partial<Holder>
      if (typeof h.pid === 'number' && typeof h.host === 'string')
        return { raw, mtime, holder: { pid: h.pid, host: h.host, since: String(h.since ?? '') } }
    } catch {
      // not a holder's file: judged by its age alone
    }
    return { raw, mtime }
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
 * The file names the holder's process and host, and the holder touches it every few seconds. A
 * killed worker leaves it behind; whether a file still has a holder is decided so:
 *
 * - not touched for `staleMs`: no holder, whatever its process id says (the id of a killed worker
 *   may belong to something else after a reboot);
 * - a process of this host that is gone: no holder;
 * - a live process of this host, file touched lately: held;
 * - anything a process id cannot settle (another host: a container next to this one, or one that
 *   was replaced; this very process id: a restarted container starts again under the same one; a
 *   file being written): the starter watches the file for `watchMs`. A beat means it is held.
 */
export class WorkerLock {
  private held = false
  private beat: NodeJS.Timeout | undefined
  private readonly me: { pid: number; host: string }
  private readonly beatMs: number
  private readonly staleMs: number
  private readonly watchMs: number
  private readonly now: () => number
  private readonly sleep: (ms: number) => void

  constructor(
    private readonly file: string,
    o: WorkerLockOptions = {},
  ) {
    this.me = o.me ?? { pid: process.pid, host: hostname() }
    this.beatMs = o.beatMs ?? 5000
    this.staleMs = o.staleMs ?? 30_000
    this.watchMs = o.watchMs ?? 12_000
    this.now = o.now ?? Date.now
    this.sleep = o.sleep ?? block
  }

  /** Take the lock, or throw a {@link UserError} naming the worker that holds it. Idempotent. */
  claim() {
    if (this.held) return
    mkdirSync(dirname(this.file), { recursive: true })
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.create()) {
        this.held = true
        this.beat = setInterval(() => this.touch(), this.beatMs)
        this.beat.unref()
        return
      }
      const seen = look(this.file)
      if (!seen) continue
      if (this.holds(seen)) throw this.refusal(seen.holder)
      // put aside, not removed: only the file that was judged goes, never one written since
      if (look(this.file)?.raw === seen.raw)
        try {
          renameSync(this.file, `${this.file}.stale-${this.me.pid}`)
          rmSync(`${this.file}.stale-${this.me.pid}`, { force: true })
        } catch {
          // another starter was faster: look again
        }
    }
    throw this.refusal(look(this.file)?.holder)
  }

  /** Give the lock back; only the holder removes the file. Call it last, when nothing runs. */
  release() {
    if (!this.held) return
    this.held = false
    clearInterval(this.beat)
    if (this.mine()) rmSync(this.file, { force: true })
  }

  /** the file appears with its content, or not at all: a starter never reads it half written */
  private create(): boolean {
    const tmp = `${this.file}.${this.me.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ ...this.me, since: new Date(this.now()).toISOString() }))
    try {
      linkSync(tmp, this.file)
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      return false
    } finally {
      rmSync(tmp, { force: true })
    }
  }

  private mine() {
    const h = look(this.file)?.holder
    return h?.pid === this.me.pid && h.host === this.me.host
  }

  private touch() {
    if (!this.held || !this.mine()) return
    const t = new Date(this.now())
    try {
      utimesSync(this.file, t, t)
    } catch {
      // gone between the look and the touch: the next beat finds out
    }
  }

  private holds(seen: Seen): boolean {
    if (this.now() - seen.mtime >= this.staleMs) return false
    const h = seen.holder
    if (h && h.host === this.me.host && h.pid !== this.me.pid) return alive(h.pid)
    // nothing to ask: wait for a beat
    for (let waited = 0; waited < this.watchMs; waited += 1000) {
      this.sleep(1000)
      const again = look(this.file)
      if (!again) return false
      if (again.mtime !== seen.mtime || again.raw !== seen.raw) return true
    }
    return false
  }

  private refusal(holder: Holder | undefined) {
    const who = holder
      ? `process ${holder.pid} on ${holder.host}, since ${holder.since}`
      : 'it is starting'
    return new UserError(
      `a worker is already running in this working directory (${who}): stop it first, or let it run the queue. If no worker runs, remove ${this.file}`,
    )
  }
}

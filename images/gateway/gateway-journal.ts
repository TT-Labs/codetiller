// What the gateway writes down outside its process: a restart must not lose what a run has spent
// or held back. One line of JSON for each thing that happened, in a file only the gateway reads.
import fs from 'node:fs'
import path from 'node:path'
import { MB } from './common.ts'

const FILE = 'gateway.jsonl'

// the file is written anew from memory once it is this large, or twice what it then was
const REWRITE_AT = 4 * MB

export class Journal {
  private readonly file: string
  private readonly rewriteAt: number
  /** everything that is still of use, as records: what the file is written anew from */
  private readonly state: () => Iterable<object>
  private fd: number | undefined
  private size = 0
  private limit = 0

  /** Throws when the directory cannot be made. Nothing is written before the first `rewrite`. */
  constructor(dir: string, state: () => Iterable<object>, rewriteAt = REWRITE_AT) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.file = path.join(dir, FILE)
    this.state = state
    this.rewriteAt = rewriteAt
  }

  /**
   * The records of the process before this one. The last line may be cut off: that process ended
   * while it wrote it, so what it was about was not done yet. Any other line that does not read
   * throws: which reservation is missing cannot be told.
   */
  read(): unknown[] {
    if (!fs.existsSync(this.file)) return []
    const lines = fs.readFileSync(this.file, 'utf8').split('\n')
    lines.pop()
    return lines.map((line): unknown => JSON.parse(line))
  }

  /**
   * Write a record down; it is with the operating system when this returns, so the end of the
   * process does not lose it. Throws when it cannot be written.
   */
  append(record: object) {
    if (this.fd === undefined || this.size > this.limit) this.rewrite()
    const line = `${JSON.stringify(record)}\n`
    try {
      fs.appendFileSync(this.fd ?? this.file, line)
      this.size += Buffer.byteLength(line)
    } catch (e) {
      // part of the line may be there: nothing is added behind it
      this.close()
      throw e
    }
  }

  /** The file anew, from memory: beside the old one first, which stays until the new one is whole. */
  rewrite() {
    this.close()
    const next = `${this.file}.next`
    fs.writeFileSync(next, '', { mode: 0o600 })
    const fd = fs.openSync(next, 'a')
    try {
      for (const record of this.state()) fs.appendFileSync(fd, `${JSON.stringify(record)}\n`)
      fs.renameSync(next, this.file)
      this.size = fs.fstatSync(fd).size
    } catch (e) {
      fs.closeSync(fd)
      throw e
    }
    this.fd = fd
    this.limit = Math.max(this.rewriteAt, 2 * this.size)
  }

  close() {
    const { fd } = this
    // first: should closing throw, nothing more is written to it all the same
    this.fd = undefined
    if (fd !== undefined) fs.closeSync(fd)
  }
}

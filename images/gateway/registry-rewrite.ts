// An answer of a registry on its way to the client. Package metadata names files by absolute URL,
// which the install cannot reach: such an answer is held, unpacked, rewritten and sent. Every
// other is passed on as it is.
import type http from 'node:http'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { MB } from './common.ts'
import type { Exchange } from './registry-exchange.ts'

// Package metadata is small next to this; a larger JSON answer is passed on as it is. The same
// figure is the most an answer may be once decoded, and the most that is held for rewriting of
// all requests together: an install chooses which documents it asks for and how many at once,
// and must not be able to make the proxy hold more than its memory. What is held counts until it
// was sent, and is unpacked, rewritten and packed a piece at a time, never as a second copy.
export const MAX_REWRITE = 64 * MB

// a client that takes nothing of a held answer for this long is let go, and so is the answer
const SEND_IDLE_MS = 30_000

/** Pairs of what is replaced and what stands in its place. */
export type Pairs = [from: string, to: string][]

/** Pieces of bytes with every `[from, to]` replaced; a match may span pieces. */
export async function* replacing(
  pieces: AsyncIterable<Buffer> | Iterable<Buffer>,
  pairs: Pairs,
): AsyncGenerator<Buffer, void, undefined> {
  /** `next`: where it is found next in the bytes at hand, or -1 */
  const needles = pairs.map(([from, to]) => ({
    from: Buffer.from(from),
    to: Buffer.from(to),
    next: -1,
  }))
  const longest = Math.max(1, ...needles.map(({ from }) => from.length))
  let rest: Buffer = Buffer.alloc(0)
  function* replaced(last: boolean): Generator<Buffer, void, undefined> {
    const buf = rest
    // a match that begins later may not have come whole
    const end = last ? buf.length : Math.max(0, buf.length - longest + 1)
    for (const n of needles) n.next = buf.indexOf(n.from)
    let at = 0
    for (;;) {
      let first: (typeof needles)[number] | undefined
      for (const n of needles) {
        if (n.next !== -1 && n.next < at) n.next = buf.indexOf(n.from, at)
        // where two match, the one named first
        if (n.next !== -1 && (!first || n.next < first.next)) first = n
      }
      if (!first || first.next >= end) break
      if (first.next > at) yield buf.subarray(at, first.next)
      yield first.to
      at = first.next + first.from.length
    }
    if (end > at) yield buf.subarray(at, end)
    rest = buf.subarray(Math.max(at, end))
  }
  for await (const piece of pieces) {
    rest = Buffer.concat([rest, piece])
    yield* replaced(false)
  }
  yield* replaced(true)
}

/** The bytes of answers held for rewriting, of all requests, and the most they may be. */
export class Holding {
  readonly max: number
  bytes = 0

  constructor(max: number) {
    this.max = max
  }
}

/** What is held of one answer, counted in `Holding` until it is let go. */
class Held {
  readonly #all: Holding
  /** undefined: that piece was taken */
  readonly #chunks: (Buffer | undefined)[] = []
  #bytes = 0

  constructor(all: Holding) {
    this.#all = all
  }

  get bytes(): number {
    return this.#bytes
  }

  /** false: there is no room for it, in this answer or beside the others */
  add(c: Buffer): boolean {
    const { max } = this.#all
    if (this.#bytes + c.length > max || this.#all.bytes + c.length > max) return false
    this.#chunks.push(c)
    this.#bytes += c.length
    this.#all.bytes += c.length
    return true
  }

  letGo() {
    this.#all.bytes -= this.#bytes
    this.#bytes = 0
    this.#chunks.length = 0
  }

  /** what is held, all of it kept */
  *reading(): Generator<Buffer, void, undefined> {
    for (const c of this.#chunks) if (c) yield c
  }

  /** what is held, each piece let go once it was taken */
  *taking(): Generator<Buffer, void, undefined> {
    for (let i = 0; i < this.#chunks.length; i++) {
      const c = this.#chunks[i]
      if (!c) continue
      this.#chunks[i] = undefined
      yield c
      // nothing is held any more for a client that left meanwhile
      const size = Math.min(this.#bytes, c.length)
      this.#bytes -= size
      this.#all.bytes -= size
    }
  }
}

/** Where the pieces of an answer come from, and what they go through on the way to the client. */
type Source = () => Iterable<Buffer> | AsyncIterable<Buffer>
type Step = NodeJS.ReadWriteStream | ((pieces: AsyncIterable<Buffer>) => AsyncIterable<Buffer>)

/** What the client is to get of an answer. */
interface Passed {
  /** the headers it gets when nothing is rewritten */
  headers: http.OutgoingHttpHeaders
  /** the client takes gzip */
  gzip: boolean
  /** what is replaced in an answer that is rewritten */
  pairs: Pairs
}

export class Answer {
  readonly #ex: Exchange
  readonly #answer: http.IncomingMessage
  readonly #to: Passed
  readonly #max: number
  readonly #held: Held
  readonly #encoding: string
  readonly #onData: (c: Buffer) => void
  /** passed on as it is, from the piece on that there was no room for */
  #passing = false

  constructor(ex: Exchange, answer: http.IncomingMessage, to: Passed, holding: Holding) {
    this.#ex = ex
    this.#answer = answer
    this.#to = to
    this.#max = holding.max
    this.#held = new Held(holding)
    this.#encoding = String(answer.headers['content-encoding'] ?? 'identity')
    this.#onData = ex.guard((c: Buffer) => this.#data(c))
  }

  /** Reads the answer and sends it to the client, rewritten where it has to be. */
  pass() {
    const { req, res } = this.#ex
    const answer = this.#answer
    // cut off on the way: the client's answer ends there too, whichever way it is passed on
    answer.on('error', () => {
      this.#held.letGo()
      res.destroy()
    })
    // a client that left: nothing is read or held for it any longer
    res.on('close', () => {
      this.#held.letGo()
      answer.destroy()
    })
    if (req.method === 'HEAD' || !this.#isRewritten()) {
      this.#writeHead(this.#to.headers)
      answer.pipe(res)
      return
    }
    // Held whole to be rewritten, as long as it is small enough for that, counted as it
    // comes (an answer in chunks names no length). One that turns out larger, or that comes
    // while the proxy already holds as much as it may, is passed on as it is from there on.
    answer.on('data', this.#onData)
    answer.on(
      'end',
      this.#ex.guard(() => this.#end()),
    )
  }

  #isRewritten(): boolean {
    const { headers } = this.#answer
    // package metadata (JSON) and index pages (HTML) carry the file URLs
    const json = /json|html/i.test(String(headers['content-type'] ?? ''))
    const readable = this.#encoding === 'identity' || this.#encoding === 'gzip'
    const size = Number(headers['content-length'] ?? 0)
    // not `size <= max`: a length that is no number is counted as it comes
    return json && readable && !(size > this.#max)
  }

  #writeHead(headers: http.OutgoingHttpHeaders) {
    this.#ex.res.writeHead(this.#answer.statusCode ?? 502, headers)
  }

  #data(c: Buffer) {
    if (this.#passing || this.#held.add(c)) return
    this.#passing = true
    const answer = this.#answer
    const held = this.#held
    answer.off('data', this.#onData)
    answer.pause()
    this.#writeHead(this.#to.headers)
    this.#send(async function* () {
      yield* held.taking()
      yield c
      yield* answer
    })
  }

  #end() {
    if (this.#passing) return
    this.#rewritten().catch(
      this.#ex.guard((e: unknown) => {
        throw e
      }),
    )
  }

  async #rewritten() {
    const {
      'content-length': _n,
      'content-encoding': _e,
      'transfer-encoding': _t,
      ...headers
    } = this.#to.headers
    const { gzip, pairs } = this.#to
    const packed = this.#encoding === 'gzip'
    const why = packed ? await this.#unpackable() : undefined
    if (this.#ex.res.destroyed) return
    if (why) {
      this.#held.letGo()
      return this.#ex.refuse(502, why)
    }
    if (gzip) headers['content-encoding'] = 'gzip'
    this.#writeHead(headers)
    this.#send(
      () => this.#held.taking(),
      ...(packed ? [createGunzip()] : []),
      (pieces) => replacing(pieces, pairs),
      ...(gzip ? [createGzip()] : []),
    )
  }

  /** why what is held cannot be unpacked, or undefined: all of it is tried, nothing kept */
  async #unpackable(): Promise<string | undefined> {
    const max = this.#max
    let size = 0
    try {
      await pipeline(
        () => this.#held.reading(),
        createGunzip(),
        async (plain) => {
          for await (const c of plain) {
            size += c.length
            // decoded it may be no larger than what is rewritten: a small answer that
            // unpacks to gigabytes is not unpacked
            if (size > max) throw new Error('too large')
          }
        },
      )
    } catch {
      return size > max
        ? "the registry's answer is too large to read here once unpacked"
        : 'unreadable answer from the registry'
    }
  }

  /** at the client's pace: nothing piles up in the answer to it */
  #send(...through: [Source, ...Step[]]) {
    const { res } = this.#ex
    res.setTimeout(SEND_IDLE_MS, () => {
      if (this.#held.bytes > 0) res.destroy()
    })
    // broken off, both ends are destroyed: there is nobody to be told
    // (node's types name each number of steps on its own: one stands for any here)
    pipeline(...(through as [Source, Step]), res).catch(() => res.destroy())
  }
}

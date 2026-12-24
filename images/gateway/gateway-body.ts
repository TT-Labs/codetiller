// Request bodies: read whole, within a size, a time and the memory there is.
import type http from 'node:http'
import { ALL_BODIES, RUN_BODIES } from './gateway-limits.ts'
import type { Run } from './gateway-runs.ts'

/** what `readBody` holds a body to */
interface BodyLimits {
  limit: number
  values?: number
  hold?: (bytes: number) => boolean
  deadline_ms?: number
}

/** why `readBody` gave a body up: the status the request is refused with */
export class BodyRefused extends Error {
  declare status: number
  constructor(status: number, why: string) {
    super(why)
    this.status = status
  }
}

/**
 * Counts the values of a JSON text as it comes, chunk by chunk: every `{`, `[` and `,` outside a
 * string (each object, array and element after the first). Returns the count so far.
 */
export function valueCounter() {
  let inString = false
  let escaped = false
  let count = 0
  return (chunk: Buffer) => {
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i]
      if (inString) {
        if (escaped) escaped = false
        else if (b === 0x5c) escaped = true
        else if (b === 0x22) inString = false
      } else if (b === 0x22) inString = true
      else if (b === 0x2c || b === 0x7b || b === 0x5b) count++
    }
    return count
  }
}

/**
 * A request's body, whole. `limit`: the most bytes; `values`: the most JSON values (counted as
 * it comes, before anything is parsed); `hold(bytes)`: asked before each chunk is kept, false =
 * there is no room for it; `deadline_ms`: how long it may take to come. A body that is refused
 * is read on without being kept.
 */
export const readBody = (
  req: http.IncomingMessage,
  { limit, values, hold = () => true, deadline_ms }: BodyLimits,
) =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    const counted = values === undefined ? undefined : valueCounter()
    const timer =
      deadline_ms === undefined
        ? undefined
        : setTimeout(() => fail(new BodyRefused(408, 'the body did not come in time')), deadline_ms)
    const fail = (e: unknown) => {
      clearTimeout(timer)
      failed = true
      chunks.length = 0
      reject(e)
    }
    // thrown in here, an exception would be nobody's: it refuses the body instead
    const guard =
      <T>(fn: (arg: T) => void) =>
      (arg: T) => {
        try {
          fn(arg)
        } catch (e) {
          fail(e)
        }
      }
    req.on(
      'data',
      guard((c: Buffer) => {
        if (failed) return
        size += c.length
        if (size > limit) fail(new BodyRefused(413, 'body too large'))
        else if (counted && counted(c) > (values as number))
          fail(new BodyRefused(413, `body has more than ${values} JSON values`))
        else if (!hold(c.length)) fail(new BodyRefused(503, 'no room for the body'))
        else chunks.push(c)
      }),
    )
    req.on(
      'end',
      guard(() => {
        clearTimeout(timer)
        if (!failed) resolve(Buffer.concat(chunks))
      }),
    )
    req.on('error', fail)
  })

/**
 * The memory request bodies may take: of one run, and of all runs together. Room is taken as the
 * bytes come, never for a length a request only declares: a body that does not come holds nothing.
 */
export class BodyRoom {
  private held = 0
  private readonly maxBody: number
  constructor(maxBody: number) {
    this.maxBody = maxBody
  }
  /** what one request holds, until it is let go */
  forRequest(run: Run) {
    let mine = 0
    const room = {
      /** there was no room because of the run's own bodies, not of all runs' */
      ofRun: false,
      hold: (bytes: number) => {
        room.ofRun = run.held + bytes > RUN_BODIES * this.maxBody
        if (room.ofRun || this.held + bytes > ALL_BODIES * this.maxBody) return false
        mine += bytes
        run.held += bytes
        this.held += bytes
        return true
      },
      release: () => {
        run.held -= mine
        this.held -= mine
        mine = 0
      },
    }
    return room
  }
}

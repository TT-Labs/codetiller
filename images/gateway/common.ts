// What the model gateway and the registry proxy have in common: who may administer them, what
// they log and how often, and how they stay up. No dependencies beyond node.
import crypto from 'node:crypto'
import type http from 'node:http'

export const MB = 1024 * 1024

/** an object of a JSON text from outside: nothing is known of its fields until they are checked */
export type JsonObject = Record<string, unknown>
export const isObject = (v: unknown): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
/** `Array.isArray`, which makes `any[]` of an unknown */
export const isList = (v: unknown): v is unknown[] => Array.isArray(v)

/** what can be asked of anything that was thrown: also null, a string, an object of no class */
const fieldsOf = (e: unknown): { stack?: unknown; code?: unknown; name?: unknown } =>
  typeof e === 'object' && e !== null ? e : {}

/**
 * An exception as a log names it: its kind and where it was thrown. Not its message, which may
 * quote what a client sent. `clean`: what else is to be taken out, and how long it may be.
 */
export function thrownAs(e: unknown, clean: (line: string) => string): string {
  try {
    const { stack, code, name } = fieldsOf(e)
    const at = String(stack ?? '')
      .split('\n')
      .filter((line) => /^\s+at /.test(line))
      .slice(0, 3)
      .map((line) => line.trim())
    return clean([code ?? name ?? typeof e, ...at].join(' '))
  } catch {
    return 'an exception that cannot be read'
  }
}

/** says whether a line may be logged now: how many before it were not, or undefined */
export type Logged = () => number | undefined
/**
 * lines logged per minute about what a client did, for each run or install and for calls of
 * none: one that asks in a loop must not fill the disk
 */
export const REFUSALS_LOGGED = 60

/** at most `max` calls pass per minute; the next one that passes is told how many did not */
export function perMinute(max: number, now = () => Date.now()): Logged {
  let since = Number.NEGATIVE_INFINITY
  let passed = 0
  let dropped = 0
  return () => {
    const at = now()
    if (at - since >= 60_000) {
      since = at
      passed = 0
    }
    if (passed >= max) {
      dropped++
      return undefined
    }
    passed++
    const missed = dropped
    dropped = 0
    return missed
  }
}

export type Log = (line: string) => void
/** a log that never throws: a line that cannot be written must not undo what it is about */
export const safely =
  (write: Log): Log =>
  (line) => {
    try {
      write(line)
    } catch {
      // nowhere to say it
    }
  }

/** says of a request whether it may administer the server: open a run, make a grant */
export type Admin = (req: http.IncomingMessage) => boolean

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
/** From inside the server's own container only (`docker exec`). */
export const fromLoopback: Admin = (req) => LOOPBACK.has(req.socket.remoteAddress ?? '')

export const ADMIN_HEADER = 'x-tiller-admin'
/** a secret shorter than this is not accepted as one */
export const ADMIN_TOKEN_MIN = 32
/**
 * Where the factory cannot enter the server's container (Kubernetes), it administers it over the
 * network and proves itself with a secret only the two of them hold. An agent or an install has
 * the same address and no secret. With a secret, the secret is the only proof: a call from
 * loopback without it is refused like any other, since in a pod loopback is also where a sidecar
 * proxy hands on what came over the network. Without one (a docker host, where the factory calls
 * from inside the container) loopback is the proof; a secret shorter than ADMIN_TOKEN_MIN is none.
 */
export function withAdminToken(token: unknown): Admin {
  const want = Buffer.from(String(token ?? ''))
  if (want.length < ADMIN_TOKEN_MIN) return fromLoopback
  return (req) => {
    const got = Buffer.from(String(req.headers[ADMIN_HEADER] ?? ''))
    return got.length === want.length && crypto.timingSafeEqual(got, want)
  }
}

/**
 * The last line, for an exception no request's guard caught: said in the log, and the process
 * goes on. Usually one that is unsure of its state had better start again. Here a restart loses
 * more: what runs were given, and what they spent, is in this memory.
 * Set once it listens: what fails before that ends the process, as it should.
 */
export function keepServing(who: string, thrown: (e: unknown) => string, log = console.error) {
  const logged = perMinute(REFUSALS_LOGGED)
  // a promise nobody caught arrives here too (node raises it as an exception)
  process.on('uncaughtException', (e) => {
    const missed = logged()
    if (missed !== undefined)
      safely(log)(
        `${who}: exception outside a request: ${thrown(e)}${missed ? ` (${missed} before it not logged)` : ''}`,
      )
  })
}

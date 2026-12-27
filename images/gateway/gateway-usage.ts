// Reads what an answer says of its usage, as the answer passes.
import { isObject } from './common.ts'
import { KEPT } from './gateway-limits.ts'
import { num, type Usage } from './gateway-prices.ts'

/** the API of a call, and with it the upstream it goes to */
export type Api = 'anthropic' | 'local' | 'openai'

/** the keys that lead to a field of a JSON object: one or two */
type Path = string[]

/** What a `usage` of the Anthropic API says: the fields it names, a wrong type as nothing. */
function anthropicUsage(u: unknown): Usage | undefined {
  if (!isObject(u)) return undefined
  const usage: Usage = {}
  for (const f of USAGE_COUNTS) if (u[f] !== undefined) usage[f] = num(u[f])
  const written = u.cache_creation
  if (written !== undefined)
    usage.cache_creation = isObject(written)
      ? {
          ephemeral_5m_input_tokens: num(written.ephemeral_5m_input_tokens),
          ephemeral_1h_input_tokens: num(written.ephemeral_1h_input_tokens),
        }
      : null
  const geo = u.inference_geo
  if (geo !== undefined) usage.inference_geo = typeof geo === 'string' ? geo : null
  return usage
}

const USAGE_COUNTS = [
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
] as const

/**
 * What a local (OpenAI-compatible) server's `usage` says, in the fields the gateway counts:
 * `prompt_tokens` are input, `completion_tokens` output.
 */
function openaiUsage(u: unknown): Usage | undefined {
  if (!isObject(u)) return undefined
  return { input_tokens: num(u.prompt_tokens), output_tokens: num(u.completion_tokens) }
}

/**
 * What a Responses API `usage` says, in the fields the gateway counts: its `input_tokens`
 * include the cached ones, which are counted as cache reads, and those written to the cache, which
 * GPT-5.6 and later bill apart: for 30 minutes (the gateway's shorter rate) or for 12 hours.
 */
export function responsesUsage(u: unknown): Usage | undefined {
  if (!isObject(u)) return undefined
  const input = num(u.input_tokens)
  const details = u.input_tokens_details
  const of = (from: unknown, field: string) => (isObject(from) ? num(from[field]) : 0)
  const cached = Math.min(of(details, 'cached_tokens'), input)
  const written = Math.min(of(details, 'cache_write_tokens'), input - cached)
  const ttl = isObject(details) ? details.cache_write_tokens_details : undefined
  const long = Math.min(of(ttl, 'ttl_12h_tokens'), written)
  return {
    input_tokens: input - cached - written,
    cache_read_input_tokens: cached,
    ...(written
      ? {
          cache_creation_input_tokens: written,
          cache_creation: {
            ephemeral_5m_input_tokens: written - long,
            ephemeral_1h_input_tokens: long,
          },
        }
      : {}),
    output_tokens: num(u.output_tokens),
  }
}

// the events that end a Responses stream, each with the whole response and its `usage`
const RESPONSES_END = new Set<unknown>([
  'response.completed',
  'response.incomplete',
  'response.failed',
])
const TYPE = ['type']
const USAGE = ['usage']
const MESSAGE_USAGE = ['message', 'usage']
const RESPONSE_USAGE = ['response', 'usage']

const EVENT_FIELDS = [TYPE, USAGE, MESSAGE_USAGE, RESPONSE_USAGE]

/** a key, or the value of the field at `path`, while `jsonFields` keeps it */
class Kept {
  readonly at: number
  readonly path: Path | undefined
  private readonly max: number
  private size = 0
  private over = false
  private parts: Buffer[] = []
  constructor(at: number, max: number, path?: Path) {
    this.at = at
    this.max = max
    this.path = path
  }
  add(part: Buffer) {
    if (this.over) return
    this.size += part.length
    if (this.size > this.max) {
      this.over = true
      this.parts = []
    }
    // a copy: a slice would hold the whole chunk it is of
    else if (part.length) this.parts.push(Buffer.from(part))
  }
  taken(): Field {
    if (this.over) return { over: true }
    try {
      return { value: JSON.parse(Buffer.concat(this.parts).toString('utf8')) }
    } catch {
      return {}
    }
  }
}
/** what was read of a field: its value, or that it was too long to keep */
interface Field {
  value?: unknown
  over?: boolean
}

/**
 * Reads single fields of a JSON object as its bytes come, holding none of the rest. `paths`: the
 * fields, each a list of one or two keys. A field's value is kept up to KEPT bytes. As with
 * JSON.parse, a key given twice has its last value, and only a whole object says anything.
 */
export function jsonFields(paths: Path[]) {
  const QUOTE = 0x22
  const found = new Map<Path, Field>()
  // the kind of container and the key read last, at depths 1 and 2 (deeper ones hold no field)
  const object = [false, false, false]
  const keys = ['', '', '']
  let depth = 0
  let whole = false
  let broken = false
  let inString = false
  let escaped = false
  // the next string at this depth is a key
  let keyNext: boolean | undefined = false
  // what is being kept: a key (no `path`) or the value of a field
  let kept: Kept | undefined
  return {
    write(chunk: Buffer) {
      // where in this chunk the part to keep begins
      let from = 0
      for (let i = 0; i < chunk.length; i++) {
        const b = chunk[i]
        if (inString) {
          if (escaped) escaped = false
          else if (b === 0x5c) escaped = true
          else if (b === QUOTE) {
            inString = false
            if (kept && !kept.path) {
              kept.add(chunk.subarray(from, i + 1))
              const key = kept.taken().value
              keys[depth] = typeof key === 'string' ? key : ''
              kept = undefined
            }
          }
          continue
        }
        if (b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09) continue
        if (whole) broken = true
        if (depth === 0 && b !== 0x7b) broken = true
        if (broken) return
        if (b === QUOTE) {
          inString = true
          // not inside a value that is being kept: that is read whole, later
          if (keyNext && !kept) {
            keyNext = false
            kept = new Kept(depth, 128)
            from = i
          }
        } else if (b === 0x7b || b === 0x5b) {
          depth++
          if (depth <= 2) {
            object[depth] = b === 0x7b
            keys[depth] = ''
          }
          keyNext = depth <= 2 && object[depth]
        } else if (b === 0x3a) {
          if (kept || depth > 2 || !object[depth]) continue
          const path = paths.find(
            (p) => p.length === depth && p[depth - 1] === keys[depth] && p[0] === keys[1],
          )
          if (path) {
            kept = new Kept(depth, KEPT, path)
            from = i + 1
          } else if (depth === 1)
            for (const p of paths) if (p.length === 2 && p[0] === keys[1]) found.delete(p)
        } else if (b === 0x2c || b === 0x7d || b === 0x5d) {
          if (kept?.path && kept.at === depth) {
            kept.add(chunk.subarray(from, i))
            found.set(kept.path, kept.taken())
            kept = undefined
          }
          if (b === 0x2c) keyNext = depth <= 2 && object[depth]
          else {
            depth--
            keyNext = false
            if (depth === 0) whole = true
          }
        }
      }
      if (kept) kept.add(chunk.subarray(from))
    },
    /** `{ value }` of a field, `{ over: true }` when it was too long to keep, or undefined */
    get: (path: Path) => (whole && !broken ? found.get(path) : undefined),
  }
}
type JsonFields = ReturnType<typeof jsonFields>

/**
 * Cuts a stream into its lines. A line is held whole while it is short, and given to `short`; one
 * over KEPT bytes is read as it passes and given to `long`: its size, and the usage fields of it
 * when it is an event's.
 */
function eventLines(
  short: (text: string) => void,
  long: (size: number, fields: JsonFields | undefined) => void,
) {
  let line: Buffer = Buffer.alloc(0)
  let longLine: { size: number; fields: JsonFields | undefined } | undefined
  const add = (part: Buffer) => {
    if (!longLine && line.length + part.length <= KEPT) {
      if (part.length) line = Buffer.concat([line, part])
      return
    }
    let more = part
    if (!longLine) {
      more = Buffer.concat([line, part])
      line = Buffer.alloc(0)
      const data = more.toString('latin1', 0, 5) === 'data:'
      longLine = { size: 0, fields: data ? jsonFields(EVENT_FIELDS) : undefined }
      if (data) more = more.subarray(5)
    }
    longLine.size += more.length
    longLine.fields?.write(more)
  }
  return (chunk: Buffer) => {
    let from = 0
    for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, from)) {
      add(chunk.subarray(from, at))
      from = at + 1
      if (longLine) long(longLine.size, longLine.fields)
      else short(line.toString('utf8'))
      longLine = undefined
      line = Buffer.alloc(0)
    }
    add(chunk.subarray(from))
  }
}

/** what an event of a stream says: where its usage is, and whether it is the last to say one */
interface EventSays {
  usage?: Path
  /** 'read': when there was a usage at that place */
  last?: true | 'read'
}
/** How an API says the usage of an answer. */
interface Dialect {
  usage: (raw: unknown) => Usage | undefined
  event: (type: unknown) => EventSays
  /** its stream carries what the model wrote in `content_block_*` events, which are counted */
  blocks: boolean
}
const DIALECTS: Record<Api, Dialect> = {
  anthropic: {
    usage: anthropicUsage,
    event: (type) => {
      if (type === 'message_start') return { usage: MESSAGE_USAGE }
      if (type === 'message_delta') return { usage: USAGE, last: 'read' }
      return type === 'message_stop' ? { last: true } : {}
    },
    blocks: true,
  },
  // its stream carries `usage` in a chunk of its own
  local: { usage: openaiUsage, event: () => ({ usage: USAGE }), blocks: false },
  // its stream ends with the whole response
  openai: {
    usage: responsesUsage,
    event: (type) => (RESPONSES_END.has(type) ? { usage: RESPONSE_USAGE, last: true } : {}),
    blocks: false,
  },
}

const bytesOf = (v: unknown) =>
  Buffer.byteLength(typeof v === 'string' ? v : (JSON.stringify(v) ?? ''))

/**
 * Follows an answer on its way to the agent and keeps the last `usage` it carried: of a stream
 * from its events, of a plain JSON answer its `usage` field.
 * `finished()`: the answer said all it will say of its usage (a stream: its last event came;
 * of the Anthropic API the `message_delta` with the final usage, or `message_stop`).
 * Holds KEPT bytes of the answer at most, or a few such fields.
 */
export function usageTap(contentType: string | undefined, api: Api = 'anthropic') {
  const dialect = DIALECTS[api]
  const usage: Usage = {}
  let seen = false
  let ended = false
  let unread = false
  // bytes of what the model wrote, as a Messages stream carried it: the strings of its deltas
  // (text, a tool's input, thinking, a signature) and the blocks they started from
  let payload = 0
  const merge = (raw: unknown) => {
    const u = dialect.usage(raw)
    if (!u) return
    Object.assign(usage, u)
    seen = true
  }
  /** one event: its `type`, and `at(path)` for a field of it */
  const event = (type: unknown, at: (path: Path) => unknown) => {
    const says = dialect.event(type)
    const raw = says.usage && at(says.usage)
    if (says.usage) merge(raw)
    if (says.last === true || (says.last === 'read' && isObject(raw))) ended = true
  }
  const block = (type: unknown) => type === 'content_block_start' || type === 'content_block_delta'
  const shortLine = (text: string) => {
    if (!text.startsWith('data:')) return
    const content = dialect.blocks && text.includes('"content_block_')
    const stop = dialect.blocks && text.includes('"message_stop"')
    if (!content && !stop && !text.includes('"usage"')) return
    let ev: unknown
    try {
      ev = JSON.parse(text.slice(5))
    } catch {
      return
    }
    // not an event of ours
    if (!isObject(ev)) return
    const { type, delta } = ev
    if (content && type === 'content_block_start') payload += bytesOf(ev.content_block)
    else if (content && type === 'content_block_delta' && isObject(delta)) {
      for (const [key, v] of Object.entries(delta)) if (key !== 'type') payload += bytesOf(v)
    }
    event(type, (path) => {
      let at: unknown = ev
      for (const key of path) at = isObject(at) ? at[key] : undefined
      return at
    })
  }
  const field = (fields: JsonFields, path: Path) => {
    const got = fields.get(path)
    if (got?.over) unread = true
    return got?.value
  }
  const longLine = (size: number, fields: JsonFields | undefined) => {
    if (!fields) return
    const type = fields.get(TYPE)?.value
    // its content is not taken apart: all of the line, which is no less
    if (dialect.blocks && block(type)) payload += size
    event(type, (path) => field(fields, path))
  }
  const stream = /text\/event-stream/i.test(contentType ?? '')
  // a plain JSON answer: read as it passes
  const plainJson = stream ? undefined : jsonFields([USAGE])
  return {
    write: plainJson ? plainJson.write : eventLines(shortLine, longLine),
    end() {
      // an answer without usage costs nothing we can count
      if (plainJson) merge(field(plainJson, USAGE))
      return seen ? usage : undefined
    },
    /** it named a usage too long to be one: what the call cost is not known */
    unread: () => unread,
    finished: () => (stream ? ended : seen),
    /** it said something of its usage (a stream; a JSON answer says it at `end()`) */
    seen: () => seen,
    /** bytes of the content a Messages stream carried so far */
    payload: () => payload,
    stream,
  }
}
export type UsageTap = ReturnType<typeof usageTap>

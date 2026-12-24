// Model gateway: the only thing an agent container can reach. It forwards the
// model API calls an agent needs to one fixed upstream and adds the API key itself, so the agent
// holds no credential and has no other way out. Optionally a second upstream, a local model
// server with an OpenAI-compatible API (Ollama, llama.cpp), is served under /local/v1, keyless, and
// the OpenAI Responses API under /openai/v1, with the gateway's OpenAI key. It also holds what the agent must not be able to
// change: which models a run may call and how much it may spend. Runs in its own container; no
// dependencies.
import { isUtf8 } from 'node:buffer'
import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import type { Duplex, Readable, Transform } from 'node:stream'
import { pathToFileURL } from 'node:url'
import v8 from 'node:v8'
import zlib from 'node:zlib'

/** the API of a call, and with it the upstream it goes to */
type Api = 'anthropic' | 'local' | 'openai'

/** a call that is served, and its path at the upstream */
type Route = [method: string, url: string, path: string]

/** an object of a JSON text from outside: nothing is known of its fields until they are checked */
type JsonObject = Record<string, unknown>
const isObject = (v: unknown): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
/** `Array.isArray`, which makes `any[]` of an unknown */
const isList = (v: unknown): v is unknown[] => Array.isArray(v)

/** why a Responses body may not pass (null: it may), and the images it carries */
interface InputCheck {
  why: string | null
  images: number
}

/** USD per 1M tokens, by what the tokens are */
interface Prices {
  input: number
  output: number
  cache_read: number
  cache_write_5m: number
  cache_write_1h: number
}
type PriceField = keyof Prices
/** a model's prices; `long`: those of a request whose prompt is over `over` tokens */
interface ModelPrice extends Prices {
  long?: Prices & { over: number }
}

/** the usage of an answer in the fields the gateway counts: those of the Anthropic API */
interface Usage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  cache_creation?: {
    ephemeral_5m_input_tokens?: number
    ephemeral_1h_input_tokens?: number
  } | null
  inference_geo?: string | null
}
/** the keys that lead to a field of a JSON object: one or two */
type Path = string[]
/** a key, or the value of the field at `path`, while `jsonFields` keeps it */
interface Kept {
  path?: Path
  at: number
  max: number
  size: number
  parts: Buffer[]
  over?: boolean
}
type JsonFields = ReturnType<typeof jsonFields>
/** a line of a stream that is too long to hold; `fields` when it is an event's */
interface LongLine {
  size: number
  fields: JsonFields | undefined
}

type UsageTap = ReturnType<typeof usageTap>

/** an open run: what it may do, and what it did so far */
interface Run {
  token: string
  label: string
  budget_usd: number
  models: string[]
  prices: Record<string, ModelPrice>
  local: boolean
  openai: boolean
  cache_ttl: '5m' | '1h'
  max_parallel: number
  expires: number
  spent_usd: number
  reserved_usd: number
  active: number
  in_flight: number
  open: Set<() => void>
  held: number
  logged: () => number | undefined
  requests: number
  refused: number
  reasons: Record<string, number>
  budget_hit: boolean
  rate_limited: number
  rate_limited_last: boolean
  retry_after_s: number | undefined
  key_refused: number
  key_refused_last: boolean
  tokens: { input: number; output: number; cache_read: number; cache_write: number }
  by_model: Record<string, { requests: number; usd: number }>
}
/** what the factory is told of a run */
type Report = ReturnType<typeof report>

/** wraps a callback: what it throws ends the call it belongs to, not the process */
type Guard = <A extends unknown[]>(fn: (...args: A) => unknown) => (...args: A) => void

/** what `readBody` holds a body to */
interface BodyLimits {
  limit: number
  values?: number
  hold?: (bytes: number) => boolean
  deadline_ms?: number
}

/** whether a request may open and close runs */
type Admin = (req: http.IncomingMessage) => boolean

/** a request being served: what an exception does to it */
interface Call {
  failed: (e: unknown) => void
}

/**
 * What ended an answer: the model API, properly ('end') or not ('upstream'); the agent, which hung
 * up; the run, closed under it; its size; the gateway itself, which failed.
 */
type EndedBy = 'end' | 'upstream' | 'agent' | 'closed' | 'limit' | 'failed'

interface GatewayOptions {
  upstream: string
  key: string
  local?: string
  openai?: { key?: string; upstream?: string }
  log?: (line: string) => void
  admin?: Admin
  maxBody?: number
  bodyDeadlineMs?: number
  startWaitMs?: number
  endWaitMs?: number
  cutNoticedMs?: number
  maxAnswer?: number
  closeGraceMs?: number
  closedKeptMs?: number
}

// What an agent may ask the model API for. Everything else under /v1/ (batches, files, admin)
// is refused: each is a place to park data or spend money that no agent run needs.
const ALLOWED: [method: string, path: RegExp][] = [
  ['POST', /^\/v1\/messages(\?.*)?$/],
  ['POST', /^\/v1\/messages\/count_tokens(\?.*)?$/],
  ['GET', /^\/v1\/models(\/[\w.-]+)?(\?.*)?$/],
]
const BILLED = /^\/v1\/messages(\?.*)?$/

// The local route: the two calls of an OpenAI-compatible chat API an agent needs, each mapped to
// the path under the local server's base URL. Everything else under /local/ is refused.
const LOCAL_ALLOWED: Route[] = [
  ['POST', '/local/v1/chat/completions', '/chat/completions'],
  ['GET', '/local/v1/models', '/models'],
]
const LOCAL_BILLED = '/local/v1/chat/completions'
// the only agent headers a local server gets: nothing that names a client, a route or a session
// to a server behind a proxy that trusts such headers (cookie, forwarded, x-forwarded-*)
const LOCAL_HEADERS = ['content-type', 'accept', 'user-agent']
export const LOCAL_NOT_CONFIGURED = 'local models are not configured (factory.local_models.url)'
// a local model costs nothing: its runs count tokens, not money
const FREE: ModelPrice = {
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write_5m: 0,
  cache_write_1h: 0,
}

// The OpenAI route: the Responses API and the model list, each mapped to its path at OpenAI.
// Everything else under /openai/ is refused (files, vector stores, containers, realtime, a stored
// response read back: places to park data, or spend that is never counted).
const OPENAI_ALLOWED: Route[] = [
  ['POST', '/openai/v1/responses', '/v1/responses'],
  ['GET', '/openai/v1/models', '/v1/models'],
]
const OPENAI_BILLED = '/openai/v1/responses'
export const OPENAI_UPSTREAM = 'https://api.openai.com'
export const OPENAI_NOT_CONFIGURED = 'OpenAI models are not configured (OPENAI_API_KEY)'
// the only agent headers OpenAI gets: none picks an organization, a project, a beta or a session
const OPENAI_HEADERS = ['content-type', 'accept', 'user-agent']
// a tool_choice that names no tool, or only client tools (function, custom)
const OPENAI_TOOL_CHOICES = new Set<unknown>(['none', 'auto', 'required'])
// fields that pull in state stored at OpenAI: an earlier response or conversation, or a prompt
// kept there (which may carry server-side tools of its own)
const OPENAI_STORED = ['previous_response_id', 'conversation', 'prompt']
// Tools a Responses client runs itself. Every other type (web_search*, file_search,
// code_interpreter, image_generation, computer_use*, mcp, and whatever comes next) OpenAI might
// run on its own servers: refused.
const OPENAI_CLIENT_TOOLS = new Set(['function', 'custom', 'local_shell', 'apply_patch'])
// service tiers billed at the standard prices a run's budget is counted with
const OPENAI_TIERS = new Set<unknown>(['auto', 'default'])

// Tools the model API runs on its own servers can reach the internet for the agent (web search,
// web fetch, remote MCP servers): a way out that no network rule on the container closes. Only
// tools the client executes pass: those without a type, `custom`, and the client-side families.
const CLIENT_TOOL = /^(custom$|bash_|text_editor_|computer_|memory_)/
const MB = 1024 * 1024
// The most a request body may be (TILLER_MAX_BODY_MB replaces it, up to the model API's own 32).
// A body is parsed, checked and written out again in memory, which takes several times its size:
// the limit is what the gateway's heap (`--max-old-space-size`, set where it is started) takes.
export const MAX_BODY = 16 * MB
// Request bodies are held in memory whole until they went upstream, in up to three copies
// outside the heap (as it came, joined, written out again). One run may hold so many times the
// largest body, all runs together so many: beyond it a request waits (429, 503) instead of the
// gateway running out of memory and forgetting every run with its restart.
const RUN_BODIES = 1
const ALL_BODIES = 3
// MB of heap the gateway needs for each MB of the largest body: text that is not Latin-1 takes
// two bytes a character, as it came, parsed and written out again. Checked when it starts.
export const HEAP_PER_BODY_MB = 8
// The most values a JSON body may have, counted as its `{`, `[` and `,` outside strings. Parsed,
// each takes up to some 100 bytes of heap however few bytes it had in the body (`{},`), so the
// size of a body alone does not bound what parsing it takes. Far above any real request.
export const MAX_VALUES = 200_000
// a body comes whole within this long, or the request is refused and its bytes are let go
const BODY_DEADLINE_MS = 30_000
// After the agent hung up, the gateway reads on for what the answer cost: START_WAIT_MS for
// the first event of a stream (what the request took in), END_WAIT_MS for the end of a JSON
// answer (where its usage is).
const START_WAIT_MS = 15_000
const END_WAIT_MS = 10 * 60_000
// The most output tokens a model writes in a second: what an answer the gateway cut off is
// taken to have written where what came of it does not say (thinking that is not shown, a JSON
// answer that comes whole at its end). Twice the fastest current model at standard speed (some
// 200 tokens a second; a faster `speed` is refused); it must stay above what any model reaches.
export const OUTPUT_TOKENS_PER_S = 400
// how long the model API is taken to write on after the gateway cut it off, until it notices
const CUT_NOTICED_MS = 2_000
// the most of one answer, decoded, that is passed on: beyond it the answer is cut
const MAX_ANSWER = 64 * MB
// The most of an answer that is kept to read its usage from: a line of a stream, or the value of
// one field. Answers pass through the gateway many at once and each may be MAX_ANSWER; what is
// longer than this is read as it passes (`jsonFields`), never held.
const KEPT = 16 * 1024
// how long closing a run waits for its requests in flight to end by themselves; after it they
// are ended and charged as answers cut off
const CLOSE_GRACE_MS = 3_000
// how long the report of a closed run is kept, for a factory that asks again
const CLOSED_KEPT_MS = 10 * 60_000
const CLOSED_MAX = 10_000
// requests of one run in flight, billed or not, as a multiple of the model calls it may have at
// once (`max_parallel`): checked before a body is read
const IN_FLIGHT_FACTOR = 2
// the most of an agent's own text (a tool type, a model name) a refusal reason quotes
const REASON_TEXT = 200
// the most a whole reason may be, and how many different ones a run's report keeps apart
const REASON_MAX = 400
const REASONS_MAX = 32
export const OTHER_REASONS = 'other'
// lines logged per minute about what an agent did (a refusal, a charge for a cut answer), for
// each run and for calls of no run: an agent that asks in a loop must not fill the disk
const REFUSALS_LOGGED = 60
// the most a model writes in one answer: what a request without a usable `max_tokens` is held to
const MAX_OUTPUT = 128_000

// The only agent headers the Anthropic API gets: how the body is to be read (the API's version and
// betas), and what Claude Code and Anthropic's SDK say of themselves and of a request. Everything
// else stays behind: what picks a credential, an organization or a workspace, cookies, and what
// describes the agent's own connection to the gateway (`transfer-encoding`, `trailer`, `te`).
const ANTHROPIC_HEADERS = new Set([
  'content-type',
  'accept',
  'user-agent',
  'anthropic-version',
  'anthropic-beta',
  'anthropic-dangerous-direct-browser-access',
  'x-app',
  'x-client-request-id',
])
const ANTHROPIC_PREFIXES = ['x-stainless-', 'x-claude-code-']

/** the headers of an agent's request that are passed on to the upstream of its `api` */
export function requestHeaders(headers: http.IncomingHttpHeaders, api: Api = 'anthropic') {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => {
      const lower = name.toLowerCase()
      if (api === 'local') return LOCAL_HEADERS.includes(lower)
      if (api === 'openai') return OPENAI_HEADERS.includes(lower)
      return ANTHROPIC_HEADERS.has(lower) || ANTHROPIC_PREFIXES.some((p) => lower.startsWith(p))
    }),
  )
}

// The only headers of an answer an agent gets, from any upstream: what a client reads the body
// with, which request it was, and what it waits by before the next try. Not passed: cookies,
// what names the account behind the key (`anthropic-organization-id`, `openai-organization`,
// `openai-project`), what names the servers on the way (`server`, `via`, `cf-ray`), and whatever
// an upstream adds later. `content-encoding` and `content-length` are the gateway's own to say:
// the body goes on decoded and in chunks.
const ANSWER_HEADERS = new Set([
  'content-type',
  'cache-control',
  'request-id',
  'x-request-id',
  'retry-after',
  'retry-after-ms',
  'x-should-retry',
])
const ANSWER_PREFIXES = ['anthropic-ratelimit-', 'x-ratelimit-']

/** the headers of an upstream answer that are passed on to the agent */
export function answerHeaders(headers: http.IncomingHttpHeaders) {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => {
      const lower = name.toLowerCase()
      return ANSWER_HEADERS.has(lower) || ANSWER_PREFIXES.some((p) => lower.startsWith(p))
    }),
  )
}

/**
 * What turns an answer's body back into its plain bytes: null when it is plain, a stream for an
 * encoding node reads, undefined for any other (a list of encodings, a name it does not know).
 * Upstream is asked for a plain body (`accept-encoding: identity`); one that encodes it anyway is
 * decoded here, since the usage is counted from the plain body and the agent is given no
 * `content-encoding`.
 */
export function bodyDecoder(encoding: string | string[] | undefined): Transform | null | undefined {
  const name = String(Array.isArray(encoding) ? encoding.join(',') : (encoding ?? ''))
    .trim()
    .toLowerCase()
  if (name === '' || name === 'identity') return null
  if (name === 'gzip' || name === 'x-gzip') return zlib.createGunzip()
  if (name === 'deflate') return zlib.createInflate()
  if (name === 'br') return zlib.createBrotliDecompress()
  if (name === 'zstd' && typeof zlib.createZstdDecompress === 'function')
    return zlib.createZstdDecompress()
  return undefined
}

// a Claude subscription token (`claude setup-token`) is OAuth: a bearer and its beta flag
const OAUTH_BETA = 'oauth-2025-04-20'

/** headers that carry the factory's credential upstream: an API key, or a subscription token */
export function credential(key: string, beta?: string | string[]): Record<string, string> {
  if (!key.startsWith('sk-ant-oat')) return { 'x-api-key': key }
  const betas = String(beta ?? '')
    .split(',')
    .map((b) => b.trim())
    .filter(Boolean)
  if (!betas.includes(OAUTH_BETA)) betas.push(OAUTH_BETA)
  return { authorization: `Bearer ${key}`, 'anthropic-beta': betas.join(',') }
}

const CONTROL = /[\p{Cc}\u2028\u2029]/gu
/** text as a reason carries it: no control characters (it is logged as one line), `max` at most */
const plain = (text: string, max: number) => {
  const clean = String(text).replace(CONTROL, ' ')
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/**
 * What the agent sent, as a refusal reason quotes it: cut to REASON_TEXT characters, without
 * control characters. Reasons are logged and kept per run: the agent must not choose their size.
 */
export function said(value: unknown) {
  if (typeof value === 'string') return JSON.stringify(plain(value, REASON_TEXT))
  try {
    return plain(JSON.stringify(value), REASON_TEXT)
  } catch {
    return 'a value that cannot be written'
  }
}

/** what can be asked of anything that was thrown: also null, a string, an object of no class */
const fieldsOf = (e: unknown): { stack?: unknown; code?: unknown; name?: unknown } =>
  typeof e === 'object' && e !== null ? e : {}

/**
 * An exception as the log names it: its kind and where it was thrown. Not its message, which may
 * quote what the agent sent.
 */
export function thrown(e: unknown) {
  try {
    const { stack, code, name } = fieldsOf(e)
    const at = String(stack ?? '')
      .split('\n')
      .filter((line) => /^\s+at /.test(line))
      .slice(0, 3)
      .map((line) => line.trim())
    return plain([code ?? name ?? typeof e, ...at].join(' '), REASON_MAX)
  } catch {
    return 'an exception that cannot be read'
  }
}

// parts of a chat completions body that are the agent's own data, which a server fetches nothing
// for: tool and answer schemas (a parameter may be called `image_url`)
const LOCAL_NOT_WALKED = new Set(['tools', 'functions', 'response_format'])
const isDataUrl = (v: unknown) => typeof v === 'string' && /^data:/i.test(v)

/**
 * why a /local/v1/chat/completions body may not pass, or null. Function tools are run by the
 * client; any other type is a tool a server might run itself, and is refused. So is media by
 * URL (`image_url`, `audio_url`, `video_url`, any `…_url`, as a string or as `{ url }`), at any
 * depth: a model server downloads it, which takes data out and asks a host of the operator's
 * network for the agent. A `data:` URL carries its bytes and passes. A `file_id` names a file
 * kept at the server: none of a run's is.
 */
export function localForbidden(body: unknown) {
  if (!isObject(body)) return 'body is not a JSON object'
  const tools = body.tools === undefined ? [] : body.tools
  if (!isList(tools)) return 'tools is not a list'
  for (const tool of tools) {
    const type = isObject(tool) ? tool.type : undefined
    if (type === 'function') continue
    return typeof type === 'string'
      ? `server-side tool ${said(type)} (function tools only)`
      : 'tool without a type (function tools only)'
  }
  // iterative: a deeply nested body must not run the stack out
  const todo = Object.entries(body)
    .filter(([key]) => !LOCAL_NOT_WALKED.has(key))
    .map(([, value]) => value)
  while (todo.length) {
    const v = todo.pop()
    if (isList(v)) {
      for (const child of v) todo.push(child)
      continue
    }
    if (!isObject(v)) continue
    if (Object.hasOwn(v, 'file_id')) return 'file_id (files are not served)'
    for (const [key, value] of Object.entries(v)) {
      if (/_url$/i.test(key) && value !== null && value !== undefined) {
        const url = isObject(value) ? value.url : value
        if (!isDataUrl(url)) return `${said(key)} other than a data: URL`
      }
      todo.push(value)
    }
  }
  return null
}

/**
 * The body a local server gets: `web_search_options` dropped (a search the server might run for
 * the agent), and a stream asked to end with its `usage` (what the run is counted from).
 */
function localBody(parsed: JsonObject) {
  const { web_search_options: _, ...body }: JsonObject = parsed
  if (body.stream === true) {
    const own = body.stream_options
    body.stream_options = {
      ...(isObject(own) ? own : {}),
      include_usage: true,
    }
  }
  return Buffer.from(JSON.stringify(body))
}

/** deeper than any real request; far short of what JSON.stringify can take on any host */
export const MAX_DEPTH = 128

/**
 * whether a parsed body nests arrays and objects deeper than MAX_DEPTH (the body itself is depth
 * 0). Iterative: a deep body must not run the stack out here, and once refused it is never
 * serialized again, so the answer does not depend on the host's stack size.
 */
function tooDeep(body: JsonObject) {
  const stack: [value: JsonObject | unknown[], depth: number][] = [[body, 0]]
  while (stack.length > 0) {
    const [value, depth] = stack.pop() as [JsonObject | unknown[], number]
    if (depth > MAX_DEPTH) return true
    for (const child of isList(value) ? value : Object.values(value))
      if (isObject(child) || isList(child)) stack.push([child, depth + 1])
  }
  return false
}

/** why a /openai/v1/responses body may not pass, or null */
export function responsesForbidden(body: unknown) {
  return responsesCheck(body).why
}

/**
 * A /openai/v1/responses body checked: why it may not pass (or null), and how many images
 * (`input_image` parts, `computer_screenshot` outputs) its `input` carries (each is billed as image tokens, not by its bytes).
 */
function responsesCheck(body: unknown): InputCheck {
  const no = (why: string) => ({ why, images: 0 })
  if (!isObject(body)) return no('body is not a JSON object')
  const tools = body.tools === undefined ? [] : body.tools
  if (!isList(tools)) return no('tools is not a list')
  for (const tool of tools) {
    const type = isObject(tool) ? tool.type : undefined
    if (typeof type === 'string' && OPENAI_CLIENT_TOOLS.has(type)) continue
    return no(typeof type === 'string' ? `server-side tool ${said(type)}` : 'tool without a type')
  }
  // goes on generating after the answer, read back by a call the gateway does not serve: uncounted
  if (body.background !== undefined && body.background !== false)
    return no('background responses (not budgeted)')
  if (body.service_tier !== undefined && !OPENAI_TIERS.has(body.service_tier))
    return no(`service_tier ${said(body.service_tier)} (not budgeted)`)
  const choice = body.tool_choice
  if (choice !== undefined && !OPENAI_TOOL_CHOICES.has(choice)) {
    const functions = (list: unknown) =>
      isList(list) && list.every((t) => isObject(t) && t.type === 'function')
    const ok =
      isObject(choice) &&
      (choice.type === 'function' ||
        choice.type === 'custom' ||
        (choice.type === 'allowed_tools' && functions(choice.tools)))
    if (!ok) return no('tool_choice other than a function or custom tool')
  }
  for (const field of OPENAI_STORED)
    if (body[field] !== undefined && body[field] !== null)
      return no(`${field} (state stored at OpenAI)`)
  // a string, or nothing: a list would be input items the walk below never sees
  if (
    body.instructions !== undefined &&
    body.instructions !== null &&
    typeof body.instructions !== 'string'
  )
    return no('instructions is not a string')
  return inputCheck(body.input)
}

/**
 * why the `input` of a Responses body may not pass, or null. Anything OpenAI would fetch or look
 * up for the agent is refused, at any depth (message content, a function call's output): an
 * image by URL (a way out: the URL can carry data), a file by URL, by id or inline (its pages
 * are billed as images, past what the reservation counts), a reference to a stored item.
 */
function inputCheck(input: unknown): InputCheck {
  const no = (why: string | null) => ({ why, images: 0 })
  if (input === undefined || typeof input === 'string') return no(null)
  if (!isList(input)) return no('input is not a string or a list')
  let images = 0
  // iterative: a deeply nested body must not run the stack out
  const todo: unknown[] = [input]
  while (todo.length) {
    const v = todo.pop()
    if (isList(v)) {
      // one by one: a list spread into arguments runs the stack out at some 100,000
      for (const child of v) todo.push(child)
      continue
    }
    if (!isObject(v)) continue
    if (v.type === 'item_reference') return no('input item_reference (state stored at OpenAI)')
    for (const field of ['file_url', 'file_id', 'file_data'])
      if (Object.hasOwn(v, field)) return no(`input ${field} (files are not served)`)
    if (Object.hasOwn(v, 'image_url')) {
      const url = v.image_url
      if (!(typeof url === 'string' && /^data:/i.test(url)))
        return no('input image_url other than a data: URL')
    }
    // an image, wherever it sits (an input_image part, a computer_call_output's screenshot): once
    // per object, by its type or its (data:) image_url
    if (
      Object.hasOwn(v, 'image_url') ||
      v.type === 'input_image' ||
      v.type === 'computer_screenshot'
    )
      images++
    for (const child of Object.values(v)) todo.push(child)
  }
  return { why: null, images }
}

/**
 * The body OpenAI gets: nothing stored there (`store: false`), and no `metadata` (a label the
 * agent would leave in the factory's account).
 */
function responsesBody(parsed: JsonObject) {
  const { metadata: _, ...body }: JsonObject = parsed
  body.store = false
  return Buffer.from(JSON.stringify(body))
}

/** why a /v1/messages body may not pass, or null */
export function forbidden(body: unknown) {
  if (!isObject(body)) return 'body is not a JSON object'
  if (body.mcp_servers !== undefined && !(isList(body.mcp_servers) && !body.mcp_servers.length))
    return 'mcp_servers (remote MCP)'
  const tools = body.tools === undefined ? [] : body.tools
  if (!isList(tools)) return 'tools is not a list'
  for (const tool of tools) {
    const type = isObject(tool) ? tool.type : undefined
    if (type !== undefined && !(typeof type === 'string' && CLIENT_TOOL.test(type)))
      return `server-side tool ${said(type)}`
  }
  // An object whose source is a URL makes the model API fetch that URL: a way out, as a
  // server-side tool would be. A file id (a `file` source, or a `file_id` key anywhere, such as
  // container_upload's) reads the Files API, which the gateway does not serve. Base64 and text
  // sources carry their bytes and pass. Every object and array of the body is walked, under every
  // key: block shapes the gateway does not know (object-shaped tool results) hide nothing. The walk
  // is iterative and bounded: a deep body neither overflows the stack here nor later.
  // Not walked: the agent's own data, which the model API reads as JSON and fetches nothing for. A
  // tool's `input_schema` (a parameter may be called `file_id`) and a call's `input` (its
  // arguments). What a tool gave back, `tool_result.content`, is content and is walked.
  const stack: [value: JsonObject | unknown[], depth: number, tool: boolean][] = [[body, 0, false]]
  const push = (child: unknown, depth: number, tool: boolean) => {
    if (isObject(child) || isList(child)) stack.push([child, depth, tool])
  }
  while (stack.length > 0) {
    const [value, depth, tool] = stack.pop() as [JsonObject | unknown[], number, boolean]
    if (depth > MAX_DEPTH) return 'body nested too deep'
    if (isList(value)) {
      for (const child of value) push(child, depth + 1, false)
      continue
    }
    const named = typeof value.type === 'string' && /^[a-z0-9_]{1,64}$/.test(value.type)
    const what = named ? `${value.type} block` : 'an object'
    const source = value.source
    const type = isObject(source) ? source.type : undefined
    if (type === 'url') return `${what} with a URL source`
    if (type === 'file') return `${what} with a file source (Files API)`
    if (Object.hasOwn(value, 'file_id')) return `${what} with a file_id (Files API)`
    const own = tool
      ? 'input_schema'
      : value.type === 'tool_use' || value.type === 'server_tool_use'
        ? 'input'
        : undefined
    for (const [key, child] of Object.entries(value)) {
      if (key === own) continue
      if (value === body && key === 'tools' && isList(child))
        for (const t of child) push(t, depth + 2, true)
      else push(child, depth + 1, false)
    }
  }
  // priced differently from the table a run's budget is counted with
  if (body.speed !== undefined && body.speed !== 'standard')
    return `speed ${said(body.speed)} (not budgeted)`
  return null
}

/**
 * Mark every cache breakpoint of a checked /v1/messages body as an hour-long one: `ttl: '1h'` on
 * each `cache_control` of type `ephemeral`, at the places the Messages API reads one (the body's
 * own, system blocks, tools, message content blocks and the blocks of a tool result). Nothing
 * else of the body changes: a tool's schema or a call's input are the agent's data, not read.
 * For a run whose grant asked for it (`cache_ttl: '1h'`) only. Returns how many it marked.
 */
export function withCacheTtl(body: unknown) {
  let marked = 0
  const mark = (o: unknown) => {
    const c = isObject(o) ? o.cache_control : undefined
    if (isObject(c) && c.type === 'ephemeral') {
      c.ttl = '1h'
      marked++
    }
  }
  const each = (list: unknown, fn: (item: unknown) => void) => {
    if (isList(list)) for (const item of list) fn(item)
  }
  if (!isObject(body)) return marked
  mark(body)
  each(body.system, mark)
  each(body.tools, mark)
  each(body.messages, (message) => {
    if (!isObject(message)) return
    each(message.content, (block) => {
      mark(block)
      if (isObject(block) && block.type === 'tool_result') each(block.content, mark)
    })
  })
  return marked
}

const PRICE_FIELDS: PriceField[] = [
  'input',
  'output',
  'cache_read',
  'cache_write_5m',
  'cache_write_1h',
]
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

const DATED = /^(.+)-\d{8}$/
// an OpenAI snapshot: gpt-5-2025-08-07
const OPENAI_DATED = /^(.+)-\d{4}-\d{2}-\d{2}$/

/** The price entry for a model id: its own, or the one it is a dated snapshot of. */
export function priceOf(prices: Record<string, ModelPrice>, model: unknown, dated_ = DATED) {
  if (typeof model !== 'string') return undefined
  if (Object.hasOwn(prices, model)) return prices[model]
  const dated = dated_.exec(model)
  return dated && Object.hasOwn(prices, dated[1] as string) ? prices[dated[1] as string] : undefined
}

/**
 * USD of one answer's `usage` at a model's prices (USD per 1M tokens). `long` = the prices of a
 * request whose prompt (input + cache reads + cache writes) is over `long.over` tokens.
 */
export function cost(usage: Usage | undefined, price: ModelPrice) {
  const input = num(usage?.input_tokens)
  const read = num(usage?.cache_read_input_tokens)
  const written = num(usage?.cache_creation_input_tokens)
  const w1h = num(usage?.cache_creation?.ephemeral_1h_input_tokens)
  // without the breakdown a cache write counts as a 5-minute one
  const w5m = Math.max(num(usage?.cache_creation?.ephemeral_5m_input_tokens), written - w1h, 0)
  const p = price.long && input + read + w5m + w1h > price.long.over ? price.long : price
  const usd =
    (input * p.input +
      num(usage?.output_tokens) * p.output +
      read * p.cache_read +
      w5m * p.cache_write_5m +
      w1h * p.cache_write_1h) /
    1e6
  // inference pinned to one geography is billed 1.1× on every token category
  const geo = usage?.inference_geo
  return usd * (typeof geo === 'string' && geo !== 'global' && geo !== 'not_available' ? 1.1 : 1)
}

/**
 * What one image is held to in a reservation, in input tokens: an image is billed by its pixels,
 * not by the bytes of its base64 (a small, highly compressed picture can cost more than its size).
 */
export const IMAGE_TOKENS = 3_000

const INPUT_FIELDS: PriceField[] = PRICE_FIELDS.filter((f) => f !== 'output')
/** the dearest of a price's `fields`, long prompts included */
const dearest = (price: ModelPrice, fields: PriceField[]) =>
  Math.max(...fields.map((f) => Math.max(price[f], price.long?.[f] ?? 0)))

/**
 * The input prices a /v1/messages body, as it goes upstream, can be billed at. Without a
 * `cache_control` nothing of it is written to the cache; without an hour-long one, nothing at
 * the hour's price. Read from the serialized body: a key there is `"cache_control"` and nothing
 * else, and a string that merely says so only makes the answer dearer.
 */
export function inputFields(body: Buffer): PriceField[] {
  if (!body.includes('"cache_control"')) return ['input', 'cache_read']
  return body.includes('"ttl":"1h"') ? INPUT_FIELDS : ['input', 'cache_read', 'cache_write_5m']
}

/**
 * The most the input of a request can cost: every byte of it a token (no tokenizer makes more
 * tokens than bytes) at the dearest of the prices in `fields`, plus IMAGE_TOKENS for each image.
 */
const worstInput = (bytes: number, price: ModelPrice, images = 0, fields = INPUT_FIELDS) =>
  ((bytes + images * IMAGE_TOKENS) * dearest(price, fields)) / 1e6

/** The most a request can cost: its input at the worst, all of `max_tokens` written. */
function worstCase(
  bytes: number,
  maxTokens: unknown,
  price: ModelPrice,
  images = 0,
  fields = INPUT_FIELDS,
) {
  const output = mostOutput(maxTokens) * dearest(price, ['output'])
  return worstInput(bytes, price, images, fields) + output / 1e6
}

// Models that think only when asked: without a `thinking` field Claude 4.x and earlier write
// no thinking (the model API's "Thinking types by model"). Every later model thinks unasked,
// and so is any model this does not know taken to.
const THINKS_WHEN_ASKED = /^claude-(?:(?:opus|sonnet|haiku)-4(?:-|$)|3-)/

/**
 * whether the answer to a request may hold thinking that is not sent: billed in full, and shown
 * as a summary or not at all. Not when the request switches thinking off (a model that cannot
 * refuses the request), and not when it says nothing of thinking and the model thinks only
 * when asked. Every other `thinking` (adaptive, a budget, `between_tools`, one not known) may.
 */
export function mayThink(model: unknown, thinking: unknown) {
  if (thinking === undefined || thinking === null)
    return !(typeof model === 'string' && THINKS_WHEN_ASKED.test(model))
  return !(isObject(thinking) && thinking.type === 'disabled')
}

/** the most tokens an answer to a request with this `max_tokens` is taken to write */
const mostOutput = (maxTokens: unknown) =>
  Math.min(
    typeof maxTokens === 'number' && Number.isInteger(maxTokens) && maxTokens > 0
      ? maxTokens
      : MAX_OUTPUT,
    MAX_OUTPUT,
  )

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
 * include the cached ones, which are counted as cache reads.
 */
export function responsesUsage(u: unknown): Usage | undefined {
  if (!isObject(u)) return undefined
  const input = num(u.input_tokens)
  const details = u.input_tokens_details
  const cached = Math.min(isObject(details) ? num(details.cached_tokens) : 0, input)
  return {
    input_tokens: input - cached,
    cache_read_input_tokens: cached,
    output_tokens: num(u.output_tokens),
  }
}

// the events that end a Responses stream, each with the whole response and its `usage`
const RESPONSES_END = new Set<unknown>([
  'response.completed',
  'response.incomplete',
  'response.failed',
])

/**
 * Reads single fields of a JSON object as its bytes come, holding none of the rest. `paths`: the
 * fields, each a list of one or two keys. A field's value is kept up to KEPT bytes. As with
 * JSON.parse, a key given twice has its last value, and only a whole object says anything.
 */
export function jsonFields(paths: Path[]) {
  const QUOTE = 0x22
  const found = new Map<Path, ReturnType<typeof taken>>()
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
  // what is being kept: a key (`path` undefined) or the value of a field, at depth `at`
  let kept: Kept | undefined
  const keep = (part: Buffer) => {
    if ((kept as Kept).over) return
    ;(kept as Kept).size += part.length
    if ((kept as Kept).size > (kept as Kept).max) {
      ;(kept as Kept).over = true
      ;(kept as Kept).parts = []
    }
    // a copy: a slice would hold the whole chunk it is of
    else if (part.length) (kept as Kept).parts.push(Buffer.from(part))
  }
  const taken = (): { value?: unknown; over?: boolean } => {
    const { over, parts } = kept as Kept
    if (over) return { over }
    try {
      return { value: JSON.parse(Buffer.concat(parts).toString('utf8')) }
    } catch {
      return {}
    }
  }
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
              keep(chunk.subarray(from, i + 1))
              const key = taken().value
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
            kept = { at: depth, max: 128, size: 0, parts: [] }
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
            kept = { path, at: depth, max: KEPT, size: 0, parts: [] }
            from = i + 1
          } else if (depth === 1)
            for (const p of paths) if (p.length === 2 && p[0] === keys[1]) found.delete(p)
        } else if (b === 0x2c || b === 0x7d || b === 0x5d) {
          if (kept?.at === depth) {
            keep(chunk.subarray(from, i))
            found.set(kept.path as Path, taken())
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
      if (kept) keep(chunk.subarray(from))
    },
    /** `{ value }` of a field, `{ over: true }` when it was too long to keep, or undefined */
    get: (path: Path) => (whole && !broken ? found.get(path) : undefined),
  }
}

const TYPE = ['type']
const USAGE = ['usage']
const MESSAGE_USAGE = ['message', 'usage']
const RESPONSE_USAGE = ['response', 'usage']
const NOTHING = Buffer.alloc(0)

/**
 * Follows an answer on its way to the agent and keeps the last `usage` it carried: the fields
 * of `message_start` and `message_delta` of a stream, or the `usage` of a plain JSON answer.
 * `api`: 'anthropic'; 'local', an OpenAI-compatible answer whose stream carries `usage` in a
 * chunk of its own; 'openai', a Responses answer whose stream ends with the whole response.
 * `finished()`: the answer said all it will say of its usage (a stream: its last event came;
 * of the Anthropic API the `message_delta` with the final usage, or `message_stop`).
 * Holds KEPT bytes of the answer at most, or a few such fields.
 */
export function usageTap(contentType: string | undefined, api: Api = 'anthropic') {
  const usage: Usage = {}
  let seen = false
  let ended = false
  let unread = false
  const merge = (raw: unknown) => {
    const read = { anthropic: anthropicUsage, local: openaiUsage, openai: responsesUsage }[api]
    const u = read(raw)
    if (u) {
      Object.assign(usage, u)
      seen = true
    }
  }
  const stream = /text\/event-stream/i.test(contentType ?? '')
  const anthropic = api === 'anthropic'
  // a plain JSON answer: read as it passes
  const plainJson = stream ? undefined : jsonFields([USAGE])
  // a stream: the line that is coming, whole while it is short; then `long` reads it instead
  let line: Buffer = NOTHING
  let long: LongLine | undefined
  // bytes of what the model wrote, as a Messages stream carried it: the strings of its deltas
  // (text, a tool's input, thinking, a signature) and the blocks they started from
  let payload = 0
  const bytes = (v: unknown) =>
    Buffer.byteLength(typeof v === 'string' ? v : (JSON.stringify(v) ?? ''))
  /** one event: its `type`, and `usageOf(path)` for a usage in it */
  const event = (type: unknown, usageOf: (path: Path) => unknown) => {
    if (api === 'local') merge(usageOf(USAGE))
    else if (api === 'openai') {
      if (RESPONSES_END.has(type)) {
        ended = true
        merge(usageOf(RESPONSE_USAGE))
      }
    } else if (type === 'message_start') merge(usageOf(MESSAGE_USAGE))
    else if (type === 'message_delta') {
      const u = usageOf(USAGE)
      merge(u)
      if (isObject(u)) ended = true
    } else if (type === 'message_stop') ended = true
  }
  const shortLine = (text: string) => {
    if (!text.startsWith('data:')) return
    const content = anthropic && text.includes('"content_block_')
    if (!content && !text.includes('"usage"') && !(anthropic && text.includes('"message_stop"')))
      return
    let ev: unknown
    try {
      ev = JSON.parse(text.slice(5))
    } catch {
      return
    }
    // not an event of ours
    if (!isObject(ev)) return
    const { type, delta } = ev
    if (content && type === 'content_block_start') payload += bytes(ev.content_block)
    else if (content && type === 'content_block_delta' && isObject(delta)) {
      for (const [key, value] of Object.entries(delta)) if (key !== 'type') payload += bytes(value)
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
  const longLine = ({ fields, size }: LongLine) => {
    const type = fields?.get(TYPE)?.value
    // its content is not taken apart: all of the line, which is no less
    if (anthropic && (type === 'content_block_start' || type === 'content_block_delta'))
      payload += size
    if (fields) event(type, (path) => field(fields, path))
  }
  const ofLine = (part: Buffer) => {
    if (!long && line.length + part.length <= KEPT) {
      if (part.length) line = Buffer.concat([line, part])
      return
    }
    let more = part
    if (!long) {
      more = Buffer.concat([line, part])
      line = NOTHING
      const data = more.toString('latin1', 0, 5) === 'data:'
      long = {
        size: 0,
        fields: data ? jsonFields([TYPE, USAGE, MESSAGE_USAGE, RESPONSE_USAGE]) : undefined,
      }
      if (data) more = more.subarray(5)
    }
    long.size += more.length
    long.fields?.write(more)
  }
  return {
    write(chunk: Buffer) {
      if (plainJson) return plainJson.write(chunk)
      let from = 0
      for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, from)) {
        ofLine(chunk.subarray(from, at))
        from = at + 1
        if (long) longLine(long)
        else shortLine(line.toString('utf8'))
        long = undefined
        line = NOTHING
      }
      ofLine(chunk.subarray(from))
    },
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

/** why `readBody` gave a body up: the status the request is refused with */
class BodyRefused extends Error {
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
const readBody = (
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

/** at most `max` calls pass per minute; the next one that passes is told how many did not */
function perMinute(max: number) {
  let since = 0
  let passed = 0
  let dropped = 0
  return (now = Date.now()) => {
    if (now - since >= 60_000) {
      since = now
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

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
/** Runs are opened and closed from inside the gateway's own container only (`docker exec`). */
export const fromLoopback: Admin = (req) => LOOPBACK.has(req.socket.remoteAddress ?? '')

export const ADMIN_HEADER = 'x-tiller-admin'
/** a secret shorter than this is not accepted as one */
export const ADMIN_TOKEN_MIN = 32
/**
 * Where the factory cannot enter the gateway's container (Kubernetes), it opens runs over the
 * network and proves itself with a secret only the two of them hold. An agent has the same
 * address and no secret. With a secret, the secret is the only proof: a call from loopback
 * without it is refused like any other, since in a pod loopback is also where a sidecar proxy
 * hands on what came over the network. Without one (a docker host, where the factory calls from
 * inside the container) loopback is the proof; a secret shorter than ADMIN_TOKEN_MIN is none.
 */
export function withAdminToken(token?: string): Admin {
  const want = Buffer.from(String(token ?? ''))
  if (want.length < ADMIN_TOKEN_MIN) return fromLoopback
  return (req) => {
    const got = Buffer.from(String(req.headers[ADMIN_HEADER] ?? ''))
    return got.length === want.length && crypto.timingSafeEqual(got, want)
  }
}

const ERROR_TYPE: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'billing_error',
  403: 'permission_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
}

/** the prices of one table, or undefined when one is missing or is no positive number */
function pricesFrom(v: unknown): Prices | undefined {
  if (!isObject(v)) return undefined
  const [input, output, cache_read, cache_write_5m, cache_write_1h] = [
    num(v.input),
    num(v.output),
    num(v.cache_read),
    num(v.cache_write_5m),
    num(v.cache_write_1h),
  ]
  if (!input || !output || !cache_read || !cache_write_5m || !cache_write_1h) return undefined
  return { input, output, cache_read, cache_write_5m, cache_write_1h }
}

/** a model's prices, with those of its long prompts when it has them; undefined: not complete */
function modelPrice(v: unknown): ModelPrice | undefined {
  const price = pricesFrom(v)
  if (!price || !isObject(v)) return undefined
  if (!v.long) return price
  const long = pricesFrom(v.long)
  const over = isObject(v.long) ? num(v.long.over) : 0
  return long && over ? { ...price, long: { ...long, over } } : undefined
}

/**
 * What the factory may set for a run; throws on anything else. A `local` run is on a model of the
 * local server: it needs no price, and only where that server is configured. An `openai` run is on
 * an OpenAI model, priced as any other, and only where the gateway has an OpenAI key.
 */
function runFrom(body: unknown, now: number, localServed = false, openaiServed = false): Run {
  const fail: (why: string) => never = (why) => {
    throw new Error(why)
  }
  if (!isObject(body)) fail('body is not a JSON object')
  const { token, models } = body
  if (typeof token !== 'string' || !/^[\w-]{24,200}$/.test(token)) fail('bad token')
  const budget = num(body.budget_usd)
  if (!budget) fail('budget_usd must be positive')
  if (!isList(models) || !models.length || !models.every((m) => typeof m === 'string'))
    fail('models must be a list of model ids')
  const local = body.local === true
  if (local && !localServed) fail(LOCAL_NOT_CONFIGURED)
  const openai = body.openai === true
  if (openai && local) fail('a run is local or openai, not both')
  if (openai && !openaiServed) fail(OPENAI_NOT_CONFIGURED)
  // the prompt-cache lifetime of the run's /v1/messages calls: 5m leaves them as sent
  const cacheTtl = body.cache_ttl ?? '5m'
  if (cacheTtl !== '5m' && cacheTtl !== '1h')
    fail(`cache_ttl must be 5m or 1h, not ${String(JSON.stringify(body.cache_ttl)).slice(0, 40)}`)
  if (cacheTtl === '1h' && (local || openai))
    fail('cache_ttl 1h is for runs on the model API (/v1/messages) only')
  const prices: Record<string, ModelPrice> = {}
  for (const model of local ? [] : models) {
    const price = isObject(body.prices) ? modelPrice(body.prices[model]) : undefined
    if (!price) fail(`no complete price for ${model}`)
    prices[model] = price
  }
  const parallel = body.max_parallel
  return {
    token,
    label: String(body.label ?? '').slice(0, 80),
    budget_usd: budget,
    models,
    prices,
    local,
    openai,
    cache_ttl: cacheTtl,
    max_parallel:
      typeof parallel === 'number' && Number.isInteger(parallel) && parallel > 0 ? parallel : 8,
    // a run nobody closed (factory died) stops being served
    expires: now + (num(body.ttl_s) || 3600) * 1000,
    spent_usd: 0,
    reserved_usd: 0,
    active: 0,
    // requests of the run being served, billed or not; bytes of their bodies held in memory
    in_flight: 0,
    // its model calls that are not counted yet: each a function that ends and counts it
    open: new Set(),
    held: 0,
    logged: perMinute(REFUSALS_LOGGED),
    requests: 0,
    refused: 0,
    reasons: {},
    budget_hit: false,
    rate_limited: 0,
    rate_limited_last: false,
    retry_after_s: undefined,
    key_refused: 0,
    key_refused_last: false,
    tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    by_model: {},
  }
}

const report = (run: Run) => ({
  label: run.label,
  ...(run.local ? { local: true } : {}),
  ...(run.openai ? { openai: true } : {}),
  budget_usd: run.budget_usd,
  spent_usd: Math.round(run.spent_usd * 1e6) / 1e6,
  requests: run.requests,
  refused: run.refused,
  reasons: run.reasons,
  budget_hit: run.budget_hit,
  rate_limited: run.rate_limited,
  rate_limited_last: run.rate_limited_last,
  ...(run.retry_after_s !== undefined ? { retry_after_s: run.retry_after_s } : {}),
  key_refused: run.key_refused,
  key_refused_last: run.key_refused_last,
  tokens: run.tokens,
  models: run.by_model,
  // what it holds for the run right now: requests being served, bytes of their bodies in memory
  in_flight: run.in_flight,
  held_bytes: run.held,
  // what it applied: a factory that asked for 1h and reads no 1h here had an older gateway
  cache_ttl: run.cache_ttl,
})

/**
 * Seconds a `retry-after` header asks to wait: a number of seconds or an HTTP date; undefined
 * when there is none or it does not read.
 */
export function retryAfterSeconds(value: string | string[] | undefined, now = Date.now()) {
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  if (/^\d+(\.\d+)?$/.test(raw.trim())) return Math.ceil(Number(raw.trim()))
  const at = Date.parse(raw)
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000))
}

/**
 * A 429 answer of the model API that is its rate limit, a wait that passes: it says how long
 * (`retry-after`) or carries the API's rate-limit headers. A 429 that says the account is out of
 * credit (`insufficient_quota`, OpenAI) is no wait: no retry would pass it.
 */
export function isRateLimit(headers: http.IncomingHttpHeaders, body: string) {
  if (/insufficient_quota/.test(body ?? '')) {
    try {
      const said: unknown = JSON.parse(body)
      const error = isObject(said) ? said.error : undefined
      if (isObject(error) && [error.type, error.code].includes('insufficient_quota')) return false
    } catch {
      // not JSON: the headers decide
    }
  }
  return Object.keys(headers).some((name) => {
    const lower = name.toLowerCase()
    return (
      lower === 'retry-after' ||
      lower.startsWith('x-ratelimit-') ||
      lower.startsWith('anthropic-ratelimit-')
    )
  })
}

/** the most of a 429's body that is read to tell its kind */
const LIMIT_BODY_MAX = 64 * 1024

/**
 * The model API's own rate limit (a 429 from upstream, not one of the gateway's): counted per
 * run, with the `retry-after` of the last one, and whether the run's last model call ended on
 * one. The factory reads that as "the run was cut off by the rate limit", which is more reliable
 * than the agent's final text. A 429's body is read (alongside its way to the agent, decoded:
 * `plainBody`) to tell a rate limit from an account out of credit; it is counted once it has been
 * read. `guard` wraps the callbacks: what they throw ends the call, not the process.
 */
function noteRateLimit(
  run: Run,
  answer: http.IncomingMessage,
  billed: boolean,
  plainBody: Readable,
  guard: Guard,
) {
  const status = answer.statusCode ?? 502
  if (status !== 429) {
    if (billed) run.rate_limited_last = false
    // a later answer that succeeds: the limit has passed, its wait with it
    if (status < 300) run.retry_after_s = undefined
    return
  }
  const chunks: Buffer[] = []
  let size = 0
  plainBody.on(
    'data',
    guard((c: Buffer) => {
      if (size >= LIMIT_BODY_MAX) return
      chunks.push(c)
      size += c.length
    }),
  )
  plainBody.on(
    'end',
    guard(() => {
      const limited = isRateLimit(answer.headers, Buffer.concat(chunks).toString('utf8'))
      if (billed) run.rate_limited_last = limited
      if (!limited) return
      run.rate_limited++
      run.retry_after_s = retryAfterSeconds(answer.headers['retry-after'])
    }),
  )
}

/**
 * The upstream API turned the gateway's key away (401, never one of the gateway's own): counted
 * per run, and whether its last model call ended on one. Such a call is billed nothing and is no
 * answered request, so without this a run on a dead key would read as one that asked nothing.
 */
function noteRefusedKey(run: Run, status: number | undefined, billed: boolean) {
  if (status === 401) run.key_refused++
  if (billed) run.key_refused_last = status === 401
}

/** The base URL of a local model server: http(s), no credentials, no query; throws otherwise. */
export function localUpstream(raw: string) {
  const url = new URL(raw)
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`local upstream must be http or https, not ${url.protocol}`)
  if (url.username || url.password) throw new Error('local upstream must carry no credentials')
  if (url.search || url.hash) throw new Error('local upstream must be a base URL only')
  return url
}

/**
 * The gateway as an http server (not listening yet). `upstream` is where calls go, `key` what
 * they carry. `local`: base URL of an OpenAI-compatible model server served at /local/v1 without
 * a key; absent = that route answers 503. `openai`: `{ key, upstream }` of the OpenAI API served at
 * /openai/v1; without a key that route answers 503. `admin` says which requests may open and
 * close runs.
 */
export function createGateway({
  upstream,
  key,
  local,
  openai,
  log: write = console.log,
  admin = fromLoopback,
  // the limits above, for an installation (maxBody: TILLER_MAX_BODY_MB) and for tests
  maxBody = MAX_BODY,
  bodyDeadlineMs = BODY_DEADLINE_MS,
  startWaitMs = START_WAIT_MS,
  endWaitMs = END_WAIT_MS,
  cutNoticedMs = CUT_NOTICED_MS,
  maxAnswer = MAX_ANSWER,
  closeGraceMs = CLOSE_GRACE_MS,
  closedKeptMs = CLOSED_KEPT_MS,
}: GatewayOptions) {
  // a line that cannot be written must not undo what it is about
  const log = (line: string) => {
    try {
      write(line)
    } catch {
      // nowhere to say it
    }
  }
  const target = new URL(upstream)
  const localTarget = local ? localUpstream(local) : undefined
  const localBase = localTarget?.pathname.replace(/\/+$/, '') ?? ''
  const openaiKey = openai?.key || undefined
  const openaiTarget = openaiKey
    ? new URL((openai as { upstream?: string }).upstream ?? OPENAI_UPSTREAM)
    : undefined
  /** token → run: the agent's "API key" is the name of its run, nothing more */
  const runs = new Map<string, Run>()

  /**
   * token → the report of a run that was closed or ran out, and until when it is kept: a factory
   * whose first try to close a run got no answer asks again and gets the same count.
   */
  const closed = new Map<string, { report: Report; until: number }>()
  /** token → the report a run that is being closed will have, while its last calls are counted */
  const closing = new Map<string, Promise<Report>>()
  /**
   * End a run: its key serves nothing from now on. Its model calls still in flight get
   * `closeGraceMs` to end by themselves; then each is ended and charged as an answer cut off. Only
   * then is the report made, so nothing is counted after it; what is kept is a copy of it.
   */
  const close = (run: Run) => {
    runs.delete(run.token)
    const made = closing.get(run.token)
    if (made) return made
    const started = Date.now()
    let resolve: (report: Report) => void
    let reject: (e: unknown) => void
    const report_ = new Promise<Report>((r, j) => {
      resolve = r
      reject = j
    })
    // a run that ran out is closed with nobody waiting for its report
    report_.catch(() => {})
    closing.set(run.token, report_)
    const check = () => {
      try {
        tryClose()
      } catch (e) {
        closing.delete(run.token)
        log(`failed to close [${run.label}]: ${thrown(e)}`)
        reject(e)
      }
    }
    const tryClose = () => {
      if (run.open.size > 0 && Date.now() - started < closeGraceMs) return setTimeout(check, 20)
      for (const end of [...run.open]) end()
      const now = Date.now()
      for (const [token, kept] of closed) {
        if (kept.until > now && closed.size < CLOSED_MAX) break
        closed.delete(token)
      }
      const final = structuredClone(report(run))
      closed.set(run.token, { report: final, until: now + closedKeptMs })
      closing.delete(run.token)
      resolve(final)
    }
    check()
    return report_
  }

  /** bytes of request bodies held in memory, of all runs */
  let buffered = 0
  const loggedOfNoRun = perMinute(REFUSALS_LOGGED)
  const loggedFailures = perMinute(REFUSALS_LOGGED)
  /** log a line about what an agent did, unless its run (or the calls of no run) logged enough */
  const note = (run: Run | undefined, line: string) => {
    const missed = (run ? run.logged : loggedOfNoRun)()
    if (missed !== undefined) log(missed ? `${line} (${missed} lines before it not logged)` : line)
  }

  const refuse = (
    res: http.ServerResponse,
    status: number,
    why_: string,
    run?: Run,
    headers: http.OutgoingHttpHeaders = {},
  ) => {
    // a backstop: whatever a reason quotes, it stays one line of a bounded length
    const why = plain(why_, REASON_MAX)
    if (run) {
      run.refused++
      const reason = why.replace(/\$[\d.]+/g, '$…')
      // a run's report keeps so many reasons apart; the rest are counted together
      const kept = Object.hasOwn(run.reasons, reason)
        ? reason
        : Object.keys(run.reasons).length < REASONS_MAX
          ? reason
          : OTHER_REASONS
      run.reasons[kept] = (run.reasons[kept] ?? 0) + 1
    }
    // the reason only: never a body, never a header
    note(run, `refused ${status}${run ? ` [${run.label}]` : ''}: ${why}`)
    // shaped like the model API's own errors so a client shows the reason; never retried unless said so
    res.writeHead(status, {
      'content-type': 'application/json',
      'x-should-retry': 'false',
      ...headers,
    })
    res.end(
      `${JSON.stringify({ type: 'error', error: { type: ERROR_TYPE[status] ?? 'api_error', message: `gateway: ${why}` } })}\n`,
    )
  }

  /**
   * An exception while a request was served ends that request, never the process: every run's key
   * and count is in its memory. It is answered 500, or cut off when its answer has begun.
   */
  const crashed = (res: http.ServerResponse, e: unknown, run?: Run) => {
    // a limit of its own: an agent that is refused often must not keep a failure out of the log
    const missed = loggedFailures()
    if (missed !== undefined)
      log(
        `failed${run ? ` [${run.label}]` : ''}: ${thrown(e)}${missed ? ` (${missed} failures before it not logged)` : ''}`,
      )
    try {
      if (res.headersSent || res.destroyed) res.destroy()
      else refuse(res, 500, 'internal error', run)
    } catch {
      res.destroy()
    }
  }

  const runOf = (req: http.IncomingMessage) => {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]
    const run = runs.get(String(req.headers['x-api-key'] ?? bearer ?? ''))
    if (run && run.expires < Date.now()) {
      close(run)
      return undefined
    }
    return run
  }

  const adminCall = async (req: http.IncomingMessage, res: http.ServerResponse, url: string) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const token = /^\/admin\/runs\/([\w-]+)$/.exec(url)?.[1]
    if (req.method === 'POST' && url === '/admin/runs') {
      try {
        const run = runFrom(
          JSON.parse((await readBody(req, { limit: MB })).toString('utf8')),
          Date.now(),
          Boolean(localTarget),
          Boolean(openaiTarget),
        )
        runs.set(run.token, run)
        log(
          `run opened [${run.label}]: $${run.budget_usd} on ${run.models.join(', ')}${run.local ? ' (local)' : run.openai ? ' (openai)' : ''}${run.cache_ttl === '1h' ? ' (1h cache)' : ''}`,
        )
        return json(200, { ok: true })
      } catch (e) {
        return json(400, { error: e instanceof Error ? e.message : 'refused' })
      }
    }
    req.resume()
    if (req.method === 'GET' && url === '/admin/runs')
      return json(200, [...runs.values()].map(report))
    const run = token && runs.get(token)
    const asks = req.method === 'DELETE' || req.method === 'GET'
    if (!run) {
      // being closed, or closed a moment ago: the same report, for a factory that asks again
      const made = token && asks ? closing.get(token) : undefined
      if (made) return json(200, await made)
      const kept = token && closed.get(token)
      if (kept && kept.until > Date.now() && asks) return json(200, kept.report)
      return json(404, { error: 'no such run' })
    }
    if (!asks) return json(405, { error: 'method not allowed' })
    if (req.method === 'GET') return json(200, report(run))
    const final = await close(run)
    log(
      `run closed [${run.label}]: $${final.spent_usd.toFixed(4)} in ${final.requests} requests, ${final.refused} refused${final.key_refused ? `, ${final.key_refused} answered 401: ${run.openai ? 'OpenAI refuses OPENAI_API_KEY' : 'the model API refuses the key'}` : ''}`,
    )
    return json(200, final)
  }

  /**
   * One request. `call.failed(e)` is what an exception does to it; it is replaced as there is more
   * to undo. `guard` wraps every callback that runs outside this function's own promise.
   */
  const serve = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    call: Call,
    guard: Guard,
  ) => {
    const url = req.url ?? ''
    if (req.method === 'GET' && url === '/healthz') {
      // Anyone who reaches the port may ask, an agent too: it says that the gateway is up and
      // nothing else. Where its upstreams are (a local model server's address), and how many runs
      // it serves, is in its log and in the factory's listing of runs.
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ok: true }))
    }
    if (url.startsWith('/admin/')) {
      if (admin(req)) return adminCall(req, res, url)
      req.resume()
      return refuse(res, 403, 'run administration is not reachable from here')
    }
    // a websocket would be a channel the gateway cannot read: no protocol switch, on any route
    if (req.headers.upgrade !== undefined) {
      req.resume()
      return refuse(res, 403, 'protocol upgrades (websockets) are not served')
    }
    // origin-form paths of the allowed endpoints only: no absolute URLs (proxy use), no traversal
    const isLocal = url.startsWith('/local/')
    const isOpenai = url.startsWith('/openai/')
    // 'anthropic', 'local' or 'openai': the API of this call, and the upstream it goes to
    const api = isLocal ? 'local' : isOpenai ? 'openai' : 'anthropic'
    const mapped = (list: Route[]) =>
      list.find(([method, path]) => req.method === method && url === path)?.[2]
    const localPath = isLocal ? mapped(LOCAL_ALLOWED) : undefined
    const openaiPath = isOpenai ? mapped(OPENAI_ALLOWED) : undefined
    const allowed = isLocal
      ? localPath !== undefined
      : isOpenai
        ? openaiPath !== undefined
        : ALLOWED.some(([method, path]) => req.method === method && path.test(url))
    if (!allowed || url.includes('..')) {
      req.resume()
      // biome-ignore lint/style/noNonNullAssertion: a split gives one part at least
      const what = `${req.method} ${url.split('?')[0]!.slice(0, 80)}`
      return refuse(res, 403, `${what} is not an allowed model API call`)
    }
    if (isLocal && !localTarget) {
      req.resume()
      return refuse(res, 503, LOCAL_NOT_CONFIGURED)
    }
    if (isOpenai && !openaiTarget) {
      req.resume()
      return refuse(res, 503, OPENAI_NOT_CONFIGURED)
    }
    const run = runOf(req)
    if (!run) {
      req.resume()
      return refuse(res, 401, 'no open run for this key')
    }
    // a run on a local model goes to the local server only, and no other run goes there
    if (isLocal !== run.local) {
      req.resume()
      return refuse(
        res,
        403,
        run.local
          ? `this run is on a local model: its calls go to /local/v1`
          : `this run is not on a local model: /local/v1 is not for it`,
        run,
      )
    }
    // a run on an OpenAI model goes to OpenAI only, and no other run goes there
    if (isOpenai !== run.openai) {
      req.resume()
      return refuse(
        res,
        403,
        run.openai
          ? `this run is on an OpenAI model: its calls go to /openai/v1`
          : `this run is not on an OpenAI model: /openai/v1 is not for it`,
        run,
      )
    }
    call.failed = (e) => crashed(res, e, run)
    // Before any of the body is read: a run has so many requests in flight, and the bodies held
    // in memory have a size, of one run and of all.
    const again = { 'x-should-retry': 'true', 'retry-after': '1' }
    const most = run.max_parallel * IN_FLIGHT_FACTOR
    if (run.in_flight >= most) {
      req.resume()
      return refuse(res, 429, `more than ${most} requests in flight`, run, again)
    }
    if (Number(req.headers['content-length'] ?? 0) > maxBody) {
      req.resume()
      return refuse(res, 413, 'body too large', run)
    }
    // Room is taken as the bytes come, never for a length a request only declares: a body that
    // does not come holds nothing.
    let held = 0
    let ofRun = false
    const hold = (bytes: number) => {
      ofRun = run.held + bytes > RUN_BODIES * maxBody
      if (ofRun || buffered + bytes > ALL_BODIES * maxBody) return false
      held += bytes
      run.held += bytes
      buffered += bytes
      return true
    }
    const release = () => {
      run.held -= held
      buffered -= held
      held = 0
    }
    run.in_flight++
    res.on('close', () => {
      run.in_flight--
      release()
    })
    let body: Buffer
    try {
      body = await readBody(req, {
        limit: maxBody,
        values: MAX_VALUES,
        hold,
        deadline_ms: bodyDeadlineMs,
      })
    } catch (e) {
      release()
      const { status, message } =
        e instanceof BodyRefused ? e : new BodyRefused(400, 'the body could not be read')
      if (status === 503)
        return ofRun
          ? refuse(res, 429, 'too much of this run in flight: its request bodies', run, again)
          : refuse(res, 503, 'the gateway is busy: request bodies of all runs', run, again)
      if (status !== 408) return refuse(res, status, message, run)
      // the rest of a body that is late is not waited for: the connection ends with the answer
      res.on(
        'finish',
        guard(() => req.destroy()),
      )
      return refuse(res, status, message, run, { connection: 'close' })
    }
    // decoded as it is, an invalid byte becomes a character of three: the body would grow on its
    // way upstream, past what was held room for
    if (req.method === 'POST' && !isUtf8(body)) return refuse(res, 400, 'body is not UTF-8', run)
    // the run may have been closed, or run out, while the body came: its report is made, and
    // nothing more goes upstream in its name
    if (runOf(req) !== run) return refuse(res, 401, 'no open run for this key')
    let price: ModelPrice | undefined
    let model: string | undefined
    let reserve = 0
    // the request asks for a stream; its answer may hold thinking that is not sent (`mayThink`)
    let streamed = false
    let may_think = true
    // the most tokens the answer may be (a billed call), and the most its input can have cost
    let most_output = MAX_OUTPUT
    let input_reserve = 0
    // images in a Responses body's input: each held to IMAGE_TOKENS in its reservation
    let images = 0
    const billed = isLocal
      ? url === LOCAL_BILLED
      : isOpenai
        ? url === OPENAI_BILLED
        : BILLED.test(url)
    if (req.method === 'POST') {
      let parsed: unknown
      try {
        parsed = JSON.parse(body.toString('utf8'))
      } catch {
        return refuse(res, 403, 'body is not JSON', run)
      }
      if (!isObject(parsed)) return refuse(res, 403, 'body is not a JSON object', run)
      let why: string | null
      if (isOpenai) ({ why, images } = responsesCheck(parsed))
      else why = isLocal ? localForbidden(parsed) : forbidden(parsed)
      if (why) return refuse(res, 403, why, run)
      // the Anthropic route's walk (forbidden) caps the depth itself; these are capped here
      if ((isLocal || isOpenai) && tooDeep(parsed))
        return refuse(res, 400, 'body nested too deep', run)
      // a run that asked for the hour-long cache: its breakpoints are marked after the checks,
      // before the body is serialized, so its length and reservation are of what goes upstream
      if (run.cache_ttl === '1h' && billed && !isLocal && !isOpenai) withCacheTtl(parsed)
      // What goes upstream is what was checked, never the bytes as received: with a key given
      // twice JSON.parse keeps the last, the model API might read the first.
      const received = body.length
      try {
        body = isLocal
          ? localBody(parsed)
          : isOpenai
            ? responsesBody(parsed)
            : Buffer.from(JSON.stringify(parsed))
      } catch {
        // a backstop: every route caps the depth before this
        return refuse(res, 400, 'body cannot be serialized (nested too deep)', run)
      }
      // never made a string of: an object from the body may have a `toString` that is no function
      if (parsed.model !== undefined && typeof parsed.model !== 'string')
        return refuse(res, 400, 'model is not a string', run)
      model = parsed.model
      streamed = parsed.stream === true
      may_think = mayThink(model, parsed.thinking)
      price = isLocal
        ? run.models.includes(model as string)
          ? FREE
          : undefined
        : priceOf(run.prices, model, isOpenai ? OPENAI_DATED : DATED)
      if (!price) return refuse(res, 403, `model ${said(model)} is not allowed for this run`, run)
      if (billed) {
        if (run.spent_usd >= run.budget_usd) {
          run.budget_hit = true
          const digits = run.budget_usd < 0.1 ? 4 : 2
          const spent = `$${run.spent_usd.toFixed(digits)} of $${run.budget_usd.toFixed(digits)}`
          return refuse(res, 402, `the budget of this run is spent (${spent})`, run)
        }
        if (run.active >= run.max_parallel)
          return refuse(res, 429, `more than ${run.max_parallel} requests at once`, run, {
            'x-should-retry': 'true',
            'retry-after': '1',
          })
        // One request alone may take a run over its budget, by its own cost at most. Requests
        // beside it may not: they wait until what is in flight has been counted.
        // the Responses route holds a request to what the agent sent, the others to what goes on
        const asked = isOpenai ? parsed.max_output_tokens : parsed.max_tokens
        most_output = mostOutput(asked)
        // the Anthropic route knows which input prices the body can be billed at
        const fields = isLocal || isOpenai ? INPUT_FIELDS : inputFields(body)
        const bytes = isOpenai ? received : body.length
        input_reserve = worstInput(bytes, price, images, fields)
        reserve = worstCase(bytes, asked, price, images, fields)
        if (run.active > 0 && run.spent_usd + run.reserved_usd + reserve > run.budget_usd)
          return refuse(res, 429, 'close to the budget: one request at a time', run, {
            'x-should-retry': 'true',
            'retry-after': '2',
          })
        run.active++
        run.reserved_usd += reserve
      }
    }
    let open = billed
    // the size of what goes upstream (the body itself is let go once it is sent)
    const sent = body.length
    /**
     * count the answer (once): what it cost, or nothing when it never came. `cut`: it was cut off
     * before its final usage, and `usd_` is what it is charged at least.
     */
    const settle = (usage?: Usage, usd_ = 0, cut = false) => {
      if (!open) return
      // worked out before anything is changed: should it throw, the call is still to be counted
      const usd = Math.max(usage ? cost(usage, price as ModelPrice) : 0, usd_)
      open = false
      run.open.delete(endNow)
      run.active--
      run.reserved_usd = Math.max(0, run.reserved_usd - reserve)
      if (!usage && !(usd_ > 0)) return
      run.spent_usd += usd
      run.requests++
      if (cut)
        note(
          run,
          `charged [${run.label}]: $${usd.toFixed(4)} for an answer cut off before its usage`,
        )
      usage ??= {}
      run.tokens.input += num(usage.input_tokens)
      run.tokens.output += num(usage.output_tokens)
      run.tokens.cache_read += num(usage.cache_read_input_tokens)
      run.tokens.cache_write += num(usage.cache_creation_input_tokens)
      run.by_model[model as string] ??= { requests: 0, usd: 0 }
      const m = run.by_model[model as string] as { requests: number; usd: number }
      m.requests++
      m.usd = Math.round((m.usd + usd) * 1e6) / 1e6
      if (run.spent_usd >= run.budget_usd) run.budget_hit = true
    }
    // The answer, once it began: its status, its usage as it passes, and how many bytes of it
    // came while the agent was there.
    let answer: http.IncomingMessage | undefined
    let ok = false
    let tap: UsageTap | undefined
    let got = 0
    // the answer's body as it is read (decoded), and when the request went upstream
    let source: Readable | undefined
    let decoder: Transform | null | undefined
    let began = Date.now()
    // the request to the upstream, and whether it was handed over whole
    let up: http.ClientRequest | undefined
    let sentUp = false
    // the agent hung up; what the gateway still reads the answer for, and until when
    let gone = false
    let reading: 'start' | 'end' | undefined
    let wait: NodeJS.Timeout | undefined
    /**
     * Count the call (once). An answer that is billed but did not reach its final usage is still
     * charged: otherwise cutting every answer short would make every one free. `by`: what ended
     * it. 'end', 'upstream': the model API did, properly or not. 'agent': the agent hung up and
     * the gateway stopped reading on for the usage. 'closed': the run was closed under it.
     * 'limit': the answer was larger than the gateway passes on. 'failed': the gateway itself did.
     * OpenAI reports a response's usage only at its end: cut off, its reservation. The Anthropic
     * API says what a stream took in at its start and what it wrote at its end. In between:
     * what it took in, and for its output one token for each byte of content that came (no
     * token is less than a byte; never less than the output it named, never more than
     * `max_tokens`). Where the gateway cut the answer off and what came says nothing of what
     * was written (it may think; a JSON answer comes whole at its end), the output is bounded
     * by time instead: no model writes more than OUTPUT_TOKENS_PER_S, from the moment the
     * request went upstream until the model API noticed the cut.
     */
    const count = (by: EndedBy) => {
      clearTimeout(wait)
      if (!open) return
      const given_up = by !== 'end' && by !== 'upstream'
      const by_time = () =>
        Math.ceil(((Date.now() - began + cutNoticedMs) / 1000) * OUTPUT_TOKENS_PER_S)
      if (!tap) {
        // Given up before the answer began: the request's bytes as input. Nothing was written
        // that was sent, and what was written unseen is bounded by time.
        if (isLocal) return settle()
        if (isOpenai) return settle(undefined, reserve, true)
        const output_tokens = may_think || !streamed ? Math.min(by_time(), most_output) : 0
        const usd = input_reserve + cost({ output_tokens }, price as ModelPrice)
        return settle({ input_tokens: sent, output_tokens }, usd, true)
      }
      const usage = tap.end()
      if (ok && tap.unread() && !isLocal) return settle(usage, reserve, true)
      if (!ok || tap.finished() || isLocal) return settle(usage)
      if (isOpenai) return usage ? settle(usage) : settle(undefined, reserve, true)
      // a JSON answer that came whole and names no usage cost nothing that can be counted
      if (by === 'end' && !tap.stream) return settle(usage)
      const came = Math.max(num(usage?.output_tokens), tap.stream ? tap.payload() : got)
      const unseen = given_up && (may_think || !tap.stream)
      const output_tokens = Math.min(unseen ? Math.max(came, by_time()) : came, most_output)
      if (usage) return settle({ ...usage, output_tokens }, 0, true)
      // The model API ended it before it said anything of its usage: what came, as output.
      if (!given_up) return output_tokens ? settle({ output_tokens }, 0, true) : settle()
      // Nothing was said of the input: every byte of the request a token, at the dearest price
      // the request can be billed at.
      const usd = input_reserve + cost({ output_tokens }, price as ModelPrice)
      settle({ input_tokens: sent, output_tokens }, usd, true)
    }
    /** end the call now and count it: the run is closed, or the gateway reads on no longer */
    const end = (by: EndedBy) => {
      count(by)
      ;(answer ?? up)?.destroy()
    }
    const endNow = guard(() => {
      end('closed')
      res.destroy()
    })
    if (open) run.open.add(endNow)
    // Nothing is owed for a request that did not go out, or that the model API refused. Any other
    // is charged as an answer cut off; where even that cannot be worked out, its reservation.
    call.failed = (e) => {
      const owed = sentUp && (!answer || ok)
      try {
        if (owed) count('failed')
      } catch {
        // settled below
      }
      clearTimeout(wait)
      settle(undefined, owed ? reserve : 0, true)
      decoder?.destroy()
      answer?.destroy()
      up?.destroy()
      crashed(res, e, run)
    }
    /**
     * After the agent hung up: read on for what tells the cost, or end the call. A stream is read
     * to its first usage (what it took in) and cut there: nobody reads what it would write. A
     * JSON answer is read to its end (where its usage is). Called when the agent leaves and with
     * every chunk after.
     */
    const readOn = () => {
      if (!open) return
      if (isLocal || isOpenai) return tap ? end('agent') : undefined
      // nothing more to learn: an answer that failed, or one that said its last usage
      if (tap && (!ok || tap.finished())) return end('agent')
      const stream = tap ? tap.stream : streamed
      const want = !stream ? 'end' : !tap?.seen() ? 'start' : undefined
      if (!want) return end('agent')
      if (want === reading) return
      reading = want
      clearTimeout(wait)
      wait = setTimeout(
        guard(() => end('agent')),
        want === 'start' ? startWaitMs : endWaitMs,
      )
    }
    // before the request goes upstream: an agent that leaves before the answer begins is seen too
    res.on(
      'close',
      guard(() => {
        // a body that waited for the agent to read is read on
        source?.resume()
        if (!open || gone) return
        gone = true
        readOn()
      }),
    )
    const headers = requestHeaders(req.headers, api)
    const dest = (isLocal ? localTarget : isOpenai ? openaiTarget : target) as URL
    up = (dest.protocol === 'http:' ? http : https).request(
      {
        protocol: dest.protocol,
        host: dest.hostname,
        port: dest.port || (dest.protocol === 'http:' ? 80 : 443),
        method: req.method,
        path: isLocal ? `${localBase}${localPath}` : isOpenai ? openaiPath : url,
        // the body was read whole: send it (as checked, for a POST) with its length
        headers: {
          ...headers,
          host: dest.host,
          // a local server gets no key: the gateway has none for it, and the agent's is stripped
          ...(isLocal
            ? {}
            : isOpenai
              ? { authorization: `Bearer ${openaiKey}` }
              : credential(key, headers['anthropic-beta'])),
          'content-length': body.length,
          'accept-encoding': 'identity',
        },
      },
      guard((answer_: http.IncomingMessage) => {
        ok = (answer_.statusCode ?? 502) < 300
        answer = answer_
        // a local server is sent no key
        if (!isLocal) noteRefusedKey(run, answer.statusCode, billed)
        // the body as plain bytes: what the usage is counted from and what the agent gets
        decoder = bodyDecoder(answer.headers['content-encoding'])
        if (decoder === undefined) {
          // An answer that cannot be read is not passed on: its usage could not be counted, and
          // the agent would get a body its headers no longer describe. A billed call that was
          // answered is charged the most it can have cost.
          answer.destroy()
          if (billed && ok) settle(undefined, reserve, true)
          else settle(undefined)
          if (res.destroyed) return
          return refuse(res, 502, 'the answer came in an encoding the gateway does not read', run)
        }
        // from the start: a decoder's error without a listener is an exception of the process
        if (decoder) decoder.on('error', () => {})
        const plainBody = decoder ? answer.pipe(decoder) : answer
        noteRateLimit(run, answer, billed, plainBody, guard)
        if (!res.destroyed) res.writeHead(answer.statusCode ?? 502, answerHeaders(answer.headers))
        // decoded, an answer has a size the model API's own bytes do not tell: past maxAnswer
        // it is cut, for the agent and upstream
        let size = 0
        const tooLarge = (c: Buffer) => {
          size += c.length
          return size > maxAnswer
        }
        if (!billed) {
          // cut off on the way, or a body that does not decode: the agent's answer ends there
          const cut = guard(() => {
            ;(answer as http.IncomingMessage).destroy()
            res.destroy()
          })
          answer.on('error', cut)
          if (decoder) decoder.on('error', cut)
          plainBody.on(
            'data',
            guard((c: Buffer) => {
              if (tooLarge(c)) cut()
            }),
          )
          return plainBody.pipe(res)
        }
        source = plainBody
        tap = usageTap(answer.headers['content-type'], api)
        if (gone) readOn()
        plainBody.on(
          'data',
          guard((c: Buffer) => {
            if (tooLarge(c)) {
              end('limit')
              return res.destroy()
            }
            ;(tap as UsageTap).write(c)
            if (gone) return readOn()
            got += c.length
            // an agent that reads slowly slows the model API down: nothing piles up here
            if (!res.write(c)) {
              plainBody.pause()
              res.once(
                'drain',
                guard(() => plainBody.resume()),
              )
            }
          }),
        )
        plainBody.on(
          'end',
          guard(() => {
            count('end')
            res.end()
          }),
        )
        // cut off on the way (or a body that does not decode): what was seen until then is what
        // gets counted
        const broken = guard(() => {
          count('upstream')
          res.destroy()
        })
        answer.on('error', broken)
        if (decoder) decoder.on('error', broken)
      }),
    )
    // sent: the body is no longer held
    up.on('finish', release)
    up.on(
      'error',
      guard((e: NodeJS.ErrnoException) => {
        // after its answer began (one that is no HTTP further on), that is counted as cut off
        if (answer) count('upstream')
        else settle(undefined)
        // ended by the gateway itself, or nobody is there to be told
        if (res.destroyed) return
        if (res.headersSent) res.destroy()
        else
          refuse(res, 502, `upstream error: ${e.code ?? e.message}`, run, {
            'x-should-retry': 'true',
          })
      }),
    )
    began = Date.now()
    up.end(body)
    sentUp = true
  }

  const server = http.createServer((req, res) => {
    let over = false
    const call: Call = { failed: (e) => crashed(res, e) }
    // once: what the callbacks of a failed request still say is not listened to
    const failed = (e: unknown) => {
      if (over) return
      over = true
      try {
        call.failed(e)
      } catch {
        res.destroy()
      }
    }
    const guard: Guard =
      (fn) =>
      (...args) => {
        if (over) return
        try {
          return fn(...args)
        } catch (e) {
          failed(e)
        }
      }
    // an error event without a listener is an exception of the process
    res.on('error', () => res.destroy())
    serve(req, res, call, guard).catch(failed)
  })

  // node hands over the bare socket of these two: its errors (the client is gone) are ours to hear
  const refuseSocket = (socket: Duplex, line: string, answer: string) => {
    socket.on('error', () => socket.destroy())
    note(undefined, line)
    socket.end(answer)
  }
  // CONNECT would make this a tunnel to anywhere
  server.on('connect', (_req, socket) =>
    refuseSocket(socket, 'refused 403: CONNECT', 'HTTP/1.1 403 Forbidden\r\n\r\n'),
  )
  // nor a websocket: a channel the gateway would pass without reading
  server.on('upgrade', (_req, socket) =>
    refuseSocket(
      socket,
      'refused 403: protocol upgrade',
      'HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n',
    ),
  )
  // a request whose headers or body do not come is not waited for (node's own: 60 s and 300 s)
  server.headersTimeout = 10_000
  server.requestTimeout = bodyDeadlineMs + 10_000
  return server
}

// The last line, for an exception no request's guard caught: said in the log, and the process goes
// on. Usually one that is unsure of its state had better start again. Here a restart loses more:
// every run's key, budget and count is in this memory, and what a request left undone
// at worst keeps a reservation, which holds the run to less, not to more.
// Set once it listens: what fails before that ends the process, as it should.
function keepServing(log = console.error) {
  const logged = perMinute(REFUSALS_LOGGED)
  // a promise nobody caught arrives here too (node raises it as an exception)
  process.on('uncaughtException', (e) => {
    try {
      const missed = logged()
      if (missed !== undefined)
        log(
          `gateway: exception outside a request: ${thrown(e)}${missed ? ` (${missed} before it not logged)` : ''}`,
        )
    } catch {
      // nowhere to say it
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env.ANTHROPIC_API_KEY
  if (!key) {
    console.error('gateway: ANTHROPIC_API_KEY not set')
    process.exit(1)
  }
  const upstream = process.env.TILLER_UPSTREAM ?? 'https://api.anthropic.com'
  const local = process.env.TILLER_LOCAL_UPSTREAM || undefined
  try {
    if (local) localUpstream(local)
  } catch (e) {
    console.error(`gateway: TILLER_LOCAL_UPSTREAM: ${(e as Error).message}`)
    process.exit(1)
  }
  const openai = {
    key: process.env.OPENAI_API_KEY || undefined,
    upstream: process.env.TILLER_OPENAI_UPSTREAM || OPENAI_UPSTREAM,
  }
  if (!URL.canParse(openai.upstream)) {
    console.error('gateway: TILLER_OPENAI_UPSTREAM is not a URL')
    process.exit(1)
  }
  const port = Number(process.env.PORT ?? 8080)
  const mb = process.env.TILLER_MAX_BODY_MB
  if (mb !== undefined && !(Number(mb) >= 1 && Number(mb) <= 32)) {
    console.error('gateway: TILLER_MAX_BODY_MB must be a number from 1 to 32')
    process.exit(1)
  }
  // a body this large must fit the heap, or one request ends the gateway and every run with it
  const bodyMb = mb === undefined ? MAX_BODY / MB : Number(mb)
  // the heap it was started with (`--max-old-space-size`); without one, what node took for
  // itself, less the part of it that is not for long-lived data
  const flag = /--max-old-space-size=(\d+)/.exec(
    `${process.execArgv.join(' ')} ${process.env.NODE_OPTIONS ?? ''}`,
  )
  const heapMb = flag
    ? Number(flag[1])
    : Math.floor(v8.getHeapStatistics().heap_size_limit / MB) - 192
  if (heapMb < bodyMb * HEAP_PER_BODY_MB) {
    console.error(
      `gateway: bodies of ${bodyMb} MB need a heap of ${bodyMb * HEAP_PER_BODY_MB} MB, this one has ${heapMb} MB: start node with --max-old-space-size=${bodyMb * HEAP_PER_BODY_MB} (and give the container ${bodyMb * 48} MB), or lower TILLER_MAX_BODY_MB`,
    )
    process.exit(1)
  }
  const adminToken = process.env.TILLER_ADMIN_TOKEN
  if (adminToken && adminToken.length < ADMIN_TOKEN_MIN)
    console.error(
      `gateway: TILLER_ADMIN_TOKEN is shorter than ${ADMIN_TOKEN_MIN} characters and is not used: runs can be opened from inside this container only`,
    )
  const server = createGateway({
    upstream,
    key,
    local,
    openai,
    maxBody: mb === undefined ? MAX_BODY : Math.floor(Number(mb) * MB),
    admin: withAdminToken(adminToken),
  })
  server.listen(port, '0.0.0.0', () => {
    keepServing()
    console.log(
      `gateway: :${port} → ${new URL(upstream).host}${local ? `, /local/v1 → ${new URL(local).host}` : ''}${openai.key ? `, /openai/v1 → ${new URL(openai.upstream).host}` : ''}`,
    )
  })
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => server.close(() => process.exit(0)))
}

// The model APIs the gateway serves, and what it does differently for each.
import type { ModelPrice } from '../../packages/core/src/sandbox/prices.ts'
import { isList, isObject, type JsonObject } from './common.ts'
import { forbidden, type InputCheck, localForbidden, responsesCheck } from './gateway-checks.ts'
import { ANTHROPIC_HEADERS, ANTHROPIC_PREFIXES, PLAIN_HEADERS } from './gateway-headers.ts'
import {
  FREE,
  INPUT_FIELDS,
  inputFields,
  OPENAI_DATED,
  type PriceField,
  priceOf,
} from './gateway-prices.ts'
import type { Run } from './gateway-runs.ts'
import type { Api } from './gateway-usage.ts'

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
export const OPENAI_UPSTREAM = 'https://api.openai.com'
export const LOCAL_NOT_CONFIGURED = 'local models are not configured (factory.local_models.url)'
export const ANTHROPIC_NOT_CONFIGURED = 'Anthropic models are not configured (ANTHROPIC_API_KEY)'
export const OPENAI_NOT_CONFIGURED = 'OpenAI models are not configured (OPENAI_API_KEY)'

/** a call as it goes to an upstream: its path there, and whether it is a model call that costs */
export interface Endpoint {
  path: string
  billed: boolean
}

/** Everything the gateway does differently for one model API. */
export interface Provider {
  api: Api
  /** the call it serves for this method and URL; undefined: none */
  endpoint: (method: string, url: string) => Endpoint | undefined
  /** what its calls are answered while the gateway has no upstream for it */
  notConfigured?: string
  /** its runs go here only, and no other run does: what a call that differs is told */
  apart?: { only: string; notFor: string }
  /** whether it gets this header of the agent's (the name in lower case) */
  takesHeader: (name: string) => boolean
  /** why a body may not pass (null: it may), and the images in it that are billed apart */
  check: (body: JsonObject) => InputCheck
  /** `check` refuses a body that nests too deep; otherwise `tooDeep` is asked after it */
  checksDepth: boolean
  /** a checked body as it goes on */
  outgoing: (body: JsonObject, run: Run, billed: boolean) => JsonObject
  /** the price of a model for a run; undefined: the run may not call it */
  price: (run: Run, model: string | undefined) => ModelPrice | undefined
  /** the field of a body that says how many tokens the answer may be */
  mostTokens: 'max_tokens' | 'max_output_tokens'
  /** what a request's input is reserved by: a number of bytes, and the prices they may be billed at */
  input: (received: number, body: Buffer) => { bytes: number; fields: PriceField[] }
  /**
   * What an answer cut off before its usage is charged: nothing; its reservation, where the usage
   * is said only at the end; or what can be told of it (`Charge.estimate`).
   */
  cutOff: 'free' | 'reservation' | 'estimate'
}

/** the calls of a list of [method, URL, path at the upstream]; the first is the one that costs */
const listed =
  (calls: [method: string, url: string, path: string][]) => (method: string, url: string) => {
    const at = calls.findIndex(([m, u]) => m === method && u === url)
    const path = calls[at]?.[2]
    return path === undefined ? undefined : { path, billed: at === 0 }
  }

// What an agent may ask the model API for. Everything else under /v1/ (batches, files, admin)
// is refused: each is a place to park data or spend money that no agent run needs.
const MESSAGES = /^\/v1\/messages(\?.*)?$/
const FREE_CALLS: [method: string, url: RegExp][] = [
  ['POST', /^\/v1\/messages\/count_tokens(\?.*)?$/],
  ['GET', /^\/v1\/models(\/[\w.-]+)?(\?.*)?$/],
]
export const ANTHROPIC: Provider = {
  api: 'anthropic',
  endpoint: (method, url) => {
    const billed = method === 'POST' && MESSAGES.test(url)
    const allowed = billed || FREE_CALLS.some(([m, u]) => m === method && u.test(url))
    return allowed ? { path: url, billed } : undefined
  },
  notConfigured: ANTHROPIC_NOT_CONFIGURED,
  takesHeader: (name) =>
    ANTHROPIC_HEADERS.has(name) || ANTHROPIC_PREFIXES.some((p) => name.startsWith(p)),
  check: (body) => ({ why: forbidden(body), images: 0 }),
  checksDepth: true,
  // a run that asked for the hour-long cache: its breakpoints are marked after the checks,
  // before the body is serialized, so its length and reservation are of what goes upstream
  outgoing: (body, run, billed) => {
    if (run.cache_ttl === '1h' && billed) withCacheTtl(body)
    return body
  },
  price: (run, model) => priceOf(run.prices, model),
  mostTokens: 'max_tokens',
  // the input prices the body can be billed at are known
  input: (_, body) => ({ bytes: body.length, fields: inputFields(body) }),
  cutOff: 'estimate',
}

// The local route: the two calls of an OpenAI-compatible chat API an agent needs, each mapped to
// the path under the local server's base URL. Everything else under /local/ is refused.
export const LOCAL: Provider = {
  api: 'local',
  endpoint: listed([
    ['POST', '/local/v1/chat/completions', '/chat/completions'],
    ['GET', '/local/v1/models', '/models'],
  ]),
  notConfigured: LOCAL_NOT_CONFIGURED,
  apart: {
    only: 'this run is on a local model: its calls go to /local/v1',
    notFor: 'this run is not on a local model: /local/v1 is not for it',
  },
  takesHeader: (name) => PLAIN_HEADERS.includes(name),
  check: (body) => ({ why: localForbidden(body), images: 0 }),
  checksDepth: false,
  /**
   * `web_search_options` dropped (a search the server might run for the agent), and a stream
   * asked to end with its `usage` (what the run is counted from).
   */
  outgoing: ({ web_search_options: _, ...body }) => {
    const own = body.stream_options
    if (body.stream === true)
      body.stream_options = { ...(isObject(own) ? own : {}), include_usage: true }
    return body
  },
  price: (run, model) => (model !== undefined && run.models.includes(model) ? FREE : undefined),
  mostTokens: 'max_tokens',
  input: (_, body) => ({ bytes: body.length, fields: INPUT_FIELDS }),
  cutOff: 'free',
}

// The OpenAI route: the Responses API and the model list, each mapped to its path at OpenAI.
// Everything else under /openai/ is refused (files, vector stores, containers, realtime, a stored
// response read back: places to park data, or spend that is never counted).
export const OPENAI: Provider = {
  api: 'openai',
  endpoint: listed([
    ['POST', '/openai/v1/responses', '/v1/responses'],
    ['GET', '/openai/v1/models', '/v1/models'],
  ]),
  notConfigured: OPENAI_NOT_CONFIGURED,
  apart: {
    only: 'this run is on an OpenAI model: its calls go to /openai/v1',
    notFor: 'this run is not on an OpenAI model: /openai/v1 is not for it',
  },
  takesHeader: (name) => PLAIN_HEADERS.includes(name),
  check: responsesCheck,
  checksDepth: false,
  /**
   * Nothing stored there, no `metadata` (a label left in the factory's account), and the standard
   * tier: `auto`, also when left out, is the one set for the account's project, which may cost more.
   */
  outgoing: ({ metadata: _, ...body }) => ({ ...body, store: false, service_tier: 'default' }),
  price: (run, model) => priceOf(run.prices, model, OPENAI_DATED),
  mostTokens: 'max_output_tokens',
  // held to what the agent sent, not to what goes on
  input: (received) => ({ bytes: received, fields: INPUT_FIELDS }),
  cutOff: 'reservation',
}

export const PROVIDERS = [LOCAL, OPENAI, ANTHROPIC]
/** the one a URL is for: every other has a prefix of its own */
export const providerOf = (url: string) =>
  url.startsWith('/local/') ? LOCAL : url.startsWith('/openai/') ? OPENAI : ANTHROPIC

// What a call costs, and the most it can cost.
import type { ModelPrice } from '../../packages/core/src/sandbox/prices.ts'
import { isObject } from './common.ts'
import { MAX_OUTPUT } from './gateway-limits.ts'

/** the prices of one table, without those of long prompts */
type Prices = Omit<ModelPrice, 'long'>
export type PriceField = keyof Prices

/** the usage of an answer in the fields the gateway counts: those of the Anthropic API */
export interface Usage {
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

const PRICE_FIELDS: PriceField[] = [
  'input',
  'output',
  'cache_read',
  'cache_write_5m',
  'cache_write_1h',
]
export const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

// a local model costs nothing: its runs count tokens, not money
export const FREE: ModelPrice = {
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write_5m: 0,
  cache_write_1h: 0,
}
const DATED = /^(.+)-\d{8}$/

// an OpenAI snapshot: gpt-5-2025-08-07
export const OPENAI_DATED = /^(.+)-\d{4}-\d{2}-\d{2}$/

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
export const INPUT_FIELDS: PriceField[] = PRICE_FIELDS.filter((f) => f !== 'output')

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
export const worstInput = (bytes: number, price: ModelPrice, images = 0, fields = INPUT_FIELDS) =>
  ((bytes + images * IMAGE_TOKENS) * dearest(price, fields)) / 1e6

/** The most a request can cost: its input at the worst, all of `max_tokens` written. */
export function worstCase(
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
export const mostOutput = (maxTokens: unknown) =>
  Math.min(
    typeof maxTokens === 'number' && Number.isInteger(maxTokens) && maxTokens > 0
      ? maxTokens
      : MAX_OUTPUT,
    MAX_OUTPUT,
  )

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
export function modelPrice(v: unknown): ModelPrice | undefined {
  const price = pricesFrom(v)
  if (!price || !isObject(v)) return undefined
  if (!v.long) return price
  const long = pricesFrom(v.long)
  const over = isObject(v.long) ? num(v.long.over) : 0
  return long && over ? { ...price, long: { ...long, over } } : undefined
}

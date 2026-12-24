import { expect, it } from 'vitest'
import { type ModelPrice, PRICES } from './prices.js'

// what comes from outside is of no known type until it is checked (images/gateway)
interface UsageTap {
  write(chunk: Buffer): void
  end(): object | undefined
  finished(): boolean
}
interface GatewayModule {
  responsesForbidden(body: unknown): string | null
  usageTap(contentType: string): UsageTap
  cost(usage: object | undefined, price: ModelPrice): number
}
const images = '../../../../images/gateway'
const load = (file: string) =>
  import(/* @vite-ignore */ new URL(`${images}/${file}`, import.meta.url).href)
const gw = (await load('gateway.ts')) as GatewayModule
const { registriesFrom } = (await load('registry.ts')) as {
  registriesFrom(text: string): Record<string, string>
}
const PRICE = PRICES['claude-sonnet-5-5'] as ModelPrice

/** a Messages stream of these events, read to its end */
const read = (...events: unknown[]) => {
  const tap = gw.usageTap('text/event-stream')
  for (const e of events) tap.write(Buffer.from(`data: ${JSON.stringify(e)}\n\n`))
  return { usd: gw.cost(tap.end(), PRICE), finished: tap.finished() }
}

it('a flat list as long as a body may hold is walked, not an exception', () => {
  const input: unknown[] = Array(200_000).fill(0)
  expect(gw.responsesForbidden({ input })).toBeNull()
  input[0] = { file_id: 'f' }
  expect(gw.responsesForbidden({ input })).toMatch(/file_id/)
})

it('a usage of wrong types costs what can be read of it', () => {
  const start = { type: 'message_start', message: { usage: { input_tokens: 1e6 } } }
  const usage = {
    input_tokens: 1e6,
    output_tokens: '9',
    cache_read_input_tokens: { a: 1 },
    cache_creation: 'x',
    inference_geo: 7,
  }
  expect(read(start, { type: 'message_delta', usage })).toEqual({
    usd: PRICE.long?.input ?? PRICE.input,
    finished: true,
  })
})

it('an answer whose last usage is no object has not said its usage', () => {
  for (const usage of [[], 'x', 5, null])
    expect(read({ type: 'message_delta', usage }).finished).toBe(false)
  expect(read(null, 5, [], { type: 'message_start', message: null }).finished).toBe(false)
})

it('the registries an operator sets are names and URLs', () => {
  expect(registriesFrom('{"npm":"http://x"}')).toEqual({ npm: 'http://x' })
  expect(() => registriesFrom('["http://x"]')).toThrow('not a JSON object')
  expect(() => registriesFrom('{"npm":5}')).toThrow('npm is not a URL')
})

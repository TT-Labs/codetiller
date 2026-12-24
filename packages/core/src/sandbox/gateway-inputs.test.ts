import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, expect, it } from 'vitest'
import type { GatewayUsage } from './gateway.js'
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
  createGateway(o: { upstream: string; key: string; log: (m: string) => void }): http.Server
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

const servers: http.Server[] = []
afterAll(() => {
  for (const s of servers) s.close()
})
const listen = async (s: http.Server) => {
  servers.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
}
/** a gateway whose model API answers every call with this usage */
async function gatewayFor(usage: unknown) {
  const upstream = await listen(
    http.createServer((req, res) => {
      req.resume()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ usage }))
    }),
  )
  const base = await listen(gw.createGateway({ upstream, key: 'k', log: () => {} }))
  const token = `tiller-run-${'0'.repeat(24)}`
  const grant = { token, label: 'x', budget_usd: 1000, ttl_s: 60, models: ['m'] }
  const open = (body: unknown) =>
    fetch(`${base}/admin/runs`, { method: 'POST', body: JSON.stringify(body) })
  const ask = (body: unknown = { model: 'm', max_tokens: 10, messages: [] }) =>
    fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': token },
      body: JSON.stringify(body),
    })
  const spent = async () =>
    ((await (await fetch(`${base}/admin/runs/${token}`)).json()) as GatewayUsage).spent_usd
  return { open, grant, ask, spent }
}
const RATES = { input: 1, output: 2, cache_read: 0.1, cache_write_5m: 1.25, cache_write_1h: 2 }
const LONG = { over: 1000, ...RATES, input: 10 }

it("a run is charged by all of its grant's prices and of what the answer says", async () => {
  const usage = { input_tokens: 1_000_000, inference_geo: 'us' }
  const { open, grant, ask, spent } = await gatewayFor(usage)
  // the prices of a long prompt are checked as the others are
  const bad = { ...grant, prices: { m: { ...RATES, long: { ...LONG, input: 'x' } } } }
  expect((await open(bad)).status).toBe(400)
  expect((await open({ ...grant, prices: { m: { ...RATES, long: LONG } } })).status).toBe(200)
  expect((await ask()).status).toBe(200)
  // a long prompt, and 1.1 times for the pinned geography
  expect(await spent()).toBeCloseTo(11, 6)
})

it('a grant and a body of the wrong shape are refused', async () => {
  const { open, grant, ask } = await gatewayFor({})
  const prices = { m: RATES }
  const none = [[], 5, null, 'x']
  for (const body of [
    ...none,
    { ...grant, prices, models: [5] },
    { ...grant, prices, models: 'm' },
  ])
    expect((await open(body)).status).toBe(400)
  expect((await open({ ...grant, prices })).status).toBe(200)
  for (const body of none) {
    const res = await ask(body)
    expect([res.status, await res.text()]).toEqual([403, expect.stringContaining('JSON object')])
  }
})

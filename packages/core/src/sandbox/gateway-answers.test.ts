import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { GatewayUsage } from './gateway.js'
import { type ModelPrice, PRICES } from './prices.js'

// What an agent learns from the gateway beyond the model's answer: nothing of the upstreams'
// addresses, of the account behind the key, or of the servers on the way; and a body that is
// what its headers say. Who may administer runs where a secret is set. Against stand-ins only.
interface GatewayModule {
  createGateway(o: {
    upstream: string
    key: string
    local?: string
    openai?: { key?: string; upstream?: string }
    log?: (m: string) => void
    admin?: (req: http.IncomingMessage) => boolean
  }): http.Server
  withAdminToken(token?: string): (req: http.IncomingMessage) => boolean
  answerHeaders(headers: Record<string, unknown>): Record<string, unknown>
  bodyDecoder(encoding: unknown): unknown
}
const script = new URL('../../../../images/gateway/gateway.mjs', import.meta.url)
const SONNET = PRICES['claude-sonnet-5-5'] as ModelPrice
const LOCAL = 'qwen3-coder:30b'
const SECRET = 's'.repeat(48)
let gw: GatewayModule
const servers: http.Server[] = []
/** what the stand-in answers next (default: a JSON answer without usage, plain) */
const replies: {
  status?: number
  headers?: Record<string, string | string[]>
  body?: Buffer | string
  /** the connection breaks after this much of the body */
  cutAt?: number
}[] = []
const asked: http.IncomingHttpHeaders[] = []
let upstreamPort: number
let base: string
let withSecret: string
let n = 0

const listen = (s: http.Server) => {
  servers.push(s)
  return new Promise<number>((r) =>
    s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)),
  )
}

// what a model API, and what is in front of it, says besides the answer
const UPSTREAM_HEADERS = {
  'content-type': 'application/json',
  'request-id': 'req_1',
  'retry-after': '7',
  'anthropic-ratelimit-requests-remaining': '41',
  'x-ratelimit-remaining-tokens': '9000',
  'x-should-retry': 'true',
  'set-cookie': ['session=abc; Path=/', 'track=1'],
  server: 'cloudflare',
  via: '1.1 google',
  'cf-ray': '8a1b2c3d4e5f-PRG',
  'anthropic-organization-id': 'org-of-the-key',
  'openai-organization': 'org-of-the-key',
  'openai-project': 'proj_of_the_key',
  'x-envoy-upstream-service-time': '12',
  'strict-transport-security': 'max-age=31536000',
}
const LEAKS = [
  'set-cookie',
  'server',
  'via',
  'cf-ray',
  'anthropic-organization-id',
  'openai-organization',
  'openai-project',
  'x-envoy-upstream-service-time',
  'strict-transport-security',
]

beforeAll(async () => {
  gw = (await import(/* @vite-ignore */ script.href)) as GatewayModule
  const upstream = http.createServer((req, res) => {
    asked.push(req.headers)
    req.resume()
    req.on('end', () => {
      const reply = replies.shift()
      const body = Buffer.from(reply?.body ?? '{"ok":true}')
      res.writeHead(reply?.status ?? 200, { ...UPSTREAM_HEADERS, ...reply?.headers })
      if (reply?.cutAt === undefined) return res.end(body)
      res.write(body.subarray(0, reply.cutAt))
      setTimeout(() => res.destroy(), 20)
    })
  })
  upstreamPort = await listen(upstream)
  const at = `http://127.0.0.1:${upstreamPort}`
  const options = {
    upstream: at,
    key: 'REAL-KEY',
    local: `${at}/v1`,
    openai: { key: 'OPENAI-KEY', upstream: at },
    log: () => {},
  }
  base = `http://127.0.0.1:${await listen(gw.createGateway(options))}`
  withSecret = `http://127.0.0.1:${await listen(
    gw.createGateway({ ...options, admin: gw.withAdminToken(SECRET) }),
  )}`
})

afterAll(() => {
  for (const s of servers) {
    s.closeAllConnections()
    s.close()
  }
})

async function openRun(grant: Record<string, unknown> = {}) {
  const token = `tiller-run-answers-${String(++n).padStart(16, '0')}`
  const res = await fetch(`${base}/admin/runs`, {
    method: 'POST',
    body: JSON.stringify({
      token,
      label: `answers ${n}`,
      budget_usd: 100,
      models: ['claude-sonnet-5-5'],
      prices: { 'claude-sonnet-5-5': SONNET },
      ttl_s: 60,
      ...grant,
    }),
  })
  expect(res.status).toBe(200)
  return token
}
const usageOf = async (token: string) =>
  (await (await fetch(`${base}/admin/runs/${token}`)).json()) as GatewayUsage

/** one call as a client that decodes nothing: the bytes and the headers as the gateway sent them */
const raw = (path: string, token: string, body?: string) =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>(
    (resolve, reject) => {
      const req = http.request(
        `${base}${path}`,
        {
          method: body === undefined ? 'GET' : 'POST',
          headers: { 'x-api-key': token, 'accept-encoding': 'gzip, br' },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            }),
          )
          res.on('error', reject)
        },
      )
      req.on('error', reject)
      req.end(body)
    },
  )
const MESSAGE = JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 500, messages: [] })
const usage = (output_tokens: number) => JSON.stringify({ usage: { output_tokens } })

it('health says that the gateway is up and nothing of where its upstreams are', async () => {
  const res = await fetch(`${base}/healthz`)
  const text = await res.text()
  expect(res.status).toBe(200)
  expect(JSON.parse(text)).toEqual({ ok: true })
  // the local model server's address, the OpenAI upstream, the key
  expect(text).not.toContain('127.0.0.1')
  expect(text).not.toContain(String(upstreamPort))
  expect(text).not.toContain('KEY')
})

it('passes an agent only the answer headers a client needs, on every route', async () => {
  const anthropic = await openRun()
  const local = await openRun({ models: [LOCAL], prices: {}, local: true })
  const openai = await openRun({
    models: ['gpt-5'],
    prices: { 'gpt-5': SONNET },
    openai: true,
  })
  const calls: [string, string, string | undefined, number?][] = [
    ['/v1/messages', anthropic, MESSAGE],
    // a call that is not billed is piped: the same headers
    ['/v1/models', anthropic, undefined],
    // the model API's own refusal: what a client waits by passes
    ['/v1/messages', anthropic, MESSAGE, 429],
    ['/local/v1/chat/completions', local, JSON.stringify({ model: LOCAL, messages: [] })],
    ['/local/v1/models', local, undefined],
    ['/openai/v1/responses', openai, JSON.stringify({ model: 'gpt-5', input: 'hi' })],
    ['/openai/v1/models', openai, undefined],
  ]
  for (const [path, token, body, status] of calls) {
    if (status)
      replies.push({ status, body: '{"type":"error","error":{"type":"rate_limit_error"}}' })
    const res = await raw(path, token, body)
    expect([path, res.status]).toEqual([path, status ?? 200])
    for (const name of LEAKS)
      expect([path, name, res.headers[name]]).toEqual([path, name, undefined])
    expect(res.headers['content-type']).toBe('application/json')
    expect(res.headers['request-id']).toBe('req_1')
    expect(res.headers['retry-after']).toBe('7')
    expect(res.headers['anthropic-ratelimit-requests-remaining']).toBe('41')
    expect(res.headers['x-ratelimit-remaining-tokens']).toBe('9000')
    expect(res.headers['x-should-retry']).toBe('true')
    // the gateway's own to say: never the length upstream named for another body
    expect(res.headers['content-encoding']).toBeUndefined()
  }
  // by name, whatever the case; nothing passes because it merely looks like one that does
  expect(
    gw.answerHeaders({
      'Content-Type': 'text/event-stream',
      'Anthropic-RateLimit-Tokens-Reset': 'soon',
      'anthropic-organization-id': 'org',
      'x-ratelimit': 'not a rate-limit header',
      'content-encoding': 'gzip',
      'content-length': '12',
      'x-request-id-of-the-proxy': 'p',
    }),
  ).toEqual({ 'Content-Type': 'text/event-stream', 'Anthropic-RateLimit-Tokens-Reset': 'soon' })
})

it('asks upstream for a plain body, and decodes one that comes encoded all the same', async () => {
  const token = await openRun()
  const encodings: [string, (b: Buffer) => Buffer][] = [
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ]
  let expected = 0
  for (const [name, encode] of encodings) {
    const plain = usage(1000)
    replies.push({ headers: { 'content-encoding': name }, body: encode(Buffer.from(plain)) })
    const res = await raw('/v1/messages', token, MESSAGE)
    expect(asked.at(-1)?.['accept-encoding']).toBe('identity')
    // the agent gets the plain bytes, and no header that says otherwise
    expect([name, res.status, res.body.toString('utf8')]).toEqual([name, 200, plain])
    expect(res.headers['content-encoding']).toBeUndefined()
    expect(res.headers['content-length']).toBeUndefined()
    // and the usage was read: an encoded answer is not a free one
    expected += 0.01
    expect((await usageOf(token)).spent_usd).toBeCloseTo(expected, 9)
  }
  // a stream, encoded: counted from its events
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 1000, output_tokens: 1 } } },
    { type: 'message_delta', usage: { output_tokens: 2000 } },
  ]
  const sse = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
  replies.push({
    headers: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' },
    body: gzipSync(Buffer.from(sse)),
  })
  const stream = await raw('/v1/messages', token, MESSAGE)
  expect(stream.body.toString('utf8')).toBe(sse)
  expect(stream.headers['content-encoding']).toBeUndefined()
  // 1000 input at $2 and 2000 output at $10, per million
  expect((await usageOf(token)).spent_usd).toBeCloseTo(expected + 0.002 + 0.02, 9)
  // a call that is not billed is decoded too
  replies.push({ headers: { 'content-encoding': 'gzip' }, body: gzipSync('{"data":[]}') })
  const models = await raw('/v1/models', token)
  expect(models.body.toString('utf8')).toBe('{"data":[]}')
  expect(models.headers['content-encoding']).toBeUndefined()
})

it('passes on no answer in an encoding it does not read, and charges a billed one its most', async () => {
  for (const encoding of ['compress', 'gzip, br', 'aes128gcm']) {
    const token = await openRun({ budget_usd: 50 })
    replies.push({ headers: { 'content-encoding': encoding }, body: usage(1) })
    const res = await raw('/v1/messages', token, MESSAGE)
    expect([encoding, res.status]).toEqual([encoding, 502])
    expect(res.body.toString('utf8')).toContain(
      'gateway: the answer came in an encoding the gateway does not read',
    )
    expect(res.headers['content-encoding']).toBeUndefined()
    const counted = await usageOf(token)
    // every byte of the request at the dearest input price, all of max_tokens written
    expect(counted.requests).toBe(1)
    expect(counted.spent_usd).toBeGreaterThan((500 * SONNET.output) / 1e6)
    expect(counted.reasons).toEqual({
      'the answer came in an encoding the gateway does not read': 1,
    })
    // an error answered that way cost nothing
    replies.push({ status: 500, headers: { 'content-encoding': encoding }, body: 'x' })
    expect((await raw('/v1/messages', token, MESSAGE)).status).toBe(502)
    expect((await usageOf(token)).requests).toBe(1)
    // not billed: refused the same way
    replies.push({ headers: { 'content-encoding': encoding }, body: 'x' })
    expect((await raw('/v1/models', token)).status).toBe(502)
  }
  expect(gw.bodyDecoder(undefined)).toBeNull()
  expect(gw.bodyDecoder('identity')).toBeNull()
  expect(gw.bodyDecoder('GZIP')).toBeTruthy()
  expect(gw.bodyDecoder(['gzip', 'gzip'])).toBeUndefined()
})

it('ends an answer whose encoded body does not decode, and lives on', async () => {
  const token = await openRun()
  for (const path of ['/v1/messages', '/v1/models']) {
    replies.push({ headers: { 'content-encoding': 'gzip' }, body: 'this is not gzip at all' })
    const res = await raw(path, token, path === '/v1/models' ? undefined : MESSAGE).then(
      (r) => r.body.toString('utf8'),
      () => 'cut',
    )
    expect(res).not.toContain('this is not gzip')
  }
  // an encoded answer cut off on the way: the same
  replies.push({
    headers: { 'content-encoding': 'gzip' },
    body: gzipSync(Buffer.from(usage(1000))),
    cutAt: 10,
  })
  await raw('/v1/messages', token, MESSAGE).catch(() => undefined)
  expect((await fetch(`${base}/healthz`)).status).toBe(200)
  replies.push({ body: usage(1000) })
  expect((await raw('/v1/messages', token, MESSAGE)).status).toBe(200)
})

it('where a secret is set, loopback without the secret administers nothing', async () => {
  const grant = (headers: Record<string, string>) =>
    fetch(`${withSecret}/admin/runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        token: `tiller-run-secret-${'0'.repeat(20)}`,
        label: 'secret',
        budget_usd: 1,
        models: ['claude-sonnet-5-5'],
        prices: { 'claude-sonnet-5-5': SONNET },
      }),
    })
  // this test asks from 127.0.0.1, as a sidecar proxy in the gateway's pod would hand a call on
  const bare = await grant({})
  expect(bare.status).toBe(403)
  expect(await bare.text()).toContain('run administration is not reachable from here')
  expect((await grant({ 'x-tiller-admin': 'x'.repeat(48) })).status).toBe(403)
  expect((await fetch(`${withSecret}/admin/runs`)).status).toBe(403)
  expect((await grant({ 'x-tiller-admin': SECRET })).status).toBe(200)
  const listed = await fetch(`${withSecret}/admin/runs`, { headers: { 'x-tiller-admin': SECRET } })
  expect(((await listed.json()) as GatewayUsage[]).map((r) => r.label)).toEqual(['secret'])
  // without a secret (a docker host: the factory calls from inside the container) loopback is it
  expect((await fetch(`${base}/admin/runs`)).status).toBe(200)
})

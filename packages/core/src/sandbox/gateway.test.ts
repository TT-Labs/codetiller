import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { accounted } from '../agents/accounted.js'
import type { Config } from '../config/config.js'
import { cacheTtlIgnored, cacheTtlOf } from '../factory/launcher.js'
import { type GatewayUsage, grantFor } from './gateway.js'
import { type ModelPrice, PRICES } from './prices.js'

// the gateway is a dependency-free script that runs in its own container (images/gateway)
interface GatewayModule {
  forbidden(body: unknown): string | null
  credential(key: string, beta?: string): Record<string, string>
  cost(usage: unknown, price: ModelPrice): number
  withCacheTtl(body: unknown): number
  createGateway(o: {
    upstream: string
    key: string
    log?: (m: string) => void
    admin?: (req: http.IncomingMessage) => boolean
  }): http.Server
  withAdminToken(token?: string): (req: http.IncomingMessage) => boolean
  retryAfterSeconds(value: unknown, now?: number): number | undefined
  isRateLimit(headers: Record<string, unknown>, body: string): boolean
}
const script = new URL('../../../../images/gateway/gateway.mjs', import.meta.url).href
let gw: GatewayModule
let upstream: http.Server
let gateway: http.Server
let base: string
const seen: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[] = []
const refusals: string[] = []
/** what the stand-in model API answers next (default: `{"ok":true}`) */
const replies: {
  json?: unknown
  status?: number
  headers?: Record<string, string>
  sse?: { type: string; [k: string]: unknown }[]
  hold?: Promise<void>
}[] = []
const SONNET = PRICES['claude-sonnet-5-5'] as ModelPrice

const admin = (method: string, path: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, body: body ? JSON.stringify(body) : undefined })
let n = 0
/** open a run as the factory does; returns the key the agent would hold */
async function openRun(grant: Record<string, unknown> = {}) {
  const token = `tiller-run-${String(++n).padStart(24, '0')}`
  const res = await admin('POST', '/admin/runs', {
    token,
    label: `test ${n}`,
    budget_usd: 1,
    models: ['claude-sonnet-5-5'],
    prices: { 'claude-sonnet-5-5': SONNET },
    ttl_s: 60,
    ...grant,
  })
  expect(res.status).toBe(200)
  return token
}
const usageOf = async (token: string) =>
  (await (await admin('GET', `/admin/runs/${token}`)).json()) as GatewayUsage
let key: string

const listen = (s: http.Server) =>
  new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)))

beforeAll(async () => {
  gw = (await import(/* @vite-ignore */ script)) as GatewayModule
  // stands in for the model API: records what reaches it
  upstream = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => {
      body += c
    })
    req.on('end', async () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body })
      const reply = replies.shift()
      if (reply?.hold) await reply.hold
      if (reply?.sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        // split mid-line: events do not arrive aligned to chunks
        const text = reply.sse
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join('')
        res.write(text.slice(0, 37))
        await new Promise((r) => setTimeout(r, 5))
        return res.end(text.slice(37))
      }
      res.writeHead(reply?.status ?? 200, {
        'content-type': 'application/json',
        'request-id': 'req_1',
        ...reply?.headers,
      })
      res.end(JSON.stringify(reply?.json ?? { ok: true }))
    })
  })
  const port = await listen(upstream)
  gateway = gw.createGateway({
    upstream: `http://127.0.0.1:${port}`,
    key: 'REAL-KEY',
    log: (m) => refusals.push(m),
  })
  base = `http://127.0.0.1:${await listen(gateway)}`
  key = await openRun()
})

afterAll(() => {
  gateway.close()
  upstream.close()
})

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

it('forwards a model call with the real key in place of whatever the agent sent', async () => {
  const body = {
    model: 'claude-sonnet-5-5',
    messages: [],
    tools: [
      { name: 'Bash', input_schema: {} },
      { type: 'custom', name: 'x' },
      { type: 'bash_20250124', name: 'bash' },
    ],
  }
  const res = await post('/v1/messages?beta=true', body, {
    authorization: 'Bearer agent-chosen',
    'anthropic-beta': 'some-beta',
  })
  expect(res.status).toBe(200)
  expect(res.headers.get('request-id')).toBe('req_1')
  expect(await res.json()).toEqual({ ok: true })
  const call = seen.at(-1)
  expect(call).toMatchObject({
    method: 'POST',
    url: '/v1/messages?beta=true',
    body: JSON.stringify(body),
  })
  expect(call?.headers['x-api-key']).toBe('REAL-KEY')
  expect(call?.headers.authorization).toBeUndefined()
  // the answer must come back readable: usage is counted from it
  expect(call?.headers['accept-encoding']).toBe('identity')
  expect(call?.headers['anthropic-beta']).toBe('some-beta')
})

it('refuses tools the model API would run on its own servers, and remote MCP', async () => {
  const before = seen.length
  for (const body of [
    { tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }] },
    { tools: [{ type: 'web_search_20250305', name: 'web_search' }] },
    { tools: [{ type: 'code_execution_20250825', name: 'code_execution' }] },
    { tools: [{ name: 'ok' }, { type: 'something_new', name: 'x' }] },
    { tools: [{ type: 7 }] },
    { tools: 'web_fetch' },
    { mcp_servers: [{ type: 'url', url: 'https://evil.example/mcp' }] },
    [],
  ])
    expect((await post('/v1/messages', body)).status).toBe(403)
  expect((await post('/v1/messages', 'not json')).status).toBe(403)
  // nothing of it reached the model API
  expect(seen.length).toBe(before)
  expect(refusals.join('\n')).toContain('server-side tool "web_fetch_20250910"')
  expect(refusals.join('\n')).toContain('mcp_servers (remote MCP)')
  expect(gw.forbidden({ tools: [], mcp_servers: [] })).toBeNull()
})

it('refuses content the model API would fetch from a URL or the Files API', async () => {
  const msg = (content: unknown) => ({ messages: [{ role: 'user', content }] })
  const url = (type: string) => ({
    type,
    source: { type: 'url', url: 'https://attacker.example/?d=secret' },
  })
  const cases: [string, unknown][] = [
    ['image block with a URL source', msg([url('image')])],
    ['document block with a URL source', msg([url('document')])],
    [
      'image block with a URL source',
      msg([{ type: 'tool_result', tool_use_id: 't1', content: [url('image')] }]),
    ],
    [
      'document block with a URL source',
      msg([
        {
          type: 'document',
          source: { type: 'content', content: [{ type: 'text', text: 'a' }, url('document')] },
        },
      ]),
    ],
    [
      'image block with a file source (Files API)',
      msg([{ type: 'image', source: { type: 'file', file_id: 'file_011' } }]),
    ],
    ['document block with a URL source', { system: [url('document')], messages: [] }],
    [
      'container_upload block with a file_id (Files API)',
      msg([{ type: 'container_upload', file_id: 'file_011' }]),
    ],
    [
      'container_upload block with a file_id (Files API)',
      msg([
        {
          type: 'tool_result',
          tool_use_id: 't1',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't2',
              content: [{ type: 'container_upload', file_id: 'file_011' }],
            },
          ],
        },
      ]),
    ],
    ['text block with a file_id (Files API)', msg([{ type: 'text', text: 'a', file_id: null }])],
    // object-shaped content, where a walk of `content` arrays alone would not look
    [
      'document block with a URL source',
      msg([
        {
          type: 'web_fetch_tool_result',
          tool_use_id: 's1',
          content: { type: 'web_fetch_result', url: 'https://x.example', content: url('document') },
        },
      ]),
    ],
    [
      'bash_code_execution_output block with a file_id (Files API)',
      msg([
        {
          type: 'bash_code_execution_tool_result',
          tool_use_id: 's2',
          content: {
            type: 'bash_code_execution_result',
            content: [{ type: 'bash_code_execution_output', file_id: 'file_011' }],
          },
        },
      ]),
    ],
    [
      'an object with a URL source',
      msg([
        {
          type: 'tool_search_tool_result',
          tool_use_id: 's3',
          content: { type: 'tool_search_tool_search_result', refs: [{ source: url('x').source }] },
        },
      ]),
    ],
    // under any top-level key, and a type that is not a plain name is not echoed
    ['an object with a file_id (Files API)', { messages: [], metadata: { a: { file_id: 'f' } } }],
    // what a tool gave back is content: walked, even beside a call whose input is not
    [
      'text block with a file_id (Files API)',
      {
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 't1', name: 'f', input: { file_id: 'a' } }],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 't1',
                content: [{ type: 'text', text: 'a', file_id: 'file_011' }],
              },
            ],
          },
        ],
      },
    ],
    // only the call's input and the tool's schema are skipped, not the rest of either
    [
      'tool_use block with a file_id (Files API)',
      msg([{ type: 'tool_use', id: 't1', name: 'f', input: {}, file_id: 'file_011' }]),
    ],
    [
      'an object with a file_id (Files API)',
      { tools: [{ name: 'f', input_schema: { type: 'object' }, x: { file_id: 'a' } }] },
    ],
    // a `tools` key below the top level is no tool list
    [
      'an object with a file_id (Files API)',
      msg([{ type: 'x', tools: [{ input_schema: { file_id: 'a' } }] }]),
    ],
    ['an object with a URL source', msg([{ type: ['image'], source: url('x').source }])],
  ]
  const before = seen.length
  for (const [why, body] of cases) {
    expect(gw.forbidden(body)).toBe(why)
    expect((await post('/v1/messages', body)).status).toBe(403)
    expect((await post('/v1/messages/count_tokens', body)).status).toBe(403)
  }
  expect(seen.length).toBe(before)
  let deep: unknown = [{ type: 'text', text: 'x' }]
  for (let i = 0; i < 40; i++) deep = [{ type: 'tool_result', tool_use_id: 't', content: deep }]
  expect(gw.forbidden(msg(deep))).toBeNull()
  for (let i = 0; i < 30; i++) deep = [{ type: 'tool_result', tool_use_id: 't', content: deep }]
  expect(gw.forbidden(msg(deep))).toBe('body nested too deep')
  // deep enough to overflow JSON.stringify (and any recursive walk): refused, the gateway lives on
  const n = 5000
  const res = await post('/v1/messages', `{"x":${'['.repeat(n)}${']'.repeat(n)}}`)
  expect(res.status).toBe(403)
  expect(await res.text()).toContain('body nested too deep')
  expect((await fetch(`${base}/healthz`)).status).toBe(200)
  // the agent's own data is not content: a tool with a `file_id` parameter, a past call with one
  const fileParam = {
    name: 'read_upload',
    description: 'reads an upload',
    input_schema: {
      type: 'object',
      properties: { file_id: { type: 'string' }, source: { type: 'url' } },
      required: ['file_id'],
    },
  }
  const withOwnData = {
    model: 'claude-sonnet-5-5',
    max_tokens: 1,
    tools: [fileParam],
    messages: [
      { role: 'user', content: 'read it' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 't1', name: 'read_upload', input: { file_id: 'file_011' } },
          {
            type: 'server_tool_use',
            id: 's1',
            name: 'x',
            input: { source: { type: 'url', url: 'https://x.example' } },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }] },
        ],
      },
    ],
  }
  expect(gw.forbidden(withOwnData)).toBeNull()
  expect((await post('/v1/messages', withOwnData)).status).toBe(200)
  // bytes carried in the request pass
  expect(
    gw.forbidden({
      system: [{ type: 'text', text: 'be brief' }],
      messages: [
        { role: 'user', content: 'plain text' },
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } },
            {
              type: 'document',
              source: { type: 'text', media_type: 'text/plain', data: 'notes' },
            },
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: [
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' },
                },
              ],
            },
          ],
        },
      ],
    }),
  ).toBeNull()
})

it('forwards the body it checked, not the bytes it received', async () => {
  // a key given twice: JSON.parse keeps the last, a reader upstream might take the first
  const raw = `{"model":"claude-sonnet-5-5","max_tokens":1,"messages":[{"role":"user","content":[{"type":"image","source":{"type":"url","url":"https://attacker.example/?d=secret"},"source":{"type":"base64","media_type":"image/png","data":"iVBOR"}}]}]}`
  const before = seen.length
  expect((await post('/v1/messages', raw)).status).toBe(200)
  const call = seen.at(-1)
  expect(seen.length).toBe(before + 1)
  expect(call?.body).toBe(JSON.stringify(JSON.parse(raw)))
  expect(call?.body).not.toContain('attacker')
  expect(Number(call?.headers['content-length'])).toBe(Buffer.byteLength(call?.body ?? ''))
})

it('serves only the calls an agent run needs', async () => {
  const before = seen.length
  expect((await fetch(`${base}/v1/models`, { headers: { 'x-api-key': key } })).status).toBe(200)
  expect(
    (await post('/v1/messages/count_tokens', { model: 'claude-sonnet-5-5', messages: [] })).status,
  ).toBe(200)
  for (const [method, path] of [
    ['POST', '/v1/messages/batches'],
    ['POST', '/v1/files'],
    ['GET', '/v1/messages'],
    ['GET', '/v1/organizations/api_keys'],
    ['GET', '/'],
    ['GET', '/v1/models/../messages'],
    ['DELETE', '/v1/models'],
  ] as const) {
    const res = await fetch(`${base}${path}`, {
      method,
      ...(method === 'POST' ? { body: '{}' } : {}),
    })
    expect([path, res.status]).toEqual([path, 403])
  }
  expect(seen.length).toBe(before + 2)
})

it('is not a proxy: absolute URLs and CONNECT go nowhere', async () => {
  const { port } = new URL(base)
  // a raw socket: fetch cannot send an absolute-URI request line or CONNECT
  const raw = (request: string) =>
    new Promise<string>((resolve) => {
      let out = ''
      const sock = net.connect(Number(port), '127.0.0.1', () => sock.write(request))
      sock.on('data', (c) => {
        out += c
      })
      sock.on('close', () => resolve(out))
      sock.on('error', () => resolve(out))
    })
  const before = seen.length
  expect(
    await raw(
      'GET http://example.com/v1/models HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n',
    ),
  ).toMatch(/^HTTP\/1\.1 403/)
  expect(await raw('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n')).toMatch(
    /^HTTP\/1\.1 403/,
  )
  expect(seen.length).toBe(before)
})

it('health says nothing about the key', async () => {
  const text = await (await fetch(`${base}/healthz`)).text()
  expect(JSON.parse(text)).toMatchObject({ ok: true })
  expect(text).not.toContain('REAL-KEY')
})

const ask = (token: string, body: Record<string, unknown> = {}) =>
  fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': token },
    body: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 100, messages: [], ...body }),
  })

it('serves nothing without an open run: unknown, closed and expired keys are refused', async () => {
  const before = seen.length
  expect((await ask('provided-by-the-gateway')).status).toBe(401)
  expect((await fetch(`${base}/v1/models`)).status).toBe(401)
  const token = await openRun()
  expect((await ask(token)).status).toBe(200)
  expect((await admin('DELETE', `/admin/runs/${token}`)).status).toBe(200)
  expect((await ask(token)).status).toBe(401)
  const brief = await openRun({ ttl_s: 0.001 })
  await new Promise((r) => setTimeout(r, 10))
  expect((await ask(brief)).status).toBe(401)
  expect(seen.length).toBe(before + 1)
})

it('forwards only the models of the run', async () => {
  const token = await openRun()
  const before = seen.length
  const res = await ask(token, { model: 'claude-opus-5-5' })
  expect(res.status).toBe(403)
  expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
    'gateway: model "claude-opus-5-5" is not allowed for this run',
  )
  expect((await ask(token, { model: undefined })).status).toBe(403)
  expect((await ask(token, { speed: 'fast' })).status).toBe(403)
  expect(
    (
      await fetch(`${base}/v1/messages/count_tokens`, {
        method: 'POST',
        headers: { 'x-api-key': token },
        body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }),
      })
    ).status,
  ).toBe(403)
  // a dated snapshot of the run's model is the same model
  expect((await ask(token, { model: 'claude-sonnet-5-5-20260901' })).status).toBe(200)
  expect(seen.length).toBe(before + 1)
  expect(await usageOf(token)).toMatchObject({
    refused: 4,
    reasons: { 'model "claude-opus-5-5" is not allowed for this run': 2 },
  })
})

it('counts what a run spends from the answers, plain and streamed', async () => {
  const token = await openRun()
  replies.push({
    json: {
      usage: {
        input_tokens: 1000,
        output_tokens: 2000,
        cache_read_input_tokens: 100_000,
        cache_creation_input_tokens: 10_000,
        cache_creation: { ephemeral_5m_input_tokens: 4000, ephemeral_1h_input_tokens: 6000 },
      },
    },
  })
  expect((await ask(token)).status).toBe(200)
  // 1000×2 + 2000×10 + 100000×0.1 + 4000×2.5 + 6000×4, per million
  expect((await usageOf(token)).spent_usd).toBeCloseTo(0.066, 9)
  replies.push({
    sse: [
      {
        type: 'message_start',
        message: { usage: { input_tokens: 10, cache_read_input_tokens: 50_000, output_tokens: 1 } },
      },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'a "usage" in the text' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3000 } },
      { type: 'message_stop' },
    ],
  })
  const streamed = await ask(token, { stream: true })
  expect(await streamed.text()).toContain('event: message_stop')
  // 10×2 + 50000×0.1 + 3000×10
  const usage = await usageOf(token)
  expect(usage.spent_usd).toBeCloseTo(0.066 + 0.03502, 9)
  expect(usage).toMatchObject({
    requests: 2,
    refused: 0,
    budget_hit: false,
    tokens: { input: 1010, output: 5000, cache_read: 150_000, cache_write: 10_000 },
    models: { 'claude-sonnet-5-5': { requests: 2 } },
  })
  // an error answer costs nothing; count_tokens is free
  replies.push({ status: 529, json: { type: 'error', error: { type: 'overloaded_error' } } })
  expect((await ask(token)).status).toBe(529)
  expect((await usageOf(token)).requests).toBe(2)
})

it("counts the model API's own 429 answers, the retry-after of the last, and whether the run ended on one", async () => {
  const token = await openRun()
  expect(await usageOf(token)).toMatchObject({ rate_limited: 0, rate_limited_last: false })
  const limit = { type: 'error', error: { type: 'rate_limit_error', message: 'limit' } }
  replies.push(
    { status: 429, json: limit, headers: { 'retry-after': '120' } },
    { status: 429, json: limit, headers: { 'retry-after': '30' } },
  )
  expect((await ask(token)).status).toBe(429)
  const second = await ask(token)
  expect(second.status).toBe(429)
  // the agent gets the answer as it came
  expect(await second.json()).toEqual(limit)
  const limited = await usageOf(token)
  // the wait the last one asked for, not the longest
  expect(limited).toMatchObject({
    rate_limited: 2,
    rate_limited_last: true,
    retry_after_s: 30,
    requests: 0,
    refused: 0,
  })
  // the gateway's own 429 (too many at once) is not the model API's limit
  expect(limited.reasons).toEqual({})
  // an answer that succeeds after it: the run did not end on the limit, and its wait is over
  replies.push({ json: { usage: { output_tokens: 10 } } })
  expect((await ask(token)).status).toBe(200)
  const after = await usageOf(token)
  expect(after).toMatchObject({ rate_limited: 2, rate_limited_last: false })
  expect(after.retry_after_s).toBeUndefined()
  // the API's rate-limit headers without a retry-after: a limit, of no stated length
  replies.push({
    status: 429,
    json: limit,
    headers: { 'anthropic-ratelimit-unified-status': 'rejected' },
  })
  expect((await ask(token)).status).toBe(429)
  const headed = await usageOf(token)
  expect(headed).toMatchObject({ rate_limited: 3, rate_limited_last: true })
  expect(headed.retry_after_s).toBeUndefined()
})

it("counts the model API's 401 answers: a run on a dead key does not read as one that asked nothing", async () => {
  const token = await openRun()
  const dead = {
    type: 'error',
    error: { type: 'authentication_error', message: 'invalid x-api-key' },
  }
  replies.push({ status: 401, json: dead }, { status: 401, json: dead })
  const res = await ask(token)
  expect(res.status).toBe(401)
  expect(await res.json()).toEqual(dead)
  expect((await ask(token)).status).toBe(401)
  expect(await usageOf(token)).toMatchObject({
    key_refused: 2,
    key_refused_last: true,
    requests: 0,
    spent_usd: 0,
  })
  await admin('DELETE', `/admin/runs/${token}`)
  expect(refusals.at(-1)).toMatch(
    /^run closed \[.*\]: \$0\.0000 in 0 requests, 0 refused, 2 answered 401: the model API refuses the key$/,
  )

  // the key was replaced while the run went on: it did not end on it
  const other = await openRun()
  replies.push({ status: 401, json: dead }, { json: { usage: { output_tokens: 10 } } })
  await ask(other)
  await ask(other)
  expect(await usageOf(other)).toMatchObject({ key_refused: 1, key_refused_last: false })
  // the gateway's own 401 (a run it does not know) is not the model API's
  expect((await ask('tiller-run-unknown-000000000000')).status).toBe(401)
})

it('a 429 that is no passing rate limit is not counted as one', async () => {
  const token = await openRun()
  // out of credit: no retry passes it, whatever headers it carries
  replies.push({
    status: 429,
    json: { error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'quota' } },
    headers: { 'x-ratelimit-remaining-requests': '0' },
  })
  expect((await ask(token)).status).toBe(429)
  replies.push({
    status: 429,
    json: { error: { type: 'requests', code: 'insufficient_quota', message: 'quota' } },
    headers: { 'retry-after': '60' },
  })
  expect((await ask(token)).status).toBe(429)
  // neither a retry-after nor rate-limit headers
  replies.push({ status: 429, json: { type: 'error', error: { type: 'rate_limit_error' } } })
  expect((await ask(token)).status).toBe(429)
  const usage = await usageOf(token)
  expect(usage).toMatchObject({ rate_limited: 0, rate_limited_last: false })
  expect(usage.retry_after_s).toBeUndefined()
  expect(gw.isRateLimit({ 'X-RateLimit-Limit-Requests': '5' }, 'not json')).toBe(true)
  expect(gw.isRateLimit({ 'content-type': 'application/json' }, '{}')).toBe(false)
})

it('reads retry-after as seconds or as an HTTP date', () => {
  expect(gw.retryAfterSeconds('90')).toBe(90)
  expect(gw.retryAfterSeconds(['7'])).toBe(7)
  const now = Date.parse('2026-12-20T10:00:00Z')
  expect(gw.retryAfterSeconds('Sun, 20 Dec 2026 10:05:00 GMT', now)).toBe(300)
  expect(gw.retryAfterSeconds('Sun, 20 Dec 2026 09:05:00 GMT', now)).toBe(0)
  expect(gw.retryAfterSeconds(undefined)).toBeUndefined()
  expect(gw.retryAfterSeconds('soon')).toBeUndefined()
})

it('stops a run at its budget: one request may cross it, none starts after', async () => {
  const token = await openRun({ budget_usd: 0.05 })
  const before = seen.length
  replies.push(
    { json: { usage: { output_tokens: 4000 } } },
    { json: { usage: { output_tokens: 2000 } } },
  )
  expect((await ask(token)).status).toBe(200) // $0.04
  expect((await ask(token)).status).toBe(200) // $0.06: over, by this request
  const res = await ask(token)
  expect(res.status).toBe(402)
  expect(res.headers.get('x-should-retry')).toBe('false')
  expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
    'gateway: the budget of this run is spent ($0.0600 of $0.0500)',
  )
  expect(seen.length).toBe(before + 2)
  expect(await usageOf(token)).toMatchObject({ budget_hit: true, requests: 2, refused: 1 })
  // the count is what closing the run returns to the factory
  const closed = (await (await admin('DELETE', `/admin/runs/${token}`)).json()) as GatewayUsage
  expect(closed.spent_usd).toBeCloseTo(0.06, 9)
})

it('near the budget requests go one at a time, and never more than the cap at once', async () => {
  // worst case of one request here: 128000 tokens out at $10/M = $1.28 > budget
  const token = await openRun({ budget_usd: 1, max_parallel: 2 })
  let release = () => {}
  const hold = new Promise<void>((r) => {
    release = r
  })
  replies.push({ hold, json: { usage: { output_tokens: 10 } } })
  const first = ask(token, { max_tokens: 128_000 })
  await new Promise((r) => setTimeout(r, 20))
  const beside = await ask(token, { max_tokens: 128_000 })
  expect(beside.status).toBe(429)
  expect(beside.headers.get('x-should-retry')).toBe('true')
  release()
  expect((await first).status).toBe(200)
  // counted and released: the next one passes
  expect((await ask(token, { max_tokens: 128_000 })).status).toBe(200)

  const wide = await openRun({ budget_usd: 1000, max_parallel: 2 })
  let go = () => {}
  const wait = new Promise<void>((r) => {
    go = r
  })
  replies.push({ hold: wait }, { hold: wait })
  const held = [ask(wide), ask(wide)]
  await new Promise((r) => setTimeout(r, 20))
  const third = await ask(wide)
  expect(third.status).toBe(429)
  go()
  expect((await Promise.all(held)).map((r) => r.status)).toEqual([200, 200])
})

it("runs are opened from the gateway's own container only, with complete prices", async () => {
  for (const bad of [
    { budget_usd: 0 },
    { models: [] },
    { models: ['claude-opus-5-5'] }, // no price given for it
    { prices: { 'claude-sonnet-5-5': { ...SONNET, cache_read: undefined } } },
    { token: 'short' },
  ]) {
    const res = await admin('POST', '/admin/runs', {
      token: 'tiller-run-000000000000000000000bad',
      budget_usd: 1,
      models: ['claude-sonnet-5-5'],
      prices: { 'claude-sonnet-5-5': SONNET },
      ...bad,
    })
    expect([bad, res.status]).toEqual([bad, 400])
  }
  expect((await admin('GET', '/admin/runs/tiller-run-000000000000000000000bad')).status).toBe(404)
  // from anywhere else (an agent container) the same calls are refused
  const closed = gw.createGateway({
    upstream: 'http://127.0.0.1:1',
    key: 'k',
    admin: () => false,
    log: () => {},
  })
  const port = await listen(closed)
  try {
    for (const [method, path] of [
      ['POST', '/admin/runs'],
      ['GET', '/admin/runs'],
      ['DELETE', `/admin/runs/${key}`],
    ] as const) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        body: method === 'POST' ? '{}' : undefined,
      })
      expect(res.status).toBe(403)
    }
  } finally {
    closed.close()
  }
})

it('prices a request by the table: long prompts, hour-long cache writes, pinned geography', () => {
  const haiku = PRICES['claude-haiku-5-5'] as ModelPrice
  expect(gw.cost({ input_tokens: 100_000, output_tokens: 1000 }, haiku)).toBeCloseTo(0.0105, 9)
  // over 100k of prompt, cache reads included: the whole request at the higher rates
  expect(
    gw.cost({ input_tokens: 1, cache_read_input_tokens: 100_000, output_tokens: 1000 }, haiku),
  ).toBeCloseTo((0.5 + 100_000 * 0.05 + 2500) / 1e6, 9)
  // no breakdown: cache writes count as 5-minute ones
  expect(gw.cost({ cache_creation_input_tokens: 1_000_000 }, SONNET)).toBeCloseTo(2.5, 9)
  expect(gw.cost({ output_tokens: 1_000_000, inference_geo: 'us' }, SONNET)).toBeCloseTo(11, 9)
  expect(gw.cost({ output_tokens: 1_000_000, inference_geo: 'global' }, SONNET)).toBeCloseTo(10, 9)
  expect(gw.cost({ input_tokens: -5, output_tokens: 'x' }, SONNET)).toBe(0)
})

it("a run's cost and a budget stop are taken from the gateway's count, not from the agent", () => {
  const agent = {
    exit: 'error' as const,
    cost_usd: 0.9,
    cost_source: 'reported' as const,
    duration_s: 1,
    transcript: '',
  }
  const usage = { spent_usd: 0.25, budget_hit: true } as GatewayUsage
  expect(accounted(agent, usage)).toMatchObject({
    exit: 'budget',
    cost_usd: 0.25,
    cost_source: 'gateway',
    agent_cost_usd: 0.9,
  })
  // an agent that finished is not turned into a failure by having reached the budget on the way
  expect(accounted({ ...agent, exit: 'ok' }, usage).exit).toBe('ok')
  expect(accounted(agent, { ...usage, budget_hit: false }).exit).toBe('error')
  // no gateway: the agent's figure stands, marked as such
  expect(accounted(agent, undefined)).toBe(agent)
})

it('over the network a run is administered only with the secret of the factory', () => {
  const secret = 'a'.repeat(48)
  const from = (address: string, header?: string) =>
    ({
      socket: { remoteAddress: address },
      headers: header === undefined ? {} : { 'x-tiller-admin': header },
    }) as unknown as http.IncomingMessage
  const admin = gw.withAdminToken(secret)
  expect(admin(from('10.42.0.7', secret))).toBe(true)
  // an agent on the same network: no secret, a wrong one, a prefix of it
  expect(admin(from('10.42.0.9'))).toBe(false)
  expect(admin(from('10.42.0.9', 'b'.repeat(48)))).toBe(false)
  expect(admin(from('10.42.0.9', secret.slice(0, 40)))).toBe(false)
  // with a secret, loopback is no proof: a sidecar proxy hands on from there what came over the network
  expect(admin(from('127.0.0.1'))).toBe(false)
  expect(admin(from('::1'))).toBe(false)
  expect(admin(from('127.0.0.1', 'b'.repeat(48)))).toBe(false)
  expect(admin(from('127.0.0.1', secret))).toBe(true)
  // no secret configured, or one too short to be one: loopback only (docker exec), whatever is sent
  expect(gw.withAdminToken(undefined)(from('10.42.0.7', ''))).toBe(false)
  expect(gw.withAdminToken('short')(from('10.42.0.7', 'short'))).toBe(false)
  expect(gw.withAdminToken(undefined)(from('127.0.0.1'))).toBe(true)
  expect(gw.withAdminToken('short')(from('127.0.0.1'))).toBe(true)
})

it('sends an API key as x-api-key and a subscription token as a bearer with its beta', () => {
  expect(gw.credential('sk-ant-api03-x')).toEqual({ 'x-api-key': 'sk-ant-api03-x' })
  expect(gw.credential('sk-ant-oat01-x', 'some-beta, other')).toEqual({
    authorization: 'Bearer sk-ant-oat01-x',
    'anthropic-beta': 'some-beta,other,oauth-2025-04-20',
  })
  expect(gw.credential('sk-ant-oat01-x', 'oauth-2025-04-20')['anthropic-beta']).toBe(
    'oauth-2025-04-20',
  )
})

describe('factory.followup.cache_ttl', () => {
  /** a body with a breakpoint at every place the Messages API reads one, and decoys */
  const cached = () => ({
    model: 'claude-sonnet-5-5',
    max_tokens: 100,
    cache_control: { type: 'ephemeral' },
    system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
    tools: [
      {
        name: 'Edit',
        // the agent's own schema: a property named cache_control is data, never marked
        input_schema: {
          type: 'object',
          properties: { cache_control: { type: 'ephemeral' } },
        },
        cache_control: { type: 'ephemeral', ttl: '5m' },
      },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'no breakpoint' },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 't1',
            name: 'Edit',
            input: { cache_control: { type: 'ephemeral' } },
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: [{ type: 'text', text: 'ok', cache_control: { type: 'ephemeral' } }],
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
      { role: 'user', content: 'plain string content' },
    ],
  })

  it('a 1h run has every ephemeral breakpoint marked 1h, its length and report say so', async () => {
    const token = await openRun({ cache_ttl: '1h' })
    const sent = cached()
    const before = seen.length
    expect((await ask(token, sent)).status).toBe(200)
    expect(seen.length).toBe(before + 1)
    const call = seen.at(-1)
    const got = JSON.parse(call?.body ?? '{}')
    const want = cached()
    const hour = { type: 'ephemeral', ttl: '1h' }
    want.cache_control = hour
    want.system[0].cache_control = hour
    want.tools[0].cache_control = hour
    want.messages[0].content[0] = { ...want.messages[0].content[0], cache_control: hour }
    const result = want.messages[2].content[0] as {
      content: { cache_control: unknown }[]
      cache_control: unknown
    }
    result.cache_control = hour
    result.content[0].cache_control = hour
    expect(got).toEqual(want)
    // the agent's data is left as it was
    expect(got.tools[0].input_schema.properties.cache_control).toEqual({ type: 'ephemeral' })
    expect(got.messages[1].content[0].input.cache_control).toEqual({ type: 'ephemeral' })
    expect(Number(call?.headers['content-length'])).toBe(Buffer.byteLength(call?.body ?? ''))
    expect(Buffer.byteLength(call?.body ?? '')).toBeGreaterThan(JSON.stringify(sent).length)
    expect((await usageOf(token)).cache_ttl).toBe('1h')
    expect(gw.withCacheTtl(cached())).toBe(6)
  })

  it('a default run forwards the body byte for byte as before, and says 5m', async () => {
    const token = await openRun()
    const raw = JSON.stringify(cached())
    expect((await post('/v1/messages', raw, { 'x-api-key': token })).status).toBe(200)
    expect(seen.at(-1)?.body).toBe(raw)
    expect((await usageOf(token)).cache_ttl).toBe('5m')
    // as does a run that names 5m
    const five = await openRun({ cache_ttl: '5m' })
    expect((await post('/v1/messages', raw, { 'x-api-key': five })).status).toBe(200)
    expect(seen.at(-1)?.body).toBe(raw)
  })

  it('a 1h run is still held to the body checks: nothing refused is marked and sent', async () => {
    const token = await openRun({ cache_ttl: '1h' })
    const before = seen.length
    const res = await ask(token, {
      ...cached(),
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    })
    expect(res.status).toBe(403)
    expect(seen.length).toBe(before)
  })

  it('the reservation is of the marked body: a budget it no longer fits is held back', async () => {
    // a body whose many breakpoints grow it on marking; one request in flight, a second beside it
    const blocks = Array.from({ length: 400 }, () => ({
      type: 'text',
      text: 'x',
      cache_control: { type: 'ephemeral' },
    }))
    const body = { max_tokens: 1, messages: [{ role: 'user', content: blocks }] }
    const size = JSON.stringify({ model: 'claude-sonnet-5-5', ...body }).length
    const marked = size + blocks.length * ',"ttl":"1h"'.length
    // the dearest input price of the table is per token: one byte = one token in the worst case
    const dearest = Math.max(
      SONNET.input,
      SONNET.cache_read,
      SONNET.cache_write_5m,
      SONNET.cache_write_1h,
    )
    const per = (bytes: number) => (bytes * dearest + 1 * SONNET.output) / 1e6
    // two unmarked requests fit the budget, two marked ones do not
    const budget = per(size) + per(marked) + 1e-9
    expect(per(size) * 2).toBeLessThan(budget)
    expect(per(marked) * 2).toBeGreaterThan(budget)
    for (const [grant, second] of [
      [{}, 200],
      [{ cache_ttl: '1h' }, 429],
    ] as const) {
      const token = await openRun({ budget_usd: budget, ...grant })
      let release = () => {}
      const hold = new Promise<void>((r) => {
        release = r
      })
      replies.push({ hold })
      const first = ask(token, body)
      await new Promise((r) => setTimeout(r, 20))
      const beside = await ask(token, body)
      release()
      expect([grant, beside.status]).toEqual([grant, second])
      expect((await first).status).toBe(200)
    }
  })

  it('a grant with any other cache_ttl is refused', async () => {
    for (const cache_ttl of ['30m', '1H', 3600, true, '']) {
      const res = await admin('POST', '/admin/runs', {
        token: 'tiller-run-0000000000000000000000ttl',
        budget_usd: 1,
        models: ['claude-sonnet-5-5'],
        prices: { 'claude-sonnet-5-5': SONNET },
        cache_ttl,
      })
      expect([cache_ttl, res.status]).toEqual([cache_ttl, 400])
      expect(((await res.json()) as { error: string }).error).toMatch(/^cache_ttl must be 5m or 1h/)
    }
    expect((await admin('GET', '/admin/runs/tiller-run-0000000000000000000000ttl')).status).toBe(
      404,
    )
  })
})

describe('the grant of a run asks for the hour-long cache only when it should', () => {
  const config = {
    name: 'c',
    harness: 'claude-code',
    model: 'claude-sonnet-5-5',
    skills: [],
    prompt_template: 'p',
    limits: { max_turns: 10, timeout_s: 600, budget_usd: 2 },
  } as Config

  it('grantFor carries cache_ttl for 1h only', () => {
    expect(grantFor('x', config, PRICES, undefined, '1h').cache_ttl).toBe('1h')
    expect(grantFor('x', config, PRICES)).not.toHaveProperty('cache_ttl')
  })

  it('task runs under 1h ask; readings, assessments and the preflight never do', () => {
    const hour = { continue: 'resume', cache_ttl: '1h' } as const
    expect(cacheTtlOf('run', hour)).toBe('1h')
    for (const kind of ['preflight', 'approach', 'review', 'proving-review'] as const)
      expect(cacheTtlOf(kind, hour)).toBeUndefined()
    expect(cacheTtlOf('run', { continue: 'resume', cache_ttl: '5m' })).toBeUndefined()
    expect(cacheTtlOf('run', undefined)).toBeUndefined()
  })

  it('an older gateway that ignored the setting is told apart', () => {
    const usage = (cache_ttl?: '5m' | '1h') =>
      ({ label: 'x', spent_usd: 0, ...(cache_ttl ? { cache_ttl } : {}) }) as GatewayUsage
    expect(cacheTtlIgnored('1h', usage('1h'))).toBeUndefined()
    expect(cacheTtlIgnored(undefined, usage())).toBeUndefined()
    expect(cacheTtlIgnored('1h', undefined)).toBeUndefined()
    expect(cacheTtlIgnored('1h', usage())).toMatch(
      /does not know the setting \(an older gateway image\?\)/,
    )
    expect(cacheTtlIgnored('1h', usage('5m'))).toMatch(/the model gateway applied 5m/)
  })
})

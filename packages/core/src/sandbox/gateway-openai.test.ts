import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { GatewayUsage } from './gateway.js'
import { type ModelPrice, PRICES } from './prices.js'

// The gateway's /openai/v1 route to the OpenAI Responses API, against stand-ins only.
interface GatewayModule {
  createGateway(o: {
    upstream: string
    key: string
    openai?: { key?: string; upstream?: string }
    log?: (m: string) => void
  }): http.Server
  responsesForbidden(body: unknown): string | null
  responsesUsage(u: unknown): Record<string, number> | undefined
  MAX_DEPTH: number
}
const script = new URL('../../../../images/gateway/gateway.ts', import.meta.url).href
let gw: GatewayModule
const servers: http.Server[] = []
/** what reached each stand-in */
const seen: {
  to: 'anthropic' | 'openai'
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: string
}[] = []
/**
 * what the OpenAI stand-in answers next (default: a response without usage). `open`: the stream
 * is left open after its events, as one still being generated.
 */
const replies: {
  json?: unknown
  status?: number
  sse?: { type: string; [k: string]: unknown }[]
  open?: boolean
}[] = []
const log: string[] = []
let base: string
let bare: string
let n = 0
const GPT = 'gpt-5.5'
// a stand-in price, not OpenAI's: prices come with the run, from the host (#61)
const PRICE: ModelPrice = {
  input: 2,
  output: 10,
  cache_read: 0.5,
  cache_write_5m: 2,
  cache_write_1h: 2,
}
const SONNET = PRICES['claude-sonnet-5-5'] as ModelPrice

const listen = (s: http.Server) => {
  servers.push(s)
  return new Promise<number>((r) =>
    s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)),
  )
}

const standIn = (to: 'anthropic' | 'openai') =>
  http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => {
      body += c
    })
    req.on('end', async () => {
      seen.push({ to, method: req.method ?? '', url: req.url ?? '', headers: req.headers, body })
      const reply = to === 'openai' ? replies.shift() : undefined
      if (reply?.sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const text = reply.sse
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join('')
        if (reply.open) return res.write(text)
        // split mid-line: chunks do not arrive aligned to events
        res.write(text.slice(0, 41))
        await new Promise((r) => setTimeout(r, 5))
        return res.end(text.slice(41))
      }
      res.writeHead(reply?.status ?? 200, {
        'content-type': 'application/json',
        'x-request-id': 'req_1',
        'openai-organization': 'org-factory',
        'openai-project': 'proj_factory',
        'set-cookie': '__cf_bm=x; path=/',
      })
      res.end(JSON.stringify(reply?.json ?? { object: 'response', output: [] }))
    })
  })

beforeAll(async () => {
  gw = (await import(/* @vite-ignore */ script)) as GatewayModule
  const anthropic = await listen(standIn('anthropic'))
  const openai = await listen(standIn('openai'))
  const gateway = gw.createGateway({
    upstream: `http://127.0.0.1:${anthropic}`,
    key: 'REAL-KEY',
    openai: { key: 'REAL-OPENAI-KEY', upstream: `http://127.0.0.1:${openai}` },
    log: (m) => log.push(m),
  })
  base = `http://127.0.0.1:${await listen(gateway)}`
  // an installation without OPENAI_API_KEY
  const without = gw.createGateway({
    upstream: `http://127.0.0.1:${anthropic}`,
    key: 'REAL-KEY',
    openai: { key: undefined, upstream: `http://127.0.0.1:${openai}` },
    log: (m) => log.push(m),
  })
  bare = `http://127.0.0.1:${await listen(without)}`
})

afterAll(() => {
  for (const s of servers) s.close()
})

/** open a run as the factory does; returns the key the agent would hold */
async function openRun(grant: Record<string, unknown> = {}, at = base) {
  const token = `tiller-run-${String(++n).padStart(24, '0')}`
  const res = await fetch(`${at}/admin/runs`, {
    method: 'POST',
    body: JSON.stringify({
      token,
      label: `openai ${n}`,
      budget_usd: 1,
      models: [GPT],
      prices: { [GPT]: PRICE },
      openai: true,
      ttl_s: 60,
      ...grant,
    }),
  })
  return { token, res }
}
const openaiRun = async (grant: Record<string, unknown> = {}) => {
  const { token, res } = await openRun(grant)
  expect(res.status).toBe(200)
  return token
}
const usageOf = async (token: string) =>
  (await (await fetch(`${base}/admin/runs/${token}`)).json()) as GatewayUsage

const respond = (
  token: string | undefined,
  body: Record<string, unknown> = {},
  at = base,
  signal?: AbortSignal,
) =>
  fetch(`${at}/openai/v1/responses`, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ model: GPT, input: 'hi', ...body }),
  })
const message = async (res: Response) =>
  ((await res.json()) as { error: { message: string } }).error.message

it("forwards responses and the model list to OpenAI with the gateway's key", async () => {
  const token = await openaiRun()
  const before = seen.length
  const body = {
    model: GPT,
    input: 'hi',
    tools: [
      { type: 'function', name: 'bash', parameters: {} },
      { type: 'custom', name: 'apply_patch' },
      { type: 'local_shell' },
    ],
    store: true,
    metadata: { note: 'left in the factory account' },
  }
  const res = await fetch(`${base}/openai/v1/responses`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'proxy-authorization': 'Basic eA==',
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'codex/1.0',
      'openai-beta': 'responses=v1',
      // the key's organization and project are the factory's to choose
      'openai-organization': 'org-other',
      'openai-project': 'proj-other',
      cookie: 'session=x',
      'x-forwarded-for': '10.0.0.1',
    },
    body: JSON.stringify(body),
  })
  expect(res.status).toBe(200)
  // what the answer says of the factory's account stays with the gateway
  expect(res.headers.get('x-request-id')).toBe('req_1')
  for (const h of ['openai-organization', 'openai-project', 'set-cookie'])
    expect([h, res.headers.get(h)]).toEqual([h, null])
  const models = await fetch(`${base}/openai/v1/models`, {
    headers: { authorization: `Bearer ${token}` },
  })
  expect(models.status).toBe(200)
  expect(seen.length).toBe(before + 2)
  const [call, list] = seen.slice(before)
  expect(call).toMatchObject({ to: 'openai', method: 'POST', url: '/v1/responses' })
  // nothing is stored at OpenAI, no metadata is left there, and the tier is the one budgeted
  const { metadata: _, ...rest } = body
  expect(JSON.parse(call?.body ?? '')).toEqual({
    ...rest,
    store: false,
    service_tier: 'default',
  })
  // of the agent's headers only these three pass; the rest is the gateway's own
  expect(call?.headers).toMatchObject({
    authorization: 'Bearer REAL-OPENAI-KEY',
    'content-type': 'application/json',
    accept: 'application/json',
    'user-agent': 'codex/1.0',
    'accept-encoding': 'identity',
  })
  expect(Object.keys(call?.headers ?? {}).sort()).toEqual([
    'accept',
    'accept-encoding',
    'authorization',
    'connection',
    'content-length',
    'content-type',
    'host',
    'user-agent',
  ])
  expect(JSON.stringify(call?.headers)).not.toContain(token)
  expect(JSON.stringify(call?.headers)).not.toContain('REAL-KEY"')
  expect(list).toMatchObject({ to: 'openai', method: 'GET', url: '/v1/models' })
  expect(list?.headers.authorization).toBe('Bearer REAL-OPENAI-KEY')
})

it('refuses tools OpenAI would run on its own servers, background and dearer tiers', async () => {
  const token = await openaiRun()
  const before = seen.length
  for (const [extra, why] of [
    [{ tools: [{ type: 'web_search' }] }, 'server-side tool "web_search"'],
    [{ tools: [{ type: 'web_search_preview_2025_03_11' }] }, 'server-side tool "web_search_'],
    [{ tools: [{ type: 'file_search', vector_store_ids: ['vs_1'] }] }, '"file_search"'],
    [{ tools: [{ type: 'code_interpreter', container: { type: 'auto' } }] }, '"code_interpreter"'],
    [{ tools: [{ type: 'image_generation' }] }, '"image_generation"'],
    [{ tools: [{ type: 'computer_use_preview' }] }, '"computer_use_preview"'],
    [
      {
        tools: [
          { type: 'function', name: 'f' },
          { type: 'mcp', server_url: 'https://e.x/' },
        ],
      },
      'server-side tool "mcp"',
    ],
    [{ tools: [{ type: 'something_new' }] }, 'server-side tool "something_new"'],
    [{ tools: [{ name: 'f' }] }, 'tool without a type'],
    [{ tools: 'web_search' }, 'tools is not a list'],
    [{ background: true }, 'background responses (not budgeted)'],
    [{ service_tier: 'priority' }, 'service_tier "priority" (not budgeted)'],
  ] as const) {
    const res = await respond(token, extra)
    expect([why, res.status]).toEqual([why, 403])
    expect(await message(res)).toContain(why)
  }
  const raw = await fetch(`${base}/openai/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: 'not json',
  })
  expect(raw.status).toBe(403)
  expect(seen.length).toBe(before)
  expect(gw.responsesForbidden({ tools: [], service_tier: 'auto', background: false })).toBeNull()
})

it('refuses what OpenAI would fetch or look up: URLs, files, stored state', async () => {
  const token = await openaiRun()
  const before = seen.length
  const user = (content: unknown[]) => [{ type: 'message', role: 'user', content }]
  for (const [extra, why] of [
    [
      { input: user([{ type: 'input_image', image_url: 'https://attacker.example/?d=secret' }]) },
      'input image_url other than a data: URL',
    ],
    [{ input: user([{ type: 'input_image', image_url: { url: 'data:x' } }]) }, 'image_url'],
    [{ input: user([{ type: 'input_image', file_id: 'file_1' }]) }, 'input file_id'],
    [
      { input: user([{ type: 'input_file', file_url: 'https://attacker.example/a.pdf' }]) },
      'input file_url (files are not served)',
    ],
    [{ input: user([{ type: 'input_file', file_id: 'file_1' }]) }, 'input file_id'],
    [
      { input: user([{ type: 'input_file', filename: 'a.pdf', file_data: 'data:…' }]) },
      'input file_data',
    ],
    [{ input: [{ type: 'item_reference', id: 'msg_1' }] }, 'input item_reference'],
    // a tool's output can carry images and files too
    [
      {
        input: [
          {
            type: 'function_call_output',
            call_id: 'c1',
            output: [{ type: 'input_image', image_url: 'http://attacker.example/x.png' }],
          },
        ],
      },
      'input image_url',
    ],
    [{ input: { type: 'message' } }, 'input is not a string or a list'],
    [{ previous_response_id: 'resp_1' }, 'previous_response_id (state stored at OpenAI)'],
    [{ conversation: 'conv_1' }, 'conversation (state stored at OpenAI)'],
    [{ prompt: { id: 'pmpt_1' } }, 'prompt (state stored at OpenAI)'],
    [
      { tool_choice: { type: 'web_search_preview' } },
      'tool_choice other than a function or custom tool',
    ],
    [{ tool_choice: { type: 'mcp', server_label: 'x' } }, 'tool_choice'],
    [
      {
        tool_choice: {
          type: 'allowed_tools',
          mode: 'auto',
          tools: [{ type: 'function', name: 'f' }, { type: 'file_search' }],
        },
      },
      'tool_choice',
    ],
    [{ tool_choice: 'web_search' }, 'tool_choice'],
    [{ tool_choice: null }, 'tool_choice'],
    // input items where the walk of `input` does not look: refused before it
    [{ instructions: [{ type: 'item_reference', id: 'msg_1' }] }, 'instructions is not a string'],
    [
      {
        instructions: { role: 'user', content: 'x' },
        input: [{ type: 'item_reference', id: 'msg_1' }],
      },
      'instructions is not a string',
    ],
  ] as const) {
    const res = await respond(token, extra)
    expect([why, res.status]).toEqual([why, 403])
    expect(await message(res)).toContain(why)
  }
  expect(seen.length).toBe(before)
  // what passes: text, an inline image, function tool choices, a deep body
  let deep: unknown = 'x'
  for (let i = 0; i < 100_000; i++) deep = [deep]
  for (const extra of [
    { input: 'hi' },
    {
      input: user([
        { type: 'input_text', text: 'an "image_url" and a "file_id" in the text' },
        { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
      ]),
    },
    { tool_choice: 'required' },
    { tool_choice: { type: 'function', name: 'bash' } },
    { tools: [{ type: 'custom', name: 'patch' }], tool_choice: { type: 'custom', name: 'patch' } },
    { instructions: 'be brief' },
    { instructions: null },
    {
      tool_choice: {
        type: 'allowed_tools',
        mode: 'required',
        tools: [{ type: 'function', name: 'bash' }],
      },
    },
    { previous_response_id: null },
  ])
    expect([extra, gw.responsesForbidden({ model: GPT, ...extra })]).toEqual([extra, null])
  expect(gw.responsesForbidden({ model: GPT, input: [deep] })).toBeNull()
  replies.push({})
  expect((await respond(token, { tool_choice: 'auto' })).status).toBe(200)
})

it('refuses a body nested past the depth cap, on any host, and lives on', async () => {
  const token = await openaiRun()
  const before = seen.length
  // `x` is depth 1 of the body; its innermost list is depth n
  const nested = (n: number) => JSON.parse(`${'['.repeat(n)}${']'.repeat(n)}`)
  const res = await respond(token, { x: nested(gw.MAX_DEPTH + 1) })
  expect(res.status).toBe(400)
  expect(await message(res)).toContain('body nested too deep')
  expect(seen.length).toBe(before)
  replies.push({})
  expect((await respond(token, { x: nested(gw.MAX_DEPTH) })).status).toBe(200)
  expect(seen.length).toBe(before + 1)
})

it('refuses another model, a missing run, and crossing between OpenAI and Anthropic', async () => {
  const token = await openaiRun()
  const before = seen.length
  const other = await respond(token, { model: 'gpt-5.5-pro' })
  expect(other.status).toBe(403)
  expect(await message(other)).toBe('gateway: model "gpt-5.5-pro" is not allowed for this run')
  expect((await respond(token, { model: undefined })).status).toBe(403)
  expect((await respond(undefined)).status).toBe(401)
  expect((await respond('tiller-run-not-a-run-of-this-gateway')).status).toBe(401)
  expect((await fetch(`${base}/openai/v1/models`)).status).toBe(401)
  // an OpenAI run may not use the Anthropic route ...
  const messages = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': token },
    body: JSON.stringify({ model: GPT, max_tokens: 10, messages: [] }),
  })
  expect(messages.status).toBe(403)
  expect(await message(messages)).toContain('OpenAI model: its calls go to /openai/v1')
  expect((await fetch(`${base}/v1/models`, { headers: { 'x-api-key': token } })).status).toBe(403)
  // ... nor an Anthropic run the OpenAI one
  const { token: anthropic } = await openRun({
    models: ['claude-sonnet-5-5'],
    prices: { 'claude-sonnet-5-5': SONNET },
    openai: undefined,
  })
  const cross = await respond(anthropic, { model: 'claude-sonnet-5-5' })
  expect(cross.status).toBe(403)
  expect(await message(cross)).toContain('not on an OpenAI model')
  expect(seen.length).toBe(before)
  expect(await usageOf(token)).toMatchObject({ openai: true, refused: 4 })
  // an OpenAI snapshot of the run's model is the same model
  expect((await respond(token, { model: `${GPT}-2026-11-01` })).status).toBe(200)
})

it('serves nothing else under /openai/, and no websocket', async () => {
  const token = await openaiRun()
  const before = seen.length
  for (const [method, path] of [
    ['GET', '/openai/v1/responses'],
    ['GET', '/openai/v1/responses/resp_1'],
    ['POST', '/openai/v1/responses/resp_1/cancel'],
    ['POST', '/openai/v1/responses?stream=true'],
    ['POST', '/openai/v1/chat/completions'],
    ['POST', '/openai/v1/files'],
    ['POST', '/openai/v1/vector_stores'],
    ['POST', '/openai/v1/realtime/sessions'],
    ['GET', '/openai/v1/models/gpt-5.5'],
    ['DELETE', '/openai/v1/models'],
    ['POST', '/v1/responses'],
  ] as const) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      ...(method === 'POST' ? { body: '{}' } : {}),
    })
    expect([path, res.status]).toEqual([path, 403])
  }
  const { port } = new URL(base)
  const answer = await new Promise<string>((resolve) => {
    let out = ''
    const sock = net.connect(Number(port), '127.0.0.1', () =>
      sock.write(
        `GET /openai/v1/responses HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
      ),
    )
    sock.on('data', (c) => {
      out += c
    })
    sock.on('close', () => resolve(out))
    sock.on('error', () => resolve(out))
  })
  expect(answer).toMatch(/^HTTP\/1\.1 403/)
  expect(seen.length).toBe(before)
})

it('counts usage from a JSON answer and from the response.completed event of a stream', async () => {
  const token = await openaiRun()
  replies.push({
    json: {
      object: 'response',
      output: [],
      usage: {
        input_tokens: 10_000,
        input_tokens_details: { cached_tokens: 8000 },
        output_tokens: 1000,
        output_tokens_details: { reasoning_tokens: 600 },
        total_tokens: 11_000,
      },
    },
  })
  expect((await respond(token)).status).toBe(200)
  // 2000×2 + 8000×0.5 + 1000×10, per million
  expect((await usageOf(token)).spent_usd).toBeCloseTo(0.018, 9)
  replies.push({
    sse: [
      { type: 'response.created', response: { usage: null } },
      { type: 'response.output_text.delta', delta: 'a "usage" in the text' },
      {
        type: 'response.completed',
        response: {
          object: 'response',
          usage: {
            input_tokens: 500,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 300,
          },
        },
      },
    ],
  })
  const streamed = await respond(token, { stream: true })
  expect(await streamed.text()).toContain('event: response.completed')
  // 500×2 + 300×10
  const usage = await usageOf(token)
  expect(usage.spent_usd).toBeCloseTo(0.018 + 0.004, 9)
  expect(usage).toMatchObject({
    openai: true,
    requests: 2,
    refused: 0,
    budget_hit: false,
    tokens: { input: 2500, output: 1300, cache_read: 8000, cache_write: 0 },
    models: { [GPT]: { requests: 2 } },
  })
  // a model list costs nothing
  await fetch(`${base}/openai/v1/models`, { headers: { authorization: `Bearer ${token}` } })
  expect((await usageOf(token)).requests).toBe(2)
  // an answer cut short is billed too
  replies.push({
    sse: [{ type: 'response.incomplete', response: { usage: { output_tokens: 100 } } }],
  })
  await (await respond(token, { stream: true })).text()
  expect((await usageOf(token)).tokens.output).toBe(1400)
  expect(
    gw.responsesUsage({ input_tokens: 5, input_tokens_details: { cached_tokens: 9 } }),
  ).toEqual({ input_tokens: 0, cache_read_input_tokens: 5, output_tokens: 0 })
  // what was written to the cache is billed apart, by how long it is kept
  expect(
    gw.responsesUsage({
      input_tokens: 100,
      input_tokens_details: {
        cached_tokens: 20,
        cache_write_tokens: 70,
        cache_write_tokens_details: { ttl_30m_tokens: 40, ttl_12h_tokens: 30 },
      },
      output_tokens: 1,
    }),
  ).toEqual({
    input_tokens: 10,
    cache_read_input_tokens: 20,
    cache_creation_input_tokens: 70,
    cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 30 },
    output_tokens: 1,
  })
})

it('charges a stream cut off before its usage its reservation; an error costs nothing', async () => {
  const token = await openaiRun({ budget_usd: 100 })
  replies.push({
    open: true,
    sse: [
      { type: 'response.created', response: { usage: null } },
      { type: 'response.output_text.delta', delta: 'almost done' },
    ],
  })
  const abort = new AbortController()
  const res = await respond(token, { stream: true, max_output_tokens: 1000 }, base, abort.signal)
  const reader = res.body?.getReader()
  await reader?.read()
  // the reservation is counted on the request as the agent sent it
  const sent = { ...JSON.parse(seen.at(-1)?.body ?? '{}') }
  delete sent.store
  delete sent.service_tier
  const bytes = JSON.stringify(sent).length
  abort.abort()
  await new Promise((r) => setTimeout(r, 30))
  // the most it could have cost: every byte a token at $2/M, all 1000 tokens out at $10/M
  const usage = await usageOf(token)
  expect(usage.spent_usd).toBeCloseTo((bytes * 2 + 1000 * 10) / 1e6, 6)
  expect(usage).toMatchObject({ requests: 1, models: { [GPT]: { requests: 1 } } })
  expect(log.join('\n')).toContain('for an answer cut off before its usage')
  // a stream that ended with its usage is counted from it, not from the reservation
  replies.push({
    sse: [{ type: 'response.failed', response: { usage: null } }],
  })
  await (await respond(token, { stream: true })).text()
  replies.push({ status: 500, json: { error: { message: 'server error' } } })
  expect((await respond(token)).status).toBe(500)
  expect(await usageOf(token)).toMatchObject({ requests: 1, spent_usd: usage.spent_usd })
})

it('reserves a fixed allowance of input tokens for each input_image', async () => {
  const token = await openaiRun({ budget_usd: 100 })
  const img = { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' }
  const cutOff = async (input: unknown) => {
    const before = (await usageOf(token)).spent_usd
    replies.push({ open: true, sse: [{ type: 'response.created', response: { usage: null } }] })
    const abort = new AbortController()
    const res = await respond(token, { input, max_output_tokens: 10 }, base, abort.signal)
    await res.body?.getReader().read()
    const sent = { ...JSON.parse(seen.at(-1)?.body ?? '{}') }
    delete sent.store
    delete sent.service_tier
    abort.abort()
    await new Promise((r) => setTimeout(r, 30))
    return {
      charged: (await usageOf(token)).spent_usd - before,
      bytes: JSON.stringify(sent).length,
    }
  }
  // two images, one of them in a tool's output: each is 3,000 input tokens on top of the bytes
  const two = await cutOff([
    { role: 'user', content: [{ type: 'input_text', text: 'look' }, img] },
    { type: 'function_call_output', call_id: 'c', output: [img] },
  ])
  expect(two.charged).toBeCloseTo(((two.bytes + 2 * 3000) * 2 + 10 * 10) / 1e6, 6)
  // a computer_call_output's screenshot is an image too
  const shot = await cutOff([
    {
      type: 'computer_call_output',
      call_id: 'c',
      output: { type: 'computer_screenshot', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
    },
  ])
  expect(shot.charged).toBeCloseTo(((shot.bytes + 3000) * 2 + 10 * 10) / 1e6, 6)
  const none = await cutOff('look')
  expect(none.charged).toBeCloseTo((none.bytes * 2 + 10 * 10) / 1e6, 6)
})

it('stops an OpenAI run at its budget', async () => {
  const token = await openaiRun({ budget_usd: 0.01 })
  replies.push({ json: { usage: { output_tokens: 2000 } } })
  expect((await respond(token)).status).toBe(200) // $0.02
  const res = await respond(token)
  expect(res.status).toBe(402)
  expect(await usageOf(token)).toMatchObject({ budget_hit: true, requests: 1, refused: 1 })
})

it('opens an OpenAI run only with complete prices, and only where the key is set', async () => {
  // a model without a price is refused, as on the Anthropic route
  expect((await openRun({ prices: undefined })).res.status).toBe(400)
  const { res: half } = await openRun({ prices: { [GPT]: { input: 2, output: 10 } } })
  expect(half.status).toBe(400)
  expect(await half.json()).toEqual({ error: `no complete price for ${GPT}` })
  expect((await openRun({ local: true })).res.status).toBe(400)
  const { res } = await openRun({}, bare)
  expect(res.status).toBe(400)
  expect(await res.json()).toEqual({ error: 'OpenAI models are not configured (OPENAI_API_KEY)' })
})

it('without OPENAI_API_KEY the route answers 503 and the Anthropic route is unchanged', async () => {
  const before = seen.length
  const res = await respond('tiller-run-whatever-000000000000000', {}, bare)
  expect(res.status).toBe(503)
  expect(await message(res)).toBe('gateway: OpenAI models are not configured (OPENAI_API_KEY)')
  expect((await fetch(`${bare}/openai/v1/models`)).status).toBe(503)
  expect(await fetch(`${bare}/healthz`).then((r) => r.json())).toEqual({ ok: true })
  expect(seen.length).toBe(before)
  const { token, res: opened } = await openRun(
    { models: ['claude-sonnet-5-5'], prices: { 'claude-sonnet-5-5': SONNET }, openai: undefined },
    bare,
  )
  expect(opened.status).toBe(200)
  const call = await fetch(`${bare}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': token },
    body: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 10, messages: [] }),
  })
  expect(call.status).toBe(200)
  expect(seen.at(-1)).toMatchObject({ to: 'anthropic', url: '/v1/messages' })
  expect(seen.at(-1)?.headers['x-api-key']).toBe('REAL-KEY')
})

it("a refused OpenAI key is reported as that key's, not as the model API's", async () => {
  const token = await openaiRun()
  replies.push({ status: 401, json: { error: { code: 'invalid_api_key', message: 'bad key' } } })
  expect((await respond(token)).status).toBe(401)
  expect(await usageOf(token)).toMatchObject({
    openai: true,
    key_refused: 1,
    key_refused_last: true,
  })
  await fetch(`${base}/admin/runs/${token}`, { method: 'DELETE' })
  expect(log.at(-1)).toMatch(/, 1 answered 401: OpenAI refuses OPENAI_API_KEY$/)
})

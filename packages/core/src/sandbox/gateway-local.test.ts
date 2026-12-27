import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { accounted } from '../agents/accounted.js'
import type { GatewayUsage } from './gateway.js'
import { type ModelPrice, PRICES } from './prices.js'

// The gateway's /local/v1 route to an OpenAI-compatible model server, against stand-ins only.
interface GatewayModule {
  createGateway(o: {
    upstream: string
    key?: string
    local?: string
    log?: (m: string) => void
  }): http.Server
  localUpstream(raw: string): URL
  MAX_DEPTH: number
}
const script = new URL('../../../../images/gateway/gateway.ts', import.meta.url).href
let gw: GatewayModule
const servers: http.Server[] = []
/** what reached each stand-in */
const seen: {
  to: 'anthropic' | 'local'
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: string
}[] = []
/** what the local stand-in answers next (default: a chat completion without usage) */
const replies: { json?: unknown; sse?: unknown[]; status?: number }[] = []
const log: string[] = []
let base: string
let bare: string
let n = 0
const LOCAL = 'qwen3-coder:30b'
const SONNET = PRICES['claude-sonnet-5-5'] as ModelPrice

const listen = (s: http.Server) => {
  servers.push(s)
  return new Promise<number>((r) =>
    s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)),
  )
}

const standIn = (to: 'anthropic' | 'local') =>
  http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => {
      body += c
    })
    req.on('end', async () => {
      seen.push({ to, method: req.method ?? '', url: req.url ?? '', headers: req.headers, body })
      const reply = to === 'local' ? replies.shift() : undefined
      if (reply?.sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const text = `${reply.sse.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`
        // split mid-line: chunks do not arrive aligned to events
        res.write(text.slice(0, 29))
        await new Promise((r) => setTimeout(r, 5))
        return res.end(text.slice(29))
      }
      res.writeHead(reply?.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply?.json ?? { object: 'chat.completion', choices: [] }))
    })
  })

beforeAll(async () => {
  gw = (await import(/* @vite-ignore */ script)) as GatewayModule
  const anthropic = await listen(standIn('anthropic'))
  const local = await listen(standIn('local'))
  const gateway = gw.createGateway({
    upstream: `http://127.0.0.1:${anthropic}`,
    key: 'REAL-KEY',
    // a base URL with a path, as Ollama's is
    local: `http://127.0.0.1:${local}/v1/`,
    log: (m) => log.push(m),
  })
  base = `http://127.0.0.1:${await listen(gateway)}`
  const without = gw.createGateway({
    upstream: `http://127.0.0.1:${anthropic}`,
    key: 'REAL-KEY',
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
      label: `local ${n}`,
      budget_usd: 1,
      models: [LOCAL],
      local: true,
      ttl_s: 60,
      ...grant,
    }),
  })
  return { token, res }
}
const localRun = async () => {
  const { token, res } = await openRun()
  expect(res.status).toBe(200)
  return token
}
const usageOf = async (token: string) =>
  (await (await fetch(`${base}/admin/runs/${token}`)).json()) as GatewayUsage

const chat = (token: string | undefined, body: Record<string, unknown> = {}, at = base) =>
  fetch(`${at}/local/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ model: LOCAL, messages: [{ role: 'user', content: 'hi' }], ...body }),
  })
const message = async (res: Response) =>
  ((await res.json()) as { error: { message: string } }).error.message

it('forwards chat completions and the model list to the local server, with no key', async () => {
  const token = await localRun()
  const before = seen.length
  const body = {
    model: LOCAL,
    messages: [],
    tools: [{ type: 'function', function: { name: 'bash', parameters: {} } }],
  }
  const res = await fetch(`${base}/local/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'proxy-authorization': 'Basic eA==',
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'opencode/1.0',
      // what an agent might use to pick its identity or route behind a trusting proxy
      cookie: 'session=admin',
      forwarded: 'for=10.0.0.1',
      'x-forwarded-for': '10.0.0.1',
      'x-forwarded-host': 'admin.internal',
      'x-real-ip': '10.0.0.1',
      'x-remote-user': 'root',
      'openai-organization': 'org-x',
    },
    body: JSON.stringify(body),
  })
  expect(res.status).toBe(200)
  const models = await fetch(`${base}/local/v1/models`, {
    headers: { authorization: `Bearer ${token}` },
  })
  expect(models.status).toBe(200)
  const [call, list] = seen.slice(before)
  expect(seen.length).toBe(before + 2)
  expect(call).toMatchObject({ to: 'local', method: 'POST', url: '/v1/chat/completions' })
  // function tools pass as sent
  expect(JSON.parse(call?.body ?? '')).toEqual(body)
  // of the agent's headers only these three pass; the rest is the gateway's own
  expect(call?.headers).toMatchObject({
    'content-type': 'application/json',
    accept: 'application/json',
    'user-agent': 'opencode/1.0',
    'accept-encoding': 'identity',
  })
  expect(Object.keys(call?.headers ?? {}).sort()).toEqual([
    'accept',
    'accept-encoding',
    'connection',
    'content-length',
    'content-type',
    'host',
    'user-agent',
  ])
  expect(JSON.stringify(call?.headers)).not.toContain('REAL-KEY')
  expect(list).toMatchObject({ to: 'local', method: 'GET', url: '/v1/models' })
  expect(list?.headers.authorization).toBeUndefined()
})

it('passes function tools only', async () => {
  const token = await localRun()
  const before = seen.length
  for (const [tools, why] of [
    [[{ type: 'web_search' }], 'server-side tool "web_search" (function tools only)'],
    [
      [{ type: 'function', function: { name: 'f' } }, { type: 'code_interpreter' }],
      'server-side tool "code_interpreter" (function tools only)',
    ],
    [[{ type: 'mcp', server_url: 'https://evil.example/mcp' }], 'server-side tool "mcp"'],
    [[{ function: { name: 'f' } }], 'tool without a type (function tools only)'],
    [[null], 'tool without a type'],
    ['function', 'tools is not a list'],
  ] as const) {
    const res = await chat(token, { tools })
    expect([why, res.status]).toEqual([why, 403])
    expect(await message(res)).toContain(why)
  }
  expect(seen.length).toBe(before)
  replies.push({})
  expect((await chat(token, { tools: [] })).status).toBe(200)
})

it('refuses a body nested past the depth cap, on any host, and lives on', async () => {
  const token = await localRun()
  const before = seen.length
  // `x` is depth 1 of the body; its innermost list is depth n
  const nested = (n: number) => JSON.parse(`${'['.repeat(n)}${']'.repeat(n)}`)
  const res = await chat(token, { x: nested(gw.MAX_DEPTH + 1) })
  expect(res.status).toBe(400)
  expect(await message(res)).toContain('body nested too deep')
  expect(seen.length).toBe(before)
  replies.push({})
  expect((await chat(token, { x: nested(gw.MAX_DEPTH) })).status).toBe(200)
  expect(seen.length).toBe(before + 1)
})

it('refuses another model, a missing or unknown run token, and a run not on a local model', async () => {
  const token = await localRun()
  const before = seen.length
  const other = await chat(token, { model: 'llama3:8b' })
  expect(other.status).toBe(403)
  expect(await message(other)).toBe('gateway: model "llama3:8b" is not allowed for this run')
  expect((await chat(token, { model: undefined })).status).toBe(403)
  expect((await chat(undefined)).status).toBe(401)
  expect((await chat('tiller-run-not-a-run-of-this-gateway')).status).toBe(401)
  expect((await fetch(`${base}/local/v1/models`)).status).toBe(401)
  // a run on an Anthropic model may not use the local route ...
  const { token: anthropic } = await openRun({
    models: ['claude-sonnet-5-5'],
    prices: { 'claude-sonnet-5-5': SONNET },
    local: undefined,
  })
  const cross = await chat(anthropic, { model: 'claude-sonnet-5-5' })
  expect(cross.status).toBe(403)
  expect(await message(cross)).toContain('not on a local model')
  // ... and a local run may not use the Anthropic one
  const messages = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': token },
    body: JSON.stringify({ model: LOCAL, max_tokens: 10, messages: [] }),
  })
  expect(messages.status).toBe(403)
  expect(await message(messages)).toContain('local model: its calls go to /local/v1')
  expect((await fetch(`${base}/v1/models`, { headers: { 'x-api-key': token } })).status).toBe(403)
  expect(seen.length).toBe(before)
  expect(await usageOf(token)).toMatchObject({ local: true, refused: 4 })
})

it('serves nothing else under /local/, and no websocket anywhere', async () => {
  const token = await localRun()
  const before = seen.length
  for (const [method, path] of [
    ['GET', '/local/v1/chat/completions'],
    ['POST', '/local/v1/completions'],
    ['POST', '/local/v1/embeddings'],
    ['GET', '/local/v1/models/qwen3-coder:30b'],
    ['GET', '/local/api/tags'],
    ['POST', '/local/api/pull'],
    ['GET', '/local/v1/models?x=1'],
    ['GET', '/local/v1/../../api/tags'],
    ['DELETE', '/local/v1/models'],
  ] as const) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      ...(method === 'POST' ? { body: '{}' } : {}),
    })
    expect([path, res.status]).toEqual([path, 403])
  }
  const { port } = new URL(base)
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
  for (const path of ['/local/v1/chat/completions', '/v1/messages'])
    expect(
      await raw(
        `GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
      ),
    ).toMatch(/^HTTP\/1\.1 403/)
  expect(seen.length).toBe(before)
})

it('counts tokens of a local run from a JSON answer and from a stream, at a cost of 0', async () => {
  const token = await localRun()
  replies.push({
    json: {
      object: 'chat.completion',
      choices: [],
      usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 },
    },
  })
  expect((await chat(token)).status).toBe(200)
  expect(await usageOf(token)).toMatchObject({
    spent_usd: 0,
    requests: 1,
    tokens: { input: 1200, output: 300 },
  })
  replies.push({
    sse: [
      { object: 'chat.completion.chunk', choices: [{ delta: { content: 'a "usage" here' } }] },
      { object: 'chat.completion.chunk', choices: [{ delta: {} }], usage: null },
      {
        object: 'chat.completion.chunk',
        choices: [],
        usage: { prompt_tokens: 50, completion_tokens: 7 },
      },
    ],
  })
  const before = seen.length
  const streamed = await chat(token, {
    stream: true,
    stream_options: { other: 1 },
    web_search_options: { search_context_size: 'high' },
  })
  expect(await streamed.text()).toContain('data: [DONE]')
  // the server was asked to send usage at the end of the stream; a web search was not passed on
  const sent = JSON.parse(seen[before]?.body ?? '{}')
  expect(sent.stream_options).toEqual({ other: 1, include_usage: true })
  expect(sent).not.toHaveProperty('web_search_options')
  const usage = await usageOf(token)
  expect(usage).toMatchObject({
    local: true,
    spent_usd: 0,
    requests: 2,
    budget_hit: false,
    tokens: { input: 1250, output: 307, cache_read: 0, cache_write: 0 },
    models: { [LOCAL]: { requests: 2, usd: 0 } },
  })
  // a request that does not stream is sent without stream_options
  replies.push({})
  await chat(token)
  expect(JSON.parse(seen.at(-1)?.body ?? '{}')).not.toHaveProperty('stream_options')
  // recorded as the gateway's count: cost 0
  const agent = { exit: 'ok' as const, cost_usd: 0.5, duration_s: 1, transcript: '' }
  expect(accounted({ ...agent, cost_source: 'reported' }, usage)).toMatchObject({
    cost_usd: 0,
    cost_source: 'gateway',
  })
})

it('opens a local run without a price, and only where the local server is configured', async () => {
  // no price needed, and none checked
  expect((await openRun({ prices: undefined })).res.status).toBe(200)
  // not local: a complete price is still required
  expect((await openRun({ local: false })).res.status).toBe(400)
  const { res } = await openRun({}, bare)
  expect(res.status).toBe(400)
  expect(await res.json()).toEqual({
    error: 'local models are not configured (factory.local_models.url)',
  })
})

it('without a local server the route answers 503 and says what to set', async () => {
  const before = seen.length
  const res = await chat('tiller-run-whatever-000000000000000', {}, bare)
  expect(res.status).toBe(503)
  expect(await message(res)).toBe(
    'gateway: local models are not configured (factory.local_models.url)',
  )
  expect(await fetch(`${bare}/healthz`).then((r) => r.json())).toEqual({ ok: true })
  expect(seen.length).toBe(before)
})

it('takes an http(s) base URL without credentials as the local server', () => {
  expect(gw.localUpstream('http://host.docker.internal:11434/v1').host).toBe(
    'host.docker.internal:11434',
  )
  for (const bad of ['ftp://h/v1', 'http://u:p@h/v1', 'http://h/v1?key=x', 'not a url'])
    expect(() => gw.localUpstream(bad)).toThrow()
})

it('without an Anthropic key it serves local models, and no run on an Anthropic model', async () => {
  const anthropic = await listen(standIn('anthropic'))
  const local = await listen(standIn('local'))
  const own = `http://127.0.0.1:${await listen(
    gw.createGateway({
      upstream: `http://127.0.0.1:${anthropic}`,
      local: `http://127.0.0.1:${local}/v1`,
      log: () => {},
    }),
  )}`
  const hosted = await openRun(
    { local: false, models: ['claude-sonnet-5-5'], prices: { 'claude-sonnet-5-5': SONNET } },
    own,
  )
  expect(hosted.res.status).toBe(400)
  // doctor tells it by this text (packages/core/src/ops/model-key.ts)
  expect(await hosted.res.text()).toContain('Anthropic models are not configured')
  const { token, res } = await openRun({}, own)
  expect(res.status).toBe(200)
  const before = seen.length
  const ask = (path: string, model: string) =>
    fetch(`${own}${path}`, {
      method: 'POST',
      headers: { 'x-api-key': token, 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 1, messages: [] }),
    })
  expect((await ask('/local/v1/chat/completions', LOCAL)).status).toBe(200)
  expect((await ask('/v1/messages', 'claude-sonnet-5-5')).status).toBe(503)
  expect(seen.slice(before).map((s) => s.to)).toEqual(['local'])
})

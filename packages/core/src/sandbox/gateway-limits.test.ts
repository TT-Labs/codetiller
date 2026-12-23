import { chmod, mkdtemp, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { accounted, runAccounted } from '../agents/accounted.js'
import type { AgentResult } from '../agents/agent.js'
import { DockerGateway, type GatewayUsage, type ModelAccess, usageFrom } from './gateway.js'
import { type ModelPrice, PRICES } from './prices.js'

// What one agent may not do to the gateway or to its own count: answers cut short, reasons and
// bodies of its choosing, a count that does not come back. Against stand-ins only.
interface GatewayModule {
  createGateway(o: {
    upstream: string
    key: string
    local?: string
    log?: (m: string) => void
  }): http.Server
  localForbidden(body: unknown): string | null
  said(value: unknown): string
  OTHER_REASONS: string
}
const script = new URL('../../../../images/gateway/gateway.mjs', import.meta.url)
const MB = 1024 * 1024
const SONNET = PRICES['claude-sonnet-5-5'] as ModelPrice
const LOCAL = 'qwen3-coder:30b'
let gw: GatewayModule
const servers: http.Server[] = []
const seen: { url: string; body: string }[] = []
const log: string[] = []
/** what the stand-in answers next (default: a JSON answer without usage) */
const replies: {
  json?: unknown
  sse?: { type: string; [k: string]: unknown }[]
  /** the stream is left open after its events */
  open?: boolean
}[] = []
let port: number
let base: string
let n = 0

const listen = (s: http.Server) => {
  servers.push(s)
  return new Promise<number>((r) =>
    s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)),
  )
}

beforeAll(async () => {
  gw = (await import(/* @vite-ignore */ script.href)) as GatewayModule
  const upstream = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => {
      body += c
    })
    req.on('end', () => {
      seen.push({ url: req.url ?? '', body })
      const reply = replies.shift()
      if (reply?.sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const text = reply.sse
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join('')
        return reply.open ? res.write(text) : res.end(text)
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply?.json ?? { ok: true }))
    })
  })
  const up = await listen(upstream)
  const gateway = gw.createGateway({
    upstream: `http://127.0.0.1:${up}`,
    key: 'REAL-KEY',
    local: `http://127.0.0.1:${up}/v1`,
    log: (m) => log.push(m),
  })
  port = await listen(gateway)
  base = `http://127.0.0.1:${port}`
})

afterAll(() => {
  for (const s of servers) {
    s.closeAllConnections()
    s.close()
  }
})

async function openRun(grant: Record<string, unknown> = {}) {
  const token = `tiller-run-${String(++n).padStart(24, '0')}`
  const res = await fetch(`${base}/admin/runs`, {
    method: 'POST',
    body: JSON.stringify({
      token,
      label: `limits ${n}`,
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
const report = (token: string) => fetch(`${base}/admin/runs/${token}`).then((r) => r.text())
const usageOf = async (token: string) => JSON.parse(await report(token)) as GatewayUsage
const ask = (token: string, body: Record<string, unknown> = {}, signal?: AbortSignal) =>
  fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': token },
    body: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 500, messages: [], ...body }),
    signal,
  })
const message = async (res: Response) =>
  ((await res.json()) as { error: { message: string } }).error.message
const settled = () => new Promise((r) => setTimeout(r, 40))

/** ask for a stream, read its first bytes, hang up: what an agent does to skip the final usage */
async function cutShort(token: string) {
  const abort = new AbortController()
  const res = await ask(token, { stream: true }, abort.signal)
  await res.body?.getReader().read()
  abort.abort()
  await settled()
}

const START = {
  type: 'message_start',
  message: { usage: { input_tokens: 1000, cache_read_input_tokens: 20_000, output_tokens: 1 } },
}
const TEXT = { type: 'content_block_delta', delta: { type: 'text_delta', text: 'the answer' } }

it('charges an Anthropic stream the agent cut off all the output it asked for', async () => {
  const token = await openRun()
  replies.push({ open: true, sse: [START, TEXT] })
  await cutShort(token)
  // what it took in, as message_start said, and all of max_tokens out:
  // 1000×2 + 20000×0.1 + 500×10, per million
  const cut = await usageOf(token)
  expect(cut.spent_usd).toBeCloseTo(0.009, 9)
  expect(cut).toMatchObject({ requests: 1, tokens: { input: 1000, cache_read: 20_000 } })
  expect(log.join('\n')).toContain('for an answer cut off before its usage')

  // cut off before the stream said anything of its usage: the reservation, every byte a token
  // at the dearest input price ($4/M), and max_tokens out
  const early = await openRun()
  replies.push({ open: true, sse: [{ type: 'ping' }] })
  await cutShort(early)
  const bytes = seen.at(-1)?.body.length ?? 0
  expect((await usageOf(early)).spent_usd).toBeCloseTo((bytes * 4 + 500 * 10) / 1e6, 9)
})

it('counts a stream by its own usage once it said its last: message_delta, or message_stop', async () => {
  for (const last of [
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } },
    { type: 'message_stop' },
  ]) {
    const token = await openRun()
    replies.push({ open: true, sse: [START, TEXT, last] })
    await cutShort(token)
    // 1000×2 + 20000×0.1 + the output it named (30, or the 1 of message_start), per million
    const out = last.type === 'message_delta' ? 30 : 1
    expect((await usageOf(token)).spent_usd).toBeCloseTo((4000 + out * 10) / 1e6, 9)
  }
  // a stream the model API itself ended without its last event is as one cut off
  const token = await openRun()
  replies.push({ sse: [START, TEXT] })
  await (await ask(token, { stream: true })).text()
  expect((await usageOf(token)).spent_usd).toBeCloseTo(0.009, 9)
  // a JSON answer that came whole without a usage costs nothing, as before
  const plain = await openRun()
  expect((await ask(plain)).status).toBe(200)
  expect(await usageOf(plain)).toMatchObject({ spent_usd: 0, requests: 0 })
})

it('quotes at most 200 characters of what the agent sent in a reason, on one line', async () => {
  const token = await openRun()
  const long = 'x'.repeat(300_000)
  const before = log.length
  for (const body of [
    { tools: [{ type: `web\n\u001b[31m_${long}`, name: 'x' }] },
    { tools: [{ type: { nested: long } }] },
    { speed: long },
    { model: long },
  ])
    expect((await ask(token, body)).status).toBe(403)
  const text = await report(token)
  // four reasons, none of them the size the agent chose
  expect(text.length).toBeLessThan(4000)
  const reasons = Object.keys((JSON.parse(text) as GatewayUsage).reasons)
  expect(reasons).toHaveLength(4)
  for (const reason of reasons) expect(reason.length).toBeLessThanOrEqual(401)
  expect(reasons[0]).toMatch(/^server-side tool "web {2}\[31m_x{190}…"$/)
  // the log has one line per refusal, of the same length
  const lines = log.slice(before)
  expect(lines).toHaveLength(4)
  for (const line of lines) {
    expect(line.length).toBeLessThan(500)
    expect(line.includes('\n') || line.includes('\u001b')).toBe(false)
  }
  // on the other routes too
  expect(gw.localForbidden({ tools: [{ type: long }] })?.length).toBeLessThan(300)
  expect(gw.said(long)).toHaveLength(203)
  expect(gw.said({ a: long }).length).toBeLessThanOrEqual(201)
})

it("keeps a bounded number of reasons apart in a run's report and logs a bounded number of refusals", async () => {
  const token = await openRun()
  const before = log.length
  for (let i = 0; i < 100; i++)
    expect((await ask(token, { tools: [{ type: `tool_${i}`, name: 'x' }] })).status).toBe(403)
  const usage = await usageOf(token)
  expect(usage.refused).toBe(100)
  expect(Object.keys(usage.reasons)).toHaveLength(33)
  expect(usage.reasons[gw.OTHER_REASONS]).toBe(68)
  // a reason already kept goes on being counted under its own name
  await ask(token, { tools: [{ type: 'tool_0', name: 'x' }] })
  expect((await usageOf(token)).reasons['server-side tool "tool_0"']).toBe(2)
  // 60 refusals of a run are logged in a minute; the others are counted only
  expect(log.slice(before)).toHaveLength(60)
  // another run's refusals are logged whatever this one did
  const other = await openRun()
  await ask(other, { speed: 'fast' })
  expect(log.at(-1)).toContain('speed "fast"')
})

/** a request whose headers came and whose body does not: `length` bytes declared, one sent */
const stalled = (token: string, length: number) =>
  new Promise<{ socket: net.Socket; status: Promise<number> }>((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `POST /v1/messages HTTP/1.1\r\nhost: gateway\r\nx-api-key: ${token}\r\ncontent-type: application/json\r\ncontent-length: ${length}\r\n\r\n{`,
      )
      setTimeout(() => resolve({ socket, status }), 20)
    })
    const status = new Promise<number>((answered) => {
      socket.once('data', (c) => answered(Number(/^HTTP\/1\.1 (\d+)/.exec(String(c))?.[1])))
      socket.once('close', () => answered(0))
    })
    socket.on('error', () => {})
  })

it('refuses more requests in flight than a run may have, before reading their bodies', async () => {
  const token = await openRun({ max_parallel: 2 })
  const held = [
    await stalled(token, 100),
    await stalled(token, 100),
    await stalled(token, 100),
    await stalled(token, 100),
  ]
  // the fifth is answered though its body never comes
  const fifth = await stalled(token, 100)
  expect(await fifth.status).toBe(429)
  const res = await ask(token)
  expect(res.status).toBe(429)
  expect(res.headers.get('x-should-retry')).toBe('true')
  expect(await message(res)).toBe('gateway: more than 4 requests in flight')
  // another run is served meanwhile
  expect((await ask(await openRun())).status).toBe(200)
  for (const h of [...held, fifth]) h.socket.destroy()
  await settled()
  expect((await ask(token)).status).toBe(200)
  // a run with the default cap is not held up by the calls an agent makes side by side
  const wide = await openRun()
  const many = await Promise.all(Array.from({ length: 8 }, () => ask(wide)))
  expect(many.map((r) => r.status)).toEqual(Array(8).fill(200))
})

it('holds a bounded size of request bodies in memory, of one run and of all', async () => {
  const [a, b, c] = [await openRun(), await openRun(), await openRun()]
  // larger than any body may be: refused by its declared length alone
  expect(await (await stalled(a, 33 * MB)).status).toBe(413)
  const first = await stalled(a, 30 * MB)
  // one run: no second body beside 30 MB of its own
  const second = await stalled(a, 3 * MB)
  expect(await second.status).toBe(429)
  // all runs: 64 MB
  const other = await stalled(b, 30 * MB)
  const third = await stalled(c, 5 * MB)
  expect(await third.status).toBe(503)
  // a body that does not say its length is counted as it comes
  const chunked = await new Promise<number>((resolve, reject) => {
    const req = http.request(
      `${base}/v1/messages`,
      { method: 'POST', headers: { 'x-api-key': c } },
      (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      },
    )
    req.on('error', reject)
    for (let i = 0; i < 5; i++) req.write(Buffer.alloc(MB, 0x20))
    req.end()
  })
  expect(chunked).toBe(503)
  // small requests still pass, and the room comes back when the bodies are gone
  expect((await ask(c)).status).toBe(200)
  for (const h of [first, second, other, third]) h.socket.destroy()
  await settled()
  const freed = await stalled(c, 30 * MB)
  await settled()
  expect((await ask(c)).status).toBe(200)
  freed.socket.destroy()
})

it('on the local route media by URL does not reach the model server', async () => {
  const token = await openRun({ models: [LOCAL], local: true, prices: undefined })
  const chat = (content: unknown, more: Record<string, unknown> = {}) =>
    fetch(`${base}/local/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: LOCAL, messages: [{ role: 'user', content }], ...more }),
    })
  const before = seen.length
  const internal = 'http://169.254.169.254/latest/meta-data/?leak=secret'
  for (const part of [
    { type: 'image_url', image_url: { url: internal } },
    { type: 'image_url', image_url: internal },
    { type: 'image_url', image_url: { url: 'file:///etc/passwd' } },
    { type: 'image_url', image_url: {} },
    { type: 'video_url', video_url: { url: internal } },
    { type: 'audio_url', audio_url: { url: internal } },
    { type: 'file', file: { file_id: 'file-1' } },
    // at any depth
    { type: 'text', text: 'x', extra: [[{ image_url: { url: internal } }]] },
  ]) {
    const res = await chat([{ type: 'text', text: 'look' }, part])
    expect([part, res.status]).toEqual([part, 403])
  }
  expect(await message(await chat([{ type: 'image_url', image_url: { url: internal } }]))).toBe(
    'gateway: "image_url" other than a data: URL',
  )
  expect(seen.length).toBe(before)
  // inline media passes, and so does a tool whose parameter merely has such a name
  const inline = await chat(
    [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } },
    ],
    {
      tools: [
        {
          type: 'function',
          function: { name: 'show', parameters: { properties: { image_url: { type: 'string' } } } },
        },
      ],
    },
  )
  expect(inline.status).toBe(200)
  expect(seen.length).toBe(before + 1)
})

const agent: AgentResult = {
  exit: 'ok',
  cost_usd: 0.01,
  cost_source: 'reported',
  duration_s: 1,
  transcript: '',
}

it("a run whose gateway count is lost is charged its budget, not the agent's own figure", async () => {
  expect(accounted(agent, undefined, 5)).toMatchObject({
    exit: 'ok',
    cost_usd: 5,
    cost_source: 'budget',
    agent_cost_usd: 0.01,
  })
  // a local model costs nothing, counted or not
  expect(accounted(agent, undefined, 0)).toMatchObject({ cost_usd: 0, cost_source: 'budget' })
  // without a gateway there is only the agent's figure
  expect(accounted(agent, undefined)).toBe(agent)
  const access = (close: ModelAccess['close']): ModelAccess => ({
    env: {},
    via: 'gateway',
    offline: true,
    close,
    ceiling_usd: 5,
  })
  for (const close of [
    async () => undefined,
    async () => {
      throw new Error('stdout maxBuffer length exceeded')
    },
  ]) {
    const lost = await runAccounted(access(close), async () => agent)
    expect(lost.usage).toBeUndefined()
    expect(lost.agent).toMatchObject({ cost_usd: 5, cost_source: 'budget', agent_cost_usd: 0.01 })
  }
  const counted = await runAccounted(
    access(async () => ({ spent_usd: 0.25, budget_hit: false }) as GatewayUsage),
    async () => agent,
  )
  expect(counted.agent).toMatchObject({ cost_usd: 0.25, cost_source: 'gateway' })
  // a reply that is no count is none
  for (const reply of ['', '{"spent_usd":0.5', 'null', '{}', '{"spent_usd":"0"}', '[]'])
    expect([reply, usageFrom(reply)]).toEqual([reply, undefined])
  expect(usageFrom('{"spent_usd":0.5}')).toEqual({ spent_usd: 0.5 })
})

it("reads a gateway's report of a closed run that is larger than 1 MB", async () => {
  // a `docker` that answers as a running gateway would; closing a run prints 2 MB
  const dir = await mkdtemp(join(tmpdir(), 'tiller-fake-docker-'))
  await writeFile(
    join(dir, 'docker'),
    `#!/bin/sh
if [ "$1" = network ]; then echo true; exit 0; fi
if [ "$1" = exec ] && [ "$TILLER_METHOD" = DELETE ]; then
  printf '{"spent_usd":0.5,"reasons":{"'
  head -c 2000000 /dev/zero | tr '\\0' a
  printf '":1}}'
fi
exit 0
`,
  )
  await chmod(join(dir, 'docker'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${dir}:${path}`
  try {
    const gateway = new DockerGateway({ key: 'k', script: script.pathname })
    const run = await gateway.open({
      label: 'T-1 run 1',
      budget_usd: 1,
      models: ['claude-sonnet-5-5'],
      prices: { 'claude-sonnet-5-5': SONNET },
      ttl_s: 60,
    })
    expect((await run.close())?.spent_usd).toBe(0.5)
  } finally {
    process.env.PATH = path
  }
})

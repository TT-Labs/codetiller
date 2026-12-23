import { type ChildProcess, spawn } from 'node:child_process'
import { chmod, mkdtemp, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { accounted, runAccounted } from '../agents/accounted.js'
import type { AgentResult } from '../agents/agent.js'
import {
  closeRun,
  DockerGateway,
  GATEWAY_HEAP_MB,
  type GatewayUsage,
  type ModelAccess,
  type RunGrant,
  ServiceGateway,
  usageFrom,
} from './gateway.js'
import { type ModelPrice, PRICES } from './prices.js'

// What one agent may not do to the gateway or to its own count: answers cut short, reasons and
// bodies of its choosing, a count that does not come back. Against stand-ins only.
interface GatewayModule {
  createGateway(o: {
    upstream: string
    key: string
    local?: string
    log?: (m: string) => void
    maxBody?: number
    bodyDeadlineMs?: number
    startWaitMs?: number
    closedKeptMs?: number
  }): http.Server
  localForbidden(body: unknown): string | null
  inputFields(body: Buffer): string[]
  valueCounter(): (chunk: Buffer) => number
  said(value: unknown): string
  OTHER_REASONS: string
  MAX_BODY: number
  MAX_VALUES: number
}
const script = new URL('../../../../images/gateway/gateway.mjs', import.meta.url)
const MB = 1024 * 1024
const SONNET = PRICES['claude-sonnet-5-5'] as ModelPrice
const LOCAL = 'qwen3-coder:30b'
// the limits of the gateway under test, small enough to reach: bodies of 1 MB (1 MB of one run
// and 2 MB of all held at once), which come within 1.5 s
const BODY_DEADLINE_MS = 1500
const START_WAIT_MS = 150
const CLOSED_KEPT_MS = 400
let gw: GatewayModule
const servers: http.Server[] = []
const children: ChildProcess[] = []
const seen: { url: string; body: string }[] = []
const log: string[] = []
type Event = { type: string; [k: string]: unknown }
/** what the stand-in answers next (default: a JSON answer without usage) */
const replies: {
  json?: unknown
  sse?: Event[]
  /** the stream is left open after its events */
  open?: boolean
  /** events that come `ms` after the first ones, on a stream left open */
  later?: { ms: number; sse: Event[] }
  /** the headers come after this long */
  delay?: number
  /** a JSON answer in two parts, `ms` apart; `cut`: the connection breaks in place of the second */
  slow?: { head: string; tail: string; ms: number; cut?: boolean }
}[] = []
let upstreamPort: number
let port: number
let base: string
let n = 0

const listen = (s: http.Server) => {
  servers.push(s)
  return new Promise<number>((r) =>
    s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)),
  )
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const sseText = (events: Event[]) =>
  events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')

beforeAll(async () => {
  gw = (await import(/* @vite-ignore */ script.href)) as GatewayModule
  const upstream = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => {
      // large bodies are counted, not kept
      if (body.length < MB) body += c
    })
    req.on('end', async () => {
      seen.push({ url: req.url ?? '', body })
      const reply = replies.shift()
      if (reply?.delay) await sleep(reply.delay)
      if (reply?.sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (!reply.open) return res.end(sseText(reply.sse))
        res.write(sseText(reply.sse))
        const { later } = reply
        if (later) setTimeout(() => res.write(sseText(later.sse)), later.ms)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      const { slow } = reply ?? {}
      if (!slow) return res.end(JSON.stringify(reply?.json ?? { ok: true }))
      res.write(slow.head)
      setTimeout(() => (slow.cut ? res.destroy() : res.end(slow.tail)), slow.ms)
    })
  })
  upstreamPort = await listen(upstream)
  const gateway = gw.createGateway({
    upstream: `http://127.0.0.1:${upstreamPort}`,
    key: 'REAL-KEY',
    local: `http://127.0.0.1:${upstreamPort}/v1`,
    log: (m) => log.push(m),
    maxBody: MB,
    bodyDeadlineMs: BODY_DEADLINE_MS,
    startWaitMs: START_WAIT_MS,
    closedKeptMs: CLOSED_KEPT_MS,
  })
  port = await listen(gateway)
  base = `http://127.0.0.1:${port}`
})

afterAll(() => {
  for (const c of children) c.kill('SIGKILL')
  for (const s of servers) {
    s.closeAllConnections()
    s.close()
  }
})

const grantOf = (token: string, grant: Record<string, unknown> = {}) => ({
  token,
  label: `limits ${token.slice(-4)}`,
  budget_usd: 100,
  models: ['claude-sonnet-5-5'],
  prices: { 'claude-sonnet-5-5': SONNET },
  ttl_s: 60,
  ...grant,
})
async function openRun(grant: Record<string, unknown> = {}, at = base) {
  const token = `tiller-run-${String(++n).padStart(24, '0')}`
  const res = await fetch(`${at}/admin/runs`, {
    method: 'POST',
    body: JSON.stringify(grantOf(token, grant)),
  })
  expect(res.status).toBe(200)
  return token
}
const report = (token: string) => fetch(`${base}/admin/runs/${token}`).then((r) => r.text())
const usageOf = async (token: string) => JSON.parse(await report(token)) as GatewayUsage
const bodyOf = (body: Record<string, unknown> = {}) =>
  JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 500, messages: [], ...body })
const ask = (
  token: string,
  body: Record<string, unknown> | string = {},
  signal?: AbortSignal,
  at = base,
) =>
  fetch(`${at}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': token },
    body: typeof body === 'string' ? body : bodyOf(body),
    signal,
  })
const message = async (res: Response) =>
  ((await res.json()) as { error: { message: string } }).error.message
const settled = () => sleep(40)

/** ask, read the first bytes of the answer, hang up: what an agent does to skip the final usage */
async function cutShort(token: string, body: Record<string, unknown> = { stream: true }) {
  const abort = new AbortController()
  const res = await ask(token, body, abort.signal)
  await res.body?.getReader().read()
  abort.abort()
  await settled()
}

const START = {
  type: 'message_start',
  message: { usage: { input_tokens: 1000, cache_read_input_tokens: 20_000, output_tokens: 1 } },
}
const TEXT = { type: 'content_block_delta', delta: { type: 'text_delta', text: 'the answer' } }
const OVERLOADED = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }
// what START says the request took in: 1000×2 + 20000×0.1, per million
const INPUT_USD = 0.004
const OUT = 10 / 1e6

it('charges a stream the agent hung up on what it took in and a token for each byte that came', async () => {
  const token = await openRun()
  replies.push({ open: true, sse: [START, TEXT] })
  await cutShort(token)
  const came = sseText([START, TEXT]).length
  const cut = await usageOf(token)
  expect(cut.spent_usd).toBeCloseTo(INPUT_USD + came * OUT, 9)
  // the tokens are the ones the money is of
  expect(cut).toMatchObject({
    requests: 1,
    tokens: { input: 1000, cache_read: 20_000, output: came },
  })
  expect(log.join('\n')).toContain('for an answer cut off before its usage')
  // never more output than the request asked for
  const capped = await openRun()
  replies.push({ open: true, sse: [START, TEXT] })
  await cutShort(capped, { stream: true, max_tokens: 20 })
  expect(await usageOf(capped)).toMatchObject({ tokens: { output: 20 } })
  expect((await usageOf(capped)).spent_usd).toBeCloseTo(INPUT_USD + 20 * OUT, 9)
  // never less than the output the stream itself named
  const named = await openRun()
  const wordy = { ...START, message: { usage: { input_tokens: 1000, output_tokens: 450 } } }
  replies.push({ open: true, sse: [wordy] })
  await cutShort(named)
  expect(await usageOf(named)).toMatchObject({ tokens: { input: 1000, output: 450 } })
})

it('charges a stream the model API ended early what was seen of it, not what it could have been', async () => {
  // an `error` event after message_start, then the end: an overloaded API, not the agent
  const token = await openRun()
  replies.push({ sse: [START, TEXT, OVERLOADED] })
  const text = await (await ask(token, { stream: true, max_tokens: 32_000 })).text()
  const usage = await usageOf(token)
  expect(usage.spent_usd).toBeCloseTo(INPUT_USD + text.length * OUT, 9)
  expect(usage.spent_usd).toBeLessThan(0.01)
  expect(usage.tokens.output).toBe(text.length)
  // ended before it said anything of its usage: what came, as output
  const silent = await openRun()
  replies.push({ sse: [OVERLOADED] })
  const error = await (await ask(silent, { stream: true })).text()
  expect((await usageOf(silent)).spent_usd).toBeCloseTo(error.length * OUT, 9)
  expect(await usageOf(silent)).toMatchObject({ tokens: { input: 0, output: error.length } })
  // a JSON answer that breaks off on the way from the model API: the same
  const broken = await openRun()
  replies.push({
    slow: { head: '{"content":[{"type":"text","text":"abc', tail: '', ms: 20, cut: true },
  })
  await ask(broken)
    .then((r) => r.text())
    .catch(() => undefined)
  await settled()
  expect((await usageOf(broken)).spent_usd).toBeCloseTo(38 * OUT, 9)
})

it('counts a stream by its own usage once it said its last: message_delta, or message_stop', async () => {
  for (const last of [
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } },
    { type: 'message_stop' },
  ]) {
    const token = await openRun()
    replies.push({ open: true, sse: [START, TEXT, last] })
    await cutShort(token)
    // the output it named (30, or the 1 of message_start), however many bytes came
    const out = last.type === 'message_delta' ? 30 : 1
    expect((await usageOf(token)).spent_usd).toBeCloseTo(INPUT_USD + out * OUT, 9)
  }
  // a JSON answer that came whole without a usage costs nothing, as before
  const plain = await openRun()
  expect((await ask(plain)).status).toBe(200)
  expect(await usageOf(plain)).toMatchObject({ spent_usd: 0, requests: 0 })
})

it('reads on for the usage after the agent hung up: a stream to its first event, a JSON answer to its end', async () => {
  // hung up before message_start, which comes a moment later: the input is the one it names
  const token = await openRun()
  const ping = { type: 'ping' }
  replies.push({ open: true, sse: [ping], later: { ms: 60, sse: [START, TEXT] } })
  await cutShort(token)
  expect(await usageOf(token)).toMatchObject({ requests: 0, spent_usd: 0 })
  await sleep(80)
  const came = sseText([ping]).length
  expect((await usageOf(token)).spent_usd).toBeCloseTo(INPUT_USD + came * OUT, 9)
  expect(await usageOf(token)).toMatchObject({ tokens: { input: 1000, output: came } })

  // a JSON answer the agent hangs up on in the middle is read to its end: its usage, exactly
  const json = await openRun()
  const tail = '"}],"usage":{"input_tokens":1000,"output_tokens":2000}}'
  replies.push({
    slow: { head: `{"content":[{"type":"text","text":"${'a'.repeat(5000)}`, tail, ms: 80 },
  })
  await cutShort(json, { max_tokens: 32_000 })
  await sleep(100)
  // 1000×2 + 2000×10, per million
  expect(await usageOf(json)).toMatchObject({
    requests: 1,
    spent_usd: 0.022,
    tokens: { input: 1000, output: 2000 },
  })

  // hung up before the answer began: counted when it comes, as it is
  const early = await openRun()
  replies.push({ delay: 80, json: { usage: { input_tokens: 1000, output_tokens: 2000 } } })
  const abort = new AbortController()
  const pending = ask(early, {}, abort.signal).catch(() => undefined)
  await sleep(30)
  abort.abort()
  await pending
  await sleep(120)
  expect(await usageOf(early)).toMatchObject({ requests: 1, spent_usd: 0.022 })
})

it('charges a stream that never says what it took in every byte of the request at the price it asked for', async () => {
  // no usage within the time the gateway reads on: every byte of the request a token
  const charge = async (body: Record<string, unknown>) => {
    const token = await openRun()
    replies.push({ open: true, sse: [{ type: 'ping' }] })
    await cutShort(token, { stream: true, pad: 'x'.repeat(200_000), ...body })
    expect((await usageOf(token)).requests).toBe(0)
    await sleep(START_WAIT_MS + 60)
    const bytes = seen.at(-1)?.body.length ?? 0
    const usage = await usageOf(token)
    expect(usage.tokens).toMatchObject({ input: bytes, output: sseText([{ type: 'ping' }]).length })
    return ((usage.spent_usd - usage.tokens.output * OUT) / bytes) * 1e6
  }
  // nothing to cache: the input price ($2/M); a 5-minute breakpoint: its write ($2.5/M); an
  // hour-long one: its write ($4/M)
  expect(await charge({})).toBeCloseTo(2, 3)
  const system = (cache_control: unknown) => ({
    system: [{ type: 'text', text: 'x', cache_control }],
  })
  expect(await charge(system({ type: 'ephemeral' }))).toBeCloseTo(2.5, 3)
  expect(await charge(system({ type: 'ephemeral', ttl: '1h' }))).toBeCloseTo(4, 3)
  // a string that only says so is taken for the dearer case, never the cheaper
  expect(
    gw.inputFields(Buffer.from(JSON.stringify({ text: '"cache_control" "ttl":"1h"' }))),
  ).toEqual(['input', 'cache_read'])
  expect(gw.inputFields(Buffer.from('{"a":"cache_control"}'))).toHaveLength(3)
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

/** a request of which `sent` bytes of a body of `declared` came, and no more */
const partial = (token: string, declared: number, sent: number) =>
  new Promise<{ socket: net.Socket; status: Promise<number> }>((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `POST /v1/messages HTTP/1.1\r\nhost: gateway\r\nx-api-key: ${token}\r\ncontent-length: ${declared}\r\n\r\n{"pad":"${'x'.repeat(sent - 8)}`,
        () => setTimeout(() => resolve({ socket, status }), 30),
      )
    })
    const status = new Promise<number>((answered) => {
      socket.once('data', (c) => answered(Number(/^HTTP\/1\.1 (\d+)/.exec(String(c))?.[1])))
      socket.once('close', () => answered(0))
    })
    socket.on('error', () => {})
  })

it('holds a bounded size of request bodies in memory, of one run and of all, as their bytes come', async () => {
  const [a, b, c] = [await openRun(), await openRun(), await openRun()]
  const big = { pad: 'x'.repeat(0.8 * MB) }
  // larger than any body may be: refused by its declared length alone
  expect(await (await stalled(a, MB + 1)).status).toBe(413)
  // one run: 1 MB of its bodies at once, however many they are
  const first = [await partial(a, MB, 0.5 * MB), await partial(a, MB, 0.4 * MB)]
  const res = await ask(a, big)
  expect(res.status).toBe(429)
  expect(res.headers.get('x-should-retry')).toBe('true')
  // all runs: 2 MB
  const other = [await partial(b, MB, 0.9 * MB)]
  const busy = await ask(c, big)
  expect(busy.status).toBe(503)
  expect(busy.headers.get('x-should-retry')).toBe('true')
  // small requests still pass, and the room comes back when the bodies are gone
  expect((await ask(c)).status).toBe(200)
  for (const h of [...first, ...other]) h.socket.destroy()
  await settled()
  expect((await ask(c, big)).status).toBe(200)
  expect((await ask(a, big)).status).toBe(200)
})

it('a body that is declared and does not come holds no room, and is given up after its time', async () => {
  const [a, b, c] = [await openRun(), await openRun(), await openRun()]
  // two runs each say 1 MB is coming and send one byte
  const slow = [
    await stalled(a, MB),
    await stalled(a, MB),
    await stalled(b, MB),
    await stalled(b, MB),
  ]
  const big = { pad: 'x'.repeat(0.9 * MB) }
  expect((await ask(c, big)).status).toBe(200)
  expect((await ask(a, big)).status).toBe(200)
  // each is answered once its time is over, and its connection ended
  const started = Date.now()
  expect(await Promise.all(slow.map((s) => s.status))).toEqual([408, 408, 408, 408])
  expect(Date.now() - started).toBeLessThan(BODY_DEADLINE_MS + 500)
  await settled()
  expect(slow.every((s) => s.socket.destroyed || s.socket.readableEnded)).toBe(true)
  expect((await usageOf(a)).reasons['the body did not come in time']).toBe(2)
  // a body that trickles in is given up as well: the time is for the whole of it
  const trickle = await stalled(c, 1000)
  const drip = setInterval(() => trickle.socket.write('x'), 100)
  expect(await trickle.status).toBe(408)
  clearInterval(drip)
})

it('refuses a body with more JSON values than any request has, before parsing it', async () => {
  const token = await openRun()
  const before = seen.length
  // 600 KB of `{},`: small in bytes, large once parsed
  const many = `{"model":"claude-sonnet-5-5","max_tokens":1,"messages":[${'{},'.repeat(gw.MAX_VALUES)}{}]}`
  const res = await ask(token, many)
  expect(res.status).toBe(413)
  expect(await message(res)).toBe(`gateway: body has more than ${gw.MAX_VALUES} JSON values`)
  expect(seen.length).toBe(before)
  // what a string holds is not counted, whatever it looks like
  const text = '{},["\\"'.repeat(60_000)
  expect((await ask(token, { messages: [{ role: 'user', content: text }] })).status).toBe(200)
  expect(JSON.parse(seen.at(-1)?.body ?? '{}').messages[0].content).toBe(text)
  // counted across chunks: every object, array and element, none inside a string
  const count = gw.valueCounter()
  count(Buffer.from('{"a":[1,2,{"b":"x,y[{\\\\'))
  expect(count(Buffer.from('\\",[" , "c":[]},[]]}'))).toBe(9)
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

it('gives the report of a closed run again for some minutes, to a factory that asks twice', async () => {
  const token = await openRun()
  replies.push({ json: { usage: { output_tokens: 1000 } } })
  expect((await ask(token)).status).toBe(200)
  const close = () => fetch(`${base}/admin/runs/${token}`, { method: 'DELETE' })
  const first = await close()
  const again = await close()
  expect([first.status, again.status]).toEqual([200, 200])
  const counted = (await first.json()) as GatewayUsage
  expect(counted).toMatchObject({ spent_usd: 0.01, requests: 1 })
  expect(await again.json()).toEqual(counted)
  expect(await usageOf(token)).toEqual(counted)
  // the run itself is over: its key serves nothing, and it is not among the open runs
  expect((await ask(token)).status).toBe(401)
  const open = (await (await fetch(`${base}/admin/runs`)).json()) as GatewayUsage[]
  expect(open.map((r) => r.label)).not.toContain(counted.label)
  // a run that ran out of its time leaves its report the same way
  const brief = await openRun({ ttl_s: 0.01 })
  await sleep(20)
  expect((await ask(brief)).status).toBe(401)
  expect(await usageOf(brief)).toMatchObject({ spent_usd: 0, label: expect.any(String) })
  // not for ever
  await sleep(CLOSED_KEPT_MS + 50)
  expect((await close()).status).toBe(404)
})

it('closing a run is tried again before its count is given up', async () => {
  const usage = '{"spent_usd":0.25}'
  const failing = (fails: number) => {
    let calls = 0
    const call = async () => {
      if (++calls <= fails) throw new Error('read ECONNRESET')
      return usage
    }
    return { call, calls: () => calls }
  }
  const twice = failing(2)
  expect(await closeRun(twice.call, [1, 1, 1])).toEqual({ spent_usd: 0.25 })
  expect(twice.calls()).toBe(3)
  // a reply that does not read is a failed try as well
  let replies_ = ['', '{"spent', usage]
  expect(await closeRun(async () => replies_.shift() ?? '', [1, 1, 1])).toEqual({ spent_usd: 0.25 })
  // after the last try there is no count
  const never = failing(99)
  expect(await closeRun(never.call, [1, 1, 1])).toBeUndefined()
  expect(never.calls()).toBe(4)
  replies_ = []

  // over the network: the first DELETE reaches the gateway and its answer is lost on the way back
  let lost = 0
  const fetcher: typeof fetch = async (input, init) => {
    const res = await fetch(input, init)
    if (init?.method === 'DELETE' && lost++ === 0) throw new TypeError('fetch failed')
    return res
  }
  const service = new ServiceGateway({
    url: base,
    agentUrl: base,
    adminToken: 'unused: the test asks from loopback',
    fetcher,
    closeRetryMs: [1, 1],
  })
  const { token: _, ...grant } = grantOf('service')
  const run = await service.open(grant as unknown as RunGrant)
  replies.push({ json: { usage: { output_tokens: 3000 } } })
  expect((await ask(run.env.ANTHROPIC_API_KEY as string)).status).toBe(200)
  expect(await run.close()).toMatchObject({ spent_usd: 0.03, requests: 1 })
  expect(lost).toBe(2)
})

it('logs a bounded number of lines a minute for tunnels asked for and for answers cut off', async () => {
  const connect = () =>
    new Promise<void>((done) => {
      const s = net.connect(port, '127.0.0.1', () =>
        s.write('CONNECT evil.example:443 HTTP/1.1\r\nhost: evil.example\r\n\r\n'),
      )
      s.on('data', () => {})
      s.on('close', () => done())
      s.on('error', () => done())
    })
  const before = log.length
  for (let i = 0; i < 100; i++) await connect()
  const lines = log.slice(before).filter((l) => l.includes('CONNECT'))
  expect(lines.length).toBeGreaterThan(0)
  expect(lines.length).toBeLessThanOrEqual(60)
  // each answer cut off costs the run little here, and is a line of its log: 60 a minute
  const token = await openRun()
  const label = (await usageOf(token)).label
  for (let i = 0; i < 70; i++) {
    replies.push({ sse: [START, OVERLOADED] })
    await (await ask(token, { stream: true, max_tokens: 1 })).text()
  }
  expect((await usageOf(token)).requests).toBe(70)
  expect(log.filter((l) => l.startsWith(`charged [${label}]`))).toHaveLength(60)
})

it('under its heap limit the gateway refuses or serves the largest bodies, and lives on', async () => {
  // the gateway as it is started in its container, with the heap it has there
  const free = http.createServer()
  const at = await listen(free)
  await new Promise((r) => free.close(r))
  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${GATEWAY_HEAP_MB}`, script.pathname],
    {
      env: {
        PATH: process.env.PATH,
        ANTHROPIC_API_KEY: 'REAL-KEY',
        TILLER_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
        PORT: String(at),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  children.push(child)
  let exited: string | undefined
  child.on('exit', (code, signal) => {
    exited = `${code} ${signal}`
  })
  await new Promise((r) => child.stdout?.once('data', r))
  const own = `http://127.0.0.1:${at}`
  const tokens = [await openRun({}, own), await openRun({}, own)]
  const [token] = tokens as [string, ...string[]]
  const status = (t: string, body: string) =>
    ask(t, body, undefined, own).then(
      async (r) => {
        await r.text()
        return r.status
      },
      (e: Error) => `failed: ${e.message}`,
    )
  const start = '{"model":"claude-sonnet-5-5","max_tokens":1,"messages":['
  // as large as a body may be, all of it values: refused while it comes
  const room = gw.MAX_BODY - start.length - 4
  expect(await status(token, `${start}${'{},'.repeat(Math.floor(room / 3))}{}]}`)).toBe(413)
  // as large as a body may be and with as many values as one may have, the text of it not
  // Latin-1 (it takes two bytes a character in memory): as many at once as are held at once,
  // again and again, then eight of one run
  const values = '{},'.repeat(gw.MAX_VALUES / 2 - 10)
  const dense = (bytes: number) =>
    `${start}${values}{"role":"user","content":"ж${'x'.repeat(bytes - start.length - values.length - 40)}"}]}`
  const full = dense(gw.MAX_BODY)
  for (let round = 0; round < 3; round++)
    expect(await Promise.all(tokens.map((t) => status(t, full)))).toEqual([200, 200])
  const eighth = dense(gw.MAX_BODY / 8)
  expect(await Promise.all(Array.from({ length: 8 }, () => status(token, eighth)))).toEqual(
    Array(8).fill(200),
  )
  // beyond what is held at once a body is refused, to come again
  const third = await openRun({}, own)
  const crowd = await Promise.all([...tokens, third].map((t) => status(t, full)))
  expect(crowd.filter((s) => s === 200)).toHaveLength(2)
  expect(crowd.filter((s) => s === 503)).toHaveLength(1)
  expect(exited).toBeUndefined()
  expect((await fetch(`${own}/healthz`)).status).toBe(200)
}, 120_000)

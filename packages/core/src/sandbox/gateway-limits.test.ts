import { type ChildProcess, spawn } from 'node:child_process'
import { chmod, mkdtemp, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { accounted, runAccounted } from '../agents/accounted.js'
import type { AgentResult } from '../agents/agent.js'
import {
  closeRun,
  DockerGateway,
  type GatewayUsage,
  gatewayMemory,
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
    endWaitMs?: number
    cutNoticedMs?: number
    maxAnswer?: number
    closeGraceMs?: number
  }): http.Server
  localForbidden(body: unknown): string | null
  inputFields(body: Buffer): string[]
  mayThink(model: unknown, thinking: unknown): boolean
  valueCounter(): (chunk: Buffer) => number
  said(value: unknown): string
  OTHER_REASONS: string
  MAX_BODY: number
  MAX_VALUES: number
}
const script = new URL('../../../../images/gateway/gateway.mjs', import.meta.url)
// a slow machine takes its time; a test here waits for what it set up, however long that takes
vi.setConfig({ testTimeout: 120_000 })
const MB = 1024 * 1024
const SONNET = PRICES['claude-sonnet-5-5'] as ModelPrice
const LOCAL = 'qwen3-coder:30b'
// Nothing here is decided by how fast the machine is. The gateway most tests use (`base`) waits
// longer than any test runs, for a body, for a usage after the agent left, for a run's calls
// when it is closed: what a test waits for comes when the test lets it (`gate`), and what the
// gateway did is asked for until it shows (`eventually`, `counted`). The tests of a wait that
// runs out use `hasty`, where each is short, and never send what would end it.
const PATIENT_MS = 120_000
const BODY_DEADLINE_MS = 1500
const START_WAIT_MS = 150
const CLOSE_GRACE_MS = 100
const CUT_NOTICED_MS = 100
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
  /** events that come after the first ones, on a stream left open, when the test lets them */
  later?: { when: Promise<void>; sse: Event[] }
  /** the answer begins when the test lets it */
  hold?: Promise<void>
  /** a JSON answer, compressed */
  gzip?: Buffer
  /**
   * a JSON answer in two parts, the second when the test lets it; `cut`: the connection breaks
   * in place of the second
   */
  slow?: { head: string; tail: string; when: Promise<void>; cut?: boolean }
}[] = []
let upstreamPort: number
let port: number
let base: string
let hasty: string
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
      if (reply?.hold) await reply.hold
      if (reply?.sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (!reply.open) return res.end(sseText(reply.sse))
        res.write(sseText(reply.sse))
        const { later } = reply
        if (later) later.when.then(() => res.write(sseText(later.sse)))
        return
      }
      if (reply?.gzip) {
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
        return res.end(reply.gzip)
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      const { slow } = reply ?? {}
      if (!slow) return res.end(JSON.stringify(reply?.json ?? { ok: true }))
      res.write(slow.head)
      slow.when.then(() => (slow.cut ? res.destroy() : res.end(slow.tail)))
    })
  })
  upstreamPort = await listen(upstream)
  const options = {
    upstream: `http://127.0.0.1:${upstreamPort}`,
    key: 'REAL-KEY',
    local: `http://127.0.0.1:${upstreamPort}/v1`,
    log: (m: string) => log.push(m),
    // small enough to reach: bodies of 1 MB (1 MB of one run and 3 MB of all held at once),
    // answers of 1 MB
    maxBody: MB,
    maxAnswer: MB,
    cutNoticedMs: CUT_NOTICED_MS,
    bodyDeadlineMs: PATIENT_MS,
    startWaitMs: PATIENT_MS,
    endWaitMs: PATIENT_MS,
    closeGraceMs: PATIENT_MS,
    closedKeptMs: PATIENT_MS,
  }
  port = await listen(gw.createGateway(options))
  base = `http://127.0.0.1:${port}`
  const impatient = {
    ...options,
    startWaitMs: START_WAIT_MS,
    endWaitMs: START_WAIT_MS,
    closeGraceMs: CLOSE_GRACE_MS,
  }
  hasty = `http://127.0.0.1:${await listen(gw.createGateway(impatient))}`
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
const report = (token: string, at = base) =>
  fetch(`${at}/admin/runs/${token}`).then((r) => r.text())
const usageOf = async (token: string, at = base) =>
  JSON.parse(await report(token, at)) as GatewayUsage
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
/**
 * until the gateway shows it: what a test set up over other connections (a body that came, a
 * connection that ended) is there when the gateway has read it, not a fixed time later
 */
const eventually = <T>(probe: () => Promise<T> | T) =>
  expect.poll(probe, { timeout: 30_000, interval: 20 })
/** something the stand-in waits for until the test opens it */
const gate = () => {
  let open = () => {}
  const opened = new Promise<void>((r) => {
    open = r
  })
  return { open, opened }
}
/** the run's report once the gateway has counted `calls` of its model calls */
async function counted(token: string, at = base, calls = 1) {
  await eventually(async () => (await usageOf(token, at)).requests).toBe(calls)
  return usageOf(token, at)
}

/** ask, read the first bytes of the answer, hang up: what an agent does to skip the final usage */
async function cutShort(
  token: string,
  body: Record<string, unknown> = { stream: true },
  at = base,
) {
  const abort = new AbortController()
  const res = await ask(token, body, abort.signal, at)
  await res.body?.getReader().read()
  abort.abort()
}

/** ask and hang up once the request is at the model API, which has not answered */
async function leaveEarly(token: string, body: Record<string, unknown>, at = base) {
  const before = seen.length
  const abort = new AbortController()
  const pending = ask(token, body, abort.signal, at).catch(() => undefined)
  await eventually(() => seen.length).toBeGreaterThan(before)
  abort.abort()
  await pending
}

/**
 * The output a call cut off is taken to have written by time alone: 400 tokens a second from the
 * moment it went upstream, `CUT_NOTICED_MS` more for the cut to be noticed. `least`: how long it
 * was under way at least; `since`: when the test began it, which is before it went upstream.
 */
const byTime = (tokens: number, least: number, since: number) => {
  expect(tokens).toBeGreaterThanOrEqual(Math.floor(((least + CUT_NOTICED_MS) / 1000) * 400))
  expect(tokens).toBeLessThanOrEqual(
    Math.ceil(((Date.now() - since + CUT_NOTICED_MS) / 1000) * 400),
  )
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

const OFF = { thinking: { type: 'disabled' } }
const DONE = [
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 300 } },
  { type: 'message_stop' },
]
// the bytes of content TEXT carries: its delta's text, not the event around it
const TEXT_BYTES = 10

it('charges a stream cut off, thinking off, what it took in and a token for each byte of content that came', async () => {
  const token = await openRun()
  replies.push({ open: true, sse: [START, TEXT, TEXT] })
  await cutShort(token, { stream: true, ...OFF })
  const cut = await counted(token)
  expect(cut.spent_usd).toBeCloseTo(INPUT_USD + 2 * TEXT_BYTES * OUT, 9)
  // the tokens are the ones the money is of
  expect(cut).toMatchObject({
    requests: 1,
    tokens: { input: 1000, cache_read: 20_000, output: 2 * TEXT_BYTES },
  })
  expect(log.join('\n')).toContain('for an answer cut off before its usage')
  // a tool's input, thinking that is shown and a block's start count as content too
  const mixed = await openRun()
  const delta = (d: Record<string, unknown>) => ({ type: 'content_block_delta', delta: d })
  const block = { type: 'tool_use', id: 'toolu_1', name: 'bash', input: {} }
  replies.push({
    open: true,
    sse: [
      START,
      { type: 'content_block_start', index: 0, content_block: block },
      delta({ type: 'input_json_delta', partial_json: '{"cmd":"ls"}' }),
      delta({ type: 'thinking_delta', thinking: 'hm' }),
      delta({ type: 'signature_delta', signature: 'abcd' }),
      { type: 'ping' },
    ],
  })
  await cutShort(mixed, { stream: true, ...OFF })
  expect((await counted(mixed)).tokens.output).toBe(JSON.stringify(block).length + 12 + 2 + 4)
  // never more output than the request asked for
  const capped = await openRun()
  replies.push({ open: true, sse: [START, TEXT, TEXT, TEXT] })
  await cutShort(capped, { stream: true, max_tokens: 20, ...OFF })
  expect(await counted(capped)).toMatchObject({ tokens: { output: 20 } })
  expect((await usageOf(capped)).spent_usd).toBeCloseTo(INPUT_USD + 20 * OUT, 9)
  // never less than the output the stream itself named
  const named = await openRun()
  const wordy = { ...START, message: { usage: { input_tokens: 1000, output_tokens: 450 } } }
  replies.push({ open: true, sse: [wordy] })
  await cutShort(named, { stream: true, ...OFF })
  expect(await counted(named)).toMatchObject({ tokens: { input: 1000, output: 450 } })
})

it('a stream that may think is cut when the agent hangs up and charged the most it can have written in its time', async () => {
  // thinking not switched off (absent on a model that thinks unasked, adaptive, a budget): what
  // came says nothing of what was written. No model writes more than 400 tokens a second.
  for (const thinking of [
    undefined,
    { type: 'adaptive' },
    { type: 'enabled', budget_tokens: 1024 },
  ]) {
    const token = await openRun()
    const end = gate()
    const since = Date.now()
    replies.push({ open: true, sse: [START, TEXT], later: { when: end.opened, sse: DONE } })
    await cutShort(token, { stream: true, thinking })
    const usage = await counted(token)
    expect(usage).toMatchObject({ requests: 1, tokens: { input: 1000 } })
    byTime(usage.tokens.output, 0, since)
    expect(usage.spent_usd).toBeCloseTo(INPUT_USD + usage.tokens.output * OUT, 9)
    // the model API was cut off: the end it would send now is counted nowhere
    end.open()
    await sleep(50)
    expect(await usageOf(token)).toEqual(usage)
  }
  // never more than the request asked for, and never less than what came
  const capped = await openRun()
  replies.push({ open: true, sse: [START, TEXT] })
  await cutShort(capped, { stream: true, max_tokens: 15 })
  expect((await counted(capped)).tokens.output).toBe(15)
  const wordy = await openRun()
  const long = { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x'.repeat(400) } }
  replies.push({ open: true, sse: [START, long] })
  await cutShort(wordy)
  expect((await counted(wordy)).tokens.output).toBeGreaterThanOrEqual(400)
  // a model that thinks only when asked, not asked: the content that came, as with thinking off
  const old = { 'claude-opus-4-8': SONNET }
  const quiet = await openRun({ models: ['claude-opus-4-8'], prices: old })
  replies.push({ open: true, sse: [START, TEXT] })
  await cutShort(quiet, { stream: true, model: 'claude-opus-4-8' })
  expect((await counted(quiet)).tokens.output).toBe(TEXT_BYTES)
  // which requests may think
  for (const [model, thinking, may] of [
    ['claude-sonnet-5-5', undefined, true],
    ['claude-fable-5-2', undefined, true],
    ['claude-haiku-5-5', undefined, true],
    ['claude-sonnet-5', undefined, true],
    ['claude-mythos-preview', undefined, true],
    ['a-model-nobody-knows', undefined, true],
    ['claude-opus-4-8', undefined, false],
    ['claude-opus-4-7', undefined, false],
    ['claude-sonnet-4-6', undefined, false],
    ['claude-opus-4-5-20251101', undefined, false],
    ['claude-haiku-4-5', null, false],
    ['claude-opus-4-20250514', undefined, false],
    ['claude-3-7-sonnet-20250219', undefined, false],
    ['claude-opus-4-8', { type: 'adaptive' }, true],
    ['claude-haiku-4-5', { type: 'enabled', budget_tokens: 2000 }, true],
    ['claude-sonnet-5-5', { type: 'between_tools' }, true],
    ['claude-sonnet-5', { type: 'disabled' }, false],
    ['claude-sonnet-5', 'disabled', true],
    ['claude-sonnet-5', {}, true],
  ] as const)
    expect([model, thinking, gw.mayThink(model, thinking)]).toEqual([model, thinking, may])
})

it('charges a stream the model API ended early what was seen of it, not what it could have been', async () => {
  // an `error` event after message_start, then the end: an overloaded API, not the agent
  const token = await openRun()
  replies.push({ sse: [START, TEXT, OVERLOADED] })
  await (await ask(token, { stream: true, max_tokens: 32_000 })).text()
  const usage = await usageOf(token)
  expect(usage.spent_usd).toBeCloseTo(INPUT_USD + TEXT_BYTES * OUT, 9)
  expect(usage.tokens.output).toBe(TEXT_BYTES)
  // ended before it said anything of its usage or wrote anything: nothing
  const silent = await openRun()
  replies.push({ sse: [OVERLOADED] })
  await (await ask(silent, { stream: true })).text()
  expect(await usageOf(silent)).toMatchObject({ requests: 0, spent_usd: 0 })
  // a JSON answer that breaks off on the way from the model API, once its first part is with
  // the agent: its bytes that came, as output
  const broken = await openRun()
  const breaks = gate()
  replies.push({
    slow: {
      head: '{"content":[{"type":"text","text":"abc',
      tail: '',
      when: breaks.opened,
      cut: true,
    },
  })
  const reader = (await ask(broken)).body?.getReader()
  await reader?.read()
  breaks.open()
  expect((await counted(broken)).spent_usd).toBeCloseTo(38 * OUT, 9)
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
    expect((await counted(token)).spent_usd).toBeCloseTo(INPUT_USD + out * OUT, 9)
  }
  // a JSON answer that came whole without a usage costs nothing, as before
  const plain = await openRun()
  expect((await ask(plain)).status).toBe(200)
  expect(await usageOf(plain)).toMatchObject({ spent_usd: 0, requests: 0 })
})

it('an agent that hangs up before the answer begins is noticed: the stream is cut at its first usage', async () => {
  // thinking off: the model API is cut off as soon as it said what the request took in
  const token = await openRun()
  const [begins, goesOn] = [gate(), gate()]
  replies.push({
    hold: begins.opened,
    open: true,
    sse: [START],
    later: { when: goesOn.opened, sse: [TEXT, ...DONE] },
  })
  await leaveEarly(token, { stream: true, ...OFF })
  expect((await usageOf(token)).requests).toBe(0)
  begins.open()
  const usage = await counted(token)
  expect(usage).toMatchObject({ requests: 1, tokens: { input: 1000, output: 1 } })
  expect(usage.spent_usd).toBeCloseTo(INPUT_USD + OUT, 9)
  // not read to its end: what comes later is counted nowhere
  goesOn.open()
  await sleep(50)
  expect(await usageOf(token)).toEqual(usage)

  // it may think: cut at its first usage as well, its output bounded by its time
  const thinking = await openRun()
  const starts = gate()
  const since = Date.now()
  replies.push({ hold: starts.opened, open: true, sse: [START] })
  await leaveEarly(thinking, { stream: true })
  starts.open()
  const thought = await counted(thinking)
  expect(thought).toMatchObject({ requests: 1, tokens: { input: 1000 } })
  byTime(thought.tokens.output, 0, since)

  // the answer does not begin in the time the gateway waits: cut off, the request's bytes as input
  const never = await openRun({}, hasty)
  const late = gate()
  replies.push({ hold: late.opened, sse: [START, TEXT, ...DONE] })
  await leaveEarly(never, { stream: true, pad: 'x'.repeat(100_000), ...OFF }, hasty)
  const bytes = seen.at(-1)?.body.length ?? 0
  const given = await counted(never, hasty)
  expect(given).toMatchObject({ requests: 1, tokens: { input: bytes, output: 0 } })
  expect(given.spent_usd).toBeCloseTo((bytes * 2) / 1e6, 6)
  // and what the model API sends after that is counted nowhere
  late.open()
  await sleep(50)
  expect(await usageOf(never, hasty)).toEqual(given)
})

it('reads on for the usage after the agent hung up: a stream to its first event, a JSON answer to its end', async () => {
  // hung up before message_start, which comes afterwards: the input is the one it names
  const token = await openRun()
  const starts = gate()
  replies.push({
    open: true,
    sse: [{ type: 'ping' }],
    later: { when: starts.opened, sse: [START] },
  })
  await cutShort(token, { stream: true, ...OFF })
  expect(await usageOf(token)).toMatchObject({ requests: 0, spent_usd: 0 })
  starts.open()
  const usage = await counted(token)
  expect(usage.spent_usd).toBeCloseTo(INPUT_USD + OUT, 9)
  expect(usage).toMatchObject({ tokens: { input: 1000, output: 1 } })

  // a JSON answer the agent hangs up on in the middle is read to its end: its usage, exactly
  const json = await openRun()
  const ends = gate()
  const tail = '"}],"usage":{"input_tokens":1000,"output_tokens":2000}}'
  replies.push({
    slow: {
      head: `{"content":[{"type":"text","text":"${'a'.repeat(5000)}`,
      tail,
      when: ends.opened,
    },
  })
  await cutShort(json, { max_tokens: 32_000 })
  expect((await usageOf(json)).requests).toBe(0)
  ends.open()
  // 1000×2 + 2000×10, per million
  expect(await counted(json)).toMatchObject({
    requests: 1,
    spent_usd: 0.022,
    tokens: { input: 1000, output: 2000 },
  })

  // hung up before a JSON answer began: counted when it comes, as it is
  const early = await openRun()
  const begins = gate()
  replies.push({
    hold: begins.opened,
    json: { usage: { input_tokens: 1000, output_tokens: 2000 } },
  })
  await leaveEarly(early, {})
  begins.open()
  expect(await counted(early)).toMatchObject({ requests: 1, spent_usd: 0.022 })
})

it('charges a stream that never says what it took in every byte of the request at the price it asked for', async () => {
  // no usage within the time the gateway reads on: every byte of the request a token
  const charge = async (body: Record<string, unknown>) => {
    const token = await openRun({}, hasty)
    replies.push({ open: true, sse: [{ type: 'ping' }] })
    await cutShort(token, { stream: true, pad: 'x'.repeat(200_000), ...OFF, ...body }, hasty)
    const bytes = seen.at(-1)?.body.length ?? 0
    const usage = await counted(token, hasty)
    expect(usage.tokens).toMatchObject({ input: bytes, output: 0 })
    return (usage.spent_usd / bytes) * 1e6
  }
  // nothing to cache: the input price ($2/M); a 5-minute breakpoint: its write ($2.5/M); an
  // hour-long one: its write ($4/M)
  expect(await charge({})).toBeCloseTo(2, 3)
  const system = (cache_control: unknown) => ({
    system: [{ type: 'text', text: 'x', cache_control }],
  })
  expect(await charge(system({ type: 'ephemeral' }))).toBeCloseTo(2.5, 3)
  expect(await charge(system({ type: 'ephemeral', ttl: '1h' }))).toBeCloseTo(4, 3)
  // it may think: beside it, the most it can have written in that time
  const token = await openRun({}, hasty)
  const since = Date.now()
  replies.push({ open: true, sse: [{ type: 'ping' }] })
  await cutShort(token, { stream: true }, hasty)
  byTime((await counted(token, hasty)).tokens.output, START_WAIT_MS, since)
  // a string that only says so is taken for the dearer case, never the cheaper
  expect(
    gw.inputFields(Buffer.from(JSON.stringify({ text: '"cache_control" "ttl":"1h"' }))),
  ).toEqual(['input', 'cache_read'])
  expect(gw.inputFields(Buffer.from('{"a":"cache_control"}'))).toHaveLength(3)
})

it('closing a run ends its calls in flight and counts them before the report is made', async () => {
  const close = (token: string, at = hasty) =>
    fetch(`${at}/admin/runs/${token}`, { method: 'DELETE' }).then(
      (r) => r.json() as Promise<GatewayUsage>,
    )
  const never = gate()
  // the agent fired a stream and left; the factory closes the run. The answer does not begin
  // in the time closing waits: the call is ended, the request's bytes are its input
  const gone = await openRun({}, hasty)
  replies.push({ hold: never.opened, sse: [START, TEXT, ...DONE] })
  await leaveEarly(gone, { stream: true, pad: 'x'.repeat(100_000), ...OFF }, hasty)
  const bytes = seen.at(-1)?.body.length ?? 0
  const report_ = await close(gone)
  expect(report_).toMatchObject({ requests: 1, tokens: { input: bytes, output: 0 } })
  expect(report_.spent_usd).toBeCloseTo((bytes * 2) / 1e6, 6)
  // a JSON answer that does not come in that time may be written already: the request's bytes
  // as input, and the most a model writes in the time the call had
  const json = await openRun({}, hasty)
  const since = Date.now()
  replies.push({
    hold: never.opened,
    json: { usage: { input_tokens: 100_000, output_tokens: 5000 } },
  })
  await leaveEarly(json, { ...OFF }, hasty)
  const sent = seen.at(-1)?.body.length ?? 0
  const reserved = await close(json)
  expect(reserved).toMatchObject({ requests: 1, tokens: { input: sent } })
  byTime(reserved.tokens.output, CLOSE_GRACE_MS, since)
  expect(reserved.spent_usd).toBeCloseTo((sent * 2 + reserved.tokens.output * 10) / 1e6, 6)
  // one that ends while closing waits is counted as it is, and the report waits for it
  const soon = await openRun()
  const answers = gate()
  const before = seen.length
  replies.push({
    hold: answers.opened,
    json: { usage: { input_tokens: 1000, output_tokens: 2000 } },
  })
  const pending = ask(soon)
  await eventually(() => seen.length).toBeGreaterThan(before)
  const closing = close(soon, base)
  answers.open()
  expect(await closing).toMatchObject({ requests: 1, spent_usd: 0.022 })
  expect((await pending).status).toBe(200)
  // a stream under way with the agent still there: ended, charged as one cut off (it may
  // think: what it took in, and the most it can have written in its time), and the agent's
  // connection ends
  const live = await openRun({}, hasty)
  const began = Date.now()
  replies.push({ open: true, sse: [START, TEXT] })
  const res = await ask(live, { stream: true }, undefined, hasty)
  const reader = res.body?.getReader()
  await reader?.read()
  const cut = await close(live)
  byTime(cut.tokens.output, CLOSE_GRACE_MS, began)
  expect(cut.spent_usd).toBeCloseTo(INPUT_USD + cut.tokens.output * OUT, 9)
  await expect(
    (async () => {
      while (!(await reader?.read())?.done);
    })(),
  ).rejects.toThrow()
  // what the model API sends afterwards changes nothing: the report kept is the one given
  never.open()
  await sleep(50)
  expect(await usageOf(gone, hasty)).toEqual(report_)
  expect(await usageOf(json, hasty)).toEqual(reserved)
  expect(await usageOf(live, hasty)).toEqual(cut)
})

it('a request whose body is still coming when its run is closed goes nowhere', async () => {
  const token = await openRun()
  const before = seen.length
  const body = bodyOf({ pad: 'x'.repeat(1000) })
  // its head and the first bytes of its body, then nothing
  const socket = net.connect(port, '127.0.0.1')
  let got = ''
  const answered = new Promise<string>((resolve) => {
    socket.on('data', (c) => {
      got += c
      socket.destroy()
    })
    socket.on('close', () => resolve(got))
    socket.on('error', () => {})
  })
  socket.write(
    `POST /v1/messages HTTP/1.1\r\nhost: gateway\r\nx-api-key: ${token}\r\ncontent-length: ${body.length}\r\n\r\n${body.slice(0, 10)}`,
  )
  // the run is closed, and only then does the rest of the body come
  const closed = await (await fetch(`${base}/admin/runs/${token}`, { method: 'DELETE' })).json()
  socket.write(body.slice(10))
  expect(await answered).toMatch(/^HTTP\/1\.1 401 /)
  // nothing went upstream in the run's name, and its report is the one it was closed with
  await sleep(50)
  expect(seen.length).toBe(before)
  expect(await usageOf(token)).toEqual(closed)
  // the same when the run ran out of its time while the body came
  const brief = await openRun({ ttl_s: 0.1 })
  const late = await stalled(brief, body.length)
  await sleep(150)
  late.socket.write(body.slice(1))
  expect(await late.status).toBe(401)
  expect(seen.length).toBe(before)
})

it('cuts an answer that is larger, decoded, than it passes on, and charges it as one cut off', async () => {
  // 3 MB of JSON in a few kilobytes of gzip; the gateway under test passes on 1 MB of an answer
  const token = await openRun()
  replies.push({ gzip: gzipSync(Buffer.from(`{"content":"${' '.repeat(3 * MB)}"}`)) })
  let relayed = 0
  const res = await ask(token, { ...OFF })
  expect(res.status).toBe(200)
  await (async () => {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>)
      relayed += chunk.length
  })().catch(() => undefined)
  expect(relayed).toBeLessThanOrEqual(MB)
  const usage = await counted(token)
  expect(usage.spent_usd).toBeGreaterThan(0)
  expect(log.join('\n')).toContain('for an answer cut off before its usage')
  // one within the limit is passed on whole, decoded
  replies.push({ gzip: gzipSync(Buffer.from(JSON.stringify({ usage: { output_tokens: 7 } }))) })
  expect(await (await ask(token)).json()).toEqual({ usage: { output_tokens: 7 } })
  // a call that is not billed is cut the same way
  replies.push({ gzip: gzipSync(Buffer.alloc(3 * MB, 0x20)) })
  const models = await fetch(`${base}/v1/models`, { headers: { 'x-api-key': token } })
  let listed = 0
  await (async () => {
    for await (const chunk of models.body as unknown as AsyncIterable<Uint8Array>)
      listed += chunk.length
  })().catch(() => undefined)
  expect(listed).toBeLessThanOrEqual(MB)
})

it('refuses a body that is not UTF-8, before parsing it', async () => {
  const token = await openRun()
  const before = seen.length
  for (const bad of [Buffer.alloc(1000, 0xff), Buffer.from([0x22, 0xed, 0xa0, 0x80, 0x22])]) {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': token },
      body: bad,
    })
    expect(res.status).toBe(400)
    expect(await message(res)).toBe('gateway: body is not UTF-8')
  }
  expect(seen.length).toBe(before)
  expect((await ask(token, { messages: [{ role: 'user', content: 'žluťoučký 🐎' }] })).status).toBe(
    200,
  )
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
const stalled = (token: string, length: number, at = port) =>
  new Promise<{ socket: net.Socket; status: Promise<number> }>((resolve) => {
    const socket = net.connect(at, '127.0.0.1', () => {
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

/**
 * What the gateway says it has of a run right now: its requests in flight and the bytes of their
 * bodies it holds. A test that sets up bodies over other connections waits for these before it
 * sends the request that is to be refused: a body holds room only once the gateway has read it,
 * and a contender whose bytes come beside the rest of a body that is still coming can be the one
 * that is served, the other the one refused.
 */
const holds = async (token: string, at = base) => {
  const { in_flight, held_bytes } = await usageOf(token, at)
  return { in_flight, held_bytes }
}

it('refuses more requests in flight than a run may have, before reading their bodies', async () => {
  const token = await openRun({ max_parallel: 2 })
  const open: { socket: net.Socket }[] = []
  try {
    for (let i = 0; i < 4; i++) open.push(await stalled(token, 100, port))
    // four requests whose bodies do not come: a byte of each is all the gateway has
    await eventually(() => holds(token)).toEqual({ in_flight: 4, held_bytes: 4 })
    // the fifth is answered though its body never comes
    const fifth = await stalled(token, 100, port)
    open.push(fifth)
    expect(await fifth.status).toBe(429)
    const res = await ask(token)
    expect(res.status).toBe(429)
    expect(res.headers.get('x-should-retry')).toBe('true')
    expect(await message(res)).toBe('gateway: more than 4 requests in flight')
    // another run is served meanwhile
    expect((await ask(await openRun())).status).toBe(200)
  } finally {
    for (const h of open) h.socket.destroy()
  }
  // the room is back when the gateway has seen them go
  await eventually(() => holds(token)).toEqual({ in_flight: 0, held_bytes: 0 })
  expect((await ask(token)).status).toBe(200)
  // a run with the default cap is not held up by the calls an agent makes side by side
  const wide = await openRun()
  const many = await Promise.all(Array.from({ length: 8 }, () => ask(wide)))
  expect(many.map((r) => r.status)).toEqual(Array(8).fill(200))
})

/** a request of which `sent` bytes of a body of `declared` came, and no more */
const partial = (token: string, declared: number, sent: number, at = port) =>
  new Promise<{ socket: net.Socket; status: Promise<number> }>((resolve) => {
    const socket = net.connect(at, '127.0.0.1', () => {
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
  const [a, b, c, d] = [await openRun(), await openRun(), await openRun(), await openRun()]
  const big = { pad: 'x'.repeat(0.8 * MB) }
  const open: { socket: net.Socket }[] = []
  // `bytes` of a body of 1 MB come for a run, and the gateway has them all before the test goes on
  const part = async (token: string, bytes: number, in_flight: number, held_bytes: number) => {
    open.push(await partial(token, MB, bytes, port))
    await eventually(() => holds(token)).toEqual({ in_flight, held_bytes })
  }
  const [half, less, most] = [500_000, 400_000, 900_000]
  try {
    // larger than any body may be: refused by its declared length alone
    expect(await (await stalled(a, MB + 1, port)).status).toBe(413)
    // one run: 1 MB of its bodies at once, however many they are
    await part(a, half, 1, half)
    await part(a, less, 2, half + less)
    const res = await ask(a, big)
    expect(res.status).toBe(429)
    expect(res.headers.get('x-should-retry')).toBe('true')
    // all runs: 3 MB
    await part(b, most, 1, most)
    await part(d, most, 1, most)
    const busy = await ask(c, big)
    expect(busy.status).toBe(503)
    expect(busy.headers.get('x-should-retry')).toBe('true')
    // the bodies that were held are held still: none of them was the one refused
    expect(await Promise.all([a, b, d].map((t) => holds(t)))).toEqual([
      { in_flight: 2, held_bytes: half + less },
      { in_flight: 1, held_bytes: most },
      { in_flight: 1, held_bytes: most },
    ])
    // small requests still pass
    expect((await ask(c)).status).toBe(200)
  } finally {
    for (const h of open) h.socket.destroy()
  }
  // and the room comes back when the gateway has seen the bodies go
  for (const token of [a, b, d])
    await eventually(() => holds(token)).toEqual({ in_flight: 0, held_bytes: 0 })
  expect((await ask(c, big)).status).toBe(200)
  expect((await ask(a, big)).status).toBe(200)
})

it('of a body and one whose bytes come beside the last of it, one is refused, never both, and never is more held than may be', async () => {
  // Two runs hold 0.9 MB each, a third 0.3 MB of a body that is still coming. The bytes of a
  // fourth run's body (0.8 MB) and the rest of the third's come by turns: all runs together may
  // hold 3 MB, so one of the two is refused, whichever comes to the limit, and the other is whole.
  const [a, b, c, d] = [await openRun(), await openRun(), await openRun(), await openRun()]
  const open: net.Socket[] = []
  const answer = (socket: net.Socket) =>
    new Promise<number>((answered) => {
      socket.once('data', (x) => answered(Number(/^HTTP\/1\.1 (\d+)/.exec(String(x))?.[1])))
      socket.once('close', () => answered(0))
      socket.on('error', () => {})
    })
  try {
    for (const token of [a, b]) {
      open.push((await partial(token, MB, 900_000, port)).socket)
      await eventually(() => holds(token)).toEqual({ in_flight: 1, held_bytes: 900_000 })
    }
    const coming = (await partial(d, MB, 300_000, port)).socket
    open.push(coming)
    await eventually(() => holds(d)).toEqual({ in_flight: 1, held_bytes: 300_000 })
    const body = bodyOf({ pad: 'x'.repeat(800_000) })
    const contender = net.connect(port, '127.0.0.1')
    open.push(contender)
    const [served, held] = [answer(contender), answer(coming)]
    contender.write(
      `POST /v1/messages HTTP/1.1\r\nhost: gateway\r\nx-api-key: ${c}\r\ncontent-length: ${body.length}\r\n\r\n`,
    )
    const piece = Math.ceil(body.length / 20)
    for (let i = 0; i < 20; i++) {
      contender.write(body.slice(i * piece, (i + 1) * piece))
      coming.write('x'.repeat(30_000))
      await sleep(2)
    }
    // The contender is answered either way. Refused: the held body is whole and held. Served:
    // the held body was the one refused, unless the contender had gone on to the model API
    // before the rest of it came. Never are both refused.
    const contended = await served
    expect([200, 503]).toContain(contended)
    if (contended === 503)
      await eventually(() => holds(d)).toEqual({ in_flight: 1, held_bytes: 900_000 })
    else expect([503, 'held']).toContain(await Promise.race([held, sleep(200).then(() => 'held')]))
    // and at no time was more held than may be
    const all = await Promise.all([a, b, c, d].map((t) => holds(t)))
    expect(all.reduce((sum, h) => sum + (h.held_bytes ?? 0), 0)).toBeLessThanOrEqual(3 * MB)
  } finally {
    for (const socket of open) socket.destroy()
  }
  for (const token of [a, b, c, d])
    await eventually(() => holds(token)).toEqual({ in_flight: 0, held_bytes: 0 })
})

it('a body that is declared and does not come holds no room, and is given up after its time', async () => {
  // a gateway of its own: nothing another test left is held in it, and nothing of this one after
  const own = await listen(
    gw.createGateway({
      upstream: `http://127.0.0.1:${upstreamPort}`,
      key: 'REAL-KEY',
      log: () => {},
      maxBody: MB,
      bodyDeadlineMs: BODY_DEADLINE_MS,
    }),
  )
  const at = `http://127.0.0.1:${own}`
  const [a, b, c] = [await openRun({}, at), await openRun({}, at), await openRun({}, at)]
  const usage = async (token: string) =>
    (await (await fetch(`${at}/admin/runs/${token}`)).json()) as GatewayUsage
  // two runs each say 1 MB is coming and send one byte
  const started = Date.now()
  const slow = [
    await stalled(a, MB, own),
    await stalled(a, MB, own),
    await stalled(b, MB, own),
    await stalled(b, MB, own),
  ]
  try {
    const big = { pad: 'x'.repeat(0.9 * MB) }
    expect((await ask(c, big, undefined, at)).status).toBe(200)
    expect((await ask(a, big, undefined, at)).status).toBe(200)
    // each is answered once its time is over (not node's own five minutes), and its connection ended
    expect(await Promise.all(slow.map((s) => s.status))).toEqual([408, 408, 408, 408])
    expect(Date.now() - started).toBeGreaterThanOrEqual(BODY_DEADLINE_MS - 50)
    expect(Date.now() - started).toBeLessThan(30_000)
    await eventually(async () =>
      slow.every((s) => s.socket.destroyed || s.socket.readableEnded),
    ).toBe(true)
    expect((await usage(a)).reasons['the body did not come in time']).toBe(2)
  } finally {
    for (const s of slow) s.socket.destroy()
  }
  // a body that trickles in is given up as well: the time is for the whole of it
  const trickle = await stalled(c, 1000, own)
  const drip = setInterval(() => trickle.socket.write('x'), 100)
  try {
    expect(await trickle.status).toBe(408)
  } finally {
    clearInterval(drip)
    trickle.socket.destroy()
  }
}, 60_000)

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
  // not for ever: on a gateway that keeps a report for a moment only
  const own = `http://127.0.0.1:${await listen(
    gw.createGateway({ upstream: base, key: 'REAL-KEY', log: () => {}, closedKeptMs: 100 }),
  )}`
  const short = await openRun({}, own)
  const closeShort = () =>
    fetch(`${own}/admin/runs/${short}`, { method: 'DELETE' }).then((r) => r.status)
  expect(await closeShort()).toBe(200)
  await eventually(closeShort).toBe(404)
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

/** the gateway as it is started in its container: its own process, with a heap limit */
async function started(heap_mb: number, env: Record<string, string> = {}) {
  const free = http.createServer()
  const at = await listen(free)
  await new Promise((r) => free.close(r))
  const child = spawn(process.execPath, [`--max-old-space-size=${heap_mb}`, script.pathname], {
    env: {
      PATH: process.env.PATH,
      ANTHROPIC_API_KEY: 'REAL-KEY',
      TILLER_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
      PORT: String(at),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  const state: { exited?: string; stderr: string } = { stderr: '' }
  child.stderr?.on('data', (c) => {
    state.stderr += c
  })
  const exit = new Promise<void>((r) =>
    child.on('exit', (code, signal) => {
      state.exited = `${code} ${signal}`
      r()
    }),
  )
  await Promise.race([new Promise((r) => child.stdout?.once('data', r)), exit])
  return { own: `http://127.0.0.1:${at}`, state }
}
const statusOf = (own: string, t: string, body: string | Buffer) =>
  fetch(`${own}/v1/messages`, { method: 'POST', headers: { 'x-api-key': t }, body }).then(
    async (r) => {
      await r.text()
      return r.status
    },
    (e: Error) => `failed: ${e.message}`,
  )

/** a request all of whose body has come but the last byte; `finish` sends that and says how it was answered */
const allButTheEnd = (at: number, token: string, body: string) =>
  new Promise<{ finish(): Promise<number> }>((resolve) => {
    const bytes = Buffer.from(body)
    const socket = net.connect(at, '127.0.0.1', () => {
      socket.write(
        `POST /v1/messages HTTP/1.1\r\nhost: gateway\r\nx-api-key: ${token}\r\ncontent-length: ${bytes.length}\r\n\r\n`,
      )
      socket.write(bytes.subarray(0, -1), () => resolve({ finish }))
    })
    const status = new Promise<number>((answered) => {
      socket.once('data', (c) => answered(Number(/^HTTP\/1\.1 (\d+)/.exec(String(c))?.[1])))
      socket.once('close', () => answered(0))
    })
    socket.on('error', () => {})
    const finish = () => {
      socket.write(bytes.subarray(-1))
      return status.finally(() => socket.destroy())
    }
  })

it('under its heap limit the gateway refuses or serves the largest bodies, and lives on', async () => {
  const { own, state } = await started(gatewayMemory(16).heap_mb)
  // runs that outlast the test however slow the machine is
  const long = { ttl_s: 3600 }
  const tokens = [await openRun(long, own), await openRun(long, own), await openRun(long, own)]
  const [token] = tokens as [string, ...string[]]
  const status = (t: string, body: string | Buffer) => statusOf(own, t, body)
  const start = '{"model":"claude-sonnet-5-5","max_tokens":1,"messages":['
  // as large as a body may be, all of it values: refused while it comes
  const room = gw.MAX_BODY - start.length - 4
  expect(await status(token, `${start}${'{},'.repeat(Math.floor(room / 3))}{}]}`)).toBe(413)
  // as large as a body may be, none of it UTF-8: refused before it is decoded
  expect(await status(token, Buffer.alloc(gw.MAX_BODY, 0xff))).toBe(400)
  // as large as a body may be and with as many values as one may have, the text of it not
  // Latin-1 (it takes two bytes a character in memory): as many at once as are held at once,
  // again and again, then eight of one run
  const values = '{},'.repeat(gw.MAX_VALUES / 2 - 10)
  const dense = (bytes: number) =>
    `${start}${values}{"role":"user","content":"ж${'x'.repeat(bytes - start.length - values.length - 40)}"}]}`
  const full = dense(gw.MAX_BODY)
  for (let round = 0; round < 3; round++)
    expect(await Promise.all(tokens.map((t) => status(t, full)))).toEqual([200, 200, 200])
  const eighth = dense(gw.MAX_BODY / 8)
  expect(await Promise.all(Array.from({ length: 8 }, () => status(token, eighth)))).toEqual(
    Array(8).fill(200),
  )
  // Beyond what is held at once a body is refused, to come again. Three are held: all of each
  // but its last byte has come, and the gateway says it has them before the fourth is sent.
  const fourth = await openRun(long, own)
  const most = Buffer.byteLength(full) - 1
  const held = await Promise.all(
    tokens.map((t) => allButTheEnd(Number(new URL(own).port), t, full)),
  )
  try {
    for (const t of tokens)
      await eventually(() => holds(t, own)).toEqual({ in_flight: 1, held_bytes: most })
    expect(await status(fourth, full)).toBe(503)
  } finally {
    // each of the three ends and is served
    expect(await Promise.all(held.map((h) => h.finish()))).toEqual([200, 200, 200])
  }
  for (const t of tokens)
    await eventually(() => holds(t, own)).toEqual({ in_flight: 0, held_bytes: 0 })
  expect(await status(fourth, full)).toBe(200)
  expect(state.exited).toBeUndefined()
  expect((await fetch(`${own}/healthz`)).status).toBe(200)
}, 300_000)

it('with the largest body it can be set to, the gateway asks for the heap that takes it, and takes it', async () => {
  // 32 MB bodies on the heap of 16 MB ones: it does not start
  const small = await started(gatewayMemory(16).heap_mb, { TILLER_MAX_BODY_MB: '32' })
  expect(small.state.exited).toBe('1 null')
  expect(small.state.stderr).toContain('bodies of 32 MB need a heap of 256 MB, this one has 128 MB')
  // on the heap the factory gives it for that setting: 32 MB of bytes that are no UTF-8, each of
  // which would be a character of two bytes three times over, are refused; so are 32 MB of values
  expect(gatewayMemory(32)).toEqual({ heap_mb: 256, memory_mb: 1536 })
  const { own, state } = await started(256, { TILLER_MAX_BODY_MB: '32' })
  const token = await openRun({}, own)
  expect(await statusOf(own, token, Buffer.alloc(32 * MB, 0xff))).toBe(400)
  const surrogates = Buffer.alloc(32 * MB - 2, Buffer.from([0xed, 0xa0, 0x80]))
  expect(await statusOf(own, token, surrogates)).toBe(400)
  expect(await statusOf(own, token, `{"messages":[${'{},'.repeat(10 * MB)}{}]}`)).toBe(413)
  expect(
    await statusOf(own, token, '{"model":"claude-sonnet-5-5","max_tokens":1,"messages":[]}'),
  ).toBe(200)
  expect(state.exited).toBeUndefined()
}, 300_000)

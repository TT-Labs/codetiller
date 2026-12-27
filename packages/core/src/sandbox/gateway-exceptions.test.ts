import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { Duplex, Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from 'vitest'
import { type GatewayUsage, gatewayMemory } from './gateway.js'
import { PRICES } from './prices.js'

// An exception while a request is served ends that request and nothing else: the gateway holds
// every run's key and count in memory, the registry proxy every install's grant. In this process
// their servers run without the scripts' own last line, so what a guard misses is seen here; the
// scripts as they ship are started as processes of their own.
const gatewayScript = new URL('../../../../images/gateway/gateway.ts', import.meta.url)
const registryScript = new URL('../../../../images/gateway/registry.ts', import.meta.url)
interface GatewayModule {
  createGateway(o: {
    upstream: string
    key: string
    local?: string
    openai?: { key: string; upstream: string }
    log?: (m: string) => void
    admin?: (req: http.IncomingMessage) => boolean
    closeGraceMs?: number
  }): http.Server
}
interface RegistryModule {
  createRegistryProxy(o: {
    registries: Record<string, string>
    log?: (m: string) => void
    admin?: (req: http.IncomingMessage) => boolean
    now?: () => number
    maxRewrite?: number
  }): http.Server
  replacing(pieces: Iterable<Buffer>, pairs: [string, string][]): AsyncIterable<Buffer>
}
// a slow machine takes its time: no test here is decided by how long it runs
vi.setConfig({ testTimeout: 60_000 })

type Answered = (answer: http.IncomingMessage) => void
type Request = (options: http.RequestOptions, answered: Answered) => http.ClientRequest
const realRequest = http.request.bind(http) as Request
/** stands between a server under test and its upstream (the tests' own calls do not pass here) */
let between: ((real: Request, ...args: Parameters<Request>) => http.ClientRequest) | undefined
/** what the stand-in upstream answers; default: `{"ok":true}` with a usage */
let reply: ((res: http.ServerResponse) => void) | undefined
let seen: { url: string; headers: http.IncomingHttpHeaders }[] = []
/** exceptions nobody caught: each would have ended the process */
const uncaught: unknown[] = []
const onUncaught = (e: unknown) => uncaught.push(e)
const servers: http.Server[] = []
let logged: string[] = []
let gw: GatewayModule
let reg: RegistryModule
let upstreamUrl: string
let base: string

const listen = async (s: http.Server | net.Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
}
const serve = (s: http.Server) => {
  servers.push(s)
  return listen(s)
}
const gatewayAt = (upstream: string, more: object = {}) =>
  gw.createGateway({
    upstream,
    key: 'REAL-KEY',
    local: `${upstream}/v1`,
    openai: { key: 'OPENAI-KEY', upstream },
    log: (m) => logged.push(m),
    ...more,
  })

beforeAll(async () => {
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUncaught)
  gw = (await import(/* @vite-ignore */ gatewayScript.href)) as GatewayModule
  reg = (await import(/* @vite-ignore */ registryScript.href)) as RegistryModule
  vi.spyOn(http, 'request').mockImplementation(((...args: Parameters<Request>) =>
    between ? between(realRequest, ...args) : realRequest(...args)) as typeof http.request)
  upstreamUrl = await serve(
    http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        seen.push({ url: req.url ?? '', headers: req.headers })
        if (reply) return reply(res)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, usage: { input_tokens: 10, output_tokens: 10 } }))
      })
    }),
  )
  base = await serve(gatewayAt(upstreamUrl))
})
afterEach(() => {
  between = undefined
  reply = undefined
  seen = []
  logged = []
  expect(uncaught.splice(0)).toEqual([])
})
afterAll(() => {
  vi.restoreAllMocks()
  process.off('uncaughtException', onUncaught)
  process.off('unhandledRejection', onUncaught)
  for (const s of servers) {
    s.closeAllConnections()
    s.close()
  }
})

const MODEL = 'claude-sonnet-5-5'
let n = 0
const openRun = async (at: string, grant: object = {}) => {
  const token = `tiller-run-${String(++n).padStart(24, '0')}`
  const res = await fetch(`${at}/admin/runs`, {
    method: 'POST',
    body: JSON.stringify({
      token,
      label: `t${n}`,
      budget_usd: 1,
      models: [MODEL],
      prices: { [MODEL]: PRICES[MODEL] },
      ttl_s: 600,
      max_parallel: 1,
      ...grant,
    }),
  })
  expect(res.status).toBe(200)
  return token
}
const usageOf = async (at: string, token: string) =>
  (await (await fetch(`${at}/admin/runs/${token}`)).json()) as GatewayUsage
const BODY = { model: MODEL, max_tokens: 100, messages: [] }
const ask = (at: string, token: string, body: object = BODY) =>
  fetch(`${at}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': token },
    body: JSON.stringify(body),
  })
/** the status, or 'cut' for an answer that ended before its end */
const outcome = async (res: Promise<Response>) => {
  try {
    const r = await res
    await r.text()
    return r.status
  } catch {
    return 'cut'
  }
}
const boom = () => {
  throw new Error('SECRET of the agent')
}

interface Broken {
  what: string
  between?: typeof between
  reply?: typeof reply
  /** what the agent gets */
  gets: number | 'cut'
  /** calls of the run that were counted (and charged) */
  counted: number
}
const ANSWER_HEADERS_THROW: typeof between = (real, options, answered) =>
  real(options, (answer) => {
    Object.defineProperty(answer, 'headers', { get: boom })
    answered(answer)
  })
const cases: Broken[] = [
  {
    what: 'the request upstream cannot be made',
    between: boom,
    gets: 500,
    counted: 0,
  },
  {
    what: 'the request upstream cannot be sent',
    between: (real, ...args) => {
      const up = real(...args)
      up.end = boom
      return up
    },
    gets: 500,
    counted: 0,
  },
  {
    what: 'the answer callback throws',
    between: ANSWER_HEADERS_THROW,
    gets: 500,
    counted: 1,
  },
  {
    what: 'the answer callback throws for an answer that failed (not billed)',
    between: ANSWER_HEADERS_THROW,
    reply: (res) => res.writeHead(400).end('{}'),
    gets: 500,
    counted: 0,
  },
  {
    what: 'a chunk of the answer throws',
    between: (real, options, answered) =>
      real(options, (answer) => {
        answered(answer)
        answer.emit('data', Object.defineProperty({}, 'length', { get: boom }))
      }),
    gets: 'cut',
    counted: 1,
  },
  {
    what: 'the end of the answer throws',
    between: (real, options, answered) =>
      real(options, (answer) => {
        const { headers } = answer
        let reads = 0
        answered(answer)
        // read once more at the end, to tell what kind of 429 it was
        Object.defineProperty(answer, 'headers', { get: () => (reads++ ? headers : boom()) })
      }),
    reply: (res) => res.writeHead(429, { 'retry-after': '1' }).end('{}'),
    gets: 'cut',
    counted: 0,
  },
]
it.each(cases)('$what: that request ends, counted once, and the run goes on', async (c) => {
  const token = await openRun(base)
  between = c.between
  reply = c.reply
  expect(await outcome(ask(base, token))).toBe(c.gets)
  between = undefined
  reply = undefined
  // nothing of it is held any more
  await vi.waitFor(
    async () => expect(await usageOf(base, token)).toMatchObject({ in_flight: 0, held_bytes: 0 }),
    { timeout: 30_000 },
  )
  const after = await usageOf(base, token)
  expect(after.requests).toBe(c.counted)
  if (c.counted) expect(after.spent_usd).toBeGreaterThan(0)
  else expect(after.spent_usd).toBe(0)
  // its place is free again (the run may have one call at a time), and only once
  expect(await outcome(ask(base, token))).toBe(200)
  expect((await usageOf(base, token)).requests).toBe(c.counted + 1)
  // where it was thrown is logged, what it says is not: it may quote what the agent sent
  const line = logged.find((l) => l.startsWith('failed '))
  expect(line).toMatch(/^failed \[t\d+\]: Error at /)
  expect(logged.join('\n')).not.toContain('SECRET')
})

it('a throw in the handler before a run is known is a 500, also in an admin call', async () => {
  const at = await serve(gatewayAt(upstreamUrl, { admin: boom }))
  expect(await outcome(fetch(`${at}/admin/runs`))).toBe(500)
  expect(await outcome(fetch(`${at}/healthz`))).toBe(200)
})

it('a log that cannot be written changes nothing', async () => {
  const at = await serve(gatewayAt(upstreamUrl, { log: boom }))
  const token = await openRun(at)
  expect(await outcome(ask(at, token, { ...BODY, model: 'other' }))).toBe(403)
  expect(await outcome(ask(at, token))).toBe(200)
  expect(await usageOf(at, token)).toMatchObject({ requests: 1, refused: 1, in_flight: 0 })
})

it('a call that cannot be ended while its run is closed is charged, and the report is made', async () => {
  const at = await serve(gatewayAt(upstreamUrl, { closeGraceMs: 0 }))
  const token = await openRun(at)
  const upstreamHas = new Promise<void>((r) => {
    reply = () => r()
  })
  between = (real, ...args) => {
    const up = real(...args)
    const destroy = up.destroy.bind(up)
    let first = true
    up.destroy = (e) => {
      if (!first) return destroy(e)
      first = false
      return boom()
    }
    return up
  }
  const asked = outcome(ask(at, token))
  await upstreamHas
  const closed = await fetch(`${at}/admin/runs/${token}`, { method: 'DELETE' })
  expect(closed.status).toBe(200)
  const report = (await closed.json()) as GatewayUsage
  expect(report.requests).toBe(1)
  expect(report.spent_usd).toBeGreaterThan(0)
  expect(await asked).toBe(500)
})

it('an answer that stops being HTTP after it began is charged for what came', async () => {
  const start = { type: 'message_start', message: { usage: { input_tokens: 1000 } } }
  const event = `event: message_start\ndata: ${JSON.stringify(start)}\n\n`
  let derail = () => {}
  const broken = net.createServer((socket) => {
    socket.on('error', () => {})
    derail = () => void socket.write('no chunk\r\n')
    socket.once('data', () =>
      socket.write(
        `HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n${event.length.toString(16)}\r\n${event}\r\n`,
      ),
    )
  })
  const at = await serve(gatewayAt(await listen(broken)))
  onTestFinished(() => void broken.close())
  const token = await openRun(at)
  const res = await ask(at, token, { ...BODY, stream: true })
  const reader = res.body?.getReader()
  expect((await reader?.read())?.done).toBe(false)
  derail()
  await expect(reader?.read()).rejects.toThrow()
  await vi.waitFor(async () => expect((await usageOf(at, token)).in_flight).toBe(0), {
    timeout: 30_000,
  })
  const usage = await usageOf(at, token)
  expect(usage.requests).toBe(1)
  expect(usage.tokens.input).toBe(1000)
})

it('a client that is gone before CONNECT or an upgrade is refused ends nothing', async () => {
  const gone = () =>
    new Duplex({
      read() {},
      write(_c, _e, done) {
        done(Object.assign(new Error('gone'), { code: 'ECONNRESET' }))
      },
    })
  const registry = reg.createRegistryProxy({ registries: { npm: upstreamUrl }, log: () => {} })
  for (const [server, event] of [
    [gatewayAt(upstreamUrl), 'connect'],
    [gatewayAt(upstreamUrl), 'upgrade'],
    [registry, 'connect'],
  ] as const) {
    const socket = gone()
    const closed = new Promise((r) => socket.once('close', r))
    server.emit(event, {}, socket)
    await closed
  }
})

it('passes on the headers Claude Code needs and none that choose an account or a connection', async () => {
  const token = await openRun(base)
  const passed = {
    accept: 'application/json',
    'content-type': 'application/json',
    'user-agent': 'claude-cli/2.1 (external, sdk-cli)',
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'claude-code-20250219,effort-2025-11-24',
    'anthropic-dangerous-direct-browser-access': 'true',
    'x-app': 'cli',
    'x-client-request-id': '1',
    'x-stainless-lang': 'js',
    'x-stainless-retry-count': '0',
    'x-stainless-helper-method': 'stream',
    'x-claude-code-session-id': 'c2b84d99',
    'x-claude-code-agent-id': 'a1',
  }
  const kept = {
    authorization: 'Bearer of-the-agent',
    'proxy-authorization': 'Basic x',
    'anthropic-workspace-id': 'w',
    'x-organization-uuid': 'o',
    'x-api-key': token,
    cookie: 'a=1',
    forwarded: 'for=1.1.1.1',
    'x-forwarded-for': '1.1.1.1',
    'x-odd': 'y',
    te: 'trailers',
    'x-stainless': 'no such family',
  }
  const status = await new Promise((resolve, reject) => {
    const req = realRequest(
      {
        host: '127.0.0.1',
        port: new URL(base).port,
        method: 'POST',
        path: '/v1/messages?beta=true',
        headers: { ...passed, ...kept },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify(BODY))
  })
  expect(status).toBe(200)
  const got = seen[0]?.headers ?? {}
  expect(got).toMatchObject(passed)
  expect(got['x-api-key']).toBe('REAL-KEY')
  // beside them only what the gateway says itself
  const own = ['host', 'x-api-key', 'content-length', 'accept-encoding', 'connection']
  expect(Object.keys(got).filter((h) => !(h in passed) && !own.includes(h))).toEqual([])
})

const registryAt = (more: object = {}) =>
  serve(
    reg.createRegistryProxy({
      registries: { npm: upstreamUrl },
      log: (m) => logged.push(m),
      ...more,
    }),
  )
it.each([
  ['the request upstream cannot be made', boom, 500],
  ['the answer callback throws', ANSWER_HEADERS_THROW, 500],
  [
    'a chunk of the answer throws',
    (real: Request, options: http.RequestOptions, answered: Answered) =>
      real(options, (answer) => {
        answered(answer)
        answer.emit('data', Object.defineProperty({}, 'length', { get: boom }))
      }),
    500,
  ],
] as const)('registry proxy: %s, and only that request ends', async (_what, how, status) => {
  const at = await registryAt()
  between = how
  expect(await outcome(fetch(`${at}/npm/p`))).toBe(status)
  between = undefined
  expect(await outcome(fetch(`${at}/npm/p`))).toBe(200)
  expect(logged.join('\n')).toMatch(/failed: Error at /)
  expect(logged.join('\n')).not.toContain('SECRET')
})

it('registry proxy: a throw in the handler and an odd grant are answered', async () => {
  expect(await outcome(fetch(`${await registryAt({ admin: boom })}/admin/installs`))).toBe(500)
  const at = await registryAt()
  const token = `tiller-install-${'0'.repeat(48)}`
  for (const go of [[{ toString: 1 }], [null], { length: 1 }]) {
    const res = fetch(`${at}/admin/installs`, {
      method: 'POST',
      body: JSON.stringify({ token, go }),
    })
    expect(await outcome(res)).toBe(400)
  }
})

/** one request as raw bytes; resolves to the status of its answer, undefined when none came */
const raw = (at: string, lines: string[], body = '') =>
  new Promise<number | undefined>((resolve) => {
    const socket = net.connect(Number(new URL(at).port), '127.0.0.1')
    let got = ''
    socket.on('data', (c) => {
      got += c
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      const status = /^HTTP\/1\.1 (\d+)/.exec(got)?.[1]
      resolve(status ? Number(status) : undefined)
    })
    const length = body ? [`content-length: ${Buffer.byteLength(body)}`] : []
    socket.write([...lines, 'connection: close', ...length, '', body].join('\r\n'))
  })

it('registry proxy: writes a host name into file URLs as it is, and refuses what is none', async () => {
  const at = await registryAt()
  reply = (res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ tarball: `${upstreamUrl}/p.tgz` }))
  }
  expect(await raw(at, ['GET /npm/p HTTP/1.1', "host: $'"])).toBe(400)
  expect(await raw(at, ['GET /npm/p HTTP/1.1', `host: ${'a'.repeat(300)}`])).toBe(400)
  expect(seen).toEqual([])
  expect(await (await fetch(`${at}/npm/p`)).json()).toEqual({ tarball: `${at}/npm/p.tgz` })
})

// throws outside any request when told to: what the scripts' last line is for
const PRELOAD = `data:text/javascript,${encodeURIComponent("process.on('SIGUSR2', () => { throw new TypeError('SEC' + 'RET') })")}`
/** a script as it ships, in a process of its own */
async function start(script: URL, env: Record<string, string>, flags: string[] = []) {
  const probe = net.createServer()
  const at = await listen(probe)
  await new Promise((r) => probe.close(r))
  const child = spawn(process.execPath, [...flags, '--import', PRELOAD, script.pathname], {
    env: { PATH: process.env.PATH, PORT: new URL(at).port, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const state = { out: '', exited: false }
  const exit = new Promise<void>((r) =>
    child.on('exit', () => {
      state.exited = true
      r()
    }),
  )
  onTestFinished(async () => {
    child.kill('SIGKILL')
    await exit
  })
  child.stderr.on('data', (c) => {
    state.out += c
  })
  child.stdout.on('data', (c) => {
    state.out += c
  })
  await Promise.race([new Promise((r) => child.stdout.once('data', r)), exit])
  expect(state).toMatchObject({ exited: false })
  return { at, child, state, exit }
}
// with the heap the factory gives it
const startGateway = () =>
  start(
    gatewayScript,
    {
      ANTHROPIC_API_KEY: 'REAL-KEY',
      TILLER_UPSTREAM: upstreamUrl,
      TILLER_LOCAL_UPSTREAM: `${upstreamUrl}/v1`,
      OPENAI_API_KEY: 'OPENAI-KEY',
      TILLER_OPENAI_UPSTREAM: upstreamUrl,
    },
    [`--max-old-space-size=${gatewayMemory().heap_mb}`],
  )

it('the gateway as it ships starts with any one model API, and says so when it has none', async () => {
  const local = await start(gatewayScript, { TILLER_LOCAL_UPSTREAM: `${upstreamUrl}/v1` }, [
    `--max-old-space-size=${gatewayMemory().heap_mb}`,
  ])
  const token = await openRun(local.at, { local: true })
  const chat = fetch(`${local.at}/local/v1/chat/completions`, {
    method: 'POST',
    headers: { 'x-api-key': token },
    body: JSON.stringify(BODY),
  })
  expect(await outcome(chat)).toBe(200)
  const none = spawnSync(process.execPath, [gatewayScript.pathname], {
    env: { PATH: process.env.PATH ?? '', ANTHROPIC_API_KEY: '' },
    encoding: 'utf8',
  })
  expect(none.status).toBe(1)
  expect(none.stderr).toContain('no model API to serve')
})

const ROUTES = [
  { path: 'POST /v1/messages', body: BODY, grant: {} },
  { path: 'POST /v1/messages/count_tokens', body: BODY, grant: {} },
  { path: 'POST /local/v1/chat/completions', body: BODY, grant: { local: true } },
  {
    path: 'POST /openai/v1/responses',
    body: { model: MODEL, input: 'hi' },
    grant: { openai: true },
  },
]
it('the gateway as it ships serves a Trailer header and refuses a model that is no string, on every route', async () => {
  const { at, state } = await startGateway()
  for (const { path, body, grant } of ROUTES) {
    const token = await openRun(at, grant)
    const head = [`${path} HTTP/1.1`, 'host: x', `x-api-key: ${token}`]
    expect(await raw(at, [...head, 'Trailer: x'], JSON.stringify(body)), path).toBe(200)
    for (const model of [{ toString: 1 }, { toString: {}, valueOf: 0 }, {}, [MODEL], 1, null])
      expect(await raw(at, head, JSON.stringify({ ...body, model })), path).toBe(400)
    expect(await usageOf(at, token), path).toMatchObject({ refused: 6, in_flight: 0 })
  }
  const token = await openRun(at)
  const list = ['GET /v1/models HTTP/1.1', 'host: x', `x-api-key: ${token}`, 'Trailer: x']
  expect(await raw(at, list)).toBe(200)
  expect(seen.every((s) => s.headers.trailer === undefined)).toBe(true)
  expect(state.exited).toBe(false)
})

it('an exception outside any request is logged, and both processes serve on with what they hold', async () => {
  const gateway = await startGateway()
  const token = await openRun(gateway.at)
  const proxy = await start(registryScript, {
    TILLER_REGISTRIES: JSON.stringify({ npm: upstreamUrl }),
  })
  for (const { child, state, exit } of [gateway, proxy]) {
    child.kill('SIGUSR2')
    const line = /exception outside a request: TypeError at /
    await Promise.race([
      vi.waitFor(() => expect(state.out).toMatch(line), { timeout: 30_000 }),
      exit,
    ])
    expect(state.exited).toBe(false)
    expect(state.out).toMatch(line)
    expect(state.out).not.toContain('SECRET')
  }
  expect(await outcome(ask(gateway.at, token))).toBe(200)
  expect(await outcome(fetch(`${proxy.at}/npm/p`))).toBe(200)
})

const MB = 1024 * 1024
/** answers with `head`, `mb` megabytes of text and `tail`, at the pace of whoever reads */
const large =
  (type: string, head: string, mb: number, tail: string) => (res: http.ServerResponse) => {
    const piece = Buffer.alloc(MB, 'x')
    function* pieces() {
      yield Buffer.from(head)
      for (let i = 0; i < mb; i++) yield piece
      yield Buffer.from(tail)
    }
    res.writeHead(200, { 'content-type': type })
    // a client that is cut off is not an error here
    pipeline(Readable.from(pieces()), res).catch(() => {})
  }
/** reads an answer without keeping it: its size, or 'cut' */
const sizeOf = async (asked: Promise<Response>) => {
  let size = 0
  try {
    for await (const c of (await asked).body ?? []) size += c.length
    return size
  } catch {
    return 'cut'
  }
}
it.each([
  { what: 'JSON', stream: false, mb: 30, calls: 6 },
  { what: 'streams of one long line', stream: true, mb: 30, calls: 6 },
])('large answers pass and are counted within the heap: $what', async ({ stream, mb, calls }) => {
  const { at, state } = await startGateway()
  const token = await openRun(at, { openai: true, max_parallel: calls, budget_usd: 1000 })
  const usage = JSON.stringify({ input_tokens: 1000, output_tokens: 500 })
  const [head, tail] = stream
    ? ['data: {"type":"response.completed","response":{"output":"', `","usage":${usage}}}\n\n`]
    : ['{"output":"', `","usage":${usage}}`]
  reply = large(stream ? 'text/event-stream' : 'application/json', head, mb, tail)
  const body = JSON.stringify({ model: MODEL, input: 'hi', stream })
  const sizes = await Promise.all(
    Array.from({ length: calls }, () =>
      sizeOf(
        fetch(`${at}/openai/v1/responses`, {
          method: 'POST',
          headers: { 'x-api-key': token },
          body,
        }),
      ),
    ),
  )
  expect(state.exited).toBe(false)
  expect(sizes).toEqual(sizes.map(() => mb * MB + head.length + tail.length))
  // what the answers said, not a reservation
  expect(await usageOf(at, token)).toMatchObject({
    requests: calls,
    tokens: { input: 1000 * calls, output: 500 * calls },
  })
})

it('a usage too long to be one is charged the reservation', async () => {
  const token = await openRun(base)
  reply = large('application/json', '{"usage":{"output_tokens":1,"pad":"', 1, '"}}')
  expect(await outcome(ask(base, token))).toBe(200)
  const after = await usageOf(base, token)
  expect(after.requests).toBe(1)
  // all of max_tokens written, at the least
  expect(after.spent_usd).toBeGreaterThan((100 * (PRICES[MODEL]?.output ?? 0)) / 1e6)
})

it('registry proxy: rewrites a document larger than its heap', async () => {
  const { at, state } = await start(
    registryScript,
    { TILLER_REGISTRIES: JSON.stringify({ npm: upstreamUrl }) },
    ['--max-old-space-size=48'],
  )
  const tail = `","tarball":"${upstreamUrl}/p.tgz"}`
  reply = large('application/json', '{"č":"', 60, tail)
  const size = await sizeOf(fetch(`${at}/npm/p`))
  expect(state.exited).toBe(false)
  // the one address in it, pointed back at the proxy
  const longer = `${at}/npm`.length - upstreamUrl.length
  expect(size).toBe(60 * MB + Buffer.byteLength('{"č":"') + tail.length + longer)
})

it('registry proxy: replaces an address however its bytes are split', async () => {
  const text = Buffer.from('é http://a/x http://a/p/y http://a http://b/ http://a/')
  const pairs: [string, string][] = [
    ['http://a/p/', 'P:'],
    ['http://a/', 'A:'],
    ['http://b/', 'http://a/'],
  ]
  for (const n of [1, 2, 7, text.length]) {
    const pieces = Array.from({ length: Math.ceil(text.length / n) }, (_, i) =>
      text.subarray(i * n, (i + 1) * n),
    )
    const out: Buffer[] = []
    for await (const c of reg.replacing(pieces, pairs)) out.push(c)
    expect(Buffer.concat(out).toString()).toBe('é A:x P:y http://a http://a/ A:')
  }
})

it('registry proxy: a held document counts until its client took it', async () => {
  const at = await registryAt({ maxRewrite: 32 * MB })
  const document = (mb: number) =>
    large('application/json', '{"a":"', mb, `","t":"${upstreamUrl}/p.tgz"}`)
  const last = async () => (await (await fetch(`${at}/npm/p`)).text()).slice(-60)
  // a client that reads the start of its answer and no more (the rest is far more than sockets take)
  reply = document(30)
  const slow = net.connect(Number(new URL(at).port), '127.0.0.1')
  onTestFinished(() => void slow.destroy())
  slow.on('error', () => {})
  slow.write('GET /npm/p HTTP/1.1\r\nhost: x\r\n\r\n')
  await new Promise<void>((r) =>
    slow.once('data', () => {
      slow.pause()
      r()
    }),
  )
  // beside it a second one is not held as well: it passes as it came
  reply = document(20)
  expect(await last()).toContain(`"${upstreamUrl}/p.tgz"`)
  slow.destroy()
  await expect.poll(last, { timeout: 30_000, interval: 50 }).toContain(`"${at}/npm/p.tgz"`)
})

it('registry proxy: a file cut off on the way ends the answer to the client', async () => {
  let cut = () => {}
  const broken = net.createServer((socket) => {
    socket.on('error', () => {})
    cut = () => void socket.destroy()
    socket.once('data', () =>
      socket.write(
        'HTTP/1.1 200 OK\r\ncontent-type: application/octet-stream\r\ncontent-length: 100\r\n\r\nstart',
      ),
    )
  })
  const at = await registryAt({ registries: { npm: await listen(broken) } })
  onTestFinished(() => void broken.close())
  const reader = (await fetch(`${at}/npm/p.tgz`)).body?.getReader()
  expect((await reader?.read())?.done).toBe(false)
  cut()
  await expect(reader?.read()).rejects.toThrow()
})

it('registry proxy: failures are logged so many times a minute', async () => {
  const at = await registryAt({ now: () => 0 })
  between = boom
  for (let i = 0; i < 70; i++) expect(await outcome(fetch(`${at}/npm/p`))).toBe(500)
  expect(logged.filter((l) => l.startsWith('failed: '))).toHaveLength(60)
})

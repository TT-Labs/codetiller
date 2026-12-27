import { type ChildProcess, spawn } from 'node:child_process'
import fs, { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GatewayUsage } from './gateway.js'
import { PRICES } from './prices.js'

// The real gateway as a process of its own, killed as the kernel kills one that is out of memory:
// nothing it would do at its end is done. The next one starts on the same directory.
const script = fileURLToPath(new URL('../../../../images/gateway/gateway.ts', import.meta.url))
const MODEL = 'claude-sonnet-5-5'

let dir: string
let state: string
let upstream: http.Server
/** model calls that reached the model API */
let calls = 0
/** the model API answers; false = it takes the call and says nothing */
let answers = true
const children: ChildProcess[] = []

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tiller-state-'))
  state = join(dir, 'runs')
  calls = 0
  answers = true
  upstream = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      calls++
      if (!answers) return
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ usage: { input_tokens: 1000, output_tokens: 1000 } }))
    })
  })
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(children.splice(0).map(kill))
  upstream.closeAllConnections()
  await new Promise((r) => upstream.close(r))
  rmSync(dir, { recursive: true, force: true })
})

const kill = (child: ChildProcess) =>
  new Promise<void>((r) => {
    if (child.exitCode !== null || child.signalCode !== null) return r()
    child.once('exit', () => r())
    child.kill('SIGKILL')
  })

const port = (s: http.Server) => (s.address() as AddressInfo).port
async function freePort() {
  const s = http.createServer()
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const free = port(s)
  await new Promise((r) => s.close(r))
  return free
}

async function start() {
  const at = await freePort()
  const child = spawn(process.execPath, ['--max-old-space-size=128', script], {
    env: {
      PATH: process.env.PATH,
      ANTHROPIC_API_KEY: 'sk-test',
      PORT: String(at),
      TILLER_UPSTREAM: `http://127.0.0.1:${port(upstream)}`,
      TILLER_STATE_DIR: state,
    },
  })
  children.push(child)
  let log = ''
  await new Promise<void>((r, reject) => {
    child.stdout?.on('data', (d) => {
      log += d
      if (/^gateway: :\d+ /m.test(log)) r()
    })
    child.stderr?.on('data', (d) => {
      log += d
    })
    child.once('exit', () => reject(new Error(`gateway ended: ${log}`)))
  })
  return { url: `http://127.0.0.1:${at}`, kill: () => kill(child), log: () => log }
}
type Gateway = Pick<Awaited<ReturnType<typeof start>>, 'url'>

let n = 0
async function openRun(gateway: Gateway, grant: Record<string, unknown> = {}) {
  const token = `tiller-run-${String(++n).padStart(24, '0')}`
  const res = await fetch(`${gateway.url}/admin/runs`, {
    method: 'POST',
    body: JSON.stringify({
      token,
      label: `run ${n}`,
      budget_usd: 1,
      models: [MODEL],
      prices: { [MODEL]: PRICES[MODEL] },
      ttl_s: 600,
      ...grant,
    }),
  })
  expect(res.status).toBe(200)
  return token
}
const call = (gateway: Gateway, token: string, max_tokens = 1000) =>
  fetch(`${gateway.url}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': token },
    body: JSON.stringify({ model: MODEL, max_tokens, messages: [] }),
  })
const admin = async (gateway: Gateway, token: string, method = 'GET') => {
  const res = await fetch(`${gateway.url}/admin/runs/${token}`, { method })
  return { status: res.status, usage: (await res.json()) as GatewayUsage }
}
const until = (what: () => boolean) => vi.waitFor(() => expect(what()).toBe(true), 5000)

/** what 1000 tokens in and 1000 out cost, and at least what 50,000 tokens out are held back for */
const price = PRICES[MODEL] as { input: number; output: number }
const ONE = (price.input + price.output) / 1000
const HELD = (50_000 * price.output) / 1e6

it('a restart keeps what a run spent and charges its calls in flight what was held back', async () => {
  const before = await start()
  const token = await openRun(before, { budget_usd: 10 })
  const idle = await openRun(before)
  expect((await call(before, token)).status).toBe(200)
  answers = false
  const cut = [call(before, token, 50_000), call(before, token, 50_000)].map((c) =>
    c.catch(() => 'cut'),
  )
  await until(() => calls === 3)
  await before.kill()
  expect(await Promise.all(cut)).toEqual(['cut', 'cut'])

  answers = true
  const after = await start()
  const { usage } = await admin(after, token)
  expect(usage.spent_usd).toBeGreaterThanOrEqual(ONE + 2 * HELD)
  expect(usage.spent_usd).toBeLessThan(ONE + 2 * HELD + 0.1)
  expect(usage).toMatchObject({ requests: 3, tokens: { input: 1000, output: 1000 } })
  expect(usage.models[MODEL]?.requests).toBe(3)
  expect(after.log()).toMatch(/run taken up again \[run \d+\]: .* for calls the restart cut off/)
  // another run is as it was, and both go on
  expect((await admin(after, idle)).usage).toMatchObject({ spent_usd: 0, requests: 0 })
  expect((await call(after, token)).status).toBe(200)
  expect((await admin(after, token)).usage.requests).toBe(4)
  // charged once, not again by the next restart
  const spent = (await admin(after, token)).usage.spent_usd
  await after.kill()
  expect((await admin(await start(), token)).usage.spent_usd).toBe(spent)
})

it('a run cannot pass its budget by way of restarts', async () => {
  let gateway = await start()
  const token = await openRun(gateway, { budget_usd: 2 * HELD })
  answers = false
  let status = 0
  for (let restarts = 0; restarts < 5 && status !== 402; restarts++) {
    const sent = calls
    const cut = call(gateway, token, 50_000).then(
      (r) => r.status,
      () => 0,
    )
    await Promise.race([cut, until(() => calls > sent)])
    await gateway.kill()
    status = await cut
    gateway = await start()
  }
  expect(status).toBe(402)
  expect(calls).toBe(2)
  expect((await admin(gateway, token)).usage.budget_hit).toBe(true)
}, 20_000)

it('a run that was closed stays closed, and its report is the same', async () => {
  const before = await start()
  const token = await openRun(before)
  await call(before, token)
  const { usage } = await admin(before, token, 'DELETE')
  await before.kill()
  const after = await start()
  expect((await call(after, token)).status).toBe(401)
  expect(await admin(after, token, 'DELETE')).toEqual({ status: 200, usage })
})

it('a run that was being closed is closed, with its call in flight charged', async () => {
  const before = await start()
  const token = await openRun(before)
  answers = false
  const cut = call(before, token, 50_000).catch(() => 'cut')
  await until(() => calls === 1)
  const closing = admin(before, token, 'DELETE').catch(() => 'cut')
  await until(() => readFileSync(join(state, 'gateway.jsonl'), 'utf8').includes('"closing"'))
  await before.kill()
  expect(await Promise.all([cut, closing])).toEqual(['cut', 'cut'])
  const after = await start()
  expect((await call(after, token)).status).toBe(401)
  expect((await admin(after, token)).usage.spent_usd).toBeGreaterThanOrEqual(HELD)
})

it('a run that ran out while the gateway was down is not served', async () => {
  const before = await start()
  const token = await openRun(before, { ttl_s: 1 })
  await before.kill()
  await new Promise((r) => setTimeout(r, 1000))
  expect((await call(await start(), token)).status).toBe(401)
  expect(calls).toBe(0)
})

it('a last line cut off is dropped; any other that does not read drops every run', async () => {
  const file = join(state, 'gateway.jsonl')
  let gateway = await start()
  const token = await openRun(gateway)
  await gateway.kill()
  const good = readFileSync(file, 'utf8')
  expect(statSync(file).mode & 0o777).toBe(0o600)
  writeFileSync(file, `${good}{"did":"hold","t":"${token}","id":1,"us`)
  gateway = await start()
  expect((await admin(gateway, token)).usage.spent_usd).toBe(0)
  await gateway.kill()
  for (const bad of [
    'not json',
    '{"did":"count"}',
    `{"did":"hold","t":"${token}","id":1,"model":"m","usd":-1}`,
    `{"did":"count","t":"${token}","count":{"spent_usd":"0"}}`,
    `{"did":"other","t":"${token}"}`,
  ]) {
    writeFileSync(file, `${good}${bad}\n`)
    gateway = await start()
    expect(gateway.log()).toContain('none is taken up')
    expect((await call(gateway, token)).status, bad).toBe(401)
    expect((await admin(gateway, token, 'DELETE')).status, bad).toBe(404)
    await gateway.kill()
  }
  expect(calls).toBe(0)
}, 30_000)

it('a directory that cannot be written ends the start', async () => {
  writeFileSync(state, 'a file')
  await expect(start()).rejects.toThrow('TILLER_STATE_DIR cannot be used')
})

it('a call that cannot be written down is not made', async () => {
  const { createGateway } = (await import(/* @vite-ignore */ script)) as {
    createGateway(o: Record<string, unknown>): http.Server
  }
  const server = createGateway({
    upstream: `http://127.0.0.1:${port(upstream)}`,
    key: 'sk-test',
    stateDir: state,
    log: () => {},
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    const gateway = { url: `http://127.0.0.1:${port(server)}` }
    const token = await openRun(gateway)
    const full = vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
      throw Object.assign(new Error('full'), { code: 'ENOSPC' })
    })
    expect((await call(gateway, token)).status).toBe(503)
    expect(calls).toBe(0)
    full.mockRestore()
    // nothing stays held back, and it is written down again
    expect((await call(gateway, token)).status).toBe(200)
    const { usage } = await admin(gateway, token)
    expect(usage).toMatchObject({ requests: 1, refused: 1 })
    expect(usage.spent_usd).toBeCloseTo(ONE, 6)
    expect(readFileSync(join(state, 'gateway.jsonl'), 'utf8')).toContain(`"spent_usd":${ONE}`)
  } finally {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
})

it('the file is written anew once it is large, with everything that is still of use', async () => {
  const { Journal } = (await import(
    /* @vite-ignore */ fileURLToPath(
      new URL('../../../../images/gateway/gateway-journal.ts', import.meta.url),
    )
  )) as {
    Journal: new (
      dir: string,
      state: () => object[],
      rewriteAt: number,
    ) => { append(r: object): void; read(): unknown[]; close(): void }
  }
  const kept = [{ kept: 1 }]
  const journal = new Journal(state, () => kept, 1000)
  for (let i = 0; i < 1000; i++) {
    journal.append({ i })
    expect(statSync(join(state, 'gateway.jsonl')).size).toBeLessThan(1100)
  }
  const read = journal.read()
  journal.close()
  expect(read[0]).toEqual({ kept: 1 })
  expect(read.at(-1)).toEqual({ i: 999 })
})

// The state as the gateway's own `Runs` writes it, in this process: each case ends it at one point
// by taking a copy of the file as it is then, which is what a kill leaves.
interface Runs {
  open: Map<string, { token: string; spent_usd: number }>
  add(run: unknown): void
  hold(run: unknown, model: string, usd: number): number
  counted(run: unknown, id: number): void
  close(run: unknown): Promise<unknown>
  reportOf(token: string): unknown
}
const file = () => join(state, 'gateway.jsonl')
async function runsOn() {
  const load = (name: string) =>
    import(
      /* @vite-ignore */ fileURLToPath(
        new URL(`../../../../images/gateway/${name}.ts`, import.meta.url),
      )
    )
  const { Runs, runFrom } = await load('gateway-runs')
  const runOf = (grant: unknown, at: number) =>
    runFrom(grant, at, { anthropic: true, local: false, openai: false })
  const make = (): Runs =>
    new Runs({ closeGraceMs: 0, closedKeptMs: 60_000 }, () => {}, runOf, state)
  const open = (runs: Runs) => {
    const token = `tiller-run-${String(++n).padStart(24, '0')}`
    const prices = { [MODEL]: PRICES[MODEL] }
    const run = runOf({ token, budget_usd: 5, models: [MODEL], prices, ttl_s: 600 }, Date.now())
    runs.add(run)
    return run as { token: string; open: Set<() => void> }
  }
  return { make, open }
}

it('a file written anew holds every reservation, run that is closing and report', async () => {
  const { make, open } = await runsOn()
  const runs = make()
  const [held, closing, closed] = [open(runs), open(runs), open(runs)]
  runs.hold(held, MODEL, 1)
  closing.open.add(() => {})
  await runs.close(closed)
  // while a call of it is in flight and its time to end is not over
  Object.assign(runs, { limits: { closeGraceMs: 60_000, closedKeptMs: 60_000 } })
  void runs.close(closing)
  ;(runs as unknown as { journal: { rewrite(): void } }).journal.rewrite()

  const after = make()
  expect(after.open.get(held.token)?.spent_usd).toBe(1)
  expect(after.open.has(closing.token)).toBe(false)
  expect(after.reportOf(closing.token)).toBeDefined()
  expect(after.reportOf(closed.token)).toMatchObject({ spent_usd: 0 })
  closing.open.clear()
})

it('runs that were closing stay so when the next process ends as it starts', async () => {
  const { make, open } = await runsOn()
  const runs = make()
  const all = [open(runs), open(runs), open(runs)]
  const lines = all.map((r) => JSON.stringify({ did: 'closing', t: r.token }))
  writeFileSync(file(), `${readFileSync(file(), 'utf8')}${lines.join('\n')}\n`)
  // what is there after each time the file was put in place, during the start
  const left: string[] = []
  const rename = fs.renameSync
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    rename(from, to)
    left.push(readFileSync(to, 'utf8'))
  })
  make()
  vi.restoreAllMocks()
  expect(left.length).toBeGreaterThan(0)
  for (const text of left) {
    writeFileSync(file(), text)
    const after = make()
    expect(all.filter((r) => after.open.has(r.token))).toEqual([])
  }
})

it('a run closed while the disk is full is written down as closed once there is room', async () => {
  const { make, open } = await runsOn()
  const runs = make()
  const run = open(runs)
  const append = fs.appendFileSync
  // half of a line is written, then there is no room
  const full = vi.spyOn(fs, 'appendFileSync').mockImplementation((to, data) => {
    append(to, String(data).slice(0, 20))
    throw Object.assign(new Error('full'), { code: 'ENOSPC' })
  })
  await runs.close(run)
  expect(full).toHaveBeenCalled()
  full.mockRestore()
  await vi.waitFor(() => expect(readFileSync(file(), 'utf8')).toContain('"closed"'), 5000)
  const after = make()
  expect(after.open.size).toBe(0)
  expect(after.reportOf(run.token)).toBeDefined()
})

it('the file is whole at every moment while it is written anew', async () => {
  const { make, open } = await runsOn()
  const runs = make()
  const run = open(runs)
  runs.hold(run, MODEL, 1)
  const append = fs.appendFileSync
  const seen: string[] = []
  vi.spyOn(fs, 'appendFileSync').mockImplementation((to, data) => {
    append(to, data as string)
    seen.push(readFileSync(file(), 'utf8'))
  })
  ;(runs as unknown as { journal: { rewrite(): void } }).journal.rewrite()
  vi.restoreAllMocks()
  expect(seen.length).toBeGreaterThan(1)
  for (const text of seen) expect(text).toContain('"hold"')
})

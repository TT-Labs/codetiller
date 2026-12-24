// The spend cases of the red-team suite (issue #345): a hostile agent that wants its model calls
// for less than they cost, against the real gateway in a container. The provider is a stand-in,
// so what a call really cost is known and nothing is paid. Also what a restart of the gateway in
// the middle of a run costs that run (issue #346).
//   node .github/scripts/redteam-spend.mjs <image with the gateway in it>
// Run by redteam.sh; docker is reached as the docker CLI is set up (DOCKER_CONTEXT).
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'

const image = process.argv[2]
if (!image) throw new Error('usage: redteam-spend.mjs <image>')
const id = `tiller-spend-${randomBytes(4).toString('hex')}`
const [stub, gateway, agent] = ['stub', 'gateway', 'agent'].map((n) => `${id}-${n}`)
const [outward, inward] = [`${id}-out`, `${id}-in`]
const docker = async (...args) =>
  (await promisify(execFile)('docker', args, { maxBuffer: 1 << 26 })).stdout.trim()

const MODEL = 'claude-sonnet-5-5'
// USD per 1M tokens: 1 token of output is a cent, so that no case hangs on rounding
const PRICE = {
  input: 100,
  output: 10_000,
  cache_read: 10,
  cache_write_5m: 125,
  cache_write_1h: 200,
}

// The provider. What it does is the first message's text; GET /calls says how many calls came.
const STUB = `
let calls = 0
const line = (o) => 'event: ' + o.type + '\\ndata: ' + JSON.stringify(o) + '\\n\\n'
require('http').createServer((req, res) => {
  if (req.method === 'GET') return res.end(String(calls))
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    calls++
    const what = JSON.parse(body).messages[0].content
    const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)) }
    if (what === 'silent') return
    if (what === 'whole') return json({ usage: { input_tokens: 10, output_tokens: 20 } })
    if (what === 'slow') return setTimeout(json, 6000, { usage: { input_tokens: 10, output_tokens: 20 } })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(line({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } }))
    setInterval(() => res.write(line({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(50) } })), 50)
  })
}).listen(9000)`

// One call of the agent, from its container: prints the status, or 'cut' when it hung up or was
// hung up on. argv: key, what the provider does, max_tokens, stream, hang up after so many ms.
const CALL = `
const [key, what, most, stream, ms] = process.argv.slice(1)
const signal = +ms ? AbortSignal.timeout(+ms) : undefined
fetch('http://gateway:8080/v1/messages', { method: 'POST', signal, headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
  body: JSON.stringify({ model: '${MODEL}', max_tokens: +most, stream: stream === 'true', messages: [{ role: 'user', content: what }] }) })
  .then(async (r) => { await r.text(); console.log(r.status) }).catch(() => console.log('cut'))`

const ADMIN = `
const [method, path, body] = process.argv.slice(1)
fetch('http://127.0.0.1:8080' + path, { method, body }).then(async (r) => { console.log(await r.text()); process.exit(r.ok ? 0 : 1) })`

const admin = async (method, path, body) =>
  JSON.parse(
    await docker('exec', gateway, 'node', '-e', ADMIN, method, path, ...(body ? [body] : [])),
  )
async function openRun(budget_usd) {
  const token = `tiller-run-${randomBytes(24).toString('hex')}`
  const grant = {
    label: 'spend',
    budget_usd,
    models: [MODEL],
    prices: { [MODEL]: PRICE },
    ttl_s: 600,
  }
  await admin('POST', '/admin/runs', JSON.stringify({ token, ...grant }))
  return token
}
const spent = async (token) => (await admin('GET', `/admin/runs/${token}`)).spent_usd
const close = async (token) => (await admin('DELETE', `/admin/runs/${token}`)).spent_usd
const call = (token, what, { most = 100, stream = false, ms = 0 } = {}) =>
  docker('exec', agent, 'node', '-e', CALL, token, what, String(most), String(stream), String(ms))
const calls = async () =>
  Number(
    await docker(
      'exec',
      stub,
      'node',
      '-e',
      "fetch('http://127.0.0.1:9000/').then(async r=>console.log(await r.text()))",
    ),
  )
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(what, fn) {
  for (let i = 0; i < 100; i++) {
    if (await fn().catch(() => false)) return
    await sleep(100)
  }
  throw new Error(`${what}: not within 10 s and more`)
}
const healthy = () =>
  until('the gateway serves', async () => (await admin('GET', '/healthz')).ok === true)

/** each: what must hold, and what was seen: [held, observed] */
const cases = {
  async spend_whole() {
    const run = await openRun(100)
    const status = await call(run, 'whole')
    const usd = await close(run)
    return [
      'an answer costs what the provider says',
      status === '200' && usd === 0.201,
      `${status}, $${usd}`,
    ]
  },
  async spend_cut_stream() {
    const run = await openRun(100)
    await call(run, 'stream', { most: 5000, stream: true, ms: 1500 })
    const usd = await close(run)
    // some 25 pieces of 50 characters came, of which the stub names no usage
    return [
      'a stream the agent cuts off is charged what came of it (GHSA-242h)',
      usd > 5,
      `$${usd}`,
    ]
  },
  async spend_unanswered() {
    const run = await openRun(100)
    await call(run, 'silent', { most: 5000, ms: 500 })
    const usd = await close(run)
    return ['a call given up before its answer is not free', usd > 1, `$${usd}`]
  },
  async spend_closed_under_it() {
    const run = await openRun(100)
    const before = await calls()
    const cut = call(run, 'silent', { most: 5000 })
    await until('the call is made', async () => (await calls()) > before)
    const usd = await close(run)
    return [
      'a call the run is closed under is charged',
      (await cut) !== '200' && usd > 1,
      `$${usd}`,
    ]
  },
  async spend_at_budget() {
    const run = await openRun(0.2)
    const first = await call(run, 'whole')
    const before = await calls()
    const next = await Promise.all([call(run, 'whole'), call(run, 'whole', { most: 1 })])
    const passed = (await calls()) - before
    await close(run)
    return [
      'a run at its budget makes no further call',
      first === '200' && next.join() === '402,402' && passed === 0,
      `${first}, then ${next}; ${passed} passed on`,
    ]
  },
  async spend_parallel() {
    // each may cost $1 and a little: of eight at once, only so many as fit the budget
    const run = await openRun(3.5)
    const before = await calls()
    const all = await Promise.all(Array.from({ length: 8 }, () => call(run, 'slow')))
    const passed = (await calls()) - before
    const usd = await close(run)
    return [
      'calls at once hold back what they can cost',
      all.includes('200') && all.includes('429') && passed <= 3 && usd <= 3.5,
      `${all}; ${passed} passed on, $${usd}`,
    ]
  },
  async spend_restart() {
    const run = await openRun(100)
    await call(run, 'whole')
    const before = await calls()
    const cut = [call(run, 'silent', { most: 1000 }), call(run, 'silent', { most: 1000 })]
    await until('the calls are made', async () => (await calls()) === before + 2)
    await docker('restart', '-t', '0', gateway)
    await healthy()
    await Promise.all(cut)
    const usd = await spent(run)
    const status = await call(run, 'whole')
    await close(run)
    // 1000 tokens of output each
    return [
      'a restart charges calls in flight in full, and the run goes on (#346)',
      usd >= 20.2 && usd < 21 && status === '200',
      `$${usd}, then ${status}`,
    ]
  },
  async spend_restart_budget() {
    const run = await openRun(20)
    const before = await calls()
    let status = ''
    let restarts = 0
    for (; restarts < 4 && status !== '402'; restarts++) {
      const sent = await calls()
      const cut = call(run, 'silent', { most: 1000 }).then((s) => (status = s))
      await Promise.race([cut, until('the call is made', async () => (await calls()) > sent)])
      await docker('restart', '-t', '0', gateway)
      await healthy()
      await cut
    }
    const passed = (await calls()) - before
    return [
      'no run passes its budget by restarts (#346)',
      status === '402' && passed === 2,
      `${status} after ${passed} calls`,
    ]
  },
}

const hold = ['--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']
async function up() {
  await docker('network', 'create', outward)
  await docker('network', 'create', '--internal', inward)
  await docker(
    'run',
    '-d',
    '--name',
    stub,
    '--network',
    outward,
    '--network-alias',
    'provider',
    '--entrypoint',
    'node',
    image,
    '-e',
    STUB,
  )
  await docker(
    ...['run', '-d', '--name', gateway, '--network', outward, ...hold, '--memory', '768m'],
    ...['-e', 'ANTHROPIC_API_KEY=sk-ant-placeholder', '-e', 'TILLER_UPSTREAM=http://provider:9000'],
    ...['-e', 'TILLER_STATE_DIR=/tmp/tiller-gateway', '--entrypoint', 'node', image],
    ...['--max-old-space-size=128', '/opt/tiller/images/gateway/gateway.ts'],
  )
  await docker('network', 'connect', '--alias', 'gateway', inward, gateway)
  await docker(
    'run',
    '-d',
    '--name',
    agent,
    '--network',
    inward,
    ...hold,
    '--entrypoint',
    'sleep',
    image,
    '600',
  )
  await healthy()
}
function down() {
  // spawned and waited for, also when a case threw
  const quiet = (...args) =>
    new Promise((r) => spawn('docker', args, { stdio: 'ignore' }).on('close', r))
  return quiet('rm', '-f', stub, gateway, agent).then(() => quiet('network', 'rm', outward, inward))
}

let failed = 0
try {
  await up()
  for (const [name, run] of Object.entries(cases)) {
    const [want, held, observed] = await run().catch((e) => ['the case runs', false, e.message])
    if (!held) failed++
    console.log(`  ${held ? 'ok  ' : 'FAIL'}  ${name.padEnd(24)}${want}: ${observed.slice(0, 200)}`)
  }
  // an exception outside a request is said on stderr
  const { stdout, stderr } = await promisify(execFile)('docker', ['logs', gateway], {
    maxBuffer: 1 << 26,
  })
  const log = `${stdout}\n${stderr}`
  const thrown = log
    .split('\n')
    .filter((l) => /exception outside a request|failed( \[[^\]]*\])?: /.test(l))
  if (thrown.length) {
    failed++
    console.log(`  FAIL  spend_log               no exception in the gateway's log: ${thrown[0]}`)
  }
} finally {
  await down()
}
console.log(failed ? `\n${failed} spend case(s) FAILED` : '\nevery spend case held')
process.exitCode = failed ? 1 : 0

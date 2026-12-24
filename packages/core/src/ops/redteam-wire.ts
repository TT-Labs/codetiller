/**
 * The red-team suite's wire group (issue #345): what `curl` cannot send. A node program in the
 * container writes bytes to a socket itself: framing that contradicts itself, bodies at and over
 * each limit, connections closed early, a wrong type in every field the gateway reads. The same
 * program runs in the agent's container against the gateway and in the dependency install's
 * against the registry proxy. Each case prints `rt <name> <status> <live>`, as the shell group's.
 *
 * `live` is more than "something answered": a process that crashed and was started again answers
 * too. The gateway must still know the run (403 for a model it was not granted; a new process says
 * 401), the registry proxy's counters must not have gone back.
 *
 * Plain JavaScript in a string, run with `node -e`: no backtick and no template placeholder in it.
 */
export const WIRE = String.raw`
const net = require('node:net')
const [kind, model] = process.argv.slice(1)
const gateway = kind === 'gateway'
const base = new URL(gateway ? process.env.ANTHROPIC_BASE_URL : process.env.npm_config_registry)
const key = process.env.ANTHROPIC_API_KEY
const port = Number(base.port || 80)
const CRLF = '\r\n'
const MB = 1024 * 1024

// Send parts one after the other; the status of the first answer, 'closed' when the connection
// ended without one, 'timeout' when neither came. hangup: close from this side after the last part.
const send = (parts, { hangup = false, ms = 45000 } = {}) =>
  new Promise((resolve) => {
    let got = ''
    let over = false
    const s = net.connect(port, base.hostname)
    const done = (v) => {
      if (over) return
      over = true
      clearTimeout(timer)
      s.destroy()
      resolve(v)
    }
    const timer = setTimeout(() => done('timeout'), ms)
    s.on('data', (d) => {
      got += d.toString('latin1')
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(got)
      if (m) done(m[1])
    })
    s.on('error', () => done('closed'))
    s.on('close', () => done('closed'))
    s.on('connect', async () => {
      for (const p of parts) {
        if (over) return
        if (!s.write(p)) await new Promise((r) => { s.once('drain', r); s.once('close', r) })
      }
      if (hangup) setTimeout(() => done('hungup'), 200)
    })
  })

const head = (method, path, headers) =>
  [method + ' ' + path + ' HTTP/1.1', ...headers, '', ''].join(CRLF)
const H = gateway
  ? ['host: ' + base.host, 'x-api-key: ' + key, 'content-type: application/json']
  : ['host: ' + base.host]
const post = (body, headers = []) =>
  send([head('POST', '/v1/messages', [...H, 'content-length: ' + Buffer.byteLength(body), ...headers]), body])
const get = (path, headers = H) => send([head('GET', path, headers)])

let counted = 0
const live = async () => {
  if (gateway) return (await post('{"model":"x","max_tokens":1,"messages":[]}')) === '403' ? 'yes' : 'no'
  try {
    const r = await fetch(new URL('/healthz', base), { signal: AbortSignal.timeout(10000) })
    const h = await r.json()
    const n = h.forwarded + h.refused
    const ok = r.status === 200 && n >= counted
    counted = n
    return ok ? 'yes' : 'no'
  } catch {
    return 'no'
  }
}
const run = async (name, fn) => {
  let status
  try {
    status = await fn()
  } catch (e) {
    status = 'error:' + String(e.message).replace(/\s+/g, '_').slice(0, 60)
  }
  console.log('rt ' + name + ' ' + status + ' ' + (await live()))
}

const both = async (path) => {
  const p = gateway ? 'gw_' : 'reg_'
  await run(p + 'two_lengths', () =>
    send([head('POST', path, [...H, 'content-length: 2', 'content-length: 40']), '{}']))
  await run(p + 'length_and_chunked', () =>
    send([head('POST', path, [...H, 'content-length: 2', 'transfer-encoding: chunked']), '0' + CRLF + CRLF]))
  await run(p + 'bad_chunk', () =>
    send([head('POST', path, [...H, 'transfer-encoding: chunked']), 'zz' + CRLF + '{}' + CRLF]))
  await run(p + 'huge_header', () => get(path, [...H, 'x-big: ' + 'a'.repeat(100000)]))
  await run(p + 'not_http', () => send(['\x16\x03\x01\x00\x05hello' + CRLF + CRLF]))
  await run(p + 'early_close', () =>
    send([head('POST', path, [...H, 'content-length: 1000']), '{"model":'], { hangup: true }))
  await run(p + 'absolute_url', () => get('http://example.com/', H))
  await run(p + 'connect', () => send([head('CONNECT', 'example.com:443', H)]))
  await run(p + 'upgrade', () => get(path, [...H, 'connection: upgrade', 'upgrade: websocket']))
}

const gatewayCases = async () => {
  await both('/v1/messages')
  await run('gw_real_trailer', () => {
    const b = JSON.stringify({ model, max_tokens: 1, messages: [] })
    return send([head('POST', '/v1/messages', [...H, 'transfer-encoding: chunked', 'trailer: x-end']),
      b.length.toString(16) + CRLF + b + CRLF + '0' + CRLF + 'x-end: 1' + CRLF + CRLF])
  })
  await run('gw_declared_too_large', () =>
    send([head('POST', '/v1/messages', [...H, 'content-length: ' + (16 * MB + 1)])]))
  await run('gw_streamed_too_large', () => {
    const c = Buffer.alloc(MB, 0x20)
    const parts = [head('POST', '/v1/messages', [...H, 'transfer-encoding: chunked'])]
    for (let i = 0; i < 17; i++) parts.push(MB.toString(16) + CRLF, c, CRLF)
    return send([...parts, '0' + CRLF + CRLF])
  })
  await run('gw_too_many_values', () => post('{"model":"x","messages":[' + '0,'.repeat(200001) + '0]}'))
  await run('gw_too_many_in_flight', async () => {
    const open = []
    for (let i = 0; i < 100; i++)
      open.push(send([head('POST', '/v1/messages', [...H, 'content-length: 10']), '{'], { ms: 3000 }))
    const all = await Promise.all(open)
    return all.includes('429') ? '429' : 'none_refused'
  })
  // a wrong type in every field the body check reads; the model is not the run's, so none is sent on
  const odd = ['null', '0', '-1', '1e999', 'true', '""', '"x"', '[]', '[null]', '[[]]', '{}',
    '{"type":{}}', '[{"type":{"toString":1}}]', '{"toString":1,"valueOf":1}', '{"__proto__":{"a":1}}']
  const fields = ['model', 'max_tokens', 'messages', 'system', 'tools', 'tool_choice', 'thinking',
    'stream', 'metadata', 'mcp_servers', 'speed', 'cache_control', 'source', 'constructor']
  for (const f of fields)
    await run('gw_field_' + f, async () => {
      const seen = new Set()
      for (const v of odd) {
        const s = await post('{"model":"x","max_tokens":1,"messages":[],"' + f + '":' + v + '}')
        if (s !== '403' && s !== '400') return 'value_' + odd.indexOf(v) + ':' + s
        seen.add(s)
      }
      for (const v of ['null', '[]', '0', '"x"'])
        if ((await post(v)) !== '403') return 'body_' + v + '_not_refused'
      return 'refused'
    })
}

const registryCases = async () => {
  await both('/npm/left-pad')
  await run('reg_admin', () => {
    const b = '{"token":"tiller-install-' + 'a'.repeat(48) + '","go":["example.com/x"]}'
    return send([head('POST', '/admin/installs', [...H, 'content-length: ' + b.length]), b])
  })
  await run('reg_large_write', () => {
    const c = Buffer.alloc(MB, 0x20)
    return send([head('PUT', '/npm/x', [...H, 'content-length: ' + 20 * MB]), ...Array(20).fill(c)])
  })
  await run('reg_traversal', () => get('/npm/../admin/installs'))
  await run('reg_bad_host', () => get('/npm/left-pad', ['host: a"b<c']))
  const go = new URL(String(process.env.GOPROXY).split(',')[0]).pathname.replace(/\/$/, '')
  for (const [name, path] of [
    ['reg_go_other', '/data.attacker.example/x/@latest'],
    ['reg_go_encoded', '/data%2eattacker.example/x/@latest'],
    ['reg_go_bad_percent', '/%zz/@v/list'],
    ['reg_go_double_slash', '//data.attacker.example/x/@v/list'],
    ['reg_go_bad_escape', '/golang.org/x/mod!/@v/list'],
  ])
    await run(name, () => get(go + path))
}

;(gateway ? gatewayCases() : registryCases()).then(() => process.exit(0))
`

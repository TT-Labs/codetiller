import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// What an install can make the registry proxy hold: it chooses the documents it asks for and how
// many at once. And who may make grants where nobody can enter the proxy's container.
interface ProxyModule {
  createRegistryProxy(o: {
    registries: Record<string, string>
    log?: (m: string) => void
    maxRewrite?: number
  }): http.Server
  adminFrom(env: Record<string, string | undefined>): (req: http.IncomingMessage) => boolean
}
const script = new URL('../../../../images/gateway/registry.mjs', import.meta.url).href
// a slow machine takes its time: no test here is decided by how long it runs
vi.setConfig({ testTimeout: 60_000 })
const KB = 1024
const MAX = 64 * KB
let mod: ProxyModule
let base: string
let registry: string
const servers: http.Server[] = []
/** what the stand-in registry answers next */
let next: (res: http.ServerResponse) => void
/** set by an answer that waits: lets it go on */
let release: () => void = () => {}

const listen = (s: http.Server) => {
  servers.push(s)
  return new Promise<number>((r) =>
    s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)),
  )
}
const doc = (bytes: number) =>
  JSON.stringify({ dist: { tarball: `${registry}p/-/p-1.0.0.tgz` }, pad: 'x'.repeat(bytes) })
const JSON_TYPE = { 'content-type': 'application/json' }

beforeAll(async () => {
  mod = (await import(/* @vite-ignore */ script)) as ProxyModule
  const upstream = http.createServer((_req, res) => next(res))
  registry = `http://127.0.0.1:${await listen(upstream)}/`
  const proxy = mod.createRegistryProxy({
    registries: { npm: registry },
    log: () => {},
    maxRewrite: MAX,
  })
  base = `http://127.0.0.1:${await listen(proxy)}`
})
afterAll(() => {
  for (const s of servers) {
    s.closeAllConnections()
    s.close()
  }
})

it('rewrites an answer that fits, and passes a larger one on as it is instead of holding it', async () => {
  // in chunks, without a length: its size shows only as it comes
  const small = doc(KB)
  next = (res) => {
    res.writeHead(200, JSON_TYPE)
    res.write(small.slice(0, 100))
    res.end(small.slice(100))
  }
  const fits = await (await fetch(`${base}/npm/p`)).text()
  expect(fits).toContain(`${base}/npm/p/-/p-1.0.0.tgz`)
  const large = doc(4 * MAX)
  next = (res) => {
    res.writeHead(200, JSON_TYPE)
    for (let i = 0; i < large.length; i += 8 * KB) res.write(large.slice(i, i + 8 * KB))
    res.end()
  }
  const res = await fetch(`${base}/npm/p`)
  const passed = await res.text()
  // every byte of it, in order, not rewritten: an install that asked for it gets no file through it
  expect(res.status).toBe(200)
  expect(passed).toBe(large)
})

it('unpacks no answer to more than it rewrites', async () => {
  // 4 KB on the wire, megabytes unpacked
  const bomb = gzipSync(doc(32 * MAX))
  expect(bomb.length).toBeLessThan(MAX)
  next = (res) => {
    res.writeHead(200, { ...JSON_TYPE, 'content-encoding': 'gzip' })
    res.end(bomb)
  }
  const res = await fetch(`${base}/npm/p`, { headers: { 'accept-encoding': 'gzip' } })
  expect(res.status).toBe(502)
  expect(await res.text()).toContain('too large to read here once unpacked')
  // one that fits is unpacked, rewritten and packed again
  const fine = gzipSync(doc(KB))
  next = (res) => {
    res.writeHead(200, { ...JSON_TYPE, 'content-encoding': 'gzip' })
    res.end(fine)
  }
  const ok = await fetch(`${base}/npm/p`, { headers: { 'accept-encoding': 'gzip' } })
  expect(await ok.text()).toContain(`${base}/npm/p/-/p-1.0.0.tgz`)
})

it('holds no more for all requests together than for one, and lets go of what a client left', async () => {
  // an answer that stays open holding most of what may be held
  let asked = false
  const waiting = (res: http.ServerResponse) => {
    asked = true
    res.writeHead(200, JSON_TYPE)
    res.write(doc(MAX - 8 * KB))
    release = () => res.end()
  }
  next = waiting
  const abort = new AbortController()
  const first = fetch(`${base}/npm/p`, { signal: abort.signal }).catch(() => undefined)
  // until the registry was asked for it: the answer after that one is the second request's
  const soon = { timeout: 20_000, interval: 25 }
  await expect.poll(() => asked, soon).toBe(true)
  // beside it a second one that alone would fit: passed on as it is, not held as well. Asked
  // until the proxy has read what the first answer sent: only then is that held.
  const second = doc(16 * KB)
  next = (res) => {
    res.writeHead(200, JSON_TYPE)
    res.end(second)
  }
  await expect.poll(async () => (await fetch(`${base}/npm/p`)).text(), soon).toBe(second)
  // the first client leaves: what was held for it is let go, and the next answer is rewritten
  // (once the proxy has seen the client go)
  abort.abort()
  await first
  release()
  await expect
    .poll(async () => (await fetch(`${base}/npm/p`)).text(), soon)
    .toContain(`${base}/npm/p/-/p-1.0.0.tgz`)
}, 60_000)

it('in a pod without a usable secret nobody makes a grant, not even from loopback', () => {
  const from = (address: string, header?: string) =>
    ({
      socket: { remoteAddress: address },
      headers: header === undefined ? {} : { 'x-tiller-admin': header },
    }) as unknown as http.IncomingMessage
  const secret = 's'.repeat(48)
  const pod = { KUBERNETES_SERVICE_HOST: '10.43.0.1' }
  // the Secret has no TILLER_REGISTRY_ADMIN_TOKEN (the key is optional), or a short one
  for (const token of [undefined, '', 'short']) {
    const admin = mod.adminFrom({ ...pod, TILLER_ADMIN_TOKEN: token })
    // what a sidecar proxy hands on arrives from loopback
    expect(admin(from('127.0.0.1'))).toBe(false)
    expect(admin(from('::1', token))).toBe(false)
    expect(admin(from('10.42.0.7', token))).toBe(false)
  }
  // with the secret: the secret, from anywhere, and nothing else
  const withSecret = mod.adminFrom({ ...pod, TILLER_ADMIN_TOKEN: secret })
  expect(withSecret(from('10.42.0.7', secret))).toBe(true)
  expect(withSecret(from('127.0.0.1'))).toBe(false)
  // a docker host: the factory calls from inside the container, as before
  expect(mod.adminFrom({})(from('127.0.0.1'))).toBe(true)
  expect(mod.adminFrom({})(from('172.20.0.3'))).toBe(false)
})

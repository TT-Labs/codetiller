import { chmodSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { tempDir } from '../util/temp-dir.testing.js'
import { isGoModulePath } from '../workspace/go-modules.js'
import { DockerRegistryProxy, ServiceRegistryProxy } from './registry.js'

// the proxy is a dependency-free script that runs in its own container (images/gateway)
type Asked = { module: string | null } | { refused: string }
interface ProxyModule {
  createRegistryProxy(o: {
    registries: Record<string, string>
    log?: (m: string) => void
    admin?: (req: http.IncomingMessage) => boolean
    now?: () => number
  }): http.Server
  goRequest(path: string): Asked
  goUnescape(text: string): string | null
  isGoModulePath(path: unknown): boolean
  isGoVersion(version: unknown): boolean
  withAdminToken(token: unknown): (req: http.IncomingMessage) => boolean
}
const script = new URL('../../../../images/gateway/registry.ts', import.meta.url).href
let mod: ProxyModule
let upstream: http.Server
let proxy: http.Server
let base: string
let clock = 1_000_000
const seen: string[] = []
const logs: string[] = []
const TOKEN = `tiller-install-${'ab'.repeat(24)}`

const listen = (s: http.Server) =>
  new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)))

const grant = (body: unknown, at = base, headers: Record<string, string> = {}) =>
  fetch(`${at}/admin/installs`, { method: 'POST', headers, body: JSON.stringify(body) })

/** a request exactly as written: fetch would tidy the path (`..`, an empty element) first */
const raw = (path: string, method = 'GET') =>
  new Promise<string>((resolve) => {
    let out = ''
    const sock = net.connect(Number(new URL(base).port), '127.0.0.1', () =>
      sock.write(`${method} ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`),
    )
    sock.on('data', (c) => {
      out += c
    })
    sock.on('close', () => resolve(out))
    sock.on('error', () => resolve(out))
  })

beforeAll(async () => {
  mod = (await import(/* @vite-ignore */ script)) as ProxyModule
  // stands in for the Go module proxy: records what reaches it
  upstream = http.createServer((req, res) => {
    seen.push(req.url ?? '')
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('v1.0.0\n')
  })
  proxy = mod.createRegistryProxy({
    registries: { go: `http://127.0.0.1:${await listen(upstream)}/goproxy` },
    log: (m) => logs.push(m),
    now: () => clock,
  })
  base = `http://127.0.0.1:${await listen(proxy)}`
  const res = await grant({
    token: TOKEN,
    go: ['github.com/Azure/azure-sdk-for-go', 'golang.org/x/text', 'allowed.com/m/v2'],
  })
  expect(res.status).toBe(200)
})

afterAll(() => {
  proxy.close()
  upstream.close()
})

it('names the module of every request a go command makes, in its own spelling', () => {
  const module = (path: string) => mod.goRequest(path)
  expect(module('/golang.org/x/text/@v/list')).toEqual({ module: 'golang.org/x/text' })
  expect(module('/golang.org/x/text/@latest')).toEqual({ module: 'golang.org/x/text' })
  for (const ext of ['info', 'mod', 'zip'])
    expect(module(`/golang.org/x/text/@v/v0.14.0.${ext}`)).toEqual({ module: 'golang.org/x/text' })
  // `!a` is `A`: the list has the path as go.mod writes it
  expect(module('/github.com/!azure/azure-sdk-for-go/@v/v68.0.0+incompatible.info')).toEqual({
    module: 'github.com/Azure/azure-sdk-for-go',
  })
  expect(module('/example.com/m/@v/v0.0.0-20240102150405-abcdef123456.mod')).toEqual({
    module: 'example.com/m',
  })
  expect(module('/example.com/m/@v/v1.0.0-!r!c1.zip')).toEqual({ module: 'example.com/m' })
  // the checksum database: a lookup names a module, the tree's own files name none
  expect(module('/sumdb/sum.golang.org/lookup/github.com/!azure/x@v1.2.3')).toEqual({
    module: 'github.com/Azure/x',
  })
  for (const path of [
    '/sumdb/sum.golang.org/supported',
    '/sumdb/sum.golang.org/latest',
    '/sumdb/sum.golang.org/tile/8/0/x001/x234/067',
    '/sumdb/sum.golang.org/tile/8/1/000.p/255',
    '/sumdb/sum.golang.org/tile/8/data/x012/345',
  ])
    expect([path, module(path)]).toEqual([path, { module: null }])
})

it('takes nothing that is not such a request for a module', () => {
  for (const path of [
    // no endpoint, or another one
    '/golang.org/x/text',
    '/golang.org/x/text/',
    '/golang.org/x/text/@v/',
    '/golang.org/x/text/@v/v1.0.0.exe',
    '/golang.org/x/text/@v/v1.0.0',
    '/@latest',
    // a branch, a commit or any other text as the version goes to the module's host
    '/golang.org/x/text/@v/master.info',
    '/golang.org/x/text/@v/abcdef123456.info',
    '/golang.org/x/text/@v/v1.info',
    // not the escaping of the protocol: upper case, `!` before anything but a letter
    '/github.com/Azure/x/@latest',
    '/github.com/!1azure/x/@latest',
    '/github.com/azure!/@latest',
    // nothing that would have to be decoded or tidied: it would be read differently upstream
    '/golang.org/x/../../evil.tld/x/@latest',
    '/golang.org/x/./text/@latest',
    '/golang.org//x/text/@latest',
    '/golang.org%2fx%2ftext/@latest',
    '/golang.org/x/text%2f..%2f..%2fevil.tld/@latest',
    '/golang.org/x/text/@latest?go-get=1',
    '/golang.org/x/text/@latest#x',
    '/golang.org\\x/@latest',
    '/golang.org/x/text /@latest',
    '/.hidden/x/@latest',
    '/golang.org/x./@latest',
    // the checksum database: its own name, and its own endpoints, only
    '/sumdb/sum.evil.tld/supported',
    '/sumdb/sum.golang.org/lookup/golang.org/x/text',
    '/sumdb/sum.golang.org/lookup/golang.org/x/text@master',
    '/sumdb/sum.golang.org/lookup/golang.org/x/text@v1.0.0@v2.0.0',
    '/sumdb/sum.golang.org/tile/8/0/x001/../067',
    '/sumdb/sum.golang.org/tile/8/0/evil.tld',
    '/sumdb/sum.golang.org/other',
  ])
    expect([path, 'refused' in mod.goRequest(path)]).toEqual([path, true])
  expect(mod.goUnescape('github.com/!azure/!x!y')).toBe('github.com/Azure/XY')
  expect(mod.goUnescape('github.com/Azure')).toBeNull()
  expect(mod.goUnescape('a!')).toBeNull()
})

it('serves an install the modules it was granted, and their checksums', async () => {
  const go = `${base}/go/${TOKEN}`
  for (const path of [
    '/golang.org/x/text/@v/list',
    '/github.com/!azure/azure-sdk-for-go/@v/v68.0.0+incompatible.zip',
    '/sumdb/sum.golang.org/supported',
    '/sumdb/sum.golang.org/lookup/golang.org/x/text@v0.14.0',
    '/sumdb/sum.golang.org/tile/8/0/x001/067',
    // another major version of a granted module is at the same host
    '/allowed.com/m/@latest',
    '/allowed.com/m/v3/@v/v3.0.0.mod',
  ]) {
    const res = await fetch(`${go}${path}`)
    expect([path, res.status]).toEqual([path, 200])
    // the grant's name stays behind
    expect(seen.at(-1)).toBe(`/goproxy${path}`)
  }
})

it('refuses every other module before anything reaches the module proxy', async () => {
  const before = seen.length
  const go = `${base}/go/${TOKEN}`
  for (const path of [
    // the finding: data in a host name the module proxy would go and ask
    '/repo-content-as-hex.attacker.tld/x/@latest',
    '/repo-content-as-hex.attacker.tld/x/@v/list',
    '/sumdb/sum.golang.org/lookup/repo-content-as-hex.attacker.tld/x@v1.0.0',
    // a granted name as the start of another host or path
    '/allowed.com.evil.tld/m/@latest',
    '/allowed.com/m.evil.tld/@latest',
    '/allowed.com/m/sub/@latest',
    '/allowed.com/@latest',
    '/golang.org/x/text.evil/@latest',
    '/evil.tld/golang.org/x/text/@latest',
    '/golang.org/x/@v/list',
    // case is part of the name
    '/github.com/azure/azure-sdk-for-go/@latest',
    '/golang.org/x/!text/@latest',
  ]) {
    const res = await fetch(`${go}${path}`)
    expect([path, res.status]).toEqual([path, 404])
    expect(await res.text()).toMatch(/^registry proxy: Go module .* is not in a go\.mod or go\.sum/)
  }
  // as written on the wire: what fetch would have tidied away
  for (const path of [
    `/go/${TOKEN}/golang.org/x/text/../../../evil.tld/x/@latest`,
    `/go/${TOKEN}/../npm/x`,
    `/go/${TOKEN}/golang.org/x/text%2f..%2f..%2fevil.tld%2fx/@latest`,
    `/go/${TOKEN}/golang.org%2Fx%2Ftext/@latest`,
    `/go/${TOKEN}//evil.tld/x/@latest`,
    `/go/${TOKEN}/golang.org/x/text/@latest?x=evil.tld`,
  ])
    expect([path, (await raw(path)).split('\r\n')[0]]).toEqual([path, 'HTTP/1.1 404 Not Found'])
  expect(seen.length).toBe(before)
})

it('serves nothing of Go without a grant: an install of a repository without Go has none', async () => {
  const before = seen.length
  const unknown = `tiller-install-${'cd'.repeat(24)}`
  for (const path of [
    '/go/golang.org/x/text/@v/list',
    '/go/sumdb/sum.golang.org/supported',
    '/go/sumdb/sum.golang.org/lookup/golang.org/x/text@v0.14.0',
    `/go/${unknown}/golang.org/x/text/@v/list`,
    `/go/${TOKEN}`,
  ]) {
    const res = await fetch(`${base}${path}`)
    expect([path, res.status]).toEqual([path, 404])
  }
  expect(await (await fetch(`${base}/go/golang.org/x/text/@latest`)).text()).toMatch(
    /^registry proxy: Go modules are served only to an install of a repository whose sandbox profile has a Go toolchain/,
  )
  // an install that ended has none either: the factory revokes its grant
  const over = `tiller-install-${'0a'.repeat(24)}`
  await grant({ token: over, go: ['golang.org/x/text'] })
  expect((await fetch(`${base}/go/${over}/golang.org/x/text/@latest`)).status).toBe(200)
  const end = () => fetch(`${base}/admin/installs/${over}`, { method: 'DELETE' })
  expect((await end()).status).toBe(200)
  expect((await fetch(`${base}/go/${over}/golang.org/x/text/@latest`)).status).toBe(404)
  // ended twice (its time ran out in between) is ended
  expect((await end()).status).toBe(200)
  seen.pop()
  // a grant ends: longer than any install runs, not for ever
  const late = `tiller-install-${'ef'.repeat(24)}`
  expect((await grant({ token: late, go: ['golang.org/x/text'] })).status).toBe(200)
  expect((await fetch(`${base}/go/${late}/golang.org/x/text/@latest`)).status).toBe(200)
  clock += 2 * 60 * 60 * 1000
  expect((await fetch(`${base}/go/${late}/golang.org/x/text/@latest`)).status).toBe(404)
  // the first grant is as old: made again for the tests after this one
  await grant({ token: TOKEN, go: ['golang.org/x/text'] })
  expect(seen.length).toBe(before + 1)
})

it('takes a grant from the factory only, and only a whole one', async () => {
  // a list with an entry that is no module path is refused, not taken without it
  for (const body of [
    { token: 'mine', go: ['golang.org/x/text'] },
    { token: TOKEN },
    { token: TOKEN, go: 'golang.org/x/text' },
    { token: TOKEN, go: ['golang.org/x/text', '../x'] },
    { token: TOKEN, go: ['golang.org/x/text', 'a b'] },
    { token: TOKEN, go: ['golang.org/x/text', 7] },
  ])
    expect([body, (await grant(body)).status]).toEqual([body, 400])
  expect((await fetch(`${base}/admin/installs`)).status).toBe(404)

  // where an install could come from, it is not the factory: no grant without the secret
  const secret = 's'.repeat(40)
  const far = { socket: { remoteAddress: '10.0.0.7' }, headers: {} } as http.IncomingMessage
  const admin = mod.withAdminToken(secret)
  expect(admin(far)).toBe(false)
  expect(admin({ ...far, headers: { 'x-tiller-admin': 'x'.repeat(40) } } as never)).toBe(false)
  expect(admin({ ...far, headers: { 'x-tiller-admin': secret } } as never)).toBe(true)
  // with a secret, loopback alone is no proof
  const near = { socket: { remoteAddress: '127.0.0.1' }, headers: {} } as http.IncomingMessage
  expect(admin(near)).toBe(false)
  expect(admin({ ...near, headers: { 'x-tiller-admin': secret } } as never)).toBe(true)
  expect(mod.withAdminToken(undefined)(near)).toBe(true)
  // a short secret is none: loopback only
  expect(
    mod.withAdminToken('short')({ ...far, headers: { 'x-tiller-admin': 'short' } } as never),
  ).toBe(false)
  const closed = mod.createRegistryProxy({
    registries: { go: 'http://127.0.0.1:1' },
    log: () => {},
    admin: () => false,
  })
  const at = `http://127.0.0.1:${await listen(closed)}`
  try {
    const res = await grant({ token: TOKEN, go: ['evil.tld/x'] }, at)
    expect(res.status).toBe(403)
    expect((await fetch(`${at}/go/${TOKEN}/evil.tld/x/@latest`)).status).toBe(404)
  } finally {
    closed.close()
  }
})

it('the factory and the proxy agree on what a module path is', () => {
  for (const path of [
    'golang.org/x/text',
    'github.com/Azure/azure-sdk-for-go',
    'gopkg.in/yaml.v3',
    'example.com/a_b/c~d/v2',
    '',
    '.',
    '..',
    'a/../b',
    'a//b',
    '/a',
    'a/',
    'a b',
    'a/.b',
    'a/b.',
    'a%2fb',
    'a\\b',
    'a?b',
    'a@v1',
    'a!b',
  ])
    expect([path, isGoModulePath(path)]).toEqual([path, mod.isGoModulePath(path)])
  expect(isGoModulePath('golang.org/x/text')).toBe(true)
  expect(isGoModulePath('a/../b')).toBe(false)
})

it('a proxy the factory does not run is given the grant with the shared secret', async () => {
  const calls: { url: string; init: RequestInit }[] = []
  const answer = { status: 200 }
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(answer.status === 200 ? '{"ok":true}' : 'grants are not made from here', {
      status: answer.status,
    })
  }) as typeof fetch
  const service = new ServiceRegistryProxy(async () => '10.0.0.9', {
    url: 'http://10.0.0.9:8081',
    token: 'k'.repeat(40),
    fetcher,
  })
  // no Go: nothing is asked of the proxy, and its Go address carries no grant
  expect((await service.ensure()).env.GOPROXY).toBe('http://10.0.0.9:8081/go/')
  expect(calls).toEqual([])
  const access = await service.ensure({ go: ['golang.org/x/text'] })
  const [call] = calls
  expect(call?.url).toBe('http://10.0.0.9:8081/admin/installs')
  expect(call?.init.headers).toEqual({ 'x-tiller-admin': 'k'.repeat(40) })
  const sent = JSON.parse(String(call?.init.body)) as { token: string; go: string[] }
  expect(sent.go).toEqual(['golang.org/x/text'])
  expect(sent.token).toMatch(/^tiller-install-[0-9a-f]{48}$/)
  expect(access.env.GOPROXY).toBe(`http://10.0.0.9:8081/go/${sent.token}/`)
  // the other registries are as they were
  expect(access.env.npm_config_registry).toBe('http://10.0.0.9:8081/npm/')
  // one grant per install
  await service.ensure({ go: [] })
  expect(JSON.parse(String(calls[1]?.init.body)).token).not.toBe(sent.token)
  // a proxy that takes no grant: the install does not start with Go open or half open
  answer.status = 403
  await expect(service.ensure({ go: ['golang.org/x/text'] })).rejects.toThrow(
    /did not take the grant of Go modules: 403/,
  )
  await expect(
    new ServiceRegistryProxy(async () => '10.0.0.9').ensure({ go: ['golang.org/x/text'] }),
  ).rejects.toThrow(/no admin secret/)
})

it('passes on a version only as Go writes one, and a short one', () => {
  for (const v of [
    'v1.2.3',
    'v0.14.0',
    'v68.0.0+incompatible',
    'v1.0.0-rc.1',
    'v1.0.0-RC1',
    'v2.0.0-beta.3+incompatible',
    // the three shapes of a pseudo-version
    'v0.0.0-20240102150405-abcdef123456',
    'v1.2.3-pre.0.20240102150405-abcdef123456',
    'v1.2.4-0.20240102150405-abcdef123456',
    'v2.0.0-20240102150405-abcdef123456+incompatible',
  ])
    expect([v, mod.isGoVersion(v)]).toEqual([v, true])
  for (const v of [
    // text of the install's choosing, by the kilobyte
    `v1.0.0-${'x'.repeat(8000)}`,
    `v1.0.0-${'x'.repeat(122)}`,
    `v1.0.0+${'x'.repeat(5000)}`,
    'v1.0.0+build',
    'v1.0.0+incompatible.more',
    // a timestamp and a revision, but not a pseudo-version: a whole commit id, other text in it
    'v0.0.0-20240102150405-abcdef123456abcdef123456abcdef123456abcd',
    'v0.0.0-20240102150405-abcdef12345',
    'v0.0.0-20240102150405-ABCDEF123456',
    'v0.0.0-20240102150405-repo-content',
    'v1.2.3-pre.20240102150405-abcdef123456',
    'v1.2.3-0.20240102150405-abcdef123456.more',
    'master',
    'v1',
    'v1.2',
    '',
    null,
  ])
    expect([String(v).slice(0, 70), mod.isGoVersion(v)]).toEqual([String(v).slice(0, 70), false])
  // as a request, for a granted module too
  expect('refused' in mod.goRequest(`/golang.org/x/text/@v/v1.0.0-${'x'.repeat(200)}.info`)).toBe(
    true,
  )
  expect(
    'refused' in mod.goRequest('/sumdb/sum.golang.org/lookup/golang.org/x/text@v1.0.0+b'),
  ).toBe(true)
})

it("keeps a grant's name out of its log and its answers, and a loop of refusals out of the log", async () => {
  logs.length = 0
  // a path the proxy echoes in its reason: here the whole address, the grant's name in it
  const answer = await raw(`/go/${TOKEN}/golang.org/x/../text/@latest`)
  expect(answer).toMatch(/^HTTP\/1\.1 404/)
  expect(answer).toContain('/go/tiller-install-…/golang.org/x is not a configured registry')
  await raw(`http://evil.tld/go/${TOKEN}/x`)
  await fetch(`${base}/go/${TOKEN}/evil.tld/x/@latest`)
  expect(logs).toHaveLength(3)
  for (const text of [answer, ...logs]) expect(text).not.toMatch(/tiller-install-[0-9a-f]/)
  // one install's lines are told from another's by a label that is no use in an address
  expect(logs[2]).toMatch(/^refused 404 \[install [0-9a-f]{8}\]: Go module evil\.tld\/x is not in/)

  // 60 lines a minute for an install, and as many for requests without a grant
  logs.length = 0
  clock += 60_000
  for (let i = 0; i < 100; i++) await fetch(`${base}/go/${TOKEN}/evil.tld/m${i}/@latest`)
  for (let i = 0; i < 70; i++) await fetch(`${base}/go/evil.tld/m${i}/@latest`)
  expect(logs.filter((l) => l.includes('[install '))).toHaveLength(60)
  expect(logs.filter((l) => !l.includes('[install '))).toHaveLength(60)
  // a CONNECT names no install: it counts with those
  await raw('evil.tld:443', 'CONNECT')
  expect(logs).toHaveLength(120)
  // every one of them was refused all the same
  expect((await fetch(`${base}/go/${TOKEN}/evil.tld/x/@latest`)).status).toBe(404)
  expect(logs).toHaveLength(120)
  // the next minute's first line says what was left out
  clock += 60_000
  await fetch(`${base}/go/${TOKEN}/evil.tld/x/@latest`)
  await fetch(`${base}/other/x`)
  expect(logs.at(-2)).toMatch(/\(41 refusals before it not logged\)$/)
  expect(logs.at(-1)).toMatch(/\(11 refusals before it not logged\)$/)
})

it('never drops the grant of an install that may be running for a new one', async () => {
  const full = mod.createRegistryProxy({
    registries: { go: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/goproxy` },
    log: () => {},
    now: () => clock,
  })
  const at = `http://127.0.0.1:${await listen(full)}`
  const name = (i: number) => `tiller-install-${i.toString(16).padStart(48, '0')}`
  try {
    for (let i = 0; i < 1000; i++)
      expect((await grant({ token: name(i), go: ['golang.org/x/text'] }, at)).status).toBe(200)
    // the table is full of grants in their time: no more, and the reason
    const res = await grant({ token: name(1000), go: ['golang.org/x/text'] }, at)
    expect(res.status).toBe(503)
    expect(((await res.json()) as { error: string }).error).toMatch(/1000 installs hold a grant/)
    expect((await fetch(`${at}/go/${name(1000)}/golang.org/x/text/@latest`)).status).toBe(404)
    // the first is still served
    expect((await fetch(`${at}/go/${name(0)}/golang.org/x/text/@latest`)).status).toBe(200)
    // an install that ends makes room
    await fetch(`${at}/admin/installs/${name(5)}`, { method: 'DELETE' })
    expect((await grant({ token: name(1000), go: ['golang.org/x/text'] }, at)).status).toBe(200)
    expect((await grant({ token: name(1001), go: [] }, at)).status).toBe(503)
    // and so do grants whose time ran out
    clock += 2 * 60 * 60 * 1000
    expect((await grant({ token: name(1001), go: [] }, at)).status).toBe(200)
    expect((await fetch(`${at}/healthz`).then((r) => r.json())) as object).toMatchObject({
      installs: 1,
    })
  } finally {
    full.close()
    // the grant the other tests use is as old
    await grant({ token: TOKEN, go: ['golang.org/x/text'] })
  }
})

it('the end of an install revokes its grant at a proxy the factory does not run', async () => {
  const calls: [string, string][] = []
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push([init.method ?? '', url])
    if (init.method === 'DELETE') throw new Error('proxy is away')
    return new Response('{"ok":true}')
  }) as typeof fetch
  const service = new ServiceRegistryProxy(async () => '10.0.0.9', {
    url: 'http://10.0.0.9:8081',
    token: 'k'.repeat(40),
    fetcher,
  })
  // nothing granted, nothing to end
  expect((await service.ensure()).close).toBeUndefined()
  const access = await service.ensure({ go: [] })
  const token = access.env.GOPROXY?.split('/').at(-2)
  // a proxy that is away does not fail the install that just ended: the grant runs out by itself
  await access.close?.()
  expect(calls).toEqual([
    ['POST', 'http://10.0.0.9:8081/admin/installs'],
    ['DELETE', `http://10.0.0.9:8081/admin/installs/${token}`],
  ])
})

it('a proxy container that is gone fails the grant, not the factory', async () => {
  // stands in for the docker CLI when the container is gone: fails at once, reads no stdin
  const bin = tempDir('tiller-fake-docker-')
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho "container is not running" >&2\nexit 1\n')
  chmodSync(join(bin, 'docker'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${bin}${delimiter}${path}`
  const uncaught: unknown[] = []
  const note = (e: unknown) => uncaught.push(e)
  process.on('uncaughtException', note)
  try {
    const proxy = new DockerRegistryProxy({ script: '/dev/null' }) as unknown as {
      admin(method: string, path: string, body?: string): Promise<void>
    }
    // a list far larger than a pipe holds: the write fails after the process is gone
    const go = Array.from({ length: 20_000 }, (_, i) => `github.com/some/module${i}`)
    await expect(
      proxy.admin('POST', '/admin/installs', JSON.stringify({ token: 'x', go })),
    ).rejects.toThrow(/did not take the grant of Go modules: container is not running/)
    await new Promise((r) => setTimeout(r, 200))
    expect(uncaught).toEqual([])
  } finally {
    process.off('uncaughtException', note)
    process.env.PATH = path
  }
})

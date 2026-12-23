import { createVerify, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { GitHubForge } from './forge.js'
import {
  GitHubAppAuth,
  GitHubAppError,
  GitHubAppSetupError,
  readAppKey,
  repoOfPath,
} from './github-auth.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

function fakeGitHub(opts: { installed?: string[]; ttlMs?: number; now: () => number }) {
  const calls: { method: string; path: string; auth: string }[] = []
  let minted = 0
  const fetcher = (async (url: string, init: RequestInit) => {
    const path = url.replace('https://api.github.com', '')
    const auth = (init.headers as Record<string, string>).authorization ?? ''
    const method = init.method ?? 'GET'
    calls.push({ method, path, auth })
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    if (path === '/app') return json({ slug: 'tiller-bot' })
    if (path === '/users/tiller-bot%5Bbot%5D') return json({ id: 77, login: 'tiller-bot[bot]' })
    const inst = /^\/repos\/(.+)\/installation$/.exec(path)
    if (inst)
      return (opts.installed ?? []).includes(inst[1] as string)
        ? json({ id: 42 })
        : json({ message: 'Not Found' }, 404)
    if (path === '/app/installations/42/access_tokens') {
      minted++
      return json({
        token: `ghs_${minted}`,
        expires_at: new Date(opts.now() + (opts.ttlMs ?? 3_600_000)).toISOString(),
        permissions: { contents: 'write', pull_requests: 'write', issues: 'read' },
      })
    }
    if (path === '/repos/o/r') return json({ default_branch: 'main' })
    return json({ message: 'unexpected' }, 500)
  }) as typeof fetch
  return { fetcher, calls }
}

it('signs a JWT the public key verifies, issued a minute back', () => {
  const now = Date.UTC(2026, 11, 14, 12)
  const jwt = new GitHubAppAuth({ appId: '123', privateKey: pem, now: () => now }).jwt()
  const [head, claims, sig] = jwt.split('.') as [string, string, string]
  const ok = createVerify('RSA-SHA256')
    .update(`${head}.${claims}`)
    .verify(publicKey, Buffer.from(sig, 'base64url'))
  expect(ok).toBe(true)
  expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
    iat: now / 1000 - 60,
    exp: now / 1000 + 540,
    iss: '123',
  })
})

it('mints an installation token per repository, cached until shortly before it expires', async () => {
  let now = Date.UTC(2026, 11, 14, 12)
  const gh = fakeGitHub({ installed: ['o/r'], now: () => now })
  const auth = new GitHubAppAuth({
    appId: '1',
    privateKey: pem,
    fetcher: gh.fetcher,
    now: () => now,
  })
  expect(await auth.token('o/r')).toBe('ghs_1')
  expect(await auth.token('o/r')).toBe('ghs_1')
  now += 49 * 60_000
  expect(await auth.token('o/r')).toBe('ghs_1')
  // ten minutes before it expires a new one is minted
  now += 2 * 60_000
  expect(await auth.token('o/r')).toBe('ghs_2')
  expect(gh.calls.filter((c) => c.path.endsWith('/installation'))).toHaveLength(1)
  expect(gh.calls.every((c) => c.auth.startsWith('Bearer ey'))).toBe(true)
  expect(await auth.permissions('o/r')).toMatchObject({ contents: 'write' })
})

it('says where to install the app when a repository has none, and asks again later', async () => {
  const installed: string[] = []
  const gh = fakeGitHub({ installed, now: Date.now })
  const auth = new GitHubAppAuth({ appId: '1', privateKey: pem, fetcher: gh.fetcher })
  await expect(auth.token('o/x')).rejects.toThrow(
    'not installed on o/x: install it there (https://github.com/apps/tiller-bot/installations/new)',
  )
  installed.push('o/x')
  expect(await auth.token('o/x')).toBe('ghs_1')
  await expect(auth.token()).rejects.toThrow(/names none/)
})

it('the forge calls and pushes with the token of the repository', async () => {
  const gh = fakeGitHub({ installed: ['o/r'], now: Date.now })
  const app = new GitHubAppAuth({ appId: '1', privateKey: pem, fetcher: gh.fetcher })
  const forge = new GitHubForge(app, gh.fetcher)
  const header = await forge.gitAuth('o/r')
  expect(Buffer.from(header.replace('Authorization: Basic ', ''), 'base64').toString()).toBe(
    'x-access-token:ghs_1',
  )
  await forge.status('o/r', 1).catch(() => {})
  expect(gh.calls.find((c) => c.path === '/repos/o/r/pulls/1')?.auth).toBe('Bearer ghs_1')
})

it('finds the repository of a REST path', () => {
  expect(repoOfPath('/repos/o/r/pulls/1')).toBe('o/r')
  expect(repoOfPath('/repos/o/r?x=1')).toBe('o/r')
  expect(repoOfPath('/repos/o/r')).toBe('o/r')
  expect(repoOfPath('/app')).toBeUndefined()
})

it("asks who may push for every command but the owner's: a member or collaborator may have a read role", async () => {
  const asked: string[] = []
  const fetcher = (async (url: string) => {
    const path = url.replace('https://api.github.com/repos/o/r', '')
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 })
    if (path.startsWith('/issues/7/comments'))
      return json([
        { id: 1, user: { login: 'jan' }, author_association: 'CONTRIBUTOR', body: '/tiller fix' },
        { id: 2, user: { login: 'eve' }, author_association: 'NONE', body: '/tiller leak it' },
        { id: 3, user: { login: 'bob' }, author_association: 'NONE', body: 'nice' },
        { id: 4, user: { login: 'own' }, author_association: 'OWNER', body: '/tiller go' },
        { id: 5, user: { login: 'mem' }, author_association: 'MEMBER', body: '/tiller go' },
        { id: 6, user: { login: 'col' }, author_association: 'COLLABORATOR', body: '/tiller go' },
      ])
    if (path.startsWith('/pulls/7/comments')) return json([])
    const who = /\/collaborators\/(\w+)\/permission/.exec(path)?.[1] as string
    asked.push(who)
    return json({ permission: who === 'jan' ? 'admin' : 'read' })
  }) as typeof fetch
  const comments = await new GitHubForge('t', fetcher).comments('o/r', 7)
  expect(asked.sort()).toEqual(['col', 'eve', 'jan', 'mem'])
  expect(comments.map((x) => [x.author, x.mayPush])).toEqual([
    ['jan', true],
    ['eve', false],
    ['bob', undefined],
    ['own', undefined],
    ['mem', false],
    ['col', false],
  ])
})

it("commits are by the app's bot, at the address GitHub ties to its account", async () => {
  const gh = fakeGitHub({ now: Date.now })
  const app = new GitHubAppAuth({ appId: '1', privateKey: pem, fetcher: gh.fetcher })
  const forge = new GitHubForge(app, gh.fetcher)
  expect(await forge.identity()).toEqual({
    name: 'tiller-bot[bot]',
    email: '77+tiller-bot[bot]@users.noreply.github.com',
  })
  await forge.identity()
  // asked once; the user lookup is public, it carries no app token
  const lookups = gh.calls.filter((c) => c.path.startsWith('/users/'))
  expect(lookups).toEqual([{ method: 'GET', path: '/users/tiller-bot%5Bbot%5D', auth: '' }])
  // a personal token names no one: the factory's own name is used
  expect(await new GitHubForge('t', gh.fetcher).identity()).toBeUndefined()
})

it("reads the app's key, and says what to do when the file is wrong", () => {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-key-'))
  const write = (name: string, text: string) => {
    writeFileSync(join(dir, name), text)
    return join(dir, name)
  }
  expect(readAppKey(write('ok.pem', pem))).toBe(pem)
  const cases: [string, RegExp][] = [
    [join(dir, 'missing.pem'), /does not exist/],
    [dir, /names a directory/],
    [write('junk.pem', 'not a key'), /is not the app's private key/],
    [
      write('public.pem', publicKey.export({ type: 'spki', format: 'pem' }).toString()),
      /a public key/,
    ],
  ]
  for (const [file, why] of cases) {
    const e = (() => {
      try {
        readAppKey(file)
      } catch (err) {
        return err
      }
    })()
    expect(e).toBeInstanceOf(GitHubAppSetupError)
    expect((e as Error).message).toMatch(why)
    expect((e as GitHubAppSetupError).fix.length).toBeGreaterThan(10)
  }
})

it('tells the doctor about the app and its installations, with the status GitHub answered', async () => {
  const fetcher = (async (url: string) => {
    const path = url.replace('https://api.github.com', '')
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    if (path === '/app')
      return json({ slug: 'tiller-bot', owner: { login: 'acme', type: 'Organization' } })
    if (path === '/repos/o/r/installation')
      return json({
        id: 42,
        permissions: { contents: 'write' },
        suspended_at: '2026-12-01T00:00:00Z',
      })
    if (path === '/repos/o/x/installation') return json({ message: 'Not Found' }, 404)
    return json({ message: 'Bad credentials' }, 401)
  }) as typeof fetch
  const app = new GitHubAppAuth({ appId: '1', privateKey: pem, fetcher })
  expect(await app.about()).toEqual({ slug: 'tiller-bot', owner: 'acme', organization: true })
  expect(await app.installationOf('o/r')).toEqual({
    id: 42,
    permissions: { contents: 'write' },
    suspended: true,
  })
  expect(await app.installationOf('o/x')).toBeNull()
  await expect(app.installationOf('o/denied')).rejects.toMatchObject({ status: 401 })
  await expect(app.installationOf('o/denied')).rejects.toBeInstanceOf(GitHubAppError)
})

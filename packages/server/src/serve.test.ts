import * as fs from 'node:fs/promises'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '@codetiller/core'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { BODY_MAX, createApi } from './app.js'
import { createServer } from './serve.js'

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  return { ...real, readFile: vi.fn(real.readFile) }
})

let root: string
let store: Store

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'tiller-serve-'))
  store = new Store(join(root, 'tiller.db'), join(root, 'artifacts'))
  await mkdir(join(root, 'web', 'assets'), { recursive: true })
  await writeFile(
    join(root, 'web', 'index.html'),
    '<!doctype html><script type="module" src="/assets/a.js"></script><div id="root"></div>',
  )
  await writeFile(join(root, 'web', 'assets', 'a.js'), 'export {}')
})
afterAll(async () => {
  store.close()
  await rm(root, { recursive: true, force: true })
})

it('the page, its files and the API answer with the headers that confine the page', async () => {
  const app = createServer({ store, root }, join(root, 'web'))
  for (const path of ['/', '/tasks/T-1', '/assets/a.js', '/api/health', '/api/runs/none']) {
    const r = await app.request(path)
    const csp = r.headers.get('content-security-policy') ?? ''
    expect(csp, path).toContain("default-src 'self'")
    expect(csp, path).toContain("frame-ancestors 'none'")
    expect(csp, path).not.toContain('unsafe-inline')
    expect(r.headers.get('x-content-type-options'), path).toBe('nosniff')
    expect(r.headers.get('referrer-policy'), path).toBe('no-referrer')
    expect(r.headers.get('cross-origin-opener-policy'), path).toBe('same-origin')
  }
  // a refusal carries them too
  const refused = await createServer({ store, root, hosts: ['127.0.0.1:1'] }).request('/api/health')
  expect(refused.status).toBe(403)
  expect(refused.headers.get('x-content-type-options')).toBe('nosniff')
})

it('a body over the limit is refused before sign-in, whether its length is declared or not', async () => {
  const api = createApi({ store, root, token: 'secret' })
  const big = JSON.stringify({ title: 't', body: 'x'.repeat(BODY_MAX) })
  const declared = await api.request('/api/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(big.length) },
    body: big,
  })
  expect(declared.status).toBe(413)
  expect(await declared.json()).toMatchObject({
    ok: false,
    error: expect.stringMatching(/256 KiB/),
  })
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(big))
      controller.close()
    },
  })
  const chunked = await api.request('/api/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
    body: stream,
    duplex: 'half',
  } as RequestInit)
  expect(chunked.status).toBe(413)
  // a body under the limit reaches sign-in as before
  const small = await api.request('/api/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 't' }),
  })
  expect(small.status).toBe(401)
})

it("which files a run has is asked of the directory: the run's page reads none of them", async () => {
  store.upsertTask(
    {
      id: 't-1',
      repo: 'o/r',
      base_commit: 'a',
      fix_commit: 'b',
      issue: { title: 'Bug', body: 'broken' },
      hidden_tests: ['x.test.ts'],
      fail_to_pass: ['x > y'],
      pass_to_pass: 'suite',
      tags: [],
      spec_hash: 'h',
    },
    'ds',
  )
  const config = {
    name: 'c0',
    harness: 'claude-code' as const,
    model: 'claude-sonnet-5-5',
    skills: [],
    prompt_template: 'p.md',
    limits: { max_turns: 10, timeout_s: 60, budget_usd: 1 },
  }
  store.upsertConfig('cfg', config, 'p')
  store.createBenchmark({
    id: 'b',
    name: 'b',
    dataset: 'ds',
    config_id: 'cfg',
    split: 'all',
    repeats: 1,
  })
  store.insertRun(
    {
      id: 'r-1',
      task_id: 't-1',
      config_id: 'cfg',
      benchmark_id: 'b',
      repeat: 0,
      started_at: '2026-11-14T00:00:00Z',
      cost_usd: 0.1,
      duration_s: 10,
      outcome: 'fail',
      score: 0,
    },
    [],
  )
  const dir = await store.runDir('r-1')
  await writeFile(join(dir, 'diff.patch'), '+fix\n')
  // a directory of that name is no file
  await mkdir(join(dir, 'verify.log'))
  const read = vi.mocked(fs.readFile)
  read.mockClear()
  const r = await createApi({ store, root }).request('/api/runs/r-1')
  expect(r.status).toBe(200)
  expect(((await r.json()) as { files: string[] }).files).toEqual(['diff'])
  const artifacts = read.mock.calls.filter(([p]) => String(p).startsWith(dir))
  expect(artifacts).toEqual([])
})

// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

it('a write carries the API token next to its JSON content type', async () => {
  localStorage.setItem('tiller-token', 's3cret')
  const seen: Request[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Request(new URL(String(input), 'http://127.0.0.1'), init))
      return new Response(JSON.stringify({ ok: true, imported: [], errors: [] }))
    }),
  )
  const { api, json } = await import('./api')
  await api.tasks.import.$post({}, json({}))
  const [req] = seen
  expect(req?.headers.get('x-tiller-token')).toBe('s3cret')
  expect(req?.headers.get('content-type')).toBe('application/json')
  expect(await req?.text()).toBe('{}')
})

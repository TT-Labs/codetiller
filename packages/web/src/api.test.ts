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

it('marking a task as an experiment refreshes the metrics it is left out of', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ ok: true, item: { id: 'T-1' } })),
  )
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { renderHook, waitFor } = await import('@testing-library/react')
  const { createElement } = await import('react')
  const { useMetrics, useSetExperiment } = await import('./api')
  const client = new QueryClient()
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    createElement(QueryClientProvider, { client }, children)
  const metrics = renderHook(() => useMetrics(), { wrapper })
  await waitFor(() => expect(metrics.result.current.isSuccess).toBe(true))
  const read = metrics.result.current.dataUpdatedAt
  const toggle = renderHook(() => useSetExperiment('T-1'), { wrapper })
  await new Promise((r) => setTimeout(r, 5))
  toggle.result.current.mutate(true)
  await waitFor(() => expect(metrics.result.current.dataUpdatedAt).toBeGreaterThan(read))
})

it("a run's conversation is read once more when the run ends: its last lines are shown", async () => {
  let lines = 1
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        events: Array.from({ length: lines }, (_, i) => ({ kind: 'text', text: `line ${i}` })),
      }),
    ),
  )
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { renderHook, waitFor } = await import('@testing-library/react')
  const { createElement } = await import('react')
  const { useTaskRunTranscript } = await import('./api')
  // as the page has it: what was read stays fresh for a while
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } })
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    createElement(QueryClientProvider, { client }, children)
  const shown = renderHook(({ live }) => useTaskRunTranscript('T-1', 'r1', live), {
    wrapper,
    initialProps: { live: true },
  })
  await waitFor(() => expect(shown.result.current.data?.events).toHaveLength(1))
  // the agent writes its last line and the run ends before the next poll
  lines = 2
  shown.rerender({ live: false })
  await waitFor(() => expect(shown.result.current.data?.events).toHaveLength(2))
})

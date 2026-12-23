// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { TaskDetail } from '../../api'
import { TaskPage } from './TaskPage'

/** a task waiting for an answer, as `GET /api/tasks/:id` answers */
const detail = (id: string, state = 'REVIEW') =>
  ({
    item: {
      id,
      title: `Task ${id}`,
      state,
      repo: 'o/r',
      branch: 'tiller/x',
      base_commit: 'abcdef0123',
      config: 'c0',
      dataset: 'ds',
      body: 'b',
    },
    runs: [],
    events: [],
    pr: null,
    prState: null,
    verification: null,
    ci: null,
    review: null,
    deepReview: null,
    reviewCost: 0,
    preflight: null,
    approach: null,
    order: null,
    model: null,
    models: [],
    experiment: false,
    canRun: true,
  }) as unknown as TaskDetail

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** the page with both tasks already read, and a link from one to the other */
const show = (client: QueryClient, state?: string) => {
  for (const id of ['T-1', 'T-2']) client.setQueryData(['task', id], detail(id, state))
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/tasks/T-1']}>
        <Link to="/tasks/T-2">other task</Link>
        <Routes>
          <Route path="/tasks/:id" element={<TaskPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}
const draft = () => screen.getByPlaceholderText(/Requested changes/) as HTMLTextAreaElement

it('a refresh that fails keeps the task and the draft on the page, and says so', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ error: 'database is locked' }, { status: 500 })),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  show(client)
  fireEvent.change(draft(), { target: { value: 'half an answer' } })
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toMatch(
      /Could not refresh the task.*database is locked/,
    ),
  )
  expect(draft().value).toBe('half an answer')
})

it('a draft typed on one task does not show on the next', () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>(() => {})),
  )
  show(new QueryClient())
  fireEvent.change(draft(), { target: { value: 'for T-1 only' } })
  fireEvent.click(screen.getByText('other task'))
  expect(screen.getByText('Task T-2')).toBeTruthy()
  expect(draft().value).toBe('')
})

it('a task can be cancelled while its preflight runs, not while a write run does', () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>(() => {})),
  )
  show(new QueryClient(), 'PREFLIGHT')
  expect(screen.getByText('Cancel task')).toBeTruthy()
  cleanup()
  show(new QueryClient(), 'RUNNING')
  expect(screen.queryByText('Cancel task')).toBeNull()
})

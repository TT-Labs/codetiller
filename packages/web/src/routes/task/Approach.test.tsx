// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TaskDetail } from '../../api'
import { ApproachGate } from './Approach'

const WRITTEN = '## Rule\n\nSort by date.\n\n## Leaves out\n\nNothing.\n\n## Tests\n\na.test.ts'

/** a task at the approach's gate, as `GET /api/tasks/:id` answers */
const atGate = (approach: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
  ({
    item: { id: 'T-1', title: 'Sort it', state: 'WAITING_FOR_HUMAN', repo: 'o/r' },
    runs: [],
    events: [],
    approach: {
      state: 'waiting',
      requested: true,
      text: WRITTEN,
      approved_text: null,
      approved_by: null,
      approved_at: null,
      corrected: false,
      run_id: 'ap-1',
      cost_usd: 0.04,
      written_at: '2026-12-22T10:00:00.000Z',
      ...approach,
    },
    ...over,
  }) as unknown as TaskDetail

const requests: { url: string; body: unknown }[] = []
beforeEach(() => {
  requests.length = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(new URL(String(input), location.href), init)
      requests.push({
        url: new URL(request.url).pathname,
        body: await request.json().catch(() => null),
      })
      return Response.json({ ok: true, item: { id: 'T-1' } })
    }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const client = () => new QueryClient()
const show = (data: TaskDetail, qc = client()) =>
  render(
    <QueryClientProvider client={qc}>
      <ApproachGate data={data} />
    </QueryClientProvider>,
  )

it("shows the agent's approach; Approve approves it as written", async () => {
  show(atGate())
  expect(screen.getByText('Sort by date.')).toBeTruthy()
  fireEvent.click(screen.getByText('Approve'))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]).toEqual({ url: '/api/tasks/T-1/approach/approve', body: {} })
})

it('a correction starts from the agent text and is submitted as the approved text', async () => {
  show(atGate())
  fireEvent.click(screen.getByText('Correct it'))
  const box = screen.getByLabelText('Corrected approach') as HTMLTextAreaElement
  expect(box.value).toBe(WRITTEN)
  const submit = screen.getByText('Approve corrected text') as HTMLButtonElement
  // unchanged, it is the agent's text: Approve does that
  expect(submit.disabled).toBe(true)
  const own = WRITTEN.replace('Sort by date.', 'Sort in the view only.')
  fireEvent.change(box, { target: { value: own } })
  fireEvent.click(submit)
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]).toEqual({ url: '/api/tasks/T-1/approach/correct', body: { text: own } })
})

it('the agent failed to write one: no Approve, a person writes their own', async () => {
  show(atGate({ state: 'failed', text: null }))
  expect(screen.queryByText('Approve')).toBeNull()
  const box = screen.getByLabelText('Your approach')
  fireEvent.change(box, { target: { value: 'Do it my way.' } })
  fireEvent.click(screen.getByText('Approve corrected text'))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]?.body).toEqual({ text: 'Do it my way.' })
})

it('nothing to show when no approach waits', () => {
  for (const data of [
    atGate({ state: 'approved', approved_text: WRITTEN }),
    atGate({ state: 'requested', text: null, run_id: null }),
    atGate({}, { item: { id: 'T-1', title: 'Sort it', state: 'QUEUED', repo: 'o/r' } }),
    atGate({}, { approach: null }),
  ]) {
    const { container } = show(data)
    expect(container.textContent).toBe('')
    cleanup()
  }
})

it('a page open while the approach was written: Correct it starts from the text written since', () => {
  const qc = client()
  const writing = atGate(
    { state: 'requested', text: null, run_id: null, cost_usd: null },
    { item: { id: 'T-1', title: 'Sort it', state: 'PREFLIGHT', repo: 'o/r' } },
  )
  const { container, rerender } = show(writing, qc)
  expect(container.textContent).toBe('')
  rerender(
    <QueryClientProvider client={qc}>
      <ApproachGate data={atGate()} />
    </QueryClientProvider>,
  )
  fireEvent.click(screen.getByText('Correct it'))
  expect((screen.getByLabelText('Corrected approach') as HTMLTextAreaElement).value).toBe(WRITTEN)
})

it('written again after a failure, with the page open: Correct it starts from the new text', () => {
  const qc = client()
  const { rerender } = show(atGate({ state: 'failed', text: null }), qc)
  expect((screen.getByLabelText('Your approach') as HTMLTextAreaElement).value).toBe('')
  const again = WRITTEN.replace('Sort by date.', 'Sort by date, newest first.')
  rerender(
    <QueryClientProvider client={qc}>
      <ApproachGate data={atGate({ text: again })} />
    </QueryClientProvider>,
  )
  fireEvent.click(screen.getByText('Correct it'))
  expect((screen.getByLabelText('Corrected approach') as HTMLTextAreaElement).value).toBe(again)
  // discarded and opened again: the text as it is then, not the earlier edit
  fireEvent.change(screen.getByLabelText('Corrected approach'), { target: { value: 'mine' } })
  fireEvent.click(screen.getByText('Discard correction'))
  fireEvent.click(screen.getByText('Correct it'))
  expect((screen.getByLabelText('Corrected approach') as HTMLTextAreaElement).value).toBe(again)
})

// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TaskDetail } from '../../api'
import { Composer } from './Composer'

/** a task stopped by its preflight, as `GET /api/tasks/:id` answers */
const gated = (verdict: string, over: Record<string, unknown> = {}) =>
  ({
    item: { id: 'T-1', title: 'Sort it', state: 'WAITING_FOR_HUMAN', repo: 'o/r' },
    runs: [],
    events: [],
    preflight: {
      verdict,
      report: {
        summary: 's',
        files: [],
        concepts: [],
        dependencies: [],
        risks: [],
        questions: ['A or B? Recommended: A'],
        subtasks: verdict === 'too_large' ? [{ title: 'Part', body: 'b' }] : [],
      },
    },
    preflightLimits: null,
    preflightRecommends: true,
    order: null,
    model: null,
    models: [],
    canRun: true,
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
      return Response.json({ ok: true, item: {} })
    }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const show = (data: TaskDetail) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <Composer data={data} />
      </MemoryRouter>
    </QueryClientProvider>,
  )

it('questions that each recommend an option: one button accepts them', async () => {
  show(gated('unclear'))
  fireEvent.click(screen.getByText('Accept recommendations'))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]).toEqual({
    url: '/api/tasks/T-1/enqueue',
    body: { message: '', acceptRecommendations: true },
  })
})

it('a question without a recommendation: no such button, the answer is typed', () => {
  show(gated('unclear', { preflightRecommends: false }))
  expect(screen.queryByText('Accept recommendations')).toBeNull()
  expect(screen.getByText('Answer & start')).toBeTruthy()
})

it('too large: Run as one task sits next to the split and declines it', async () => {
  show(gated('too_large', { preflightRecommends: false }))
  expect(screen.getByText('Split into 1 tasks')).toBeTruthy()
  fireEvent.click(screen.getByText('Run as one task'))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]?.body).toEqual({ message: '', asOne: true })
})

it('too large with recommended questions: run as one and accept them in one action', async () => {
  show(gated('too_large'))
  fireEvent.click(screen.getByText('Run as one, accept recommendations'))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]?.body).toEqual({ message: '', asOne: true, acceptRecommendations: true })
})

/** a task not started yet, as `GET /api/tasks/:id` answers */
const fresh = (over: Record<string, unknown> = {}) =>
  gated('pass', {
    item: { id: 'T-1', title: 'Sort it', state: 'IMPORTED', repo: 'o/r' },
    preflight: null,
    preflightLimits: { max_files: 10 },
    approach: null,
    approachEnabled: true,
    ...over,
  })

it('write the approach first: a checkbox next to the preflight options asks for it on enqueue', async () => {
  show(fresh())
  expect(screen.getByLabelText('Skip preflight')).toBeTruthy()
  fireEvent.click(screen.getByLabelText('Write the approach first'))
  fireEvent.click(screen.getByText('Enqueue run'))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]).toEqual({
    url: '/api/tasks/T-1/enqueue',
    body: { message: '', skipPreflight: false, approach: true },
  })
})

it('left unchecked, the enqueue does not ask for an approach', async () => {
  show(fresh())
  fireEvent.click(screen.getByText('Enqueue run'))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]?.body).toEqual({ message: '', skipPreflight: false })
})

it('no checkbox when the factory writes no approaches, after a run, or once one is asked for', () => {
  for (const over of [
    { approachEnabled: false },
    // a server older than the page says nothing about it
    { approachEnabled: undefined },
    { runs: [{ id: 'r1' }], item: { id: 'T-1', title: 'Sort it', state: 'FAILED', repo: 'o/r' } },
    { approach: { state: 'requested' } },
  ]) {
    show(fresh(over))
    expect(screen.queryByLabelText('Write the approach first')).toBeNull()
    cleanup()
  }
})

it("at the approach's gate there is no composer: only approving or correcting starts the run", () => {
  const { container } = show(gated('pass', { approach: { state: 'waiting', text: 'x' } }))
  expect(container.textContent).toBe('')
})

it('the approach could not be written: the composer has it written again', async () => {
  show(gated('pass', { approach: { state: 'failed', text: null } }))
  expect(screen.getByText('The approach could not be written')).toBeTruthy()
  fireEvent.click(screen.getByText('Write it again'))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]?.body).toEqual({ message: '' })
})

it('the keyboard shortcut sends no empty answer and no second copy while one is on its way', async () => {
  // the server does not answer until released, so the first send stays pending
  let release = () => {}
  const held = new Promise<void>((r) => {
    release = r
  })
  let sent = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      sent++
      await held
      return Response.json({ ok: true, item: {} })
    }),
  )
  show(gated('unclear', { preflightRecommends: false }))
  const box = screen.getByPlaceholderText('Your answers to the questions…')
  const button = screen.getByText('Answer & start') as HTMLButtonElement
  const shortcut = () => fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
  shortcut()
  fireEvent.change(box, { target: { value: 'A' } })
  shortcut()
  await waitFor(() => expect(button.disabled).toBe(true))
  shortcut()
  release()
  // sent: the draft is cleared
  await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(''))
  expect(sent).toBe(1)
})

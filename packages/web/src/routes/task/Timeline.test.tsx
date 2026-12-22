// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { TaskDetail } from '../../api'
import { withoutCliNext } from './Approach'
import { Timeline } from './Timeline'

afterEach(cleanup)

const event = (id: number, over: Record<string, unknown>) => ({
  id,
  item_id: 'T-1',
  at: '2026-12-22T10:00:00.000Z',
  actor: 'human',
  text: null,
  run_id: null,
  verdict: null,
  person: null,
  cause: null,
  via: null,
  ...over,
})

const detail = (events: unknown[]) =>
  ({
    item: { id: 'T-1', title: 'Fix upload', state: 'QUEUED', repo: 'o/r', body: 'b' },
    runs: [],
    events,
    preflight: null,
  }) as unknown as TaskDetail

const show = (data: TaskDetail) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <Timeline data={data} />
      </MemoryRouter>
    </QueryClientProvider>,
  )

it('marks what a person did through an MCP client, and nothing else', () => {
  show(
    detail([
      event(1, { kind: 'created' }),
      event(2, { kind: 'message', text: 'please fix', via: 'mcp' }),
      event(3, { kind: 'enqueued', via: 'mcp' }),
      event(4, { kind: 'state', text: 'CANCELLED', person: 'bob' }),
    ]),
  )
  expect(screen.getByText('you via MCP')).toBeTruthy()
  const lines = screen.getAllByRole('listitem').map((li) => li.textContent ?? '')
  expect(lines.find((l) => l.includes('enqueued'))).toMatch(/enqueued via MCP/)
  expect(lines.find((l) => l.includes('created'))).not.toMatch(/MCP/)
  expect(lines.find((l) => l.includes('CANCELLED'))).toMatch(/state by bob · CANCELLED/)
  expect(lines.find((l) => l.includes('CANCELLED'))).not.toMatch(/MCP/)
})

it('approach entries: the agent text with its run behind a toggle, and who approved or corrected it', async () => {
  const requests: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(new URL(String(input), location.href), init)
      requests.push(new URL(request.url).pathname)
      return Response.json({ events: [] })
    }),
  )
  try {
    show(
      detail([
        event(1, {
          kind: 'approach',
          person: 'bo',
          text: 'asked for an approach: the first run waits until a person approves it',
        }),
        event(2, {
          kind: 'approach',
          actor: 'factory',
          run_id: 'ap-1',
          text: 'Approach written; the first run waits for a person (asked for when the task was queued).\n\n## Rule\n\nSort by date.\n\nNext: approve it (`tiller task approach T-1 --approve`) or replace it (`tiller task approach T-1 --correct <file|->`).',
        }),
        event(3, {
          kind: 'approach',
          person: 'ana',
          text: 'approach corrected: the first run follows this text\n\nSort in the view only.',
        }),
      ]),
    )
    const entries = screen.getAllByText('Approach').map((el) => el.closest('li')?.textContent)
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatch(/asked for.*by bo/)
    expect(entries[1]).toMatch(/written.*Sort by date\..*Approach conversation/s)
    expect(entries[2]).toMatch(/corrected.*by ana.*Sort in the view only\./s)
    // the CLI's next step is the card's buttons on the page
    expect(entries[1]).not.toMatch(/Next:|tiller task approach/)
    // the written approach links to its run, as the preflight's card does
    expect(screen.getAllByText('Approach conversation')).toHaveLength(1)
    fireEvent.click(screen.getByText('Approach conversation'))
    await waitFor(() => expect(requests).toEqual(['/api/tasks/T-1/runs/ap-1/transcript']))
  } finally {
    vi.unstubAllGlobals()
  }
})

it("an approach entry keeps a Next: of the agent's own text; only the factory's CLI tail goes", () => {
  const own = '## Rule\n\nSort.\n\nNext: the view.'
  expect(withoutCliNext(own)).toBe(own)
  expect(
    withoutCliNext(`${own}\n\nNext: approve it (\`tiller task approach T-1 --approve\`).`),
  ).toBe(own)
  expect(
    withoutCliNext(
      'Approach failed: timeout\n\nNext: enqueue again to have it written again, write it yourself (`tiller task approach T-1 --correct <file|->`), or cancel.',
    ),
  ).toBe('Approach failed: timeout')
})

// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it } from 'vitest'
import type { TaskDetail } from '../../api'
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

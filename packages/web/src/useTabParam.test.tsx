// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, expect, it } from 'vitest'
import { useTabParam } from './useTabParam'

afterEach(cleanup)

const TABS = ['overview', 'diff', 'transcript'] as const

function View() {
  const [tab, setTab] = useTabParam(TABS, 'overview')
  const { search } = useLocation()
  return (
    <>
      <output data-testid="tab">{tab}</output>
      <output data-testid="search">{search}</output>
      {TABS.map((t) => (
        <button key={t} type="button" onClick={() => setTab(t)}>
          {t}
        </button>
      ))}
    </>
  )
}

const at = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <View />
    </MemoryRouter>,
  )
const shown = (id: string) => screen.getByTestId(id).textContent

it('the tab is in the address; an unknown one is the default', () => {
  at('/tasks/T-1?tab=diff')
  expect(shown('tab')).toBe('diff')
  cleanup()
  at('/tasks/T-1?tab=nope')
  expect(shown('tab')).toBe('overview')
})

it('choosing a tab writes it; the default keeps the address clean, other parameters stay', () => {
  at('/tasks/T-1?run=r2')
  fireEvent.click(screen.getByText('transcript'))
  expect(shown('tab')).toBe('transcript')
  expect(shown('search')).toBe('?run=r2&tab=transcript')
  fireEvent.click(screen.getByText('overview'))
  expect(shown('tab')).toBe('overview')
  expect(shown('search')).toBe('?run=r2')
})

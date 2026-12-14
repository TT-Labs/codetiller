// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Tabs } from './Tabs'

afterEach(cleanup)

it('marks the selected tab, leaves hidden ones out, reports a choice', () => {
  const onChange = vi.fn()
  render(
    <Tabs
      label="Run"
      value="diff"
      onChange={onChange}
      tabs={[
        { id: 'overview', label: 'Overview' },
        { id: 'diff', label: 'Diff' },
        { id: 'verify', label: 'Verification log', hidden: true },
      ]}
    />,
  )
  expect(screen.getByRole('tablist').getAttribute('aria-label')).toBe('Run')
  const tabs = screen.getAllByRole('tab')
  expect(tabs.map((t) => t.textContent)).toEqual(['Overview', 'Diff'])
  expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'true'])
  fireEvent.click(screen.getByText('Overview'))
  expect(onChange).toHaveBeenCalledWith('overview')
})

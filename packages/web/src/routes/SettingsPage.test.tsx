// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { UnstableTests } from './SettingsPage'

afterEach(cleanup)

const test = (suite: string, test_id: string, clean_runs: number) => ({
  suite,
  test_id,
  outcomes: ['pass', 'fail'] as ('pass' | 'fail')[],
  seen_at: '2026-12-01T00:00:00Z',
  clean_runs,
})

it("lists a repository's unstable tests under a closed disclosure, with their clean runs", () => {
  render(
    <UnstableTests
      tests={[test('main', 'src/cart.test.ts > applies the discount', 1), test('api', 'x', 3)]}
    />,
  )
  const summary = screen.getByText('2 unstable tests')
  expect(summary.closest('details')?.open).toBe(false)
  fireEvent.click(summary)
  expect(screen.getByText('src/cart.test.ts > applies the discount')).toBeTruthy()
  expect(screen.getByText('(pass then fail; 1 clean run since)')).toBeTruthy()
  expect(screen.getByText('api: x')).toBeTruthy()
  expect(screen.getByText('(pass then fail; 3 clean runs since)')).toBeTruthy()
})

it('says when a repository has none', () => {
  render(<UnstableTests tests={[]} />)
  expect(screen.getByText('no unstable tests')).toBeTruthy()
})

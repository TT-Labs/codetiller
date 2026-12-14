// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { useNeedsYouCount, usePageTitle } from './title'

afterEach(cleanup)

function Page({ title }: { title?: string }) {
  usePageTitle(title)
  return null
}
function Layout({ count }: { count: number }) {
  useNeedsYouCount(count)
  return null
}

it('the tab title names the page and counts the tasks that need the human', () => {
  const layout = render(<Layout count={0} />)
  const page = render(<Page title="T-9 Oversized upload" />)
  expect(document.title).toBe('T-9 Oversized upload · codetiller')
  layout.rerender(<Layout count={2} />)
  expect(document.title).toBe('(2) T-9 Oversized upload · codetiller')
  page.rerender(<Page title="Tasks" />)
  expect(document.title).toBe('(2) Tasks · codetiller')
  // leaving the page takes its name with it; the count stays
  page.unmount()
  expect(document.title).toBe('(2) codetiller')
  layout.rerender(<Layout count={0} />)
  expect(document.title).toBe('codetiller')
})

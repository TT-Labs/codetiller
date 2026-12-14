// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TaskSummary } from './api'
import { notificationsSupported, useNeedsYouNotifications } from './notifications'

const sent: { title: string; body?: string; tag?: string }[] = []
class FakeNotification {
  static permission = 'granted'
  onclick: (() => void) | null = null
  constructor(title: string, opts: { body?: string; tag?: string } = {}) {
    sent.push({ title, ...opts })
  }
  close() {}
}

const task = (id: string, state: string, title = 'a task') =>
  ({ id, state, title }) as unknown as TaskSummary

function Watch({ items }: { items: TaskSummary[] | undefined }) {
  useNeedsYouNotifications(items)
  return null
}

let focused = false
beforeEach(() => {
  sent.length = 0
  focused = false
  FakeNotification.permission = 'granted'
  vi.stubGlobal('Notification', FakeNotification)
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('tells about a task that starts needing the human, not about what was there on load', () => {
  expect(notificationsSupported()).toBe(true)
  const view = render(<Watch items={undefined} />)
  view.rerender(<Watch items={[task('T-1', 'RUNNING'), task('T-2', 'REVIEW')]} />)
  expect(sent).toEqual([])
  view.rerender(
    <Watch items={[task('T-1', 'WAITING_FOR_HUMAN', 'Fix upload'), task('T-2', 'REVIEW')]} />,
  )
  expect(sent).toEqual([
    { title: 'T-1 needs your answer', body: 'Fix upload', tag: 'codetiller-T-1' },
  ])
  // a state that needs nobody is not news; the same state twice is not either
  view.rerender(<Watch items={[task('T-1', 'QUEUED'), task('T-2', 'REVIEW')]} />)
  view.rerender(
    <Watch items={[task('T-1', 'FAILED'), task('T-2', 'REVIEW'), task('T-3', 'PR_OPEN')]} />,
  )
  expect(sent.map((n) => n.title)).toEqual([
    'T-1 needs your answer',
    'T-1 failed',
    'T-3 has a pull request to review',
  ])
})

it('stays quiet without permission, and while the tab is in front', () => {
  FakeNotification.permission = 'default'
  const view = render(<Watch items={[task('T-1', 'RUNNING')]} />)
  view.rerender(<Watch items={[task('T-1', 'REVIEW')]} />)
  expect(sent).toEqual([])

  FakeNotification.permission = 'granted'
  focused = true
  view.rerender(<Watch items={[task('T-1', 'FAILED')]} />)
  expect(sent).toEqual([])
  // and what it missed while in front is not reported later
  focused = false
  view.rerender(<Watch items={[task('T-1', 'FAILED')]} />)
  expect(sent).toEqual([])
})

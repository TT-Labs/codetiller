import { expect, it } from 'vitest'
import { Store } from '../store/store.js'
import { NO_PREFLIGHT } from './base.js'
import { WorkItems } from './items.js'
import { entryPath, estimatedPaths, fileHold, sharedPaths } from './overlap.js'

it('finds the path in what a preflight names a file by', () => {
  expect(entryPath('src/a.ts')).toBe('src/a.ts')
  expect(entryPath('src/a.ts — add the hold')).toBe('src/a.ts')
  expect(entryPath('`src/a.ts` (new)')).toBe('src/a.ts')
  expect(entryPath('./src/a.ts: tests')).toBe('src/a.ts')
  expect(entryPath('/workspace/README.md')).toBe('README.md')
  expect(entryPath('- docs/')).toBe('docs/')
  expect(entryPath('src/components/*.tsx')).toBe('src/components/')
  // not a path: a word, an absolute path outside the repository, a way out of it
  expect(entryPath('persistence')).toBeUndefined()
  expect(entryPath('/etc/passwd')).toBeUndefined()
  expect(entryPath('../other/a.ts')).toBeUndefined()
  expect(estimatedPaths(['src/a.ts — x', '`src/a.ts`', 'tests'])).toEqual(['src/a.ts'])
})

it('files overlap when they are the same or one lies under a directory the other names', () => {
  expect(sharedPaths(['src/a.ts', 'src/b.ts'], ['src/b.ts', 'src/c.ts'])).toEqual(['src/b.ts'])
  expect(sharedPaths(['docs/tasks.md'], ['docs/'])).toEqual(['docs/tasks.md'])
  expect(sharedPaths(['docs/'], ['docs/tasks.md'])).toEqual(['docs/'])
  expect(sharedPaths(['src/a.ts'], ['src/a.tsx'])).toEqual([])
  expect(sharedPaths(['src/a.ts'], [])).toEqual([])
})

function store() {
  const items = new WorkItems(new Store(':memory:', '/tmp/tiller-overlap-artifacts'))
  const task = (files: string[] | null, repo = 'o/r') => {
    const t = items.create({
      title: 't',
      body: '',
      repo,
      dataset: 'p',
      config: 'c',
      base_commit: 'abc',
      source: 'manual',
      external_url: null,
    })
    if (files)
      items.setPreflight(t.id, {
        ...NO_PREFLIGHT,
        verdict: 'pass',
        report: {
          summary: '',
          files,
          concepts: [],
          dependencies: [],
          risks: [],
          questions: [],
          subtasks: [],
        },
      })
    return t
  }
  return { items, task }
}

it('a task waits for a running task or an open pull request its files overlap with', () => {
  const { items, task } = store()
  const mine = task(['src/a.ts', 'src/b.ts'])
  const running = task(['src/b.ts — also'])
  const none = new Set<string>()
  // queued, not running, no pull request: holds no one
  expect(fileHold(items, none, mine.id)).toBeUndefined()
  // taken off the queue by the worker in this pass, before it shows RUNNING
  expect(fileHold(items, new Set([running.id]), mine.id)).toMatchObject({
    id: running.id,
    why: 'running',
    files: ['src/b.ts'],
  })
  items.transition(running.id, ['IMPORTED'], 'RUNNING')
  expect(fileHold(items, none, mine.id)).toMatchObject({ id: running.id, why: 'running' })
  items.transition(running.id, ['RUNNING'], 'PR_OPEN')
  // ended without a pull request: nothing in flight any more
  expect(fileHold(items, none, mine.id)).toBeUndefined()
  items.pulls.setPr(running.id, { number: 7, url: 'u' })
  expect(fileHold(items, none, mine.id)).toMatchObject({ why: 'pr', pr: 7, files: ['src/b.ts'] })
  // merged: the task's turn
  items.transition(running.id, ['PR_OPEN'], 'COMPLETED')
  expect(fileHold(items, none, mine.id)).toBeUndefined()
})

it('no estimate on either side, another repository, an attempt of the same group, a human: no hold', () => {
  const { items, task } = store()
  const busy = task(['src/a.ts'])
  items.transition(busy.id, ['IMPORTED'], 'RUNNING')
  // no estimate: the queue cannot tell what it touches
  expect(fileHold(items, new Set(), task(null).id)).toBeUndefined()
  const unestimated = task(null)
  items.transition(unestimated.id, ['IMPORTED'], 'RUNNING')
  // another repository
  expect(fileHold(items, new Set(), task(['src/a.ts'], 'o/other').id)).toBeUndefined()
  // an attempt of the same group does the same work on purpose
  const sibling = task(['src/a.ts'])
  items.addAttempt(busy.id, busy.id, 1)
  items.addAttempt(sibling.id, busy.id, 2)
  expect(fileHold(items, new Set(), sibling.id)).toBeUndefined()
  // sent out of order by a human
  const mine = task(['src/a.ts'])
  expect(fileHold(items, new Set(), mine.id)).toMatchObject({ id: busy.id })
  items.setOutOfOrder(mine.id)
  expect(fileHold(items, new Set(), mine.id)).toBeUndefined()
})

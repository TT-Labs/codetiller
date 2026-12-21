import { expect, it } from 'vitest'
import { Store } from '../store/store.js'
import { NO_PREFLIGHT } from './base.js'
import { WorkItems } from './items.js'
import {
  describeHold,
  entryPath,
  estimatedPaths,
  failedOverlap,
  fileHold as holdIn,
  inFlight,
  queueSetting,
  sharedPaths,
  wasHeld,
} from './overlap.js'

/** the hold as a pass of the queue sees it, work in flight read once */
const fileHold = (items: WorkItems, active: ReadonlySet<string>, id: string) =>
  holdIn(items, inFlight(items, active), id)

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

it('brackets that form a route segment and parentheses are part of the path', () => {
  // Next.js and SvelteKit dynamic routes, not globs
  expect(entryPath('app/[id]/page.tsx')).toBe('app/[id]/page.tsx')
  expect(entryPath('`app/[id]/page.tsx` — the detail page')).toBe('app/[id]/page.tsx')
  expect(entryPath('pages/[id].tsx')).toBe('pages/[id].tsx')
  expect(entryPath('app/[...slug]/page.tsx')).toBe('app/[...slug]/page.tsx')
  expect(entryPath('app/[[...slug]]/page.tsx')).toBe('app/[[...slug]]/page.tsx')
  expect(entryPath('src/routes/blog/[slug]/+page.svelte')).toBe(
    'src/routes/blog/[slug]/+page.svelte',
  )
  expect(entryPath('app/blog/[slug]')).toBe('app/blog/[slug]')
  // route groups keep their parentheses
  expect(entryPath('app/(marketing)/about/page.tsx (new)')).toBe('app/(marketing)/about/page.tsx')
  expect(entryPath('(marketing)/layout.tsx')).toBe('(marketing)/layout.tsx')
  // a bracket or parenthesis the path did not open is the entry's
  expect(entryPath('[src/a.ts]')).toBe('src/a.ts')
  expect(entryPath('see src/a.ts)')).toBeUndefined()
  // a character class is still a glob
  expect(entryPath('src/[ab]*.ts')).toBe('src/')
  expect(entryPath('src/file[0-9].ts')).toBe('src/')
  // one dynamic route no longer covers its siblings
  expect(
    sharedPaths(estimatedPaths(['app/[id]/page.tsx']), estimatedPaths(['app/about/page.tsx'])),
  ).toEqual([])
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

it('a failed task holds no one back; it is still named as an overlap', () => {
  const { items, task } = store()
  const mine = task(['src/a.ts'])
  const failed = task(['src/a.ts'])
  items.transition(failed.id, ['IMPORTED'], 'FAILED')
  items.pulls.setPr(failed.id, { number: 3, url: 'u' })
  const flight = inFlight(items, new Set())
  expect(holdIn(items, flight, mine.id)).toBeUndefined()
  const named = failedOverlap(items, flight, mine.id)
  expect(named).toMatchObject({ id: failed.id, state: 'FAILED', why: 'pr', pr: 3 })
  expect(named && describeHold(named)).toBe(
    `overlaps with ${failed.id} (FAILED, PR #3 open): both are expected to change src/a.ts. Does not wait for a failed task`,
  )
  // a task in flight that holds comes first
  const running = task(['src/a.ts'])
  items.transition(running.id, ['IMPORTED'], 'RUNNING')
  expect(fileHold(items, new Set(), mine.id)).toMatchObject({ id: running.id })
})

it('work in flight is read once: running, taken off the queue, open pull requests, with estimates', () => {
  const { items, task } = store()
  const running = task(['a.ts'])
  items.transition(running.id, ['IMPORTED'], 'RUNNING')
  const taken = task(['b.ts'])
  const unestimated = task(null)
  items.transition(unestimated.id, ['IMPORTED'], 'RUNNING')
  const pr = task(['c.ts'])
  items.transition(pr.id, ['IMPORTED'], 'PR_OPEN')
  items.pulls.setPr(pr.id, { number: 5, url: 'u' })
  // running with a pull request (an update): listed once, as running
  items.pulls.setPr(running.id, { number: 6, url: 'u' })
  expect(inFlight(items, new Set([taken.id])).map((f) => [f.item.id, f.why])).toEqual([
    [running.id, 'running'],
    [taken.id, 'running'],
    [pr.id, 'pr'],
  ])
})

it('the timeline says whether the queue held a task back', () => {
  const { items, task } = store()
  const t = task(['a.ts'])
  expect(wasHeld(items, t.id)).toBe(false)
  items.event(
    t.id,
    'factory',
    'state',
    describeHold({ id: 'T-9', state: 'PR_OPEN', why: 'pr', pr: 2, files: ['a.ts'] }),
  )
  expect(wasHeld(items, t.id)).toBe(true)
})

/** a write run of the task, as the review loop's rounds and a person's answers leave them */
function ran(items: WorkItems, id: string, n = 1) {
  const sql = items.store.sql
  if (!items.store.getConfig('cfg'))
    sql.run(
      `INSERT INTO configs (id, harness, model, skills, prompt_template_hash, limits, created_at)
       VALUES ('cfg', 'claude-code', 'm', '[]', 'h', '{}', 't')`,
    )
  items.startRun({ id: `${id}-r${n}`, item_id: id, config_id: 'cfg', session_id: null })
}

it('a task between rounds of the review loop holds an overlapping one back', () => {
  const { items, task } = store()
  const mine = task(['src/a.ts'])
  const looping = task(['src/a.ts'])
  // round 1 ran; the loop queued round 2, no pull request yet
  items.transition(looping.id, ['IMPORTED'], 'RUNNING')
  ran(items, looping.id)
  items.transition(looping.id, ['RUNNING'], 'QUEUED')
  const hold = fileHold(items, new Set(), mine.id)
  expect(hold).toMatchObject({
    id: looping.id,
    state: 'QUEUED',
    why: 'started',
    files: ['src/a.ts'],
  })
  const said = hold && describeHold(hold)
  expect(said).toBe(
    `waits for ${looping.id} (QUEUED, no open pull request): both are expected to change src/a.ts. Starts once ${looping.id} is done (its pull request merged or closed, or the task completed, cancelled or failed)`,
  )
  // the timeline entry counts as held (metrics, the base moved when its turn comes)
  items.event(mine.id, 'factory', 'state', said ?? '')
  expect(wasHeld(items, mine.id)).toBe(true)
  // round 2 opens the pull request: held by it now
  items.transition(looping.id, ['QUEUED'], 'PR_OPEN')
  items.pulls.setPr(looping.id, { number: 4, url: 'u' })
  expect(fileHold(items, new Set(), mine.id)).toMatchObject({ why: 'pr', pr: 4 })
})

it('a task waiting for a person, or in local review, holds back until it is done', () => {
  const { items, task } = store()
  const mine = task(['src/a.ts'])
  const asking = task(['src/'])
  items.transition(asking.id, ['IMPORTED'], 'RUNNING')
  ran(items, asking.id)
  items.transition(asking.id, ['RUNNING'], 'WAITING_FOR_HUMAN')
  expect(fileHold(items, new Set(), mine.id)).toMatchObject({
    id: asking.id,
    state: 'WAITING_FOR_HUMAN',
    why: 'started',
    files: ['src/a.ts'],
  })
  items.transition(asking.id, ['WAITING_FOR_HUMAN'], 'REVIEW')
  expect(fileHold(items, new Set(), mine.id)).toMatchObject({ id: asking.id, state: 'REVIEW' })
  for (const done of ['COMPLETED', 'CANCELLED', 'FAILED'] as const) {
    items.transition(asking.id, ['REVIEW', 'COMPLETED', 'CANCELLED', 'FAILED'], done)
    expect(fileHold(items, new Set(), mine.id)).toBeUndefined()
    expect(failedOverlap(items, inFlight(items, new Set()), mine.id)).toBeUndefined()
  }
})

it('a task that has not run yet holds no one, wherever its preflight stopped it', () => {
  const { items, task } = store()
  const mine = task(['src/a.ts'])
  // stopped at the preflight's gate: no write run, nothing of it on the base yet
  const gated = task(['src/a.ts'])
  items.transition(gated.id, ['IMPORTED'], 'WAITING_FOR_HUMAN')
  const queued = task(['src/a.ts'])
  items.transition(queued.id, ['IMPORTED'], 'QUEUED')
  expect(fileHold(items, new Set(), mine.id)).toBeUndefined()
  expect(inFlight(items, new Set())).toEqual([])
})

it('factory.queue.overlap is hold or off, hold when absent', () => {
  expect(queueSetting(undefined)).toEqual({ overlap: 'hold' })
  expect(queueSetting(null)).toEqual({ overlap: 'hold' })
  expect(queueSetting({})).toEqual({ overlap: 'hold' })
  expect(queueSetting({ overlap: 'off' })).toEqual({ overlap: 'off' })
  expect(queueSetting({ overlap: 'hold' })).toEqual({ overlap: 'hold' })
  expect(() => queueSetting({ overlap: 'wait' })).toThrow(
    'tiller.yaml factory.queue.overlap: "wait" is not one of hold, off',
  )
  expect(() => queueSetting({ overlap: false })).toThrow(/factory\.queue\.overlap: false/)
  expect(() => queueSetting({ overlpa: 'off' })).toThrow(/factory\.queue: unknown key overlpa/)
  expect(() => queueSetting('off')).toThrow(/factory\.queue: a map/)
})

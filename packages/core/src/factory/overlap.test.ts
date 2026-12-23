import { expect, it, vi } from 'vitest'
import { Store } from '../store/store.js'
import { NO_PREFLIGHT } from './base.js'
import { checkEventRows, oldRow } from './event-rows.testing.js'
import { WorkItems } from './items.js'
import {
  describeHold,
  entryPath,
  estimatedPaths,
  type FileHold,
  heldEvent,
  fileHold as holdIn,
  idleOverlap,
  inFlight,
  queueSetting,
  sharedPaths,
  staleDaysSetting,
  wasHeld,
} from './overlap.js'
import { repoSettings, SECURITY_OFF } from './security.js'
import { seedState } from './state.testing.js'

checkEventRows()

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
  seedState(items, running.id, ['IMPORTED'], 'RUNNING')
  expect(fileHold(items, none, mine.id)).toMatchObject({ id: running.id, why: 'running' })
  seedState(items, running.id, ['RUNNING'], 'PR_OPEN')
  // ended without a pull request: nothing in flight any more
  expect(fileHold(items, none, mine.id)).toBeUndefined()
  items.pulls.setPr(running.id, { number: 7, url: 'u' })
  expect(fileHold(items, none, mine.id)).toMatchObject({ why: 'pr', pr: 7, files: ['src/b.ts'] })
  // merged: the task's turn
  seedState(items, running.id, ['PR_OPEN'], 'COMPLETED')
  expect(fileHold(items, none, mine.id)).toBeUndefined()
})

it('no estimate on either side, another repository, an attempt of the same group, a human: no hold', () => {
  const { items, task } = store()
  const busy = task(['src/a.ts'])
  seedState(items, busy.id, ['IMPORTED'], 'RUNNING')
  // no estimate: the queue cannot tell what it touches
  expect(fileHold(items, new Set(), task(null).id)).toBeUndefined()
  const unestimated = task(null)
  seedState(items, unestimated.id, ['IMPORTED'], 'RUNNING')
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
  seedState(items, failed.id, ['IMPORTED'], 'FAILED')
  items.pulls.setPr(failed.id, { number: 3, url: 'u' })
  const flight = inFlight(items, new Set())
  expect(holdIn(items, flight, mine.id)).toBeUndefined()
  const named = idleOverlap(items, flight, mine.id)
  expect(named).toMatchObject({ id: failed.id, state: 'FAILED', why: 'pr', pr: 3 })
  expect(named && describeHold(named)).toBe(
    `overlaps with ${failed.id} (FAILED, PR #3 open): both are expected to change src/a.ts. Does not wait for a failed task`,
  )
  // a task in flight that holds comes first
  const running = task(['src/a.ts'])
  seedState(items, running.id, ['IMPORTED'], 'RUNNING')
  expect(fileHold(items, new Set(), mine.id)).toMatchObject({ id: running.id })
})

it('work in flight is read once: running, taken off the queue, open pull requests, with estimates', () => {
  const { items, task } = store()
  const running = task(['a.ts'])
  seedState(items, running.id, ['IMPORTED'], 'RUNNING')
  const taken = task(['b.ts'])
  const unestimated = task(null)
  seedState(items, unestimated.id, ['IMPORTED'], 'RUNNING')
  const pr = task(['c.ts'])
  seedState(items, pr.id, ['IMPORTED'], 'PR_OPEN')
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
  const hold: FileHold = { id: 'T-9', state: 'PR_OPEN', why: 'pr', pr: 2, files: ['a.ts'] }
  const said = heldEvent(hold)
  expect(said).toEqual({ text: describeHold(hold), cause: 'held', detail: { task: 'T-9' } })
  // by the entry's cause: the words alone, on an entry with another one, say nothing
  oldRow(items, t.id, 'state', said.text, { cause: 'waited' })
  expect(wasHeld(items, t.id)).toBe(false)
  items.say(t.id, 'state', { ...said, text: 'reworded' })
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
  seedState(items, looping.id, ['IMPORTED'], 'RUNNING')
  ran(items, looping.id)
  seedState(items, looping.id, ['RUNNING'], 'QUEUED')
  const hold = fileHold(items, new Set(), mine.id)
  expect(hold).toMatchObject({
    id: looping.id,
    state: 'QUEUED',
    why: 'started',
    files: ['src/a.ts'],
  })
  const said = hold && describeHold(hold)
  expect(said).toBe(
    `waits for ${looping.id} (QUEUED, no open pull request): both are expected to change src/a.ts. Starts once ${looping.id} is done (its pull request merged or closed, or the task completed, cancelled or failed). Three ways out: wait, park ${looping.id}, or send this one out of order`,
  )
  // the timeline entry counts as held (metrics, the base moved when its turn comes)
  if (hold) items.say(mine.id, 'state', heldEvent(hold))
  expect(wasHeld(items, mine.id)).toBe(true)
  // round 2 opens the pull request: held by it now
  seedState(items, looping.id, ['QUEUED'], 'PR_OPEN')
  items.pulls.setPr(looping.id, { number: 4, url: 'u' })
  expect(fileHold(items, new Set(), mine.id)).toMatchObject({ why: 'pr', pr: 4 })
})

it('a task waiting for a person, or in local review, holds back until it is done', () => {
  const { items, task } = store()
  const mine = task(['src/a.ts'])
  const asking = task(['src/'])
  seedState(items, asking.id, ['IMPORTED'], 'RUNNING')
  ran(items, asking.id)
  seedState(items, asking.id, ['RUNNING'], 'WAITING_FOR_HUMAN')
  expect(fileHold(items, new Set(), mine.id)).toMatchObject({
    id: asking.id,
    state: 'WAITING_FOR_HUMAN',
    why: 'started',
    files: ['src/a.ts'],
  })
  seedState(items, asking.id, ['WAITING_FOR_HUMAN'], 'REVIEW')
  expect(fileHold(items, new Set(), mine.id)).toMatchObject({ id: asking.id, state: 'REVIEW' })
  for (const done of ['COMPLETED', 'CANCELLED', 'FAILED'] as const) {
    seedState(items, asking.id, ['REVIEW', 'COMPLETED', 'CANCELLED', 'FAILED'], done)
    expect(fileHold(items, new Set(), mine.id)).toBeUndefined()
    expect(idleOverlap(items, inFlight(items, new Set()), mine.id)).toBeUndefined()
  }
})

it('a task that has not run yet holds no one, wherever its preflight stopped it', () => {
  const { items, task } = store()
  const mine = task(['src/a.ts'])
  // stopped at the preflight's gate: no write run, nothing of it on the base yet
  const gated = task(['src/a.ts'])
  seedState(items, gated.id, ['IMPORTED'], 'WAITING_FOR_HUMAN')
  const queued = task(['src/a.ts'])
  seedState(items, queued.id, ['IMPORTED'], 'QUEUED')
  expect(fileHold(items, new Set(), mine.id)).toBeUndefined()
  expect(inFlight(items, new Set())).toEqual([])
})

it('factory.queue.overlap is hold or off, hold when absent', () => {
  const held = { overlap: 'hold', overlap_stale_days: 3 }
  expect(queueSetting(undefined)).toEqual(held)
  expect(queueSetting(null)).toEqual(held)
  expect(queueSetting({})).toEqual(held)
  expect(queueSetting({ overlap: 'off' })).toEqual({ ...held, overlap: 'off' })
  expect(queueSetting({ overlap: 'hold' })).toEqual(held)
  expect(() => queueSetting({ overlap: 'wait' })).toThrow(
    'tiller.yaml factory.queue.overlap: "wait" is not one of hold, off',
  )
  expect(() => queueSetting({ overlap: false })).toThrow(/factory\.queue\.overlap: false/)
  expect(() => queueSetting({ overlpa: 'off' })).toThrow(/factory\.queue: unknown key overlpa/)
  expect(() => queueSetting('off')).toThrow(/factory\.queue: a map/)
})

it('factory.queue.overlap_stale_days is a whole number of days, 3 when absent, 0 = never', () => {
  expect(queueSetting({ overlap_stale_days: 7 })).toEqual({
    overlap: 'hold',
    overlap_stale_days: 7,
  })
  expect(queueSetting({ overlap: 'off', overlap_stale_days: 0 })).toEqual({
    overlap: 'off',
    overlap_stale_days: 0,
  })
  expect(queueSetting({ overlap_stale_days: null })).toEqual({
    overlap: 'hold',
    overlap_stale_days: 3,
  })
  for (const bad of [-1, 1.5, '3', true])
    expect(() => queueSetting({ overlap_stale_days: bad })).toThrow(
      `tiller.yaml factory.queue.overlap_stale_days: ${JSON.stringify(bad)} is not a whole number of days (0 = never stale)`,
    )
  expect(staleDaysSetting(undefined, 'x')).toBeUndefined()
})

const DAY = 24 * 60 * 60 * 1000

/** everything of the task happened `days` ago: its row, its timeline, its runs, its pushes */
function age(items: WorkItems, id: string, days: number) {
  const at = new Date(Date.now() - days * DAY - 60_000).toISOString()
  const sql = items.store.sql
  sql.run('UPDATE work_items SET updated_at = ? WHERE id = ?', at, id)
  sql.run('UPDATE work_events SET at = ? WHERE item_id = ?', at, id)
  sql.run('UPDATE work_runs SET started_at = ?, finished_at = ? WHERE item_id = ?', at, at, id)
  sql.run('UPDATE work_pushes SET pushed_at = ? WHERE item_id = ?', at, id)
  sql.run('UPDATE work_pr_activity SET at = ? WHERE item_id = ? AND at IS NOT NULL', at, id)
}

it('a task in REVIEW or WAITING_FOR_HUMAN without activity for overlap_stale_days holds no one', () => {
  const { items, task } = store()
  const mine = task(['src/a.ts'])
  const asking = task(['src/a.ts'])
  seedState(items, asking.id, ['IMPORTED'], 'RUNNING')
  ran(items, asking.id)
  seedState(items, asking.id, ['RUNNING'], 'WAITING_FOR_HUMAN')
  items.event(asking.id, 'agent', 'message', 'which format?')
  const hold = (staleDays?: number) =>
    holdIn(items, inFlight(items, new Set()), mine.id, staleDays === undefined ? {} : { staleDays })
  const idle = (staleDays?: number) =>
    idleOverlap(
      items,
      inFlight(items, new Set()),
      mine.id,
      staleDays === undefined ? {} : { staleDays },
    )

  // fresh: it holds
  expect(hold()).toMatchObject({ id: asking.id, why: 'started' })
  expect(hold()?.stale).toBeUndefined()
  // 2 days quiet: still under the default of 3
  age(items, asking.id, 2)
  expect(hold()).toMatchObject({ id: asking.id })
  // 4 days quiet: stale, named but not waited for
  age(items, asking.id, 4)
  expect(hold()).toBeUndefined()
  const named = idle()
  expect(named).toMatchObject({ id: asking.id, stale: { days: 4, after: 3 } })
  expect(named && describeHold(named)).toBe(
    `overlaps with ${asking.id} (WAITING_FOR_HUMAN, no activity for 4 days): both are expected to change src/a.ts. Does not wait for a task without activity for 3 days`,
  )
  // a longer setting, or 0 (never stale): it holds again
  expect(hold(5)).toMatchObject({ id: asking.id })
  expect(hold(0)).toMatchObject({ id: asking.id })
  expect(idle(0)).toBeUndefined()
  // one day is said as such
  const one = idle(1)
  expect(one && describeHold(one)).toMatch(
    /no activity for 4 days\): .* without activity for 1 day$/,
  )

  // in REVIEW with an open pull request: stale by its state, the pull request named
  seedState(items, asking.id, ['WAITING_FOR_HUMAN'], 'REVIEW')
  items.pulls.setPr(asking.id, { number: 8, url: 'u' })
  age(items, asking.id, 4)
  expect(hold()).toBeUndefined()
  expect(idle()).toMatchObject({ why: 'pr', pr: 8, state: 'REVIEW' })
  expect(describeHold(idle() as NonNullable<ReturnType<typeof idle>>)).toBe(
    `overlaps with ${asking.id} (REVIEW, PR #8 open, no activity for 4 days): both are expected to change src/a.ts. Does not wait for a task without activity for 3 days`,
  )

  // what moves the work counts: a person's action, a run, a push
  items.event(asking.id, 'human', 'message', 'csv')
  expect(hold()).toMatchObject({ id: asking.id })
  age(items, asking.id, 4)
  ran(items, asking.id, 2)
  expect(hold()).toMatchObject({ id: asking.id })
  age(items, asking.id, 4)
  items.pulls.addPush(asking.id, 'abc123')
  expect(hold()).toMatchObject({ id: asking.id })
  age(items, asking.id, 4)
  expect(hold()).toBeUndefined()
  // an update of the task's row alone does not
  items.store.sql.run(
    'UPDATE work_items SET updated_at = ? WHERE id = ?',
    new Date().toISOString(),
    asking.id,
  )
  expect(hold()).toBeUndefined()
})

it("a REVIEW task whose only entries in its quiet days are the PR sync's goes stale", () => {
  const { items, task } = store()
  const mine = task(['src/a.ts'])
  const idle = task(['src/a.ts'])
  seedState(items, idle.id, ['IMPORTED'], 'RUNNING')
  ran(items, idle.id)
  seedState(items, idle.id, ['RUNNING'], 'REVIEW')
  items.pulls.setPr(idle.id, { number: 6, url: 'u' })
  age(items, idle.id, 4)
  // the sync went on writing about its pull request: CI, a conflict, a base move
  items.event(idle.id, 'factory', 'state', 'CI failed on the pull request: test')
  items.event(idle.id, 'factory', 'state', 'pull request conflicts with main')
  items.event(idle.id, 'factory', 'state', 'base moved: merged main into the branch')
  items.store.sql.run(
    'UPDATE work_items SET updated_at = ? WHERE id = ?',
    new Date().toISOString(),
    idle.id,
  )
  const flight = inFlight(items, new Set())
  expect(holdIn(items, flight, mine.id)).toBeUndefined()
  expect(idleOverlap(items, flight, mine.id)).toMatchObject({
    id: idle.id,
    state: 'REVIEW',
    pr: 6,
    stale: { days: 4, after: 3 },
  })
})

it('reads when the work last moved for all tasks in flight in one query', () => {
  const { items, task } = store()
  const ids = [task(['src/a.ts']), task(['src/b.ts'])].map((t) => t.id)
  for (const id of ids) {
    seedState(items, id, ['IMPORTED'], 'RUNNING')
    ran(items, id)
    seedState(items, id, ['RUNNING'], 'WAITING_FOR_HUMAN')
  }
  const spy = vi.spyOn(items, 'lastActivity')
  expect(inFlight(items, new Set())).toHaveLength(2)
  expect(spy).toHaveBeenCalledTimes(1)
  expect(spy.mock.calls[0]?.[0]).toEqual(ids)
  expect([...items.lastActivity(ids).keys()].sort()).toEqual([...ids].sort())
  expect(items.lastActivity([]).size).toBe(0)
})

it('a running task and one between rounds never go stale; a quiet one in PR_OPEN does', () => {
  const { items, task } = store()
  const mine = task(['src/a.ts'])
  const running = task(['src/a.ts'])
  seedState(items, running.id, ['IMPORTED'], 'RUNNING')
  age(items, running.id, 30)
  expect(holdIn(items, inFlight(items, new Set()), mine.id)).toMatchObject({ id: running.id })
  seedState(items, running.id, ['RUNNING'], 'CANCELLED')
  const pr = task(['src/a.ts'])
  seedState(items, pr.id, ['IMPORTED'], 'PR_OPEN')
  items.pulls.setPr(pr.id, { number: 2, url: 'u' })
  items.pulls.setActivity(pr.id, null)
  age(items, pr.id, 30)
  expect(holdIn(items, inFlight(items, new Set()), mine.id)).toBeUndefined()
  expect(idleOverlap(items, inFlight(items, new Set()), mine.id)).toMatchObject({
    id: pr.id,
    stale: { days: 30, after: 3 },
  })
  // the same task running again (an update, a follow-up run): it holds, however long it was quiet
  seedState(items, pr.id, ['PR_OPEN'], 'RUNNING')
  expect(holdIn(items, inFlight(items, new Set()), mine.id)).toMatchObject({ id: pr.id })
  seedState(items, pr.id, ['RUNNING'], 'COMPLETED')
  const looping = task(['src/a.ts'])
  seedState(items, looping.id, ['IMPORTED'], 'RUNNING')
  ran(items, looping.id)
  seedState(items, looping.id, ['RUNNING'], 'QUEUED')
  age(items, looping.id, 30)
  expect(holdIn(items, inFlight(items, new Set()), mine.id)).toMatchObject({ id: looping.id })
  // taken off the queue (about to run) in REVIEW: counts as running
  seedState(items, looping.id, ['QUEUED'], 'REVIEW')
  age(items, looping.id, 30)
  expect(holdIn(items, inFlight(items, new Set([looping.id])), mine.id)).toMatchObject({
    id: looping.id,
    why: 'running',
  })
  expect(holdIn(items, inFlight(items, new Set()), mine.id)).toBeUndefined()
})

it("a repository may set its own queue.overlap_stale_days; checked as the factory's", () => {
  expect(repoSettings({ 'o/r': { queue: { overlap_stale_days: 10 } } })).toEqual({
    'o/r': { security: SECURITY_OFF, queue: { overlap_stale_days: 10 } },
  })
  expect(repoSettings({ 'o/r': { queue: { overlap: 'off', overlap_stale_days: 0 } } })).toEqual({
    'o/r': { security: SECURITY_OFF, queue: { overlap: 'off', overlap_stale_days: 0 } },
  })
  for (const bad of [-2, 2.5])
    expect(() => repoSettings({ 'o/r': { queue: { overlap_stale_days: bad } } })).toThrow(
      /factory\.repos\.o\/r: queue\.overlap_stale_days: a whole number of days \(0 = never stale\)/,
    )
  expect(() => repoSettings({ 'o/r': { queue: { overlap_stale_days: '3' } } })).toThrow(
    /factory\.repos\.o\/r: queue\.overlap_stale_days: /,
  )
})

/** a task with an open pull request, in PR_OPEN, whose estimate names `src/a.ts` */
function prOpen({ items, task }: ReturnType<typeof store>, number = 2) {
  const pr = task(['src/a.ts'])
  seedState(items, pr.id, ['IMPORTED'], 'RUNNING')
  ran(items, pr.id)
  items.pulls.addPush(pr.id, 'abc123')
  items.pulls.setPr(pr.id, { number, url: 'u' })
  seedState(items, pr.id, ['RUNNING'], 'PR_OPEN')
  // a sync read it, and nobody had written on it
  items.pulls.setActivity(pr.id, null)
  return pr
}

it('a pull request nobody touched for overlap_stale_days holds no one, whatever CI and bots did since', () => {
  const s = store()
  const { items, task } = s
  const mine = task(['src/a.ts'])
  const pr = prOpen(s)
  const hold = (staleDays?: number) =>
    holdIn(items, inFlight(items, new Set()), mine.id, staleDays === undefined ? {} : { staleDays })
  expect(hold()).toMatchObject({ id: pr.id, why: 'pr' })
  age(items, pr.id, 2)
  expect(hold()).toMatchObject({ id: pr.id })
  age(items, pr.id, 4)
  // CI ran again, the sync wrote about it: the factory's entries, not activity
  items.pulls.setCi(pr.id, { head: 'abc123', state: 'passed', failing: [], total: 2 })
  items.event(pr.id, 'factory', 'pr', 'CI passed on PR #2 at abc1234')
  expect(hold()).toBeUndefined()
  const named = idleOverlap(items, inFlight(items, new Set()), mine.id)
  expect(named && describeHold(named)).toBe(
    `overlaps with ${pr.id} (PR_OPEN, PR #2 open, no activity for 4 days): both are expected to change src/a.ts. Does not wait for a task without activity for 3 days`,
  )
  // 0 = never, and a longer setting still holds
  expect(hold(0)).toMatchObject({ id: pr.id })
  expect(hold(5)).toMatchObject({ id: pr.id })
  // a push of the factory counts
  items.pulls.addPush(pr.id, 'def456')
  expect(hold()).toMatchObject({ id: pr.id })
})

it("a person's review or comment keeps a PR_OPEN task from going stale; the latest one counts", () => {
  const s = store()
  const { items, task } = s
  const mine = task(['src/a.ts'])
  const pr = prOpen(s)
  age(items, pr.id, 10)
  const hold = () => holdIn(items, inFlight(items, new Set()), mine.id)
  const ago = (days: number) => new Date(Date.now() - days * DAY - 60_000).toISOString()
  expect(hold()).toBeUndefined()
  items.pulls.setActivity(pr.id, ago(1))
  expect(hold()).toMatchObject({ id: pr.id })
  // an older one read later (a comment was deleted) does not take it back
  items.pulls.setActivity(pr.id, ago(8))
  expect(hold()).toMatchObject({ id: pr.id })
  // nor does a sync that finds nobody's word any more
  items.pulls.setActivity(pr.id, null)
  expect(hold()).toMatchObject({ id: pr.id })
  // it is activity of a pull request that waits for its reviewer, not of a task that waits elsewhere
  seedState(items, pr.id, ['PR_OPEN'], 'WAITING_FOR_HUMAN')
  expect(hold()).toBeUndefined()
  seedState(items, pr.id, ['WAITING_FOR_HUMAN'], 'PR_OPEN')
  items.store.sql.run('UPDATE work_pr_activity SET at = ?', ago(5))
  expect(hold()).toBeUndefined()
})

it('a parked task neither holds nor is named, in any state; it holds again once unparked', () => {
  const s = store()
  const { items, task } = s
  const mine = task(['src/a.ts'])
  const pr = prOpen(s)
  const flight = () => inFlight(items, new Set())
  expect(items.setParked(pr.id, 'cli')).toBe(true)
  // once: who and when stay
  expect(items.setParked(pr.id, 'dashboard', 'jan')).toBe(false)
  expect(items.parked(pr.id)).toMatchObject({ how: 'cli', person: null })
  for (const state of ['PR_OPEN', 'RUNNING', 'QUEUED', 'REVIEW', 'FAILED'] as const) {
    seedState(items, pr.id, ['PR_OPEN', 'RUNNING', 'QUEUED', 'REVIEW', 'FAILED'], state)
    expect(holdIn(items, flight(), mine.id)).toBeUndefined()
    expect(idleOverlap(items, flight(), mine.id)).toBeUndefined()
    expect(holdIn(items, inFlight(items, new Set([pr.id])), mine.id)).toBeUndefined()
  }
  seedState(items, pr.id, ['FAILED'], 'PR_OPEN')
  // stale as well: still not named
  age(items, pr.id, 9)
  expect(idleOverlap(items, flight(), mine.id)).toBeUndefined()
  // another task in flight holds as before
  const other = prOpen(s, 3)
  expect(holdIn(items, flight(), mine.id)).toMatchObject({ id: other.id })
  items.setParked(other.id, 'pr', 'alice')
  expect(items.clearParked(pr.id)).toBe(true)
  expect(items.clearParked(pr.id)).toBe(false)
  items.event(pr.id, 'human', 'state', 'unparked')
  expect(holdIn(items, flight(), mine.id)).toMatchObject({ id: pr.id })
})

it('every wait says what it waits for and names the three ways out', () => {
  const base: FileHold = { id: 'T-9', state: 'RUNNING', why: 'running', files: ['a.ts'] }
  const texts = [
    describeHold(base),
    describeHold({ ...base, state: 'QUEUED', why: 'started' }),
    describeHold({ ...base, state: 'PR_OPEN', why: 'pr', pr: 2 }),
  ]
  for (const text of texts)
    expect(text).toMatch(
      /^waits for T-9.*\. Three ways out: wait, park T-9, or send this one out of order$/,
    )
  // an overlap it does not wait for needs no way out
  expect(describeHold({ ...base, state: 'FAILED' })).not.toContain('park')
})

it('a PR_OPEN task no sync has read the pull request of yet is not stale, however quiet its timeline', () => {
  const s = store()
  const { items, task } = s
  const mine = task(['src/a.ts'])
  const pr = prOpen(s)
  age(items, pr.id, 30)
  // as an upgrade leaves it: nothing read, a review on GitHub may be of today
  items.store.sql.run('DELETE FROM work_pr_activity')
  const hold = () => holdIn(items, inFlight(items, new Set()), mine.id)
  expect(hold()).toMatchObject({ id: pr.id, why: 'pr' })
  expect(hold()?.stale).toBeUndefined()
  // in REVIEW the pull request is not what it waits on
  seedState(items, pr.id, ['PR_OPEN'], 'REVIEW')
  expect(hold()).toBeUndefined()
  seedState(items, pr.id, ['REVIEW'], 'PR_OPEN')
  // the first sync read it: nobody wrote, it lets go
  items.pulls.setActivity(pr.id, null)
  expect(hold()).toBeUndefined()
  // somebody had
  items.pulls.setActivity(pr.id, new Date().toISOString())
  expect(hold()).toMatchObject({ id: pr.id })
})

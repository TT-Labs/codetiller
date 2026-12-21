import { expect, it } from 'vitest'
import { Store } from '../store/store.js'
import { SecurityDay } from './auto-queue.js'
import { WorkItems } from './items.js'

const at = (s: number) => new Date(Date.UTC(2026, 11, 21, 10, 0, s)).toISOString()

function setup() {
  const store = new Store(':memory:', '/tmp/artifacts')
  let clock = 0
  ;(store.sql as { now: () => string }).now = () => at(clock++)
  return { store, items: new WorkItems(store) }
}

it('a batch is made with nothing spent, grows after each reading and is closed when it finishes', () => {
  const { items } = setup()
  const id = items.costs.start('reread', '/a/reread.json', '2026-12-21T09:00:00.000Z')
  expect(items.costs.list()).toEqual([
    {
      id,
      kind: 'reread',
      cost_usd: 0,
      readings: 0,
      started_at: '2026-12-21T09:00:00.000Z',
      finished_at: null,
      artifact: '/a/reread.json',
    },
  ])
  items.costs.update(id, { cost_usd: 0.5, readings: 2 })
  expect(items.costs.list()[0]).toMatchObject({ cost_usd: 0.5, readings: 2, finished_at: null })
  items.costs.update(id, { cost_usd: 0.75, readings: 3, finished: true })
  const done = items.costs.list()[0]
  expect(done).toMatchObject({ cost_usd: 0.75, readings: 3, finished_at: expect.any(String) })
  // a later update of a finished batch keeps when it finished
  items.costs.update(id, { cost_usd: 0.75, readings: 3 })
  expect(items.costs.list()[0]?.finished_at).toBe(done?.finished_at)
})

it('lists the batches started since a date, oldest first', () => {
  const { items } = setup()
  items.costs.start('reread', null, '2026-12-02T00:00:00.000Z')
  items.costs.start('reread', null, '2026-12-01T00:00:00.000Z')
  expect(items.costs.list().map((c) => c.started_at)).toEqual([
    '2026-12-01T00:00:00.000Z',
    '2026-12-02T00:00:00.000Z',
  ])
  expect(items.costs.list({ since: '2026-12-02T00:00:00.000Z' })).toHaveLength(1)
})

it('no budget counts it: the review loop, the cap after the pull request, the security day', () => {
  const { items } = setup()
  const task = items.create({
    title: 't',
    body: '',
    repo: 'o/r',
    dataset: '',
    config: 'default',
    base_commit: 'abc',
    source: 'dependabot',
    external_url: null,
  })
  items.pulls.setPr(task.id, { number: 1, url: 'u' })
  items.pulls.addReview({
    run_id: 'rv-1',
    item_id: task.id,
    head: 'h',
    verdict: 'ok',
    report: null,
    cost_usd: 0.25,
    turns: 1,
    duration_s: 1,
  })
  const day = new SecurityDay(items)
  const today = day.today()
  const before = {
    loop: items.loops.spent(task.id),
    afterPr: items.pulls.readingCostSincePr(task.id),
    reviews: items.pulls.reviewCost(task.id),
    security: day.spent('o/r', today),
  }
  expect(before).toEqual({ loop: 0.25, afterPr: 0.25, reviews: 0.25, security: 0.25 })
  const id = items.costs.start('reread', null)
  items.costs.update(id, { cost_usd: 100, readings: 9, finished: true })
  expect({
    loop: items.loops.spent(task.id),
    afterPr: items.pulls.readingCostSincePr(task.id),
    reviews: items.pulls.reviewCost(task.id),
    security: day.spent('o/r', today),
  }).toEqual(before)
  expect(items.totals().get(task.id)?.cost_usd).toBe(0.25)
})

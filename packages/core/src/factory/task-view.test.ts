import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DockerSandbox } from '../sandbox/sandbox.js'
import { Store } from '../store/store.js'
import { GitWorkspaces } from '../workspace/git.js'
import { createFactory } from './factory.js'
import { WorkItems } from './items.js'
import { seedTasks } from './seed.testing.js'
import { bareVerdict } from './verdict.js'

let root: string
let store: Store
let items: WorkItems

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tiller-view-'))
  store = new Store(':memory:', join(root, 'artifacts'))
  items = new WorkItems(store)
})
afterEach(() => {
  store.close()
  rmSync(root, { recursive: true, force: true })
})

const factory = () =>
  createFactory({
    store,
    sandbox: new DockerSandbox(),
    workspaces: new GitWorkspaces(join(root, '.cache')),
    root,
  })

const create = (title = 'Sort') =>
  items.create({
    title,
    body: 'b',
    repo: 'o/r',
    dataset: 'ds',
    config: 'c0',
    base_commit: 'abc',
    source: 'manual',
    external_url: null,
  }).id

const withConfig = () => {
  mkdirSync(join(root, 'configs'))
  writeFileSync(
    join(root, 'configs', 'c0.yaml'),
    'name: c0\nharness: claude-code\nmodel: claude-sonnet-5-5\nskills: []\nprompt_template: p.md\nlimits: { max_turns: 10, timeout_s: 60, budget_usd: 1 }\n',
  )
}

it('a task that is not there has no view, no item and no runs', async () => {
  const f = factory()
  expect(await f.taskView('T-404')).toBeUndefined()
  expect(f.task('T-404')).toBeUndefined()
  expect(f.taskRun('T-404', 'run-1')).toBeUndefined()
  expect(f.taskList()).toEqual([])
})

it('a task as created: what it does not have yet is null, not missing', async () => {
  withConfig()
  const id = create()
  const f = factory()
  const { item, events, ...rest } = (await f.taskView(id)) ?? {}
  expect(item).toEqual(items.get(id))
  expect(f.task(id)).toEqual(item)
  expect(events?.map((e) => e.kind)).toEqual(['created'])
  expect(rest).toEqual({
    runs: [],
    pr: null,
    prState: null,
    prTarget: null,
    verification: null,
    ci: null,
    review: null,
    deepReview: null,
    deepSend: false,
    reviewCost: 0,
    reviewLoop: null,
    preflight: null,
    approach: null,
    preflightRecommends: false,
    order: null,
    hold: null,
    parked: null,
    parkable: false,
    attempts: null,
    experiment: false,
    model: {
      model: 'claude-sonnet-5-5',
      source: 'config',
      chosen: null,
      fallback: 'claude-sonnet-5-5',
      harness: 'claude-code',
    },
  })
})

it("the verification is the factory's latest: with its verdict, or `none` without one", async () => {
  const id = create()
  const f = factory()
  const verification = async () => (await f.taskView(id))?.verification
  items.verified(
    id,
    'verification failed',
    { ...bareVerdict('fail'), failing: ['a > b'], head: 'h1' },
    'r',
  )
  // a human's acceptance of removed tests is not a verdict
  items.event(id, 'human', 'verification', 'accepted: a > c')
  const lists = {
    removed: [],
    gone: [],
    sensitive: [],
    unproven: [],
    baseChecks: [],
    checks: [],
    more: {},
  }
  expect(await verification()).toStrictEqual({
    status: 'fail',
    failing: ['a > b'],
    ...lists,
    head: 'h1',
    text: 'verification failed',
    run_id: 'r',
    at: expect.any(String),
  })
  items.verified(id, 'skipped: no changes on the branch', null)
  expect(await verification()).toStrictEqual({
    status: 'none',
    failing: [],
    ...lists,
    text: 'skipped: no changes on the branch',
    run_id: null,
    at: expect.any(String),
  })
})

it('the approach: asked for, failed, waiting for a person, approved', async () => {
  const id = create()
  const f = factory()
  const approach = async () => (await f.taskView(id))?.approach
  const spent = { cost_usd: 0.04, turns: 5, duration_s: 9 }
  items.requestApproach(id)
  expect(await approach()).toEqual({
    state: 'requested',
    requested: true,
    text: null,
    approved_text: null,
    approved_by: null,
    approved_at: null,
    corrected: false,
    run_id: null,
    cost_usd: null,
    written_at: null,
  })
  items.setApproachWritten(id, { ...spent, agent_text: null, run_id: 'ap-1' })
  expect(await approach()).toMatchObject({ state: 'failed', run_id: 'ap-1', text: null })
  items.setApproachWritten(id, { ...spent, agent_text: 'By date.', run_id: 'ap-2' })
  expect(await approach()).toMatchObject({ state: 'waiting', text: 'By date.', cost_usd: 0.08 })
  items.approveApproach(id, 'By name.', true, 'alice')
  expect(await approach()).toMatchObject({
    state: 'approved',
    text: 'By date.',
    approved_text: 'By name.',
    approved_by: 'alice',
    corrected: true,
  })
})

it('a config file that is gone leaves the model null and the rest of the view', async () => {
  const id = create()
  expect(await factory().taskView(id)).toMatchObject({ model: null, item: { id } })
})

it('the list: runs, what a task cost in all, and the experiments', () => {
  const { full, sparse, bare, part } = seedTasks(items)
  const list = factory().taskList()
  // by id: the list is newest first, and tasks made in the same millisecond tie
  const of = (id: string) => list.find((t) => t.id === id)
  expect(list).toHaveLength(4)
  expect([full, sparse, bare, part].map((id) => [of(id)?.runs, of(id)?.experiment])).toEqual([
    [2, true],
    [1, false],
    [0, false],
    [0, false],
  ])
  // run 0.25, preflight 0.03, approach 0.04, two readings of 0.1
  expect(of(full)?.cost_usd).toBeCloseTo(0.52)
  const { experiment: _e, runs: _r, cost_usd: _c, ...item } = of(bare) ?? {}
  expect(item).toEqual(items.get(bare))
})

it('a run is found by its task only, also the run of its preflight or its approach', () => {
  const { full, sparse } = seedTasks(items)
  const f = factory()
  expect(f.taskRun(full, 'run-1')).toEqual({ id: 'run-1', config_id: 'cfg' })
  expect(f.taskRun(full, 'pf-1')).toEqual({ id: 'pf-1', config_id: null })
  expect(f.taskRun(full, 'ap-1')).toEqual({ id: 'ap-1', config_id: null })
  for (const run of ['run-1', 'pf-1', 'ap-1']) expect(f.taskRun(sparse, run)).toBeUndefined()
})

it('an onboarded repository: what onboarding found of it, and forgetting it', () => {
  const f = factory()
  expect(f.onboardedRepo('o/r')).toBeUndefined()
  const checked = { at: '2026-12-01', head: 'h1', ok: true, summary: '3 tests' }
  items.repos.set({ repo: 'o/r', profile: null, config: 'c0', label: null, checked })
  expect(f.onboardedRepo('o/r')).toEqual({
    proposed: false,
    checked: { head: 'h1', ok: true, summary: '3 tests' },
  })
  expect(f.forgetRepo('o/typo')).toBe(false)
  expect(f.forgetRepo('o/r')).toBe(true)
  expect(items.repos.get('o/r')).toBeUndefined()
})

it('createFactory only builds: nothing is written, locked or started', () => {
  const id = create()
  // what a worker that starts would fail as left behind
  store.sql.run("UPDATE work_items SET state = 'RUNNING' WHERE id = ?", id)
  const changes = () => store.sql.one<{ n: number }>('SELECT total_changes() AS n')?.n
  const before = changes()
  const f = factory()
  expect(changes()).toBe(before)
  expect(existsSync(join(root, '.cache'))).toBe(false)
  expect(f.status().worker).toBe(false)
  expect(f.task(id)?.state).toBe('RUNNING')
})

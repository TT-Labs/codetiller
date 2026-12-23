import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DockerSandbox, GitWorkspaces, repoSettings, Store } from '@codetiller/core'
import { Factory, seedTasks, WorkItems } from '@codetiller/core/testing'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApi } from './app.js'
import { startServer } from './serve.js'

let root: string
let store: Store
let api: ReturnType<typeof createApi>

const config = {
  name: 'c0',
  harness: 'claude-code' as const,
  model: 'claude-sonnet-5-5',
  skills: [],
  prompt_template: 'p.md',
  limits: { max_turns: 10, timeout_s: 60, budget_usd: 1 },
}
const task = {
  id: 't-1',
  repo: 'o/r',
  base_commit: 'a',
  fix_commit: 'b',
  issue: { title: 'Bug', body: 'broken' },
  hidden_tests: ['x.test.ts'],
  fail_to_pass: ['x > y'],
  pass_to_pass: 'suite' as const,
  tags: [],
  spec_hash: 'h',
}
const run = (id: string, benchmark_id: string, outcome: string) => ({
  id,
  task_id: 't-1',
  config_id: 'cfg',
  benchmark_id,
  repeat: 0,
  started_at: '2026-11-14T00:00:00Z',
  cost_usd: 0.1,
  duration_s: 10,
  outcome,
  score: outcome === 'success' ? 1 : 0,
})

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'tiller-server-'))
  store = new Store(join(root, 'tiller.db'), join(root, 'artifacts'))
  store.upsertTask(task, 'ds')
  store.upsertConfig('cfg', config, 'p')
  for (const b of ['bA', 'bB'])
    store.createBenchmark({
      id: b,
      name: b,
      dataset: 'ds',
      config_id: 'cfg',
      split: 'all',
      repeats: 1,
    })
  store.insertRun(run('r-a', 'bA', 'fail'), [])
  store.insertRun(run('r-b', 'bB', 'success'), [
    { name: 'fail_to_pass', passed: true, total: 1, failed: 0 },
  ])
  const dir = await store.runDir('r-b')
  await writeFile(
    join(dir, 'transcript.jsonl'),
    `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } })}\n`,
  )
  await writeFile(join(dir, 'diff.patch'), '+fix\n')
  await mkdir(join(root, 'datasets', 'ds', 'tasks'), { recursive: true })
  await writeFile(
    join(root, 'datasets', 'ds', 'tasks', 't-1.yaml'),
    'id: t-1\nrepo: o/r\nbase_commit: a\nfix_commit: b\nissue: {title: Bug, body: broken}\nhidden_tests: [x.test.ts]\nfail_to_pass: [x > y]\npass_to_pass: suite\n',
  )
  // factory without credentials: tasks can be queued, never run
  const items = new WorkItems(store)
  items.create({
    title: 'Fix it',
    body: 'b',
    repo: 'o/r',
    dataset: 'ds',
    config: 'c0',
    base_commit: 'abc',
    source: 'manual',
    external_url: null,
  })
  const factory = new Factory({
    items,
    sandbox: new DockerSandbox(),
    workspaces: new GitWorkspaces(join(root, '.cache')),
    root,
  })
  api = createApi({ store, root, factory })
})

afterAll(async () => {
  store.close()
  await rm(root, { recursive: true, force: true })
})

describe('api', () => {
  it('lists benchmarks with aggregates', async () => {
    const res = await api.request('/api/benchmarks')
    const list = (await res.json()) as { id: string; runs: number; successes: number }[]
    expect(list.map((b) => [b.id, b.runs, b.successes]).sort()).toEqual([
      ['bA', 1, 0],
      ['bB', 1, 1],
    ])
  })

  it('serves run detail with task, checks and present files', async () => {
    const res = await api.request('/api/runs/r-b')
    const body = (await res.json()) as {
      task: { title: string }
      checks: { passed: boolean }[]
      files: string[]
    }
    expect(body.task.title).toBe('Bug')
    expect(body.checks[0]?.passed).toBe(true)
    expect(body.files).toEqual(['diff'])
  })

  it('parses the transcript into events', async () => {
    const res = await api.request('/api/runs/r-b/transcript')
    expect(await res.json()).toEqual({ events: [{ kind: 'text', role: 'assistant', text: 'hi' }] })
  })

  it('only serves allowlisted artifact files', async () => {
    expect((await api.request('/api/runs/r-b/files/diff')).status).toBe(200)
    expect((await api.request('/api/runs/r-b/files/transcript.jsonl')).status).toBe(404)
    // names every object has are not names of the list
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty'])
      expect((await api.request(`/api/runs/r-b/files/${name}`)).status).toBe(404)
    expect((await api.request('/api/runs/..%2F..%2Fetc/files/diff')).status).toBe(404)
  })

  it('compares two benchmarks per task', async () => {
    const res = await api.request('/api/compare?a=bA&b=bB')
    const body = (await res.json()) as {
      comparison: {
        flips: { failToSuccess: number }
        noise: number | null
        metrics: { name: string }[]
      }
      solvable: unknown
      evidence: string
      tasks: { task_id: string; underspecified: string | null }[]
    }
    expect(body.comparison.flips.failToSuccess).toBe(1)
    // one task, one run per side, and they disagree: the whole delta is within rerun noise
    expect(body.comparison.noise).toBeCloseTo(1.96)
    expect(body.comparison.metrics.map((m) => m.name)).toContain('f2p_share')
    expect(body.tasks).toEqual([expect.objectContaining({ task_id: 't-1', underspecified: null })])
    expect(body.solvable).toBeNull()
    expect(body.evidence).toMatch(/^## Eval evidence\n\n\*\*(PROMOTE|KEEP)\*\* — /)
  })
})

describe('tasks', () => {
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    api.request(path, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', host: 'localhost', ...headers },
    })

  it('lists and shows tasks with their timeline', async () => {
    const list = (await (await api.request('/api/tasks')).json()) as { items: { id: string }[] }
    expect(list.items.map((i) => i.id)).toEqual(['T-1'])
    const one = (await (await api.request('/api/tasks/T-1')).json()) as {
      item: { state: string }
      events: { kind: string }[]
      canRun: boolean
    }
    expect(one.item.state).toBe('IMPORTED')
    expect(one.events.map((e) => e.kind)).toEqual(['created'])
    // what the factory decides by, which may hold text from GitHub, is not in the answer
    expect(one.events[0]).not.toHaveProperty('detail')
    expect(one.canRun).toBe(false)
  })

  it('a task with a config that is not there is a 400, not a defect', async () => {
    const r = await post('/api/tasks', {
      title: 't',
      body: 'b',
      repo: 'o/r',
      dataset: '',
      config: 'nope',
    })
    expect(r.status).toBe(400)
    expect(((await r.json()) as { error: string }).error).toMatch(/^config nope: /)
  })

  it('human enqueues with a message; bad transitions are 400', async () => {
    const r = await post('/api/tasks/T-1/enqueue', { message: 'go' })
    expect(r.status).toBe(200)
    expect(((await r.json()) as { item: { state: string } }).item.state).toBe('QUEUED')
    const again = await post('/api/tasks/T-1/enqueue', {})
    expect(again.status).toBe(400)
    expect(((await again.json()) as { error: string }).error).toMatch(/QUEUED/)
  })

  it('a text longer than the API takes is refused by name, and nothing is queued or created', async () => {
    const long = 'x'.repeat(20_001)
    const error = async (r: Response) => ((await r.json()) as { error: string }).error
    const own = new Store(':memory:', join(root, 'artifacts'))
    const items = new WorkItems(own)
    const { id } = items.create({
      title: 'Long',
      body: 'b',
      repo: 'o/r',
      dataset: 'ds',
      config: 'c0',
      base_commit: 'abc',
      source: 'manual',
      external_url: null,
    })
    const factory = new Factory({
      items,
      sandbox: new DockerSandbox(),
      workspaces: new GitWorkspaces(join(root, '.cache')),
      root,
    })
    const ownApi = createApi({ store: own, root, factory })
    const post = (path: string, body: unknown) =>
      ownApi.request(path, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', host: 'localhost' },
      })
    const queued = await post(`/api/tasks/${id}/enqueue`, { message: long })
    expect(queued.status).toBe(400)
    expect(await error(queued)).toBe('message has 20001 characters; at most 20000 are taken')
    expect(items.get(id)?.state).toBe('IMPORTED')
    expect(items.events(id).map((e) => e.kind)).toEqual(['created'])
    // at the limit it goes through
    expect((await post(`/api/tasks/${id}/enqueue`, { message: 'x'.repeat(20_000) })).status).toBe(
      200,
    )
    const body = await post('/api/tasks', {
      title: 'Long',
      body: long,
      repo: 'o/r',
      dataset: '',
      config: 'c0',
    })
    expect(body.status).toBe(400)
    expect(await error(body)).toBe('body has 20001 characters; at most 20000 are taken')
    const notText = await post(`/api/tasks/${id}/enqueue`, { message: 7 })
    expect(await error(notText)).toBe('message must be text')
    expect(items.list()).toHaveLength(1)

    // null for a field that may be left out says the same as leaving it out
    const second = items.create({
      title: 'No message',
      body: 'b',
      repo: 'o/r',
      dataset: 'ds',
      config: 'c0',
      base_commit: 'abc',
      source: 'manual',
      external_url: null,
    }).id
    const plain = await post(`/api/tasks/${second}/enqueue`, { message: null })
    expect(plain.status).toBe(200)
    expect(items.events(second).some((e) => e.kind === 'message')).toBe(false)
    const task = { title: 't', body: 'b', repo: 'o/r', dataset: '', config: 'nope' }
    // refused for its config, not for the nulls
    expect(await error(await post('/api/tasks', { ...task, ref: null, model: null }))).toMatch(
      /^config nope: /,
    )
    // a required field is still named
    expect(await error(await post('/api/tasks', { ...task, title: null }))).toBe(
      'title must be text',
    )
    expect(await error(await post('/api/tasks', { ...task, body: null }))).toBe('body must be text')
    own.close()
  })

  it('settings list the default and the models per harness; an unknown harness is a 400', async () => {
    const s = (await (await api.request('/api/tasks/settings')).json()) as unknown
    expect(s).toEqual({
      models: { 'claude-code': [], codex: [], opencode: [] },
      default_model: { 'claude-code': null, codex: null, opencode: null },
    })
    const put = (body: unknown) =>
      api.request('/api/tasks/settings', {
        method: 'PUT',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', host: 'localhost' },
      })
    const bad = await put({ harness: 'aider', default_model: null })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as { error: string }).error).toMatch(/harness must be one of/)
    const notOffered = await put({ harness: 'codex', default_model: 'gpt-x' })
    expect(notOffered.status).toBe(400)
    expect(((await notOffered.json()) as { error: string }).error).toMatch(
      /factory.models.codex in tiller.yaml/,
    )
    expect((await put({ harness: 'codex', default_model: null })).status).toBe(200)
  })

  it('import without a configured tracker is a 400, and options say so', async () => {
    const r = await post('/api/tasks/import', {})
    expect(r.status).toBe(400)
    expect(((await r.json()) as { error: string }).error).toMatch(/no tracker configured/)
    const o = (await (await api.request('/api/tasks/options')).json()) as { canImport: boolean }
    expect(o.canImport).toBe(false)
  })

  it('import answers with the tasks it cancelled because their alerts are gone', async () => {
    const own = new Store(':memory:', join(root, 'artifacts'))
    const items = new WorkItems(own)
    items.repos.set({ repo: 'o/r', profile: null, config: 'c0', label: null, checked: null })
    const task = items.create({
      title: 'Update vulnerable lodash (npm) in `package.json`',
      body: 'b',
      repo: 'o/r',
      dataset: '',
      config: 'c0',
      base_commit: 'abc',
      source: 'dependabot',
      external_url: 'https://github.com/o/r/security/dependabot/1',
    })
    items.alerts.add(task.id, 'o/r', 'dependabot', [
      {
        number: 1,
        state: 'open',
        ecosystem: 'npm',
        package: 'lodash',
        manifest: 'package.json',
        range: '< 2.0.0',
        patched: '2.0.0',
        ghsa: 'GHSA-aaaa-bbbb-cccc',
        cve: null,
        severity: 'high',
        url: null,
      },
    ])
    const factory = new Factory({
      items,
      sandbox: new DockerSandbox(),
      workspaces: new GitWorkspaces(join(root, '.cache')),
      root,
      tracker: {
        ready: async () => [],
        dependabot: {
          open: async () => ({ alerts: [], problems: [] }),
          state: async () => 'fixed',
        },
      },
      repos: repoSettings({ 'o/r': { security: { sources: ['dependabot'] } } }),
    })
    const r = await createApi({ store: own, root, factory }).request('/api/tasks/import', {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json', host: 'localhost' },
    })
    expect(await r.json()).toEqual({ ok: true, imported: [], closed: [task.id], errors: [] })
    own.close()
  })

  it('rejects cross-origin and non-JSON writes', async () => {
    expect(
      (await post('/api/tasks/T-1/cancel', {}, { origin: 'https://evil.example' })).status,
    ).toBe(403)
    expect((await post('/api/tasks/T-1/cancel', {}, { origin: 'null' })).status).toBe(403)
    const form = await api.request('/api/tasks/T-1/cancel', {
      method: 'POST',
      body: 'a=1',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
    expect(form.status).toBe(403)
    expect((await post('/api/tasks/T-1/cancel', {}, { origin: 'http://localhost' })).status).toBe(
      200,
    )
  })

  it('task detail carries what a reviewer needs: PR, latest verdict, files per run', async () => {
    const empty = (await (await api.request('/api/tasks/T-1')).json()) as {
      pr: unknown
      verification: unknown
      preflight: unknown
    }
    expect(empty).toMatchObject({ pr: null, verification: null, preflight: null })

    const items = new WorkItems(store)
    items.pulls.setPr('T-1', { number: 7, url: 'https://github.com/o/r/pull/7' })
    const verdict = (status: 'pass' | 'fail', failing: string[] = []) => ({
      status,
      failing,
      removed: [],
      gone: [],
      sensitive: [],
      unproven: [],
      baseChecks: [],
      checks: [],
    })
    const detail = async () =>
      (await (await api.request('/api/tasks/T-1')).json()) as {
        pr: { number: number }
        verification: { status: string; text: string; failing: string[] }
        runs: unknown[]
      }
    items.verified(
      'T-1',
      'verification failed: 1 of 3 tests newly failing\n- a > b',
      verdict('fail', ['a > b']),
    )
    expect((await detail()).verification).toMatchObject({ status: 'fail', failing: ['a > b'] })
    items.verified('T-1', 'verification passed: 3 tests', verdict('pass'))
    const one = await detail()
    expect(one.pr).toEqual({ number: 7, url: 'https://github.com/o/r/pull/7' })
    expect(one.verification).toMatchObject({
      status: 'pass',
      text: 'verification passed: 3 tests',
      failing: [],
    })
    // nothing to verify is an entry without a verdict
    items.verified('T-1', 'skipped: no changes on the branch', null)
    expect((await detail()).verification).toMatchObject({ status: 'none', failing: [] })
    expect(one.runs).toEqual([])
    // the readings: the second reader's and the deep reader's, each its own
    expect(one).toMatchObject({ review: null, deepReview: null })
    const row = { head: 'h', report: null, cost_usd: 0.1, turns: 1, duration_s: 1 }
    items.pulls.addReview({ ...row, run_id: 'rv-1', item_id: 'T-1', verdict: 'ok' })
    items.pulls.addReview({
      ...row,
      run_id: 'rv-2',
      item_id: 'T-1',
      reader: 'deep',
      verdict: 'concerns',
    })
    expect(await detail()).toMatchObject({
      review: { run_id: 'rv-1', reader: 'second', verdict: 'ok' },
      deepReview: { run_id: 'rv-2', reader: 'deep', verdict: 'concerns' },
      reviewCost: 0.2,
      reviewLoop: null,
    })
    // the review loop, as data: a round, a finding sent in it and refused, a note, the stop
    items.loops.addRound('T-1', 1, 'h')
    items.loops.setFinding(
      'T-1',
      {
        reader: 'second',
        reading: 'rv-1',
        finding: {
          id: 1,
          kind: 'quality',
          weight: 'change',
          file: 'a.ts',
          title: 'off by one',
          detail: '',
          scenario: '[] → 1',
        },
      },
      { counts: true, outcome: 'sent', round: 1, number: 1 },
    )
    items.loops.setFinding(
      'T-1',
      {
        reader: 'second',
        reading: 'rv-1',
        finding: { id: 2, kind: 'quality', weight: 'note', file: '', title: 'naming', detail: '' },
      },
      { counts: false, outcome: 'note' },
    )
    items.loops.answer('T-1', 1, 'run-2', 'h2', 'answered')
    items.loops.setOutcome(items.loops.sentIn('T-1', 1)[0]?.id ?? 0, 'refused', {
      reason: 'the task asks for it',
    })
    items.loops.setStop('T-1', 'h2', 'no_findings')
    expect(((await detail()) as unknown as { reviewLoop: unknown }).reviewLoop).toMatchObject({
      rounds: [{ n: 1, head: 'h', answer_head: 'h2', state: 'answered', run_cost_usd: 0 }],
      findings: [
        { title: 'off by one', outcome: 'refused', reason: 'the task asks for it', counts: true },
        { title: 'naming', outcome: 'note', counts: false },
      ],
      stop: { stop: 'no_findings', rounds: 1 },
      cost_usd: 0.2,
    })
  })

  it("task detail carries each reading's proofs: proven or claimed, results, open at the head", async () => {
    const items = new WorkItems(store)
    const t = items.create({
      title: 'Proofs',
      body: 'b',
      repo: 'o/r',
      dataset: 'ds',
      config: 'c0',
      base_commit: 'abc',
      source: 'manual',
      external_url: null,
    })
    const detail = async () =>
      (await (await api.request(`/api/tasks/${t.id}`)).json()) as {
        review: { run_id: string; proofs: Record<string, unknown>[] } | null
        deepReview: { proofs: unknown[] } | null
      }
    const finding = (title: string) => ({
      kind: 'quality' as const,
      weight: 'change' as const,
      file: 'a.ts',
      title,
      detail: '',
    })
    items.pulls.addReview({
      run_id: 'pr-1',
      item_id: t.id,
      head: 'h1',
      verdict: 'concerns',
      report: { summary: '', findings: ['open', 'fixed', 'claimed'].map(finding) },
      cost_usd: null,
      turns: null,
      duration_s: null,
    })
    items.pulls.addReview({
      run_id: 'pr-d',
      item_id: t.id,
      head: 'h1',
      reader: 'deep',
      verdict: 'ok',
      report: { summary: '', findings: [] },
      cost_usd: null,
      turns: null,
      duration_s: null,
    })
    // a reading that proved nothing: no proofs
    expect(await detail()).toMatchObject({ review: { proofs: [] }, deepReview: { proofs: [] } })
    // recorded: each finding has its id; a proof names the finding written at `finding` by it
    const ids = items.pulls.review(t.id)?.report?.findings.map((f) => f.id as number) ?? []
    expect(new Set(ids).size).toBe(3)
    const proof = (finding: number, state: 'proven' | 'claimed') => ({
      finding_id: ids[finding] as number,
      test: `src/p${finding}.test.ts`,
      test_name: `case ${finding}`,
      assertion: 'expected 1 to be 2',
      state,
      ...(state === 'claimed' ? { reason: 'passed' as const } : {}),
      outcome: state === 'proven' ? ('failed' as const) : ('passed' as const),
      detail: state === 'proven' ? 'expected 1 to be 2' : 'the test passed',
    })
    items.pulls.addProof('pr-1', t.id, proof(0, 'proven'), { content: 'test' })
    items.pulls.addProof('pr-1', t.id, proof(1, 'proven'), { content: 'test' })
    items.pulls.addProof('pr-1', t.id, proof(2, 'claimed'), { content: 'test' })
    items.pulls.setSent('pr-1', ids.slice(0, 2))
    items.pulls.setProofAfterFix('pr-1', ids[0] as number, 'failed', {
      head: 'h2',
      detail: 'still 1',
    })
    items.pulls.setProofAfterFix('pr-1', ids[1] as number, 'passed', { head: 'h2', detail: '' })
    // the branch is at the commit that answered them
    const head = vi.spyOn(Factory.prototype, 'head').mockResolvedValue('h2')
    try {
      const { review } = await detail()
      expect(review?.proofs).toEqual([
        {
          finding_id: ids[0],
          run_id: 'pr-1',
          head: 'h1',
          state: 'proven',
          test_path: 'src/p0.test.ts',
          test_name: 'case 0',
          reason: null,
          detail: 'expected 1 to be 2',
          result_on_branch: 'failed',
          result_after_fix: 'failed',
          after_fix_head: 'h2',
          refusal: null,
          open: true,
        },
        expect.objectContaining({
          finding_id: ids[1],
          state: 'proven',
          result_after_fix: 'passed',
          open: false,
        }),
        expect.objectContaining({
          finding_id: ids[2],
          state: 'claimed',
          reason: 'passed',
          result_on_branch: 'passed',
          result_after_fix: null,
          open: false,
        }),
      ])
      // on the head the reader read, both proven findings are open
      head.mockResolvedValue('h1')
      expect((await detail()).review?.proofs.map((p) => p.open)).toEqual([true, true, false])
      // without a branch, at the reading's own head
      head.mockRejectedValue(new Error('the task has not run yet: there is no branch'))
      expect((await detail()).review?.proofs.map((p) => p.open)).toEqual([true, true, false])
      // a round reading at h2 carries `open` and `claimed` (in another order) and resolved
      // `fixed`: the task page shows the proofs of its findings, made by the reading at h1
      const first = items.pulls.review(t.id)?.report
      items.pulls.addReview({
        run_id: 'pr-2',
        item_id: t.id,
        head: 'h2',
        verdict: 'concerns',
        scope: 'round',
        report: {
          summary: '',
          findings: [first?.findings[2], first?.findings[0]] as NonNullable<
            typeof first
          >['findings'],
          round: {
            from: 'h1',
            resolved: [first?.findings[1]] as NonNullable<typeof first>['findings'],
          },
        },
        cost_usd: null,
        turns: null,
        duration_s: null,
      })
      head.mockResolvedValue('h2')
      const carried = (await detail()).review
      expect(carried?.run_id).toBe('pr-2')
      expect(carried?.proofs.map((p) => [p.finding_id, p.run_id, p.head, p.state, p.open])).toEqual(
        [
          [ids[0], 'pr-1', 'h1', 'proven', true],
          [ids[2], 'pr-1', 'h1', 'claimed', false],
        ],
      )
    } finally {
      head.mockRestore()
    }
  })

  it('reports factory status; sync without a forge is a 400', async () => {
    const s = (await (await api.request('/api/tasks/status')).json()) as Record<string, unknown>
    expect(s).toMatchObject({
      worker: false,
      canRun: false,
      canSync: false,
      canImport: false,
      running: 0,
      intake: null,
      sync: null,
    })
    const r = await post('/api/tasks/sync', {})
    expect(r.status).toBe(400)
    expect(((await r.json()) as { error: string }).error).toMatch(/no forge configured/)
  })

  it('does not serve runs of another task', async () => {
    expect((await api.request('/api/tasks/T-1/runs/r-b/transcript')).status).toBe(404)
  })
})

describe('access', () => {
  const guarded = () =>
    createApi({ store, root, token: 'secret-token', hosts: ['127.0.0.1:4317', 'localhost:4317'] })
  const call = (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
    guarded().request(path, { ...init, headers: { host: '127.0.0.1:4317', ...headers } })

  it('answers no API call without the token, reads included', async () => {
    for (const path of ['/api/health', '/api/benchmarks', '/api/runs/r-a', '/api/tasks'])
      expect([path, (await call(path)).status]).toEqual([path, 401])
    expect((await call('/api/health', { 'x-tiller-token': 'wrong' })).status).toBe(401)
    expect((await call('/api/health', { 'x-tiller-token': 'secret-token-and-more' })).status).toBe(
      401,
    )
    const ok = await call('/api/health', { 'x-tiller-token': 'secret-token' })
    expect(ok.status).toBe(200)
    // the refusal names no part of the token
    expect(await (await call('/api/health')).text()).not.toContain('secret')
    // a write needs it as well, before anything else is looked at
    const write = await call(
      '/api/tasks/sync',
      { 'content-type': 'application/json' },
      { method: 'POST', body: '{}' },
    )
    expect(write.status).toBe(401)
  })

  it('answers only to its own host names', async () => {
    const token = { 'x-tiller-token': 'secret-token' }
    expect((await call('/api/health', { ...token, host: 'localhost:4317' })).status).toBe(200)
    for (const host of ['evil.example:4317', 'host.docker.internal:4317', '127.0.0.1:9999', ''])
      expect([host, (await call('/api/health', { ...token, host })).status]).toEqual([host, 403])
  })

  it('without a configured token the API is open (tests, read-only dashboards)', async () => {
    expect((await api.request('/api/health')).status).toBe(200)
  })
})

describe('sign-in through a proxy', () => {
  const PROXY = '10.0.0.5'
  let own: Store
  let items: WorkItems
  let signed: ReturnType<typeof createApi>
  let proxied: Factory

  beforeAll(() => {
    own = new Store(':memory:', join(root, 'artifacts'))
    items = new WorkItems(own)
    for (const title of ['One', 'Two'])
      items.create({
        title,
        body: 'b',
        repo: 'o/r',
        dataset: 'ds',
        config: 'c0',
        base_commit: 'abc',
        source: 'manual',
        external_url: null,
      })
    const factory = new Factory({
      items,
      sandbox: new DockerSandbox(),
      workspaces: new GitWorkspaces(join(root, '.cache')),
      root,
      models: { 'claude-code': ['claude-sonnet-5-5'], codex: [] },
    })
    proxied = factory
    signed = createApi({
      store: own,
      root,
      factory,
      token: 'secret-token',
      hosts: ['tiller.example.com'],
      proxy: { header: 'X-Forwarded-User', trusted: ['127.0.0.1', '10.0.0.0/8'] },
    })
  })
  afterAll(() => own.close())

  /** a request on a connection from `from`, as @hono/node-server hands it to the app */
  const call = (
    from: string | undefined,
    path: string,
    headers: Record<string, string> = {},
    init: RequestInit = {},
  ) =>
    signed.request(
      path,
      { ...init, headers: { host: 'tiller.example.com', ...headers } },
      from === undefined ? undefined : { incoming: { socket: { remoteAddress: from } } },
    )
  const session = async (from: string | undefined, headers: Record<string, string> = {}) => {
    const r = await call(from, '/api/session', headers)
    return { status: r.status, body: r.status === 200 ? await r.json() : null }
  }
  const write = (from: string, path: string, body: unknown, headers: Record<string, string>) =>
    call(
      from,
      path,
      { 'content-type': 'application/json', ...headers },
      { method: 'POST', body: JSON.stringify(body) },
    )

  it('the proxy names the person: no token needed, and the page learns who it is', async () => {
    expect(await session(PROXY, { 'x-forwarded-user': 'alice@example.com' })).toEqual({
      status: 200,
      body: { person: 'alice@example.com', via: 'proxy' },
    })
    // a dual-stack socket reports an IPv4 peer as ::ffff:…
    expect((await session('::ffff:127.0.0.1', { 'x-forwarded-user': 'alice' })).body).toEqual({
      person: 'alice',
      via: 'proxy',
    })
  })

  it('a header from an address that is not trusted is ignored: the token or nothing', async () => {
    const forged = { 'x-forwarded-user': 'admin' }
    for (const from of ['192.168.1.20', '11.0.0.5', '::1', undefined])
      expect([from, (await session(from, forged)).status]).toEqual([from, 401])
    // with the token the call goes through, and the forged name is not taken for anyone
    expect(await session('192.168.1.20', { ...forged, 'x-tiller-token': 'secret-token' })).toEqual({
      status: 200,
      body: { person: null, via: 'token' },
    })
    const r = await write(
      '192.168.1.20',
      '/api/tasks/T-2/enqueue',
      { message: 'from outside' },
      {
        ...forged,
        'x-tiller-token': 'secret-token',
      },
    )
    expect(r.status).toBe(200)
    expect(items.events('T-2').find((e) => e.kind === 'message')).toMatchObject({
      actor: 'human',
      text: 'from outside',
      person: null,
    })
  })

  it('with proxy sign-in on, no header and no token is refused: the dashboard is not open', async () => {
    for (const path of ['/api/health', '/api/tasks', '/api/session'])
      expect([path, (await call(PROXY, path)).status]).toEqual([path, 401])
    // an empty or unprintable name is no name; a list of names is refused
    expect((await session(PROXY, { 'x-forwarded-user': ' ' })).status).toBe(401)
    const list = await session(PROXY, {
      'x-forwarded-user': 'admin, alice',
      'x-tiller-token': 'secret-token',
    })
    expect(list.status).toBe(401)
    expect((await session(PROXY, { 'x-forwarded-user': 'a\u0007b' })).status).toBe(401)
    expect((await session(PROXY, { 'x-forwarded-user': 'x'.repeat(201) })).status).toBe(401)
    const refused = await call(PROXY, '/api/health')
    expect(((await refused.json()) as { error: string }).error).toMatch(/sign in through the proxy/)
  })

  it('the token keeps working for the API next to the proxy', async () => {
    expect(
      (await call('127.0.0.1', '/api/health', { 'x-tiller-token': 'secret-token' })).status,
    ).toBe(200)
    expect((await call('127.0.0.1', '/api/health', { 'x-tiller-token': 'wrong' })).status).toBe(401)
  })

  it('what a person does is recorded under their name', async () => {
    const alice = { 'x-forwarded-user': 'alice@example.com' }
    const r = await write(PROXY, '/api/tasks/T-1/enqueue', { message: 'please fix' }, alice)
    expect(r.status).toBe(200)
    const events = items.events('T-1')
    expect(events.find((e) => e.kind === 'message')).toMatchObject({
      actor: 'human',
      text: 'please fix',
      person: 'alice@example.com',
    })
    expect(events.find((e) => e.kind === 'enqueued')?.person).toBe('alice@example.com')
    // the timeline the page reads carries it too
    const detail = (await (await call(PROXY, '/api/tasks/T-1', alice)).json()) as {
      events: { kind: string; person: string | null }[]
    }
    expect(detail.events.find((e) => e.kind === 'message')?.person).toBe('alice@example.com')
    // the task created without a request names nobody
    expect(events[0]).toMatchObject({ kind: 'created', person: null })

    const bob = { 'x-forwarded-user': 'bob' }
    expect((await write(PROXY, '/api/tasks/T-1/cancel', {}, bob)).status).toBe(200)
    expect(items.events('T-1').at(-1)).toMatchObject({ text: 'CANCELLED', person: 'bob' })

    const put = await call(
      PROXY,
      '/api/tasks/settings',
      { ...bob, 'content-type': 'application/json' },
      { method: 'PUT', body: JSON.stringify({ default_model: 'claude-sonnet-5-5' }) },
    )
    expect(put.status).toBe(200)
    expect(items.settings.changes('default_model')).toEqual([
      { value: 'claude-sonnet-5-5', at: expect.any(String), person: 'bob' },
    ])
  })

  it('a person sends chosen findings of the second reader to the agent, under their name', async () => {
    const t = items.create({
      title: 'Three',
      body: 'b',
      repo: 'o/r',
      dataset: 'ds',
      config: 'c0',
      base_commit: 'abc',
      source: 'manual',
      external_url: null,
    })
    items.pulls.addReview({
      run_id: 'rv-1',
      item_id: t.id,
      head: 'h',
      verdict: 'concerns',
      report: {
        summary: '',
        findings: [
          { kind: 'quality', weight: 'note', file: '', title: 'style', detail: '' },
          { kind: 'quality', weight: 'change', file: 'a.ts', title: 'wrong', detail: '' },
        ],
      },
      cost_usd: null,
      turns: null,
      duration_s: null,
    })
    const alice = { 'x-forwarded-user': 'alice' }
    const path = `/api/tasks/${t.id}/review/send`
    // the branch moved on after the reading: refused
    const head = vi.spyOn(proxied, 'head').mockResolvedValue('later')
    const moved = await write(PROXY, path, { findings: 'all', reading: 'rv-1' }, alice)
    expect(moved.status).toBe(400)
    expect(((await moved.json()) as { error: string }).error).toMatch(/the branch is at later/)
    head.mockResolvedValue('h')
    expect((await write(PROXY, path, { findings: 'some', reading: 'rv-1' }, alice)).status).toBe(
      400,
    )
    // without the reading the person saw: refused, nothing queued
    const unseen = await write(PROXY, path, { findings: 'all' }, alice)
    expect(unseen.status).toBe(400)
    expect(((await unseen.json()) as { error: string }).error).toMatch(/reading .* is required/)
    expect(items.get(t.id)?.state).toBe('IMPORTED')
    // a reading that is not the latest: refused
    const stale = await write(PROXY, path, { findings: 'all', reading: 'rv-0' }, alice)
    expect(stale.status).toBe(400)
    expect(((await stale.json()) as { error: string }).error).toMatch(/read the change again since/)
    expect((await write(PROXY, path, { findings: [5], reading: 'rv-1' }, alice)).status).toBe(400)
    const r = await write(PROXY, path, { findings: [2], reading: 'rv-1' }, alice)
    expect(r.status).toBe(200)
    expect(((await r.json()) as { item: { state: string } }).item.state).toBe('QUEUED')
    expect(items.events(t.id).at(-1)).toMatchObject({
      actor: 'human',
      kind: 'enqueued',
      text: 'findings of the second reader sent to the agent by hand: 1 note ([note] style)',
      person: 'alice',
    })
    expect(items.events(t.id).at(-2)).toMatchObject({
      actor: 'human',
      kind: 'message',
      person: 'alice',
    })
    head.mockRestore()
  })

  it("a person sends the deep reader's findings to the agent, under their name", async () => {
    const t = items.create({
      title: 'Deep',
      body: 'b',
      repo: 'o/r',
      dataset: 'ds',
      config: 'c0',
      base_commit: 'abc',
      source: 'manual',
      external_url: null,
    })
    items.pulls.addReview({
      run_id: 'deep-1',
      item_id: t.id,
      head: 'h',
      reader: 'deep',
      verdict: 'concerns',
      report: {
        summary: '',
        findings: [
          { kind: 'quality', weight: 'change', file: 'a.ts', title: 'guard bypassed', detail: '' },
        ],
      },
      cost_usd: null,
      turns: null,
      duration_s: null,
    })
    const alice = { 'x-forwarded-user': 'alice' }
    const path = `/api/tasks/${t.id}/review/send`
    const head = vi.spyOn(proxied, 'head').mockResolvedValue('h')
    const bad = await write(PROXY, path, { findings: 'all', reading: 'deep-1', reader: 'x' }, alice)
    expect(bad.status).toBe(400)
    // without `reader` the second reader's: it has none here
    const second = await write(PROXY, path, { findings: 'all', reading: 'deep-1' }, alice)
    expect(second.status).toBe(400)
    const r = await write(
      PROXY,
      path,
      { findings: 'all', reading: 'deep-1', reader: 'deep' },
      alice,
    )
    expect(r.status).toBe(200)
    expect(items.events(t.id).at(-1)).toMatchObject({
      actor: 'human',
      kind: 'enqueued',
      text: 'findings of the deep reader sent to the agent by hand: 1 concern ([quality] guard bypassed)',
      person: 'alice',
    })
    // by the finding's id, which the reading got when it was recorded
    const id = items.pulls.review(t.id, 'deep')?.report?.findings[0]?.id
    expect(id).toEqual(expect.any(Number))
    expect(items.pulls.review(t.id, 'deep')?.sent).toEqual([id])
    head.mockRestore()
  })
})

describe('sign-in through a proxy, over HTTP', () => {
  let own: Store
  let server: ReturnType<typeof startServer>
  let port: number

  beforeAll(async () => {
    own = new Store(':memory:', join(root, 'artifacts'))
    server = startServer(
      {
        store: own,
        root,
        token: 'secret-token',
        proxy: { header: 'X-Forwarded-User', trusted: ['127.0.0.1'] },
      },
      { port: 0, host: '127.0.0.1' },
    )
    await new Promise<void>((done) => (server.listening ? done() : server.once('listening', done)))
    port = (server.address() as AddressInfo).port
  })
  afterAll(async () => {
    await new Promise((done) => server.close(done))
    own.close()
  })

  /** a request written byte by byte, as a proxy sends it: repeated lines, UTF-8 in a value */
  const raw = (lines: Buffer[]) =>
    new Promise<{ status: number; body: string }>((done, fail) => {
      const socket = connect(port, '127.0.0.1')
      const chunks: Buffer[] = []
      socket.on('data', (d) => chunks.push(d))
      socket.on('error', fail)
      socket.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        const [head = '', body = ''] = text.split('\r\n\r\n')
        done({ status: Number(head.split(' ')[1]), body })
      })
      const head = Buffer.from(
        `GET /api/session HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n`,
      )
      socket.end(
        Buffer.concat([
          head,
          ...lines.map((l) => Buffer.concat([l, Buffer.from('\r\n')])),
          Buffer.from('\r\n'),
        ]),
      )
    })
  const user = (value: string) => Buffer.from(`X-Forwarded-User: ${value}`, 'utf8')

  it('a name in UTF-8 arrives as written', async () => {
    for (const name of ['Jan Smrčka', 'José', 'alice@example.com']) {
      const r = await raw([user(name)])
      expect([name, r.status, JSON.parse(r.body)]).toEqual([
        name,
        200,
        { person: name, via: 'proxy' },
      ])
    }
  })

  it('a header that occurs twice is refused, the token notwithstanding', async () => {
    const r = await raw([user('alice'), user('admin'), Buffer.from('X-Tiller-Token: secret-token')])
    expect(r.status).toBe(401)
    expect(JSON.parse(r.body).error).toMatch(/more than once/)
  })

  it('bytes that are not UTF-8, and invisible characters, are refused', async () => {
    const latin1 = Buffer.concat([Buffer.from('X-Forwarded-User: Jos'), Buffer.from([0xe9])])
    expect((await raw([latin1])).status).toBe(401)
    expect((await raw([user('ad\u202Emin')])).status).toBe(401)
  })
})

describe("answers at the preflight's gate", () => {
  it('detail says whether every question recommends; enqueue takes the answers', async () => {
    const own = new Store(':memory:', join(root, 'artifacts'))
    const items = new WorkItems(own)
    const task = items.create({
      title: 'Sort it',
      body: 'b',
      repo: 'o/r',
      dataset: 'ds',
      config: 'c0',
      base_commit: 'abc',
      source: 'manual',
      external_url: null,
    })
    const report = {
      summary: 's',
      files: ['a.ts'],
      concepts: ['x'],
      dependencies: [],
      risks: [],
      questions: ['By date or title? Recommended: by date'],
      subtasks: [],
    }
    items.setPreflight(task.id, {
      verdict: 'unclear',
      report,
      run_id: null,
      cost_usd: null,
      turns: null,
      duration_s: null,
    })
    items.store.sql.run(
      'UPDATE work_items SET state = ? WHERE id = ?',
      'WAITING_FOR_HUMAN',
      task.id,
    )
    const factory = new Factory({
      items,
      sandbox: new DockerSandbox(),
      workspaces: new GitWorkspaces(join(root, '.cache')),
      root,
    })
    const ownApi = createApi({ store: own, root, factory })
    const detail = async () =>
      (await (await ownApi.request(`/api/tasks/${task.id}`)).json()) as {
        preflightRecommends: boolean
      }
    expect((await detail()).preflightRecommends).toBe(true)
    const post = (body: unknown) =>
      ownApi.request(`/api/tasks/${task.id}/enqueue`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', host: 'localhost' },
      })
    // the split is not there to decline
    const asOne = await post({ asOne: true })
    expect(asOne.status).toBe(400)
    expect(((await asOne.json()) as { error: string }).error).toMatch(/too large/)
    const r = await post({ acceptRecommendations: true })
    expect(r.status).toBe(200)
    expect(((await r.json()) as { item: { state: string } }).item.state).toBe('QUEUED')
    expect(items.pendingMessages(task.id)).toEqual([
      'Each question raised before the run is answered with the option it recommends: implement that.',
    ])
    own.close()
  })
})

describe('calls of an MCP client (x-tiller-via: mcp)', () => {
  const TOKEN = 'secret-token'
  let own: Store
  let items: WorkItems
  let factory: Factory
  const ids: string[] = []

  beforeAll(() => {
    own = new Store(':memory:', join(root, 'artifacts'))
    items = new WorkItems(own)
    for (const title of ['One', 'Two', 'Three', 'Four'])
      ids.push(
        items.create({
          title,
          body: 'b',
          repo: 'o/r',
          dataset: 'ds',
          config: 'c0',
          base_commit: 'abc',
          source: 'manual',
          external_url: null,
        }).id,
      )
    factory = new Factory({
      items,
      sandbox: new DockerSandbox(),
      workspaces: new GitWorkspaces(join(root, '.cache')),
      root,
      models: { 'claude-code': ['claude-sonnet-5-5'], codex: [] },
    })
  })
  afterAll(() => own.close())

  const apiWith = (mcp?: Parameters<typeof createApi>[0]['mcp']) =>
    createApi({ store: own, root, factory, token: TOKEN, hosts: ['localhost'], mcp })
  const MCP = { 'x-tiller-via': 'mcp' }
  const call = (
    app: ReturnType<typeof createApi>,
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: unknown,
  ) =>
    app.request(path, {
      method,
      ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
      headers: {
        host: 'localhost',
        'x-tiller-token': TOKEN,
        ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
    })
  const error = async (r: Response) => ((await r.json()) as { error: string }).error

  it('without the header nothing changes, whatever server.mcp says', async () => {
    for (const app of [
      apiWith(),
      apiWith({ enabled: false, tools: ['read'], write_calls_per_day: 50, create_task: 'issue' }),
      apiWith({ enabled: true, tools: ['read'], write_calls_per_day: 1, create_task: 'issue' }),
    ]) {
      expect((await call(app, 'GET', '/api/tasks')).status).toBe(200)
      // a write MCP may never make, and settings, go through for the dashboard and the CLI
      const put = await call(app, 'PUT', '/api/tasks/settings', {}, { default_model: null })
      expect(put.status).toBe(200)
      const exp = await call(app, 'PUT', `/api/tasks/${ids[3]}/experiment`, {}, { on: false })
      expect(exp.status).toBe(200)
    }
    // the session does not take the dashboard for a client
    const s = await call(apiWith(), 'GET', '/api/session')
    expect(await s.json()).toEqual({ person: null, via: 'token' })
    expect(items.events(ids[3] as string).every((e) => e.via === null)).toBe(true)
  })

  it('with enabled: false (the default) every call with the header is refused, reads too', async () => {
    for (const app of [
      apiWith(),
      apiWith({
        enabled: false,
        tools: ['read', 'write'],
        write_calls_per_day: 50,
        create_task: 'issue',
      }),
    ])
      for (const [method, path] of [
        ['GET', '/api/health'],
        ['GET', '/api/tasks'],
        ['GET', `/api/tasks/${ids[0]}`],
        ['POST', `/api/tasks/${ids[0]}/enqueue`],
        ['POST', '/api/tasks/sync'],
      ] as const) {
        const r = await call(app, method, path, MCP)
        expect([method, path, r.status]).toEqual([method, path, 403])
        expect(await error(r)).toMatch(/MCP clients are off on this factory.*server\.mcp\.enabled/)
      }
    expect(items.get(ids[0] as string)?.state).toBe('IMPORTED')
    // still signed in first: no token, no answer about MCP
    const r = await apiWith().request('/api/health', { headers: { host: 'localhost', ...MCP } })
    expect(r.status).toBe(401)
  })

  it('the session tells an MCP client what it may do; off, it is refused with the reason', async () => {
    const both = apiWith({
      enabled: true,
      tools: ['read', 'write'],
      write_calls_per_day: 7,
      create_task: 'issue',
    })
    expect(await (await call(both, 'GET', '/api/session', MCP)).json()).toEqual({
      person: null,
      via: 'token',
      mcp: { tools: ['read', 'write'], write_calls_per_day: 7, create_task: 'issue' },
    })
    const read = apiWith({
      enabled: true,
      tools: ['read'],
      write_calls_per_day: 50,
      create_task: 'issue',
    })
    expect(await (await call(read, 'GET', '/api/session', MCP)).json()).toMatchObject({
      mcp: { tools: ['read'] },
    })
    // writes without reads: the session still answers, other reads do not
    const write = apiWith({
      enabled: true,
      tools: ['write'],
      write_calls_per_day: 50,
      create_task: 'issue',
    })
    expect(await (await call(write, 'GET', '/api/session', MCP)).json()).toMatchObject({
      mcp: { tools: ['write'] },
    })
    expect((await call(write, 'GET', '/api/tasks', MCP)).status).toBe(403)
    const none = apiWith({
      enabled: true,
      tools: [],
      write_calls_per_day: 50,
      create_task: 'issue',
    })
    expect(await (await call(none, 'GET', '/api/session', MCP)).json()).toMatchObject({
      mcp: { tools: [] },
    })
    const off = await call(apiWith(), 'GET', '/api/session', MCP)
    expect(off.status).toBe(403)
    expect(await error(off)).toMatch(/MCP clients are off on this factory/)
  })

  it('with tools [read] reads go through and every write is refused', async () => {
    const app = apiWith({
      enabled: true,
      tools: ['read'],
      write_calls_per_day: 50,
      create_task: 'issue',
    })
    expect((await call(app, 'GET', '/api/tasks', MCP)).status).toBe(200)
    expect((await call(app, 'GET', `/api/tasks/${ids[0]}`, MCP)).status).toBe(200)
    for (const path of [
      `/api/tasks/${ids[0]}/enqueue`,
      `/api/tasks/${ids[0]}/cancel`,
      '/api/tasks',
    ]) {
      const r = await call(app, 'POST', path, MCP)
      expect([path, r.status]).toEqual([path, 403])
      expect(await error(r)).toMatch(/writes are not among the MCP tools.*server\.mcp\.tools/)
    }
    expect(items.get(ids[0] as string)?.state).toBe('IMPORTED')
    // a header of another value is not taken for the marker, nor ignored
    const odd = await call(app, 'GET', '/api/tasks', { 'x-tiller-via': 'dashboard' })
    expect(odd.status).toBe(400)
    expect(await error(odd)).toMatch(/x-tiller-via must be mcp/)
  })

  it("a write that is a human's is refused for MCP, and not counted", async () => {
    const app = apiWith({
      enabled: true,
      tools: ['read', 'write'],
      write_calls_per_day: 50,
      create_task: 'issue',
    })
    const id = ids[1] as string
    for (const [method, path, body] of [
      ['POST', `/api/tasks/${id}/verify`, { acceptRemoved: true, acceptChecks: true }],
      ['POST', `/api/tasks/${id}/complete`, {}],
      ['PUT', '/api/tasks/settings', { default_model: null }],
      ['POST', `/api/tasks/${id}/update`, {}],
      ['POST', `/api/tasks/${id}/park`, {}],
      ['POST', `/api/tasks/${id}/unpark`, {}],
      ['POST', `/api/tasks/${id}/review/send`, { findings: 'all', reading: 'r' }],
      ['POST', `/api/tasks/${id}/split`, {}],
      ['POST', `/api/tasks/${id}/attempts`, { count: 2 }],
      ['POST', `/api/tasks/${id}/pick`, {}],
      ['PUT', `/api/tasks/${id}/experiment`, { on: true }],
      ['PUT', `/api/tasks/${id}/model`, { model: null }],
    ] as const) {
      const r = await call(app, method, path, MCP, body)
      expect([method, path, r.status]).toEqual([method, path, 403])
      expect(await error(r)).toMatch(/is a human's: an MCP client may create, enqueue and cancel/)
    }
    // an enqueue carries a message only: every other key, known or not, is refused and named
    for (const [key, value] of [
      ['model', 'claude-sonnet-5-5'],
      ['model', null],
      ['skipPreflight', true],
      ['outOfOrder', true],
      ['asOne', true],
      ['acceptRecommendations', true],
      ['skipEverything', true],
    ] as const) {
      const r = await call(app, 'POST', `/api/tasks/${id}/enqueue`, MCP, {
        message: 'go',
        [key]: value,
      })
      expect([key, r.status]).toEqual([key, 403])
      expect(await error(r)).toBe(
        `refused for MCP: an enqueue takes message only; "${key}" is a human's to send`,
      )
    }
    const both = await call(app, 'POST', `/api/tasks/${id}/enqueue`, MCP, {
      outOfOrder: true,
      skipPreflight: false,
    })
    expect(await error(both)).toMatch(/"outOfOrder", "skipPreflight" is a human's to send/)
    for (const body of [['message'], 'go']) {
      const r = await call(app, 'POST', `/api/tasks/${id}/enqueue`, MCP, body)
      expect(r.status).toBe(403)
      expect(await error(r)).toMatch(/a JSON object with message only/)
    }
    expect(items.events(id).filter((e) => e.kind === 'message' || e.kind === 'enqueued')).toEqual(
      [],
    )
    // a new task carries title, body and repo only: no model, branch, config or profile
    const task = { title: 't', body: 'b', repo: 'o/r' }
    for (const [key, value] of [
      ['model', 'claude-sonnet-5-5'],
      ['ref', 'main'],
      ['config', 'c0'],
      ['dataset', 'ds'],
      ['promptTemplate', 'x.md'],
    ] as const) {
      const r = await call(app, 'POST', '/api/tasks', MCP, { ...task, [key]: value })
      expect([key, r.status]).toEqual([key, 403])
      expect(await error(r)).toBe(
        `refused for MCP: a new task takes title, body, repo only; "${key}" is a human's to send`,
      )
    }
    const notObject = await call(app, 'POST', '/api/tasks', MCP, ['title'])
    expect(await error(notObject)).toMatch(/the body of a new task is a JSON object with title/)
    const before = items.list().length
    expect(items.model(id)).toBeUndefined()
    expect(items.list().length).toBe(before)
    expect(items.get(id)?.state).toBe('IMPORTED')
    expect(items.experiments().has(id)).toBe(false)
    expect(own.sql.one('SELECT count(*) AS n FROM mcp_writes')).toEqual({ n: 0 })
  })

  it('an enqueue through MCP is marked on the timeline; over the daily limit a write is refused with the reason', async () => {
    const app = apiWith({
      enabled: true,
      tools: ['read', 'write'],
      write_calls_per_day: 2,
      create_task: 'issue',
    })
    const [a, b] = [ids[1] as string, ids[2] as string]
    const queued = await call(app, 'POST', `/api/tasks/${a}/enqueue`, MCP, { message: 'go on' })
    expect(queued.status).toBe(200)
    const events = items.events(a)
    expect(events.find((e) => e.kind === 'message')).toMatchObject({ text: 'go on', via: 'mcp' })
    expect(events.find((e) => e.kind === 'enqueued')).toMatchObject({ actor: 'human', via: 'mcp' })
    // the timeline the page reads carries the mark
    const detail = (await (await call(app, 'GET', `/api/tasks/${a}`, MCP)).json()) as {
      events: { kind: string; via: string | null }[]
    }
    expect(detail.events.find((e) => e.kind === 'enqueued')?.via).toBe('mcp')
    expect(detail.events.find((e) => e.kind === 'created')?.via).toBeNull()

    const cancelled = await call(app, 'POST', `/api/tasks/${a}/cancel`, MCP)
    expect(cancelled.status).toBe(200)
    expect(items.events(a).at(-1)).toMatchObject({ text: 'CANCELLED', via: 'mcp' })

    // the third write of the day is refused, saying why, and changes nothing
    const over = await call(app, 'POST', `/api/tasks/${b}/enqueue`, MCP, {})
    expect(over.status).toBe(429)
    expect(await error(over)).toMatch(
      /the 2 writes a day of this token \(tiller\.yaml server\.mcp\.write_calls_per_day\) are used up; more after 00:00 UTC/,
    )
    expect(items.get(b)?.state).toBe('IMPORTED')
    // reads go on, and so does the dashboard without the header, unmarked
    expect((await call(app, 'GET', `/api/tasks/${b}`, MCP)).status).toBe(200)
    expect((await call(app, 'POST', `/api/tasks/${b}/enqueue`, {}, {})).status).toBe(200)
    expect(items.events(b).find((e) => e.kind === 'enqueued')?.via).toBeNull()
    // counted per token: a digest, never the token
    const rows = own.sql.all<{ token: string; count: number }>(
      'SELECT token, count FROM mcp_writes',
    )
    expect(rows).toEqual([{ token: expect.stringMatching(/^[0-9a-f]{64}$/), count: 2 }])
    expect(rows[0]?.token).not.toContain(TOKEN)
  })

  it('an import through MCP marks the tasks it creates', async () => {
    // after the daily-limit test: a fresh day's count
    own.sql.run('DELETE FROM mcp_writes')
    const app = apiWith({
      enabled: true,
      tools: ['read', 'write'],
      write_calls_per_day: 50,
      create_task: 'issue',
    })
    const spy = vi
      .spyOn(factory, 'importIssues')
      .mockResolvedValue({ created: [], closed: [], queued: [], errors: [] })
    try {
      expect((await call(app, 'POST', '/api/tasks/import', MCP)).status).toBe(200)
      expect((await call(app, 'POST', '/api/tasks/import')).status).toBe(200)
      expect(spy.mock.calls).toEqual([['mcp'], [undefined]])
    } finally {
      spy.mockRestore()
    }
  })

  it('create_task: issue opens an issue, local creates a task, off is refused and not counted', async () => {
    own.sql.run('DELETE FROM mcp_writes')
    const settings = { enabled: true, tools: ['read', 'write'], write_calls_per_day: 50 } as const
    type WorkItem = NonNullable<ReturnType<typeof items.get>>
    const item = items.get(ids[0] as string) as WorkItem
    const known = vi.spyOn(factory, 'repoDefaults').mockReturnValue({ profile: '', config: 'c0' })
    const open = vi
      .spyOn(factory, 'openIssue')
      .mockResolvedValue({ ...item, source: 'github', external_url: 'https://x/o/r/issues/9' })
    const create = vi.spyOn(factory, 'create').mockResolvedValue(item)
    const task = { title: 'Add a flag', body: 'so that', repo: 'o/r' }
    try {
      const issue = apiWith({ ...settings, create_task: 'issue' })
      const r = await call(issue, 'POST', '/api/tasks', MCP, task)
      expect(r.status).toBe(200)
      expect(((await r.json()) as { item: WorkItem }).item.external_url).toBe(
        'https://x/o/r/issues/9',
      )
      // title, body and repo, nothing else, and the mark for the timeline
      expect(open.mock.calls).toEqual([[{ ...task, person: undefined, via: 'mcp' }]])
      expect(create).not.toHaveBeenCalled()
      // without the marker (the dashboard) a task is made as before, whatever the setting
      expect(
        (await call(issue, 'POST', '/api/tasks', {}, { ...task, config: 'c0', dataset: 'ds' }))
          .status,
      ).toBe(200)
      expect(create).toHaveBeenCalledTimes(1)

      const local = apiWith({ ...settings, create_task: 'local' })
      expect((await call(local, 'POST', '/api/tasks', MCP, task)).status).toBe(200)
      expect(create.mock.calls[1]?.[0]).toMatchObject({ ...task, config: 'c0', via: 'mcp' })
      expect(open).toHaveBeenCalledTimes(1)
      expect(own.sql.one('SELECT sum(count) AS n FROM mcp_writes')).toEqual({ n: 2 })

      const off = apiWith({ ...settings, create_task: 'off' })
      expect(await (await call(off, 'GET', '/api/session', MCP)).json()).toMatchObject({
        mcp: { create_task: 'off' },
      })
      const refused = await call(off, 'POST', '/api/tasks', MCP, task)
      expect(refused.status).toBe(403)
      expect(await error(refused)).toMatch(
        /refused for MCP: creating tasks is off for MCP clients \(tiller\.yaml server\.mcp\.create_task: off\)/,
      )
      // the other writes still go through
      expect((await call(off, 'POST', `/api/tasks/${ids[3]}/cancel`, MCP)).status).toBe(200)
      expect(create).toHaveBeenCalledTimes(2)
      expect(own.sql.one('SELECT sum(count) AS n FROM mcp_writes')).toEqual({ n: 3 })
    } finally {
      known.mockRestore()
      open.mockRestore()
      create.mockRestore()
    }
  })
})

describe("the approach before the first run: a person's, never an MCP client's", () => {
  const TOKEN = 'secret-token'
  const PROXY = '10.0.0.5'
  const WRITTEN = '## Rule\n\nSort by date.\n\n## Leaves out\n\nNothing.\n\n## Tests\n\na.test.ts'
  let own: Store
  let items: WorkItems
  let app: ReturnType<typeof createApi>

  /** a task at the approach's gate: the agent's text written, the task waiting for a person */
  const atGate = () => {
    const { id } = items.create({
      title: 'Sort',
      body: 'b',
      repo: 'o/r',
      dataset: 'ds',
      config: 'c0',
      base_commit: 'abc',
      source: 'manual',
      external_url: null,
    })
    items.requestApproach(id)
    items.setApproachWritten(id, {
      agent_text: WRITTEN,
      run_id: `ap-${id}`,
      cost_usd: 0.04,
      turns: 5,
      duration_s: 30,
    })
    expect(
      items.store.sql.run('UPDATE work_items SET state = ? WHERE id = ?', 'WAITING_FOR_HUMAN', id),
    ).toBe(1)
    return id
  }

  beforeAll(() => {
    own = new Store(':memory:', join(root, 'artifacts'))
    items = new WorkItems(own)
    const factory = new Factory({
      items,
      sandbox: new DockerSandbox(),
      workspaces: new GitWorkspaces(join(root, '.cache')),
      root,
      approach: { enabled: true },
      models: { 'claude-code': ['claude-sonnet-5-5'], codex: [] },
    })
    app = createApi({
      store: own,
      root,
      factory,
      token: TOKEN,
      hosts: ['localhost'],
      proxy: { header: 'X-Forwarded-User', trusted: [PROXY] },
      mcp: {
        enabled: true,
        tools: ['read', 'write'],
        write_calls_per_day: 50,
        create_task: 'issue',
      },
    })
  })
  afterAll(() => own.close())

  const post = (path: string, body: unknown, headers: Record<string, string>, from?: string) =>
    app.request(
      path,
      {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { host: 'localhost', 'content-type': 'application/json', ...headers },
      },
      from === undefined ? undefined : { incoming: { socket: { remoteAddress: from } } },
    )
  const asToken = { 'x-tiller-token': TOKEN }
  const asMcp = { ...asToken, 'x-tiller-via': 'mcp' }
  const error = async (r: Response) => ((await r.json()) as { error: string }).error

  it('approve, correct, and an enqueue asking for one are refused through MCP, and not counted', async () => {
    const id = atGate()
    for (const [path, body] of [
      [`/api/tasks/${id}/approach/approve`, {}],
      [`/api/tasks/${id}/approach/correct`, { text: 'my own' }],
    ] as const) {
      const r = await post(path, body, asMcp)
      expect([path, r.status]).toEqual([path, 403])
      expect(await error(r)).toMatch(
        /^refused for MCP: POST .* is a human's: an MCP client may create, enqueue and cancel/,
      )
    }
    const fresh = items.create({
      title: 'Other',
      body: 'b',
      repo: 'o/r',
      dataset: 'ds',
      config: 'c0',
      base_commit: 'abc',
      source: 'manual',
      external_url: null,
    }).id
    const enqueue = await post(`/api/tasks/${fresh}/enqueue`, { approach: true }, asMcp)
    expect(enqueue.status).toBe(403)
    expect(await error(enqueue)).toBe(
      `refused for MCP: an enqueue takes message only; "approach" is a human's to send`,
    )
    expect(items.get(id)?.state).toBe('WAITING_FOR_HUMAN')
    expect(items.approach(id)?.approved_text).toBeNull()
    expect(items.get(fresh)?.state).toBe('IMPORTED')
    expect(items.approach(fresh)).toBeUndefined()
    expect(own.sql.one('SELECT count(*) AS n FROM mcp_writes')).toEqual({ n: 0 })
  })

  it('with the token: the detail shows the approach, Approve queues the task with the agent text', async () => {
    const id = atGate()
    const detail = (await (
      await app.request(`/api/tasks/${id}`, { headers: { host: 'localhost', ...asToken } })
    ).json()) as { approach: unknown; approachEnabled: boolean }
    expect(detail.approachEnabled).toBe(true)
    expect(detail.approach).toMatchObject({
      state: 'waiting',
      requested: true,
      text: WRITTEN,
      approved_text: null,
      approved_by: null,
      run_id: `ap-${id}`,
      cost_usd: 0.04,
    })
    // the approach's run is the task's: its conversation can be read like the preflight's
    const transcript = await app.request(`/api/tasks/${id}/runs/ap-${id}/transcript`, {
      headers: { host: 'localhost', ...asToken },
    })
    expect(transcript.status).toBe(200)
    // of its files only the listed ones are names: `constructor` is in every object
    const noFile = await app.request(`/api/tasks/${id}/runs/ap-${id}/files/constructor`, {
      headers: { host: 'localhost', ...asToken },
    })
    expect(noFile.status).toBe(404)
    // it ran on the task's harness, and is read as that harness writes it
    await mkdir(join(root, 'configs'), { recursive: true })
    await writeFile(
      join(root, 'configs', 'oc.yaml'),
      'name: oc\nharness: opencode\nmodel: local-model\nskills: []\nprompt_template: p.md\nlimits: { max_turns: 10, timeout_s: 60, budget_usd: 1 }\n',
    )
    const other = items.create({
      title: 'On OpenCode',
      body: 'b',
      repo: 'o/r',
      dataset: 'ds',
      config: 'oc',
      base_commit: 'abc',
      source: 'manual',
      external_url: null,
    }).id
    items.requestApproach(other)
    items.setApproachWritten(other, {
      agent_text: WRITTEN,
      run_id: `ap-${other}`,
      cost_usd: 0,
      turns: 1,
      duration_s: 3,
    })
    await writeFile(
      join(await own.runDir(`ap-${other}`), 'transcript.jsonl'),
      `${JSON.stringify({ type: 'text', part: { text: 'Sort by date.' } })}\n`,
    )
    const read = await app.request(`/api/tasks/${other}/runs/ap-${other}/transcript`, {
      headers: { host: 'localhost', ...asToken },
    })
    expect(((await read.json()) as { events: unknown[] }).events).toEqual([
      { kind: 'text', role: 'assistant', text: 'Sort by date.' },
    ])
    // a plain enqueue does not start the run past the gate
    const plain = await post(`/api/tasks/${id}/enqueue`, { skipPreflight: true }, asToken)
    expect(plain.status).toBe(400)
    expect(await error(plain)).toMatch(/waits for a person/)

    const r = await post(`/api/tasks/${id}/approach/approve`, {}, asToken)
    expect(r.status).toBe(200)
    expect(((await r.json()) as { item: { state: string } }).item.state).toBe('QUEUED')
    expect(items.approach(id)).toMatchObject({ approved_text: WRITTEN, corrected: false })
    const again = await post(`/api/tasks/${id}/approach/approve`, {}, asToken)
    expect(again.status).toBe(400)
    expect(await error(again)).toBe(`${id} has no approach waiting for a person`)
  })

  it('through the proxy: a correction is the approved text, under the person who sent it', async () => {
    const id = atGate()
    const alice = { 'x-forwarded-user': 'alice@example.com' }
    const empty = await post(`/api/tasks/${id}/approach/correct`, { text: ' ' }, alice, PROXY)
    expect(await error(empty)).toBe('the corrected approach is empty')
    const missing = await post(`/api/tasks/${id}/approach/correct`, {}, alice, PROXY)
    expect(await error(missing)).toBe('text must be the approach, as text')
    const mine = 'Sort in the view only.'
    const r = await post(`/api/tasks/${id}/approach/correct`, { text: mine }, alice, PROXY)
    expect(r.status).toBe(200)
    expect(items.get(id)?.state).toBe('QUEUED')
    expect(items.approach(id)).toMatchObject({
      approved_text: mine,
      approved_by: 'alice@example.com',
      corrected: true,
    })
    expect(
      items
        .events(id)
        .filter((e) => e.kind === 'approach')
        .at(-1),
    ).toMatchObject({
      actor: 'human',
      person: 'alice@example.com',
      text: `approach corrected: the first run follows this text\n\n${mine}`,
    })
    const detail = (await (
      await app.request(
        `/api/tasks/${id}`,
        { headers: { host: 'localhost', ...alice } },
        {
          incoming: { socket: { remoteAddress: PROXY } },
        },
      )
    ).json()) as { approach: unknown }
    expect(detail.approach).toMatchObject({
      state: 'approved',
      approved_text: mine,
      approved_by: 'alice@example.com',
      corrected: true,
    })
  })

  it('an enqueue from a person may ask for the approach', async () => {
    const { id } = items.create({
      title: 'Ask',
      body: 'b',
      repo: 'o/r',
      dataset: 'ds',
      config: 'c0',
      base_commit: 'abc',
      source: 'manual',
      external_url: null,
    })
    const r = await post(`/api/tasks/${id}/enqueue`, { message: '', approach: true }, asToken)
    expect(r.status).toBe(200)
    expect(items.approach(id)?.requested).toBe(true)
    expect(items.events(id).find((e) => e.kind === 'approach')).toMatchObject({
      actor: 'human',
      text: 'asked for an approach: the first run waits until a person approves it',
    })
  })
})

it('an MCP client signs in with the token: through the proxy its calls are refused', async () => {
  const own = new Store(':memory:', join(root, 'artifacts'))
  const app = createApi({
    store: own,
    root,
    token: 'secret-token',
    proxy: { header: 'X-Forwarded-User', trusted: ['10.0.0.0/8'] },
    mcp: { enabled: true, tools: ['read', 'write'], write_calls_per_day: 50, create_task: 'issue' },
  })
  const r = await app.request(
    '/api/health',
    { headers: { 'x-forwarded-user': 'alice', 'x-tiller-via': 'mcp' } },
    { incoming: { socket: { remoteAddress: '10.0.0.5' } } },
  )
  expect(r.status).toBe(403)
  expect(((await r.json()) as { error: string }).error).toMatch(/signs in with the API token/)
  own.close()
})

it("a task created through MCP runs with its repository's profile and config, none the client names", async () => {
  const own = new Store(':memory:', join(root, 'artifacts'))
  const factory = new Factory({
    items: new WorkItems(own),
    sandbox: new DockerSandbox(),
    workspaces: new GitWorkspaces(join(root, '.cache')),
    root,
    projects: [{ repo: 'o/known', profile: 'ds', config: 'from-project', label: 'tiller' }],
  })
  const app = createApi({
    store: own,
    root,
    factory,
    mcp: { enabled: true, tools: ['read', 'write'], write_calls_per_day: 50, create_task: 'local' },
  })
  const create = (repo: string) =>
    app.request('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({ title: 't', body: 'b', repo }),
      headers: { 'content-type': 'application/json', 'x-tiller-via': 'mcp' },
    })
  // the repository's own config is the one loaded (here: one that is not there)
  const known = await create('o/known')
  expect(known.status).toBe(400)
  expect(((await known.json()) as { error: string }).error).toMatch(/^config from-project: /)
  // a repository the factory does not know has no config to take
  const unknown = await create('o/other')
  expect(unknown.status).toBe(400)
  expect(((await unknown.json()) as { error: string }).error).toMatch(
    /o\/other is not a repository the factory knows.*through MCP a task takes the repository's profile and config/,
  )
  // without the header the caller still names config and profile, as before
  const human = await app.request('/api/tasks', {
    method: 'POST',
    body: JSON.stringify({ title: 't', body: 'b', repo: 'o/known', dataset: '', config: 'mine' }),
    headers: { 'content-type': 'application/json' },
  })
  expect(((await human.json()) as { error: string }).error).toMatch(/^config mine: /)
  own.close()
})

/**
 * What JSON values of one kind look like together: each key with the types it has, `null` among
 * them when it may be null, `key?` when it may be missing, `orNull` around an object or a list
 * that may be null.
 */
function shape(values: unknown[]): unknown {
  const some = values.filter((v) => v !== null)
  const orNull = (s: unknown) => (some.length < values.length ? { orNull: s } : s)
  if (some.length && some.every(Array.isArray)) return orNull([shape(some.flat())])
  if (some.length && some.every((v) => typeof v === 'object')) {
    const objects = some as Record<string, unknown>[]
    const keys = [...new Set(objects.flatMap((o) => Object.keys(o)))]
    return orNull(
      Object.fromEntries(
        keys.map((k) => {
          const having = objects.filter((o) => k in o)
          return [having.length < objects.length ? `${k}?` : k, shape(having.map((o) => o[k]))]
        }),
      ),
    )
  }
  return [...new Set(values.map((v) => (v === null ? 'null' : typeof v)))].sort().join('|')
}

describe('the JSON of a task', () => {
  let dir: string
  let own: Store
  let items: WorkItems
  let app: ReturnType<typeof createApi>
  let ids: ReturnType<typeof seedTasks>

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tiller-json-'))
    await mkdir(join(dir, 'configs'))
    await writeFile(
      join(dir, 'configs', 'c0.yaml'),
      'name: c0\nharness: claude-code\nmodel: claude-sonnet-5-5\nskills: []\nprompt_template: p.md\nlimits: { max_turns: 10, timeout_s: 60, budget_usd: 1 }\n',
    )
    own = new Store(':memory:', join(dir, 'artifacts'))
    await writeFile(join(await own.runDir('run-1'), 'prompt.md'), 'p')
    items = new WorkItems(own)
    ids = seedTasks(items)
    app = createApi({
      store: own,
      root: dir,
      factory: new Factory({
        items,
        sandbox: new DockerSandbox(),
        workspaces: new GitWorkspaces(join(dir, '.cache')),
        root: dir,
        models: { 'claude-code': ['claude-sonnet-5-5'], codex: [] },
        preflight: {
          enabled: true,
          max_files: 10,
          max_concepts: 3,
          tolerance: 0.2,
          accept_recommendations: false,
        },
      }),
    })
  })
  afterEach(async () => {
    own.close()
    await rm(dir, { recursive: true, force: true })
  })

  const json = async (path: string, body?: unknown, method = 'POST') => {
    const r = await app.request(
      `/api/tasks${path}`,
      body === undefined
        ? undefined
        : {
            method,
            body: JSON.stringify(body),
            headers: { 'content-type': 'application/json', host: 'localhost' },
          },
    )
    expect([path, r.status]).toEqual([path, 200])
    return (await r.json()) as Record<string, unknown>
  }
  /** the answer of a write of each kind: on a task with every value, and on one without */
  const writes = () =>
    Promise.all([
      json(`/${ids.full}/enqueue`, { message: 'go' }),
      json(`/${ids.full}/experiment`, { on: false }, 'PUT'),
      json(`/${ids.bare}/model`, { model: 'claude-sonnet-5-5' }, 'PUT'),
      json(`/${ids.sparse}/cancel`, {}),
    ])

  const ITEM = {
    id: 'string',
    title: 'string',
    body: 'string',
    repo: 'string',
    dataset: 'string',
    config: 'string',
    base_commit: 'string',
    branch: 'string',
    state: 'string',
    session_id: 'null|string',
    source: 'string',
    external_url: 'null|string',
    created_at: 'string',
    updated_at: 'string',
  }

  it('parks a task and takes it up again: who, since when, and what is refused', async () => {
    const post = (id: string, what: string) =>
      app.request(`/api/tasks/${id}/${what}`, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json', host: 'localhost' },
      })
    const { full, part, bare, sparse } = ids
    expect(await json(`/${full}`)).toMatchObject({ parked: null, parkable: true })
    expect(await json(`/${part}`)).toMatchObject({ hold: { id: full, waits: true } })
    expect(await json(`/${full}/park`, {})).toEqual({
      ok: true,
      text: `${full} is parked: overlapping tasks do not wait for it`,
      warning: null,
    })
    expect(await json(`/${full}`)).toMatchObject({
      parked: { at: expect.any(String), person: null, how: 'dashboard', by: 'from the dashboard' },
      parkable: false,
    })
    // the task it held says nothing about it
    expect(await json(`/${part}`)).toMatchObject({ hold: null })

    // one that has not run holds no one
    expect(await json(`/${bare}`)).toMatchObject({ parked: null, parkable: false })
    const refused = await post(bare, 'park')
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({
      ok: false,
      error: `${bare} has not run yet: it holds no other task back, there is nothing to park`,
    })
    const not = await post(sparse, 'unpark')
    expect(not.status).toBe(400)
    expect(await not.json()).toMatchObject({ ok: false, error: `${sparse} is not parked` })

    // it has no workspace here: no update ran
    expect(await json(`/${full}/unpark`, {})).toEqual({
      ok: true,
      update: 'needed',
      text: expect.stringContaining(
        'no update ran: the factory has no workspace of it on this host',
      ),
    })
    expect(await json(`/${full}`)).toMatchObject({ parked: null, parkable: true })
  })

  it('the list: its keys, and which may be null', async () => {
    const { items: list, ...rest } = await json('')
    expect(rest).toEqual({})
    expect(shape(list as unknown[])).toEqual({
      ...ITEM,
      experiment: 'boolean',
      runs: 'number',
      cost_usd: 'number',
    })
  })

  it("a write's item: its keys, and which may be null", async () => {
    expect(shape(await writes())).toEqual({ ok: 'boolean', item: ITEM })
  })

  it('a new column of a table is in no answer', async () => {
    for (const table of [
      'work_items',
      'work_runs',
      'work_events',
      'work_reviews',
      'work_ci',
      'work_preflights',
      'work_approaches',
      'work_review_rounds',
      'work_review_findings',
      'work_review_loops',
      'work_prs',
      'work_pr_state',
      'work_order',
      'work_attempts',
      'work_proofs',
      'work_parked',
    ])
      own.sql.raw.exec(`ALTER TABLE ${table} ADD COLUMN new_column TEXT DEFAULT 'new value'`)
    const answers = {
      list: await json(''),
      full: await json(`/${ids.full}`),
      sparse: await json(`/${ids.sparse}`),
      part: await json(`/${ids.part}`),
      writes: await writes(),
    }
    // the rows themselves have it, so there is something to leave out
    expect(items.get(ids.full)).toHaveProperty('new_column', 'new value')
    for (const [name, answer] of Object.entries(answers))
      expect([name, JSON.stringify(answer).includes('new_column')]).toEqual([name, false])
  })

  it('the detail: its keys at every level, and which may be null', async () => {
    // parked by someone with a name, and by someone without
    items.setParked(ids.sparse, 'cli')
    items.setParked(ids.bare, 'dashboard', 'alice')
    const details = await Promise.all(Object.values(ids).map((id) => json(`/${id}`)))
    // what a reading's finding, a proof and a reading have; the deep one here has no null in some
    const finding = {
      id: 'number',
      kind: 'string',
      weight: 'string',
      file: 'string',
      line: 'number',
      title: 'string',
      detail: 'string',
      test: 'string',
      test_name: 'string',
      assertion: 'string',
      scenario: 'string',
    }
    const { id: _, ...resolved } = finding
    const proof = {
      finding_id: 'number',
      run_id: 'string',
      head: 'string',
      state: 'string',
      test_path: 'string',
      test_name: 'string',
      reason: 'null',
      detail: 'string',
      result_on_branch: 'string',
      result_after_fix: 'string',
      after_fix_head: 'string',
      refusal: 'string',
      open: 'boolean',
    }
    const reading = {
      run_id: 'string',
      item_id: 'string',
      head: 'string',
      reader: 'string',
      verdict: 'string',
      cost_usd: 'null|number',
      turns: 'null|number',
      duration_s: 'null|number',
      created_at: 'string',
      scope: 'string',
      sent: { orNull: ['number'] },
      base: 'null|string',
    }
    const lists = {
      failing: ['string'],
      removed: ['string'],
      gone: ['string'],
      sensitive: ['string'],
      unproven: ['string'],
      baseChecks: ['string'],
      checks: ['string'],
      more: { 'failing?': 'number' },
      'proof?': 'string',
      'steps?': [{ package: 'string', from: 'string', to: 'null', step: 'string' }],
      'lockfiles?': ['string'],
      'head?': 'string',
      'unstable?': ['string'],
    }
    expect(shape(details)).toEqual({
      item: ITEM,
      runs: [
        {
          id: 'string',
          item_id: 'string',
          seq: 'number',
          config_id: 'string',
          session_id: 'null|string',
          started_at: 'string',
          finished_at: 'null|string',
          duration_s: 'null|number',
          cost_usd: 'null|number',
          turns: 'null|number',
          agent_exit: 'null|string',
          signal: 'null|string',
          commit_sha: 'null|string',
          diff_files: 'null|number',
          diff_lines: 'null|number',
          model: 'string',
          files: ['string'],
        },
      ],
      events: [
        {
          id: 'number',
          item_id: 'string',
          at: 'string',
          actor: 'string',
          kind: 'string',
          text: 'null|string',
          run_id: 'null|string',
          verdict: { orNull: { status: 'string', ...lists } },
          person: 'null|string',
          cause: 'null|string',
          via: 'null|string',
        },
      ],
      pr: { orNull: { number: 'number', url: 'string' } },
      prState: { orNull: { sync: 'string', checked_at: 'string' } },
      prTarget: 'null|string',
      verification: {
        orNull: { status: 'string', ...lists, text: 'string', run_id: 'null|string', at: 'string' },
      },
      ci: {
        orNull: {
          item_id: 'string',
          head: 'string',
          state: 'string',
          failing: [{ name: 'string', url: 'null|string', 'job?': 'number' }],
          total: 'number',
          sent_head: 'null|string',
          attempts: 'number',
          checked_at: 'string',
        },
      },
      review: {
        orNull: {
          ...reading,
          report: {
            orNull: {
              summary: 'string',
              findings: [{ ...finding, scenario: 'null|string' }],
              round: { from: 'string', resolved: [resolved] },
            },
          },
          proofs: [
            {
              ...proof,
              test_name: 'null|string',
              reason: 'null|string',
              result_after_fix: 'null|string',
              after_fix_head: 'null|string',
              refusal: 'null|string',
            },
          ],
        },
      },
      deepReview: {
        orNull: {
          ...reading,
          report: { orNull: { summary: 'string', findings: [finding] } },
          proofs: [proof],
        },
      },
      deepSend: 'boolean',
      reviewCost: 'number',
      reviewLoop: {
        orNull: {
          rounds: [
            {
              item_id: 'string',
              n: 'number',
              head: 'string',
              state: 'string',
              run_id: 'null|string',
              answer_head: 'null|string',
              created_at: 'string',
              updated_at: 'string',
              event_id: 'null|number',
              run_cost_usd: 'number',
              readings_cost_usd: 'number',
            },
          ],
          findings: [
            {
              id: 'number',
              item_id: 'string',
              finding_id: 'number',
              key: 'string',
              reader: 'string',
              tag: 'string',
              title: 'string',
              file: 'string',
              line: 'null|number',
              detail: 'string',
              scenario: 'null|string',
              counts: 'boolean',
              outcome: 'string',
              round: 'null|number',
              number: 'null|number',
              reading: 'string',
              test: 'null|string',
              reason: 'null|string',
              created_at: 'string',
              updated_at: 'string',
            },
          ],
          stop: {
            orNull: {
              item_id: 'string',
              head: 'string',
              stop: 'string',
              rounds: 'number',
              cost_usd: 'number',
              at: 'string',
            },
          },
          cost_usd: 'number',
        },
      },
      preflight: {
        orNull: {
          item_id: 'string',
          run_id: 'null|string',
          verdict: 'string',
          report: {
            orNull: {
              summary: 'string',
              files: ['string'],
              concepts: ['string'],
              dependencies: ['string'],
              risks: ['string'],
              questions: ['string'],
              subtasks: [{ title: 'string', body: 'string' }],
            },
          },
          limits: {
            orNull: {
              enabled: 'boolean',
              max_files: 'number',
              max_concepts: 'number',
              tolerance: 'number',
              accept_recommendations: 'boolean',
              source: 'string',
              model: 'string',
              from: {
                enabled: 'string',
                max_files: 'string',
                max_concepts: 'string',
                tolerance: 'string',
                accept_recommendations: 'string',
              },
            },
          },
          cost_usd: 'null|number',
          turns: 'null|number',
          duration_s: 'null|number',
          created_at: 'string',
        },
      },
      preflightLimits: {
        enabled: 'boolean',
        max_files: 'number',
        max_concepts: 'number',
        tolerance: 'number',
        accept_recommendations: 'boolean',
      },
      approach: {
        orNull: {
          state: 'string',
          requested: 'boolean',
          text: 'null|string',
          approved_text: 'null|string',
          approved_by: 'null|string',
          approved_at: 'null|string',
          corrected: 'boolean',
          run_id: 'null|string',
          cost_usd: 'null|number',
          written_at: 'null|string',
        },
      },
      approachEnabled: 'boolean',
      preflightRecommends: 'boolean',
      order: {
        orNull: {
          parent: 'string',
          position: 'number',
          total: 'number',
          after: 'string',
          waitsFor: { id: 'string', state: 'string', text: 'string' },
        },
      },
      parked: { orNull: { at: 'string', person: 'null|string', how: 'string', by: 'string' } },
      parkable: 'boolean',
      hold: {
        orNull: {
          id: 'string',
          state: 'string',
          why: 'string',
          pr: 'number',
          files: ['string'],
          waits: 'boolean',
          text: 'string',
        },
      },
      attempts: {
        orNull: [
          {
            id: 'string',
            position: 'number',
            state: 'string',
            model: 'null|string',
            pr: 'null|number',
          },
        ],
      },
      experiment: 'boolean',
      model: {
        model: 'string',
        source: 'string',
        chosen: 'null|string',
        fallback: 'string',
        harness: 'string',
      },
      models: ['string'],
      canRun: 'boolean',
    })
  })
})

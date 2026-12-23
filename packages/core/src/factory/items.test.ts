import { afterAll, expect, it } from 'vitest'
import { onUnreadable } from '../store/db.js'
import { Store } from '../store/store.js'
import { checkEventRows, oldRow, reword } from './event-rows.testing.js'
import { WorkItems } from './items.js'
import { exhaustedEvent } from './rate-limit.js'
import { answersSentFindings } from './readers.js'

checkEventRows()

const notes: string[] = []
const restore = onUnreadable((m) => notes.push(m))
afterAll(restore)

function setup() {
  const store = new Store(':memory:', '/tmp/unused')
  const items = new WorkItems(store)
  const item = items.create({
    title: 't',
    body: '',
    repo: 'o/r',
    dataset: '',
    config: 'default',
    base_commit: 'abc',
    source: 'manual',
    external_url: null,
  })
  return { store, items, id: item.id }
}

const limits = {
  enabled: true,
  max_files: 10,
  max_concepts: 3,
  tolerance: 0.2,
  accept_recommendations: false,
  source: 'default' as const,
  model: null,
  from: {
    enabled: 'default' as const,
    max_files: 'default' as const,
    max_concepts: 'default' as const,
    tolerance: 'default' as const,
    accept_recommendations: 'default' as const,
  },
}
const report = {
  summary: 's',
  files: ['a.ts'],
  concepts: ['c'],
  dependencies: [],
  risks: [],
  questions: [],
  subtasks: [],
}

it('a preflight is read back as it was stored', () => {
  const { items, id } = setup()
  items.setPreflight(id, {
    verdict: 'pass',
    report,
    limits: { ...limits, source: 'repository' },
    run_id: 'r',
    cost_usd: 0.1,
    turns: 3,
    duration_s: 9,
  })
  expect(items.preflight(id)).toMatchObject({
    verdict: 'pass',
    report,
    limits: { max_files: 10, source: 'repository' },
    run_id: 'r',
  })
})

it('a preflight record is `{ report, limits }`: the shapes of older builds are absent without the migration', () => {
  const { store, items, id } = setup()
  const write = (value: string | null) =>
    store.sql.run(
      `INSERT OR REPLACE INTO work_preflights (item_id, run_id, verdict, report, created_at)
       VALUES (?, NULL, 'pass', ?, 'now')`,
      id,
      value,
    )
  // the bare report of the first builds
  write(JSON.stringify(report))
  expect(items.preflight(id)).toMatchObject({ verdict: 'pass', report: null, limits: null })
  write(null)
  expect(items.preflight(id)).toMatchObject({ verdict: 'pass', report: null, limits: null })
  // limits of a shape this build does not know do not cost the report
  write(JSON.stringify({ report, limits: { max_files: 'many' } }))
  expect(items.preflight(id)).toMatchObject({ report, limits: null })
  // a skipped preflight stores the limits alone
  write(JSON.stringify({ report: null, limits }))
  expect(items.preflight(id)).toMatchObject({ report: null, limits: { source: 'default' } })
  // limits from before per-model limits (no `model`, no `from`), and from before
  // `accept_recommendations`: absent, and the report is not
  const { model: _, from, ...oldest } = limits
  const { accept_recommendations: __, ...fromBefore } = from
  for (const old of [oldest, { ...oldest, model: null }, { ...limits, from: fromBefore }]) {
    write(JSON.stringify({ report, limits: old }))
    expect(items.preflight(id)).toMatchObject({ report, limits: null })
  }
  // what this build writes reads back whole
  const now = {
    ...limits,
    max_files: 20,
    accept_recommendations: true,
    source: 'model' as const,
    model: 'claude-opus-5-5',
    from: {
      enabled: 'default' as const,
      max_files: 'model' as const,
      max_concepts: 'default' as const,
      tolerance: 'default' as const,
      accept_recommendations: 'project' as const,
    },
  }
  items.setPreflight(id, {
    verdict: 'pass',
    report,
    limits: now,
    run_id: null,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  expect(items.preflight(id)?.limits).toEqual(now)
})

it('a stored value that cannot be read is absent, not an exception', () => {
  const { store, items, id } = setup()
  store.sql.run(
    `INSERT INTO work_preflights (item_id, verdict, report, created_at) VALUES (?, 'pass', '{oops', 'now')`,
    id,
  )
  store.sql.run(
    `INSERT INTO work_reviews (run_id, item_id, head, verdict, report, created_at)
     VALUES ('rv', ?, 'h', 'concerns', '{"findings":"none"}', 'now')`,
    id,
  )
  store.sql.run(
    `INSERT INTO work_ci (item_id, head, state, failing, total, checked_at)
     VALUES (?, 'h', 'failed', '[{"name":1}]', 2, 'now')`,
    id,
  )
  store.sql.run(
    `INSERT INTO repos (repo, profile, config, label, checked, added_at)
     VALUES ('o/r', '{"image":5}', 'default', 'tiller', '"yes"', 'now')`,
  )
  expect(items.preflight(id)).toMatchObject({ verdict: 'pass', report: null })
  expect(items.pulls.review(id)).toMatchObject({ verdict: 'concerns', report: null })
  expect(items.pulls.ci(id)).toMatchObject({ state: 'failed', failing: [], total: 2 })
  expect(items.repos.get('o/r')).toMatchObject({ repo: 'o/r', profile: null, checked: null })
  expect(items.repos.list()).toHaveLength(1)
  expect(notes.join('\n')).toMatch(/sandbox profile \(of o\/r: run tiller repo add again\)/)
  // a CI check that cannot be read is left out of its list without a word; the rest is said
  expect(notes).toHaveLength(4)
})

it('reviews, CI and repositories round-trip', () => {
  const { items, id } = setup()
  const review = {
    summary: 'fine',
    findings: [
      { kind: 'quality', weight: 'note', file: 'a.ts', line: 3, title: 'name', detail: 'd' },
    ],
  } as const
  items.pulls.addReview({
    run_id: 'rv',
    item_id: id,
    head: 'h',
    verdict: 'notes',
    report: { summary: review.summary, findings: [...review.findings] },
    cost_usd: 0.2,
    turns: 4,
    duration_s: 8,
  })
  // read back as stored: a finding recorded without an id gets the task's
  expect(items.pulls.review(id)?.report).toEqual({
    ...review,
    findings: [{ ...review.findings[0], id: expect.any(Number) }],
  })
  expect(items.pulls.reviewCost(id)).toBeCloseTo(0.2)

  const failing = [
    { name: 'lint', url: null },
    { name: 'test', url: 'https://x', job: 7 },
  ]
  items.pulls.setCi(id, { head: 'h', state: 'failed', failing, total: 3 })
  expect(items.pulls.ci(id)).toMatchObject({ failing, attempts: 0, sent_head: null })
  items.pulls.ciSent(id, 'h')
  expect(items.pulls.ci(id)).toMatchObject({ attempts: 1, sent_head: 'h' })

  const checked = { at: 'now', head: 'h', ok: true, summary: '12 tests' }
  items.repos.set({ repo: 'o/r', profile: null, config: 'default', label: null, checked })
  expect(items.repos.get('o/r')).toMatchObject({ profile: null, label: null, checked })
  items.repos.remove('o/r')
  expect(items.repos.get('o/r')).toBeUndefined()
})

it('what a forge left out of a CI check, or one half of a preflight, does not cost the rest', () => {
  const { store, items, id } = setup()
  store.sql.run(
    `INSERT INTO work_ci (item_id, head, state, failing, total, checked_at)
     VALUES (?, 'h', 'failed', '[{"name":"lint"},{"name":"test","url":null,"job":null},{"name":"e2e","url":"https://x","job":7}]', 3, 'now')`,
    id,
  )
  expect(items.pulls.ci(id)?.failing).toEqual([
    { name: 'lint', url: null },
    { name: 'test', url: null },
    { name: 'e2e', url: 'https://x', job: 7 },
  ])
  store.sql.run(
    `INSERT INTO work_preflights (item_id, verdict, report, created_at) VALUES (?, 'too_large', ?, 'now')`,
    id,
    JSON.stringify({ report: { subtasks: [{ title: '' }] }, limits }),
  )
  expect(items.preflight(id)).toMatchObject({
    verdict: 'too_large',
    report: null,
    limits: { max_files: 10, source: 'default' },
  })
})

it('the verdict of an entry is the stored one alone, never read from its text', () => {
  const { store, items, id } = setup()
  // the text alone, as a build before verdicts were stored wrote it: the migration fills those
  items.event(
    id,
    'factory',
    'verification',
    'verification failed: 1 of 3 tests newly failing\n- a > b',
  )
  expect(items.lastVerified(id)?.verdict).toBeNull()
  // nothing to verify, and a human's acceptance, state no verdict
  items.verified(id, 'skipped: no changes on the branch', null)
  expect(items.lastVerified(id)?.verdict).toBeNull()
  items.event(id, 'human', 'verification', 'accepted: 1 test(s) that no longer run may go\n- a > b')
  expect(items.events(id).at(-1)?.verdict).toBeNull()
  // a stored verdict is what counts, whatever the text says
  store.sql.run(
    `INSERT INTO work_events (item_id, at, actor, kind, text, verdict)
     VALUES (?, 'now', 'factory', 'verification', 'verification passed: 3 tests', '{"status":"error"}')`,
    id,
  )
  expect(items.lastVerified(id)?.verdict).toMatchObject({ status: 'error', failing: [], more: {} })
  // one that cannot be read is absent, not made up from the text
  store.sql.run(`UPDATE work_events SET verdict = '{oops' WHERE verdict IS NOT NULL`)
  expect(items.lastVerified(id)?.verdict).toBeNull()
})

it("a reading's proofs round-trip: the test kept as text or as a file, the result after a fix set later", () => {
  const { items, id } = setup()
  const proven = {
    finding_id: 5,
    test: 'src/auth.proof.test.ts',
    test_name: 'lets an expired token in',
    assertion: 'expected 401',
    state: 'proven',
    outcome: 'failed',
    detail: 'AssertionError: expected 401, got 200',
  } as const
  const claimed = {
    finding_id: 7,
    test: 'src/b.proof.test.ts',
    test_name: 'x',
    assertion: null,
    state: 'claimed',
    reason: 'passed',
    outcome: 'passed',
    detail: 'the test passed on the branch',
  } as const
  items.pulls.addProof('rv', id, claimed, { artifact: 'artifacts/T-1/proofs/rv/2.ts' })
  items.pulls.addProof('rv', id, proven, { content: 'it("lets an expired token in", …)' })
  expect(items.pulls.proofs('rv')).toEqual([
    expect.objectContaining({
      run_id: 'rv',
      item_id: id,
      finding_id: 5,
      state: 'proven',
      test_path: 'src/auth.proof.test.ts',
      test_name: 'lets an expired token in',
      assertion: 'expected 401',
      test_content: 'it("lets an expired token in", …)',
      artifact: null,
      result_on_branch: 'failed',
      result_after_fix: null,
      reason: null,
      detail: 'AssertionError: expected 401, got 200',
    }),
    expect.objectContaining({
      finding_id: 7,
      state: 'claimed',
      reason: 'passed',
      test_content: null,
      artifact: 'artifacts/T-1/proofs/rv/2.ts',
      assertion: null,
    }),
  ])
  expect(items.pulls.setProofAfterFix('rv', 5, 'passed', { head: 'h2' })).toBe(true)
  expect(items.pulls.setProofAfterFix('rv', 9, 'passed')).toBe(false)
  expect(items.pulls.proofs('rv')[0]?.result_after_fix).toBe('passed')
  expect(items.pulls.proofChecks(id)).toEqual([
    expect.objectContaining({ run_id: 'rv', finding_id: 5, head: 'h2', outcome: 'passed' }),
  ])
  // the same reading and finding again replaces the row
  items.pulls.addProof('rv', id, { ...claimed, detail: 'again' }, { content: 'c' })
  expect(items.pulls.proofs('rv')).toHaveLength(2)
  expect(items.pulls.proofs('rv')[1]).toMatchObject({ detail: 'again', test_content: 'c' })
  expect(items.pulls.itemProofs(id)).toHaveLength(2)
  expect(items.pulls.itemProofs('T-none')).toEqual([])
})

it('findings sent from a reading add up: two sends before the run are both on record', () => {
  const { items, id } = setup()
  items.pulls.addReview({
    run_id: 'rv-1',
    item_id: id,
    head: 'h',
    verdict: 'concerns',
    report: null,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  expect(items.pulls.review(id)).toMatchObject({ reader: 'second', scope: 'full', sent: null })
  // by the findings' ids
  items.pulls.setSent('rv-1', [30, 10])
  items.pulls.setSent('rv-1', [20, 30])
  expect(items.pulls.review(id)?.sent).toEqual([10, 20, 30])
})

it("a recorded reading's findings get one id each, kept by the same finding in a later reading", () => {
  const { items, id } = setup()
  const f = (title: string, line?: number) => ({
    kind: 'quality' as const,
    weight: 'change' as const,
    file: 'a.ts',
    title,
    detail: '',
    ...(line === undefined ? {} : { line }),
  })
  const first = items.findingIds.assign(id, 'second', 'rv-1', {
    summary: '',
    findings: [f('Missing check', 3), f('Missing check', 9), f('Naming')],
  })
  const [a, b, n] = first.findings.map((x) => x.id as number)
  expect(new Set([a, b, n]).size).toBe(3)
  // a later full reading: the same words, the nearest line within the slack; each id once
  const later = items.findingIds.assign(id, 'second', 'rv-2', {
    summary: '',
    findings: [f('missing  check', 11), f('Naming'), f('missing check', 4), f('New one')],
  })
  expect(later.findings.map((x) => x.id)).toEqual([b, n, a, expect.any(Number)])
  expect([a, b, n]).not.toContain(later.findings[3]?.id)
  // a finding carried with its id keeps it; the deep reader's findings are its own
  const round = items.findingIds.assign(id, 'second', 'rv-3', {
    summary: '',
    findings: [{ ...f('Naming'), id: a as number }, f('Naming')],
    round: { from: 'h', resolved: [f('missing check', 9)] },
  })
  expect(round.findings.map((x) => x.id)).toEqual([a, n])
  expect(round.round?.resolved[0]?.id).toBe(b)
  const deep = items.findingIds.assign(id, 'deep', 'rv-4', {
    summary: '',
    findings: [f('Missing check', 3)],
  })
  expect([a, b, n]).not.toContain(deep.findings[0]?.id)
  // another task's findings are never this task's
  const other = items.create({
    title: 'u',
    body: '',
    repo: 'o/r',
    dataset: '',
    config: 'default',
    base_commit: 'abc',
    source: 'manual',
    external_url: null,
  })
  const theirs = items.findingIds.assign(other.id, 'second', 'rv-9', {
    summary: '',
    findings: [f('Missing check', 3)],
  })
  expect([a, b, n]).not.toContain(theirs.findings[0]?.id)
})

it('a run the rate limit cut off, as the timeline records it, keeps the next run from being a round', () => {
  const { items, id } = setup()
  const start = (run: string, seq: number) => {
    items.event(id, 'factory', 'run_started', `run ${seq}`, { runId: run })
  }
  start('rA', 1)
  // `/tiller do X`, run B cut off until FAILED
  items.event(id, 'human', 'message', 'do X')
  items.event(id, 'human', 'enqueued', null)
  start('rB', 2)
  items.say(id, 'state', exhaustedEvent('m', new Date(0), 6), 'rB')
  // the old reading's findings sent by hand
  items.event(id, 'human', 'message', 'A human sends you these findings')
  items.event(
    id,
    'human',
    'enqueued',
    'findings of the second reader sent to the agent by hand: 1 concern ([quality] x)',
  )
  // run C carries "do X" too: the messages say so, and it is no round
  expect(items.pendingMessages(id)).toContain('do X')
  start('rC', 3)
  expect(items.cutOffRuns(id)).toEqual(new Set(['rB']))
  expect(answersSentFindings(items.events(id), 'rC', items.cutOffRuns(id))).toBe(false)
})

it('a new finding of a round never takes the id of one the round resolved: each id once per reading', () => {
  const { items, id } = setup()
  const c1 = (line: number) => ({
    kind: 'quality' as const,
    weight: 'change' as const,
    file: 'a.ts',
    line,
    title: 'Off by one',
    detail: '',
  })
  const first = items.findingIds.assign(id, 'second', 'rv-1', {
    summary: '',
    findings: [c1(10)],
  })
  const old = first.findings[0]?.id as number
  // the round resolved c1 at line 10 and brought a c1 of its own at line 12: two findings
  const round = items.findingIds.assign(id, 'second', 'rv-2', {
    summary: '',
    findings: [c1(12)],
    round: { from: 'h1', resolved: [{ ...c1(10), id: old }] },
  })
  expect(round.round?.resolved[0]?.id).toBe(old)
  expect(round.findings[0]?.id).toEqual(expect.any(Number))
  expect(round.findings[0]?.id).not.toBe(old)
  // the same when the resolved finding comes without its id (a report from before ids)
  const bare = items.findingIds.assign(id, 'second', 'rv-3', {
    summary: '',
    findings: [c1(12)],
    round: { from: 'h1', resolved: [c1(10)] },
  })
  expect(bare.round?.resolved[0]?.id).toBe(old)
  expect(bare.findings[0]?.id).not.toBe(old)
})

it('an entry says it came through an MCP client; the factory never does, the rest say nothing', () => {
  const { items, id } = setup()
  const made = items.create(
    {
      title: 'by mcp',
      body: '',
      repo: 'o/r',
      dataset: '',
      config: 'default',
      base_commit: 'abc',
      source: 'manual',
      external_url: null,
    },
    undefined,
    undefined,
    'mcp',
  )
  expect(items.events(made.id)).toMatchObject([{ kind: 'created', via: 'mcp', person: null }])
  items.event(id, 'human', 'enqueued', null, { person: 'alice', via: 'mcp' })
  items.event(id, 'human', 'message', 'hi')
  // only a human acts through a client
  items.event(id, 'factory', 'state', 'x', { via: 'mcp' })
  expect(items.events(id).map((e) => [e.kind, e.person, e.via])).toEqual([
    ['created', null, null],
    ['enqueued', 'alice', 'mcp'],
    ['message', null, null],
    ['state', null, null],
  ])
})

it('an entry keeps its cause and detail; one whose detail does not fit is read without it', () => {
  const { store, items, id } = setup()
  const said = exhaustedEvent('m', new Date(0), 6)
  items.say(id, 'state', said, 'rA')
  const last = () => items.events(id).at(-1)
  expect(last()).toMatchObject({ actor: 'factory', kind: 'state', run_id: 'rA', ...said })
  reword(items)
  expect(last()).toMatchObject({ cause: said.cause, detail: said.detail })
  store.sql.run(`UPDATE work_events SET detail = '{"model":1}' WHERE cause = 'rate_limited'`)
  notes.length = 0
  expect(last()).toMatchObject({ cause: 'rate_limited', detail: null })
  expect(notes).toEqual([expect.stringContaining('detail of a rate_limited timeline entry')])
  // the mark still marks its run
  expect(items.cutOffRuns(id)).toEqual(new Set(['rA']))
  expect(items.rateLimitMarks()).toEqual([])
  // (a row this build never writes: not for the check of the rows)
  store.sql.run('DELETE FROM work_events')
})

it("the cause an old entry lacks is read from its text: the factory's only, and only where there is none", () => {
  const { items, id } = setup()
  const held = 'waits for T-9, which is running: both are expected to change a.ts. Starts once …'
  oldRow(items, id, 'state', held)
  oldRow(items, id, 'state', held, { actor: 'human' })
  oldRow(items, id, 'state', held, { cause: 'waits_for_budget' })
  expect(items.events(id).slice(1)).toMatchObject([
    { text: held, cause: 'held', detail: { task: 'T-9' } },
    { text: held, cause: null, detail: null },
    { text: held, cause: 'waits_for_budget', detail: null },
  ])
})

it('a cause this build does not know is none: the entry is read from its text; an auto_merge_* one stays', () => {
  const { items, id } = setup()
  const until = '2026-12-20T10:10:00.000Z'
  const mark = `model API rate limit on m; retrying at ${until} (retry 1 of 5)`
  items.event(id, 'human', 'message', 'do X')
  items.event(id, 'factory', 'run_started', 'run 1', { runId: 'rA' })
  oldRow(items, id, 'state', mark, { run_id: 'rA', cause: 'later_build' as never })
  // the name of something every object has is no cause either
  oldRow(items, id, 'state', 'x', { cause: 'toString' as never })
  oldRow(items, id, 'pr', 'x', { cause: 'auto_merge_paused' as never })
  expect(items.events(id).slice(-3)).toMatchObject([
    { cause: 'rate_limited', detail: { model: 'm', until } },
    { cause: null, detail: null },
    { cause: 'auto_merge_paused', detail: null },
  ])
  // in the queries too
  expect(items.cutOffRuns(id)).toEqual(new Set(['rA']))
  expect(items.rateLimitMarks()).toMatchObject([{ detail: { model: 'm', until } }])
  expect(items.pendingMessages(id)).toEqual(['do X'])
})

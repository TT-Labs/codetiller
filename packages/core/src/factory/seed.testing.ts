import type { Config } from '../config/config.js'
import type { WorkItems } from './items.js'
import { bareVerdict } from './verdict.js'

/** the config the seeded runs are recorded with */
const CONFIG: Config = {
  name: 'c0',
  harness: 'claude-code',
  model: 'claude-sonnet-5-5',
  skills: [],
  prompt_template: 'p.md',
  limits: { max_turns: 10, timeout_s: 60, budget_usd: 1 },
}

/**
 * Tasks that between them have every part a task can show, each part once whole and once with
 * every value that may be null at null:
 * `full` (PR_OPEN) has all of it, `sparse` (WAITING_FOR_HUMAN) the parts at their emptiest, `bare`
 * is as created, and `part` (IMPORTED) is a part of a split, one of two attempts, and overlaps
 * with `full`. Ids and values are fixed; times are the clock's.
 */
export function seedTasks(items: WorkItems) {
  const { store } = items
  store.upsertConfig('cfg', CONFIG, 'p')
  const make = (title: string, external_url: string | null = null) =>
    items.create({
      title,
      body: `${title}: body`,
      repo: 'o/r',
      dataset: 'ds',
      config: 'c0',
      base_commit: 'abcdef1234567890',
      source: 'github',
      external_url,
    }).id
  const state = (id: string, to: string) =>
    store.sql.run('UPDATE work_items SET state = ? WHERE id = ?', to, id)

  const full = make('Sort the list', 'https://github.com/o/r/issues/1')
  const sparse = make('Name the list')
  const bare = make('Count the list')
  const part = make('Sort it by date')

  const report = {
    summary: 'one module',
    files: ['src/a.ts'],
    concepts: ['sorting'],
    dependencies: ['none'],
    risks: ['order of equal dates'],
    questions: ['By date or title? Recommended: by date'],
    subtasks: [{ title: 'Sort', body: 'sort' }],
  }

  // full: assessed, approach approved, run, verified, read twice, in the loop, on a pull request
  items.setSession(full, 'sess-1')
  items.setPreflight(full, {
    verdict: 'too_large',
    report,
    limits: {
      enabled: true,
      max_files: 10,
      max_concepts: 3,
      tolerance: 0.2,
      accept_recommendations: false,
      source: 'project',
      model: 'claude-sonnet-5-5',
      from: {
        enabled: 'default',
        max_files: 'project',
        max_concepts: 'default',
        tolerance: 'default',
        accept_recommendations: 'default',
      },
    },
    run_id: 'pf-1',
    cost_usd: 0.03,
    turns: 4,
    duration_s: 20,
  })
  items.requestApproach(full)
  items.setApproachWritten(full, {
    agent_text: 'Sort by date.',
    run_id: 'ap-1',
    cost_usd: 0.04,
    turns: 5,
    duration_s: 9,
  })
  items.approveApproach(full, 'Sort by name.', true, 'alice')
  items.event(full, 'human', 'message', 'go on', { person: 'alice', via: 'mcp' })
  items.startRun({ id: 'run-1', item_id: full, config_id: 'cfg', session_id: null })
  items.finishRun('run-1', {
    session_id: 'sess-1',
    duration_s: 12,
    cost_usd: 0.25,
    turns: 3,
    agent_exit: 'ok',
    signal: 'done',
    commit_sha: 'h1',
    diff_files: 1,
    diff_lines: 2,
  })
  items.startRun({ id: 'run-2', item_id: full, config_id: 'cfg', session_id: null })
  items.event(full, 'agent', 'summary', 'Sorted it.', { runId: 'run-1' })
  // an earlier verdict that names nothing: what only some verdicts have is absent
  items.verified(full, 'verification passed: 3 tests', bareVerdict('pass'))
  items.verified(
    full,
    'verification failed: 1 of 3 tests newly failing\n- a > b',
    {
      status: 'fail',
      failing: ['a > b'],
      removed: ['a > c'],
      gone: ['a > d'],
      sensitive: ['package.json'],
      unproven: ['a > e'],
      baseChecks: ['lint'],
      checks: ['types'],
      proof: 'unproven',
      steps: [{ package: 'lodash', from: '1.0.0', to: null, step: 'major' }],
      lockfiles: ['pnpm-lock.yaml'],
      head: 'h1',
      unstable: ['a > f (unstable, failed 1 of 2)'],
      more: { failing: 2 },
    },
    'run-1',
  )
  items.say(full, 'state', {
    text: 'model API rate limit',
    cause: 'rate_limited',
    detail: { model: 'claude-sonnet-5-5', until: '2026-12-01T00:00:00.000Z' },
  })
  items.pulls.setPr(full, { number: 7, url: 'https://github.com/o/r/pull/7' }, 'develop')
  items.pulls.setState(full, 'behind')
  items.pulls.setCi(full, {
    head: 'h1234567890',
    state: 'failed',
    failing: [
      { name: 'build', url: 'https://ci/1', job: 11 },
      { name: 'lint', url: null },
    ],
    total: 3,
  })
  items.pulls.ciSent(full, 'h1234567890')
  const finding = (title: string) => ({
    kind: 'quality' as const,
    weight: 'change' as const,
    file: 'src/a.ts',
    line: 3,
    title,
    detail: 'sorts twice',
    test: 'src/a.proof.test.ts',
    test_name: 'case 1',
    assertion: 'expected 1 to be 2',
    scenario: '[] → 1',
  })
  const spent = { cost_usd: 0.1, turns: 2, duration_s: 30 }
  items.pulls.addReview({
    ...spent,
    run_id: 'rv-1',
    item_id: full,
    head: 'h1234567890',
    verdict: 'concerns',
    base: 'b1',
    report: {
      summary: 'one concern',
      findings: [finding('off by one'), { ...finding('naming'), weight: 'note', scenario: null }],
      round: { from: 'h0', resolved: [finding('crash')] },
    },
  })
  items.pulls.addReview({
    ...spent,
    run_id: 'rv-2',
    item_id: full,
    head: 'h1234567890',
    reader: 'deep',
    verdict: 'concerns',
    scope: 'round',
    base: 'b1',
    report: { summary: 'deep', findings: [finding('injection')] },
  })
  const ids = (reader: 'second' | 'deep') =>
    (items.pulls.review(full, reader)?.report?.findings ?? []).map((f) => f.id as number)
  const [offByOne = 0, naming = 0] = ids('second')
  const [injection = 0] = ids('deep')
  for (const [run, finding_id] of [
    ['rv-1', offByOne],
    ['rv-2', injection],
  ] as const) {
    items.pulls.addProof(
      run,
      full,
      {
        finding_id,
        test: 'src/a.proof.test.ts',
        test_name: 'case 1',
        assertion: 'expected 1 to be 2',
        state: 'proven',
        outcome: 'failed',
        detail: 'expected 1 to be 2',
      },
      { content: 'test' },
    )
    items.pulls.setSent(run, [finding_id])
    items.pulls.setProofAfterFix(run, finding_id, 'failed', { head: 'h2', refusal: 'wrong test' })
  }
  items.pulls.addProof(
    'rv-1',
    full,
    {
      finding_id: naming,
      test: 'src/a.proof.test.ts',
      test_name: null,
      assertion: null,
      state: 'claimed',
      reason: 'passed',
      outcome: 'passed',
      detail: 'the test passed',
    },
    { artifact: 'proof.ts' },
  )
  const eventId = items.event(full, 'factory', 'enqueued', 'review round 1 of 2')
  items.loops.addRound(full, 1, 'h1', eventId)
  const sent = {
    reader: 'second' as const,
    reading: 'rv-1',
    finding: { ...finding('off by one'), id: offByOne },
  }
  const row = items.loops.setFinding(full, sent, {
    counts: true,
    outcome: 'sent',
    round: 1,
    number: 1,
  })
  items.loops.answer(full, 1, 'run-1', 'h2', 'answered')
  items.loops.setOutcome(row, 'fixed_no_test', { test: 'src/a.test.ts', reason: 'not in the head' })
  items.loops.setStop(full, 'h2', 'max_rounds')
  items.setExperiment(full, true)
  state(full, 'PR_OPEN')

  // sparse: each part there, with nothing in it that may be left out
  items.setPreflight(sparse, {
    verdict: 'skipped',
    report: null,
    run_id: null,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  items.requestApproach(sparse)
  items.startRun({ id: 'run-3', item_id: sparse, config_id: 'cfg', session_id: null })
  items.verified(sparse, 'skipped: no changes on the branch', null)
  items.pulls.setPr(sparse, { number: 8, url: 'https://github.com/o/r/pull/8' })
  items.pulls.setState(sparse, 'current')
  items.pulls.setCi(sparse, { head: 'h3', state: 'none', failing: [], total: 0 })
  for (const reader of ['second', 'deep'] as const)
    items.pulls.addReview({
      run_id: `rv-${reader}-failed`,
      item_id: sparse,
      head: 'h3',
      reader,
      verdict: 'error',
      report: null,
      cost_usd: null,
      turns: null,
      duration_s: null,
    })
  items.loops.addRound(sparse, 1, 'h3')
  items.loops.setFinding(
    sparse,
    {
      reader: 'deep',
      reading: 'rv-deep-failed',
      finding: {
        id: 99,
        kind: 'quality',
        weight: 'note',
        file: '',
        title: 'naming',
        detail: '',
        scenario: undefined,
      },
    },
    { counts: false, outcome: 'note' },
  )
  state(sparse, 'WAITING_FOR_HUMAN')

  // part: what a task shows before its first run only
  items.setPreflight(part, {
    verdict: 'pass',
    report,
    run_id: null,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  items.setOrder(part, { after_id: full, parent_id: 'T-0', position: 2, total: 2 })
  items.addAttempt(part, part, 1)
  items.addAttempt(sparse, part, 2)
  items.setModel(part, 'claude-opus-5-5')

  return { full, sparse, bare, part }
}

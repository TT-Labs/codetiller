import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { humanMessages } from '../evals/improve/messages.js'
import { Store } from '../store/store.js'
import type { TranscriptEvent } from '../transcript/transcript.js'
import {
  type AnalyzedRun,
  type AnalyzedTask,
  analyze,
  commandKind,
  distribution,
  duration,
  loadAnalyzedTasks,
  renderAnalysis,
  transcriptFacts,
  triggerOf,
} from './analyze.js'
import { WorkItems } from './items.js'
import { factoryMetrics } from './metrics.js'
import type { WorkEvent, WorkItem, WorkRun } from './model.js'
import { bareVerdict } from './verdict.js'

let seq = 0
const at = (min: number) => new Date(Date.UTC(2026, 10, 1, 0, min)).toISOString()

/** a timeline from `[minute, actor, kind, text?, run?]` rows */
function timeline(
  rows: [
    number,
    WorkEvent['actor'],
    WorkEvent['kind'],
    (string | null)?,
    string?,
    WorkEvent['cause']?,
    WorkEvent['detail']?,
  ][],
): WorkEvent[] {
  return rows.map(([min, actor, kind, text = null, run, cause = null, detail = null]) => ({
    id: ++seq,
    item_id: 'T',
    at: at(min),
    actor,
    kind,
    text,
    run_id: run ?? null,
    verdict: kind === 'verification' ? bareVerdict('pass') : null,
    person: null,
    cause,
    detail,
  }))
}

const run = (id: string, cost: number): WorkRun =>
  ({ id, cost_usd: cost, duration_s: 60, config_id: 'c' }) as WorkRun

const task = (over: Partial<AnalyzedTask> & { state?: WorkItem['state'] }): AnalyzedTask => ({
  item: {
    id: `T-${++seq}`,
    repo: 'o/r',
    title: 't',
    state: over.state ?? 'PR_OPEN',
    created_at: at(0),
    updated_at: at(0),
  } as WorkItem,
  runs: [],
  events: [],
  readings: [],
  ...over,
})

describe('distribution', () => {
  it('median, p90 and total; null without values', () => {
    expect(distribution([3, 1, 2, 10])).toEqual({ n: 4, median: 2.5, p90: 10, total: 16 })
    expect(distribution([])).toEqual({ n: 0, median: null, p90: null, total: 0 })
  })
  it('durations read as people read them', () => {
    expect([duration(42), duration(600), duration(7200), duration(3 * 86400)]).toEqual([
      '42s',
      '10.0m',
      '2.0h',
      '3.0d',
    ])
  })
})

describe('commandKind', () => {
  it.each([
    ['pnpm test', 'test'],
    ['cd packages/core && npx vitest run x', 'test'],
    ['pnpm install', 'install'],
    ['pip install -e .', 'install'],
    ['pnpm exec biome check .', 'lint'],
    ['pnpm -r typecheck', 'build'],
    ['git status', 'git'],
    ['cd /workspace && git diff', 'git'],
    ['grep -rn foo src', 'search'],
    ['sed -n 1,20p a.ts', 'read'],
    ['cat src/a.ts', 'read'],
    ['node script.js', 'other'],
    // edits through the shell
    ["sed -i 's/a/b/' src/a.ts", 'edit'],
    ["cd /workspace && sed -i.bak -e 's/a/b/' src/a.ts", 'edit'],
    ["perl -pi -e 's/a/b/' src/a.ts", 'edit'],
    ["cat > src/new.ts <<'EOF'\nexport const x = a > b\nEOF", 'edit'],
    ['echo "x" >> notes.md', 'edit'],
    ["printf 'x' | tee src/a.ts", 'edit'],
    [
      "python3 - <<'EOF'\np='src/a.ts'\ns=open(p).read()\ns=s.replace('a','b')\nopen(p,'w').write(s)\nEOF",
      'edit',
    ],
    ["python3 -c \"import pathlib; pathlib.Path('a').write_text('x')\"", 'edit'],
    ["node -e \"require('fs').writeFileSync('a.json', '{}')\"", 'edit'],
    ['git apply /tmp/fix.patch', 'edit'],
    // not edits: devices and scratch files, code that only reads, a `>` inside quotes or code
    ['pnpm test 2>&1 | tail -20', 'test'],
    ['ls src > /dev/null 2>&1', 'search'],
    ['grep -rn foo src > /tmp/hits.txt', 'search'],
    ["grep -rn 'a > b' src", 'search'],
    ["python3 - <<'EOF'\nprint(1 > 0, open('a').read())\nEOF", 'other'],
    ['node -e "const f = (x) => x > 1"', 'other'],
  ])('%s → %s', (command, kind) => {
    expect(commandKind(command)).toBe(kind)
  })
})

it('an edit through the shell is the first edit', () => {
  const bash = (id: string, command: string): TranscriptEvent => ({
    kind: 'tool_call',
    id,
    name: 'Bash',
    input: { command },
  })
  const facts = transcriptFacts([
    bash('1', 'grep -rn x src'),
    bash('2', 'sed -n 1,40p src/a.ts'),
    bash('3', "sed -i 's/x/y/' src/a.ts"),
    { kind: 'tool_call', id: '4', name: 'Edit', input: {} },
  ])
  expect(facts).toMatchObject({ beforeEdit: 2, commands: { search: 1, read: 1, edit: 1 } })
})

it('reads commands, errors, calls before the first edit and tokens from a transcript', () => {
  const events: TranscriptEvent[] = [
    { kind: 'tool_call', id: '1', name: 'Bash', input: { command: 'grep -rn x .' } },
    { kind: 'tool_result', id: '1', output: '', is_error: true },
    { kind: 'tool_call', id: '2', name: 'Read', input: { file_path: 'a.ts' } },
    { kind: 'tool_call', id: '3', name: 'Edit', input: {} },
    { kind: 'tool_call', id: '4', name: 'Bash', input: { command: 'pnpm test' } },
    {
      kind: 'result',
      ok: true,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 },
    },
  ]
  expect(transcriptFacts(events)).toMatchObject({
    calls: 4,
    errors: 1,
    beforeEdit: 2,
    commands: { search: 1, test: 1, other: 0 },
    tokens: { input: 10, output: 5, cache_read: 100, cache_creation: 0 },
  })
  expect(transcriptFacts([]).beforeEdit).toBeNull()
})

describe('triggerOf', () => {
  const started = (events: WorkEvent[]) => events.filter((e) => e.kind === 'run_started')
  it('tells the first queueing, a person, the factory and a retry apart', () => {
    const events = timeline([
      [0, 'human', 'created'],
      [1, 'human', 'enqueued'],
      [2, 'factory', 'run_started', 'run 1', 'a'],
      [
        3,
        'factory',
        'enqueued',
        'second reader: concerns sent to the agent (round 1 of 2)',
        undefined,
        'review_round',
      ],
      [4, 'factory', 'run_started', 'run 2', 'b'],
      [5, 'human', 'message', 'please also do x'],
      [5, 'human', 'enqueued', 'PR comment by jan'],
      [6, 'factory', 'run_started', 'run 3', 'c'],
      [7, 'factory', 'run_started', 'run 4', 'd'],
      [8, 'human', 'enqueued', 'update from main'],
      [9, 'factory', 'run_started', 'run 5', 'e'],
      [10, 'factory', 'enqueued', 'CI failed on the pull request'],
      [11, 'factory', 'run_started', 'run 6', 'f'],
    ])
    expect(started(events).map((s) => triggerOf(events, s))).toEqual([
      'first',
      'review_round',
      'person',
      'retry',
      'moved_base',
      'ci',
    ])
  })
  it('a review round is told by its cause, not by what its entry says', () => {
    const events = timeline([
      [0, 'human', 'enqueued'],
      [1, 'factory', 'run_started', 'run 1', 'a'],
      [2, 'factory', 'enqueued', 'findings went back (round 1 of 2)', undefined, 'review_round'],
      [3, 'factory', 'run_started', 'run 2', 'b'],
      [4, 'factory', 'enqueued', 'second reader: a text alone is no round'],
      [5, 'factory', 'run_started', 'run 3', 'c'],
      [6, 'human', 'enqueued', 'findings by hand', undefined, 'findings_by_hand'],
      [7, 'factory', 'run_started', 'run 4', 'd'],
    ])
    expect(started(events).map((s) => triggerOf(events, s))).toEqual([
      'first',
      'review_round',
      'person',
      'person',
    ])
  })
  it('a CI fix and a base update are told by their cause; an entry from before the causes by its text', () => {
    const events = timeline([
      [0, 'human', 'enqueued'],
      [1, 'factory', 'run_started', 'run 1', 'a'],
      [2, 'factory', 'enqueued', 'reworded', undefined, 'ci_failed'],
      [3, 'factory', 'run_started', 'run 2', 'b'],
      [4, 'human', 'enqueued', 'reworded', undefined, 'base_update'],
      [5, 'factory', 'run_started', 'run 3', 'c'],
      // another cause whose text happens to read like one: the cause decides
      [6, 'human', 'enqueued', 'update from main', undefined, 'findings_by_hand'],
      [7, 'factory', 'run_started', 'run 4', 'd'],
    ])
    expect(started(events).map((s) => triggerOf(events, s))).toEqual([
      'first',
      'ci',
      'moved_base',
      'person',
    ])
  })
  it('a task the factory queued by itself', () => {
    const events = timeline([
      [0, 'factory', 'enqueued', 'queued automatically: security.queue is auto'],
      [1, 'factory', 'run_started', 'run 1', 'a'],
    ])
    expect(triggerOf(events, started(events)[0] as WorkEvent)).toBe('auto_queue')
    // by its cause, whatever the words; another cause's words say nothing
    for (const [cause, trigger] of [
      ['auto_queued', 'auto_queue'],
      ['base_update', 'moved_base'],
    ] as const) {
      const said = timeline([
        [0, 'factory', 'enqueued', 'queued automatically: x', undefined, cause],
        [1, 'factory', 'run_started', 'run 1', 'a'],
      ])
      expect(triggerOf(said, started(said)[0] as WorkEvent)).toBe(trigger)
    }
  })
})

it('spend by kind, cost per completed task, first pass and runs per task', () => {
  const pr = { number: 1, url: 'u' }
  const firstPass = task({
    state: 'COMPLETED',
    pr,
    runs: [{ run: run('a', 2) }],
    preflight: { cost_usd: 0.5, duration_s: 30 },
    approach: { cost_usd: 0.25 },
    readings: [{ run_id: 'x', verdict: 'ok', cost_usd: 0.5, duration_s: 20, created_at: at(5) }],
    events: timeline([
      [0, 'human', 'enqueued'],
      [1, 'factory', 'preflight'],
      [2, 'factory', 'run_started', 'run 1', 'a'],
    ]),
  })
  const twoRuns = task({
    state: 'COMPLETED',
    pr,
    runs: [{ run: run('b', 3) }, { run: run('c', 1) }],
    events: timeline([
      [0, 'human', 'enqueued'],
      [2, 'factory', 'run_started', 'run 1', 'b'],
      [3, 'human', 'message', 'more'],
      [3, 'human', 'enqueued'],
      [4, 'factory', 'run_started', 'run 2', 'c'],
    ]),
  })
  const open = task({ runs: [{ run: run('d', 1) }] })
  const a = analyze([firstPass, twoRuns, open], {}, 2)
  expect(a.tasks).toBe(3)
  expect(a.experiments).toBe(2)
  expect(a.spend).toMatchObject({
    runs: { count: 4, cost_usd: 7 },
    readings: { count: 1, cost_usd: 0.5 },
    preflights: { count: 1, cost_usd: 0.5 },
    approaches: { count: 1, cost_usd: 0.25 },
    total_usd: 8.25,
    completed: 2,
    costPerCompleted: 4.125,
    delivered: 2,
    firstPassRate: 0.5,
    runsPerTask: 4 / 3,
  })
  expect(a.triggers).toMatchObject({ first: 2, person: 1, retry: 0 })
  // the same name, the same number as `tiller task metrics`
  const facts = [firstPass, twoRuns, open].map((t) => ({ ...t, runs: t.runs.map((r) => r.run) }))
  expect(a.spend.firstPassRate).toBe(factoryMetrics(facts).total.firstPassRate)
})

it('first pass is over delivered tasks: a delivered task not yet merged counts', () => {
  const t = task({
    state: 'PR_OPEN',
    pr: { number: 2, url: 'u' },
    runs: [{ run: run('a', 1) }],
    events: timeline([[0, 'factory', 'run_started', 'run 1', 'a']]),
  })
  expect(analyze([t]).spend).toMatchObject({ completed: 0, delivered: 1, firstPassRate: 1 })
})

it.each(['its cause and detail', 'the text of a build before them'])(
  'time per phase of a round and from created to completed, each entry told by %s',
  (by) => {
    const old = by.startsWith('the text')
    /** one entry as this build writes it (in other words), or as the one before did */
    const said = (
      text: string,
      cause: WorkEvent['cause'],
      detail: WorkEvent['detail'] = null,
      run?: string,
    ) => (old ? ([text, run] as const) : (['reworded', run, cause, detail] as const))
    const t = task({
      state: 'COMPLETED',
      runs: [{ run: run('a', 1) }],
      events: timeline([
        [0, 'human', 'created'],
        [2, 'human', 'enqueued'],
        [5, 'factory', 'run_started', 'run 1', 'a'],
        [25, 'factory', 'run_finished', 'run 1: ok', 'a'],
        [28, 'factory', 'verification', 'passed', 'a'],
        // the tests of proven findings run again before the reading: not the reader's word
        [
          29,
          'factory',
          'review',
          'proven findings checked again on 1a2b3c4: 1 closed, 0 open',
          'a',
        ],
        [30, 'factory', 'review', ...said('second reader: ok', null, { reader: 'second' }, 'a')],
        // a delivery that opened no pull request is none
        [31, 'factory', 'pr', ...said('no pull request: x', 'no_pull_request', null, 'a')],
        [31, 'factory', 'pr', 'draft PR #1: url', 'a'],
        [120, 'factory', 'pr', ...said('PR #1 merged → COMPLETED', 'completed')],
      ]),
    })
    const a = analyze([t])
    const phase = (name: string) => a.time.phases.find((p) => p.phase === name)?.median
    expect([
      phase('waiting'),
      phase('agent'),
      phase('verification'),
      phase('second reader'),
      phase('delivery'),
    ]).toEqual([180, 1200, 180, 120, 60])
    expect(a.time.createdToCompleted.median).toBe(120 * 60)
    // accepted by a person
    t.events = timeline([[90, 'human', 'state', ...said('COMPLETED', 'completed')]])
    expect(analyze([t]).time.createdToCompleted.median).toBe(90 * 60)
  },
)

it("the second reader's verdicts, and whether a human message followed before the next run", () => {
  const t = task({
    readings: [
      { run_id: 'r1', verdict: 'concerns', cost_usd: 0, duration_s: 0, created_at: at(10) },
      { run_id: 'r2', verdict: 'ok', cost_usd: 0, duration_s: 0, created_at: at(30) },
      { run_id: 'r3', verdict: 'ok', cost_usd: 0, duration_s: 0, created_at: at(50) },
    ],
    events: timeline([
      [0, 'factory', 'run_started', 'run 1', 'a'],
      [11, 'factory', 'run_started', 'run 2', 'b'],
      // after the second reading, before any further run: it followed
      [40, 'human', 'message', 'change y'],
      [45, 'factory', 'run_started', 'run 3', 'c'],
    ]),
  })
  expect(analyze([t]).reader).toEqual([
    { verdict: 'concerns', readings: 1, followedByHuman: 0, rate: 0 },
    { verdict: 'ok', readings: 2, followedByHuman: 1, rate: 0.5 },
  ])
})

it("the deep reader's readings and cost are on their own line, and in no figure of the second reader", () => {
  const reading = (
    run_id: string,
    reader: 'second' | 'deep' | undefined,
    verdict: string,
    m: number,
  ) => ({
    run_id,
    ...(reader ? { reader } : {}),
    verdict,
    cost_usd: reader === 'deep' ? 0.75 : 0.25,
    duration_s: 10,
    created_at: at(m),
  })
  const t = task({
    runs: [{ run: run('a', 0) }],
    // a row from before readers were named is the second reader's
    readings: [reading('r1', undefined, 'ok', 10), reading('d1', 'deep', 'concerns', 11)],
    events: timeline([
      [0, 'factory', 'run_started', 'run 1', 'a'],
      [5, 'factory', 'run_finished', 'run 1', 'a'],
      [6, 'factory', 'verification', 'verification passed'],
      // the deep reader's word comes after the second reader's; here the second one is missing
      [12, 'factory', 'review', 'second reader: x', undefined, null, { reader: 'deep' }],
      // after both readings, before any further run
      [20, 'human', 'message', 'look at the gateway'],
    ]),
  })
  const a = analyze([t])
  expect(a.spend).toMatchObject({
    readings: { count: 1, cost_usd: 0.25 },
    deepReadings: { count: 1, cost_usd: 0.75 },
    total_usd: 1,
  })
  // the human message counts after the second reader's reading only, under its verdict
  expect(a.reader).toEqual([{ verdict: 'ok', readings: 1, followedByHuman: 1, rate: 1 }])
  // the deep reader's line on the timeline is not the second reader's phase
  expect(a.time.phases.find((p) => p.phase === 'second reader')?.n).toBe(0)
  const text = renderAnalysis(a)
  expect(text).toMatch(/^readings {4}\s+1 {2}\$0\.25$/m)
  expect(text).toMatch(/^deep reads\s+1 {2}\$0\.75$/m)
})

it('human messages are those after work started', () => {
  const t = task({
    events: timeline([
      [0, 'human', 'message', 'the instructions'],
      [1, 'factory', 'run_started', 'run 1', 'a'],
      [2, 'human', 'message', 'feedback'],
      [3, 'factory', 'message', 'conflict to resolve'],
    ]),
  })
  expect(humanMessages([t]).map((m) => m.text)).toEqual(['feedback'])
})

describe('on a database file', () => {
  function seed() {
    const dir = mkdtempSync(join(tmpdir(), 'tiller-analyze-'))
    const dbPath = join(dir, 'tiller.db')
    const artifacts = join(dir, 'artifacts')
    const store = new Store(dbPath, artifacts)
    let clock = 0
    ;(store.sql as { now: () => string }).now = () => at(clock++)
    store.sql.run(
      `INSERT INTO configs (id, name, harness, model, skills, prompt_template_hash, limits, created_at)
       VALUES ('cfg', 'default', 'claude-code', 'm', '[]', 'h', '{}', ?)`,
      at(0),
    )
    const items = new WorkItems(store)
    const mk = (repo: string) =>
      items.create({
        title: 't',
        body: '',
        repo,
        dataset: '',
        config: 'default',
        base_commit: 'abc',
        source: 'manual',
        external_url: null,
      })
    const a = mk('o/a')
    const b = mk('o/b')
    const x = mk('o/a')
    items.setExperiment(x.id, true)
    items.event(a.id, 'human', 'enqueued', null)
    items.startRun({ id: 'run-a', item_id: a.id, config_id: 'cfg', session_id: null })
    items.event(a.id, 'factory', 'run_started', 'run 1', { runId: 'run-a' })
    items.finishRun('run-a', {
      session_id: null,
      duration_s: 60,
      cost_usd: 1.5,
      turns: 3,
      agent_exit: 'ok',
      signal: 'done',
      commit_sha: null,
      diff_files: 1,
      diff_lines: 2,
    })
    items.event(a.id, 'factory', 'run_finished', 'run 1: ok', { runId: 'run-a' })
    // the reading of run 1, then a human's message
    store.sql.run(
      `INSERT INTO work_reviews (run_id, item_id, head, verdict, cost_usd, created_at)
       VALUES ('read-a', ?, 'h', 'concerns', 0.25, ?)`,
      a.id,
      store.sql.now(),
    )
    store.sql.run(
      `INSERT INTO work_reviews (run_id, item_id, head, reader, verdict, cost_usd, created_at)
       VALUES ('deep-a', ?, 'h', 'deep', 'ok', 0.4, ?)`,
      a.id,
      store.sql.now(),
    )
    items.event(a.id, 'human', 'message', 'please rename it')
    // `--reread` batches: one before `at(1)`, one after that was interrupted
    items.costs.update(items.costs.start('reread', null, at(0)), {
      cost_usd: 2,
      readings: 4,
      finished: true,
    })
    items.costs.update(items.costs.start('reread', null, at(5)), { cost_usd: 0.5, readings: 1 })
    mkdirSync(join(artifacts, 'run-a'), { recursive: true })
    writeFileSync(
      join(artifacts, 'run-a', 'transcript.jsonl'),
      `${[
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', id: '1', name: 'Bash', input: { command: 'pnpm test' } },
              { type: 'tool_use', id: '2', name: 'Edit', input: {} },
            ],
          },
        },
        // odd lines: skipped, the transcript stays
        null,
        { type: 'assistant', message: { content: [null] } },
        { type: 'assistant', message: { content: { type: 'text' } } },
        { type: 'result', subtype: 'success', usage: { input_tokens: 7, output_tokens: 3 } },
      ]
        .map((l) => JSON.stringify(l))
        .join('\n')}\n`,
    )
    store.close()
    return { dbPath, artifacts, a, b }
  }

  const hash = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex')

  it('reads tasks, runs, readings and transcripts, and never writes to the file', async () => {
    const { dbPath, artifacts, a } = seed()
    const before = hash(dbPath)
    const store = new Store(dbPath, artifacts, { readOnly: true })
    const { tasks, experiments, factoryCosts } = await loadAnalyzedTasks(store, { repo: 'o/a' })
    expect(() => store.sql.run("UPDATE work_items SET title = 'x'")).toThrow()
    store.close()
    expect(tasks.map((t) => t.item.id)).toEqual([a.id])
    expect(experiments).toBe(1)
    const report = analyze(tasks, { repo: 'o/a' }, experiments, factoryCosts)
    expect(report.spend).toMatchObject({
      runs: { count: 1, cost_usd: 1.5 },
      readings: { count: 1, cost_usd: 0.25 },
      deepReadings: { count: 1, cost_usd: 0.4 },
      // of all repositories, apart from the tasks' total
      reread: { count: 5, cost_usd: 2.5, batches: 2, interrupted: 1 },
      total_usd: 2.15,
    })
    expect(tasks[0]?.readings.map((r) => r.reader)).toEqual(['second', 'deep'])
    expect(report.triggers.first).toBe(1)
    expect(report.reader).toEqual([
      { verdict: 'concerns', readings: 1, followedByHuman: 1, rate: 1 },
    ])
    expect(report.transcripts).toMatchObject({
      runs: 1,
      read: 1,
      commands: { test: 1 },
      callsBeforeFirstEdit: { median: 1 },
      tokens: { input: 7, output: 3 },
    })
    expect(renderAnalysis(report)).toContain('repo o/a')
    expect(hash(dbPath)).toBe(before)
    // no copy made for a migration; SQLite's own -wal/-shm side files of a reader aside
    expect(
      readdirSync(dirname(dbPath))
        .filter((f) => !/^tiller\.db-(wal|shm)$/.test(f))
        .sort(),
    ).toEqual(['artifacts', 'tiller.db'])
  })

  it('--since leaves out tasks created before it', async () => {
    const { dbPath, artifacts } = seed()
    const store = new Store(dbPath, artifacts, { readOnly: true })
    const all = await loadAnalyzedTasks(store)
    const later = await loadAnalyzedTasks(store, { since: at(1) })
    store.close()
    expect(all.tasks).toHaveLength(2)
    expect(later.tasks.map((t) => t.item.repo)).toEqual(['o/b'])
    // `--reread` batches by when they started
    expect(all.factoryCosts.map((c) => c.cost_usd)).toEqual([2, 0.5])
    expect(later.factoryCosts.map((c) => c.cost_usd)).toEqual([0.5])
  })

  it('refuses a database at another schema version, and a missing file', () => {
    const { dbPath, artifacts } = seed()
    const raw = new Store(dbPath, artifacts)
    raw.db.pragma('user_version = 2')
    raw.close()
    expect(() => new Store(dbPath, artifacts, { readOnly: true })).toThrow(/schema version 2/)
    expect(() => new Store(`${dbPath}.missing`, artifacts, { readOnly: true })).toThrow(
      /cannot open/,
    )
    expect(existsSync(`${dbPath}.missing`)).toBe(false)
  })
})

it('--reread spend is reported on its own line, in no task cost and not in the total', () => {
  const run = (cost: number) =>
    ({ run: { id: `run-${++seq}`, cost_usd: cost } }) as unknown as AnalyzedRun
  const t = task({
    state: 'COMPLETED',
    runs: [run(1)],
    readings: [
      { run_id: `r-${++seq}`, verdict: 'ok', cost_usd: 0.5, duration_s: 1, created_at: at(1) },
    ],
  })
  const batch = (cost_usd: number, readings: number, finished_at: string | null) => ({
    id: ++seq,
    kind: 'reread' as const,
    cost_usd,
    readings,
    started_at: at(2),
    finished_at,
    artifact: null,
  })
  const plain = analyze([t])
  const r = analyze([t], {}, 0, [batch(3, 6, at(3)), batch(0.5, 1, null)])
  expect(r.spend.reread).toEqual({ count: 7, cost_usd: 3.5, batches: 2, interrupted: 1 })
  // the tasks' figures stay what they are without it
  expect(r.spend.total_usd).toBe(1.5)
  expect(r.spend.costPerCompleted).toBe(plain.spend.costPerCompleted)
  expect(r.readingCost).toEqual(plain.readingCost)
  const text = renderAnalysis(r)
  expect(text).toContain(
    "reread          7  $3.50  tiller task review --reread: 2 batches (1 interrupted); not in the total, no task's cost, no budget",
  )
  expect(text.indexOf('reread ')).toBeGreaterThan(text.indexOf('total '))
  expect(renderAnalysis(plain)).toContain(
    'reread          0  $0.00  tiller task review --reread: 0 batches;',
  )
  expect(renderAnalysis(analyze([t], { repo: 'o/r' }))).toContain(
    '0 batches, all repositories; not in the total',
  )
})

it('what readings cost, full and round ones apart and per task with a reading', () => {
  const read = (scope: string | undefined, cost: number) => ({
    run_id: `r-${++seq}`,
    verdict: 'ok',
    cost_usd: cost,
    duration_s: 10,
    created_at: at(1),
    ...(scope ? { scope } : {}),
  })
  // a reading from before scopes were kept counts as full
  const a = task({ readings: [read(undefined, 0.5), read('round', 0.25), read('round', 0.25)] })
  const b = task({ readings: [read('full', 1.5)] })
  // a deep reading (always full) stays out of the comparison, and so does its task
  const deepOnly = task({ readings: [{ ...read('full', 9), reader: 'deep' }] })
  const none = task({})
  const r = analyze([a, b, none, deepOnly], {})
  expect(r.readingCost).toEqual({
    full: { count: 2, cost_usd: 2, perReading: 1 },
    round: { count: 2, cost_usd: 0.5, perReading: 0.25 },
    tasks: 2,
    perTask: 1.25,
  })
  const text = renderAnalysis(r)
  expect(text).toContain('full          2 readings · $2.00 · $1.00 per reading')
  expect(text).toContain('round         2 readings · $0.50 · $0.25 per reading')
  expect(text).toContain('per task  $1.25 over 2 tasks with a reading')
  expect(renderAnalysis(analyze([none], {}))).not.toContain('per reading')
})

it('the review loop: rounds, outcomes, stops, and the human messages after it stopped per task', () => {
  const read = (cost: number) => ({
    run_id: `r-${++seq}`,
    verdict: 'concerns',
    cost_usd: cost,
    duration_s: 10,
    created_at: at(1),
  })
  const two = task({
    readings: [read(0.5), read(0.25)],
    loop: {
      rounds: 2,
      roundRunsCost_usd: 1.25,
      findings: [
        { outcome: 'fixed', counts: true },
        { outcome: 'refused', counts: true },
        { outcome: 'note', counts: false },
      ],
      stop: { stop: 'max_rounds', at: at(10) },
    },
    // one message before the loop stopped, two after: the person's own findings
    events: timeline([
      [5, 'human', 'message', 'before'],
      [11, 'human', 'message', 'after 1'],
      [12, 'human', 'message', 'after 2'],
      [13, 'factory', 'message', 'not a person'],
    ]),
  })
  const none = task({
    readings: [read(1)],
    loop: {
      rounds: 0,
      roundRunsCost_usd: 0,
      findings: [],
      stop: { stop: 'no_findings', at: at(2) },
    },
  })
  const without = task({ readings: [read(9)] })
  const a = analyze([two, none, without])
  expect(a.loop).toEqual({
    tasks: 2,
    rounds: 2,
    roundsPerTask: 1,
    costPerTask: 1.5,
    outcomes: { fixed: 1, refused: 1, note: 1 },
    stops: { max_rounds: 1, no_findings: 1 },
    humanAfter: 2,
    humanAfterPerTask: 1,
  })
  const text = renderAnalysis(a)
  expect(text).toContain(
    'tasks 2 · rounds 2 (1.0 per task) · readings and round runs $1.50 per task',
  )
  expect(text).toContain('findings  fixed 1 · note 1 · refused 1')
  expect(text).toContain('stopped   max_rounds 1 · no_findings 1')
  expect(text).toContain('human messages after the loop stopped: 2 (1.0 per task)')
  expect(renderAnalysis(analyze([without]))).toContain('no review loop ran')
})

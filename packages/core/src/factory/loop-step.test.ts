import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { FactoryDeps } from './deps.js'
import { checkEventRows } from './event-rows.testing.js'
import type { TaskRepo } from './repo.js'
import { REVIEW_DEFAULTS, type ReviewReport } from './review.js'
import { seedState } from './state.testing.js'
import {
  FIX_ROUND_READING,
  lockfileTask,
  PROOF_FILE,
  proofFinding,
  provenRound,
  provingTask,
  resolvesTo,
  T22_LOCK,
  T22_LODASH,
  t22Alert,
  taskWithPr,
} from './test-support.testing.js'

checkEventRows()

it('a proven finding sent to the agent goes with its test, framed as what the fix must pass', async () => {
  const { item, head, delivery } = await provenRound()
  const { message } = await delivery.findingsToSend(item.id, 'all', {
    reading: 'rv-proven',
    head,
  })
  expect(message).toContain(
    '- [quality] `a.txt:1` expired token accepted: d\n\n  Proven: the test `src/fixed.proof.test.ts` › `proof > lets` fails on your change: AssertionError: lets an expired token in\n\n```ts\nlets fail-unless-fixed AssertionError: lets an expired token in\n```',
  )
  expect(message).toContain('The fix must make that test pass')
  expect(message).toContain('You may adopt the test as the regression test')
  expect(message).toContain('`Refuse test <path>: <reason>`')
  // a finding without a test goes as it always did
  expect(message).toContain('- [quality] `a.txt:1` a case in words: d\n')
  expect(message).not.toContain('Proven: the test `undefined')
  // switched off: the message as before proofs
  const off = await provenRound({ prove_after_fix: false })
  const plain = await off.delivery.findingsToSend(off.item.id, 'all', {
    reading: 'rv-proven',
    head: off.head,
  })
  expect(plain.message).not.toContain('Proven:')
  expect(plain.message).not.toContain('Refuse test')
})

it('a proof an earlier reading made goes with its finding when a later reading of the same finding is sent', async () => {
  const { items, item, ws, repo, delivery } = await provenRound()
  writeFileSync(join(ws, 'later.txt'), 'later\n')
  await repo.commitAll('tiller: run 3')
  const h2 = await repo.head()
  // a later reading raises the same findings (same ids) and proves none of them itself
  const later = items.findingIds.assign(
    item.id,
    'second',
    'rv-later',
    FIX_ROUND_READING as unknown as ReviewReport,
  )
  expect(later.findings.map((f) => f.id)).toEqual([1, 2, 3, 4])
  items.pulls.addReview({
    item_id: item.id,
    head: h2,
    run_id: 'rv-later',
    verdict: 'concerns',
    report: later,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  const { message } = await delivery.findingsToSend(item.id, 'all', {
    reading: 'rv-later',
    head: h2,
  })
  expect(message).toContain('Proven: the test `src/fixed.proof.test.ts` › `proof > lets`')
  expect(message).toContain('Proven: the test `src/open.proof.test.ts` › `proof > drops`')
})

const NOTES_ONLY = {
  summary: 'Fine.',
  findings: [
    { kind: 'quality', weight: 'note', file: 'package.json', title: 'pin it', detail: 'exactly' },
  ],
}

it('a task in the middle of its loop at the upgrade: the rounds are its rows, the next one numbered after the row the migration made', async () => {
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    review: { fix: 'auto', level: 'notes', max_rounds: 2, counts: 'all' },
    reader: NOTES_ONLY,
    // round 1 went back before the rounds were kept as data: the migration made its row from
    // its entry, already answered
    before: (items, item) => {
      const e = items.event(
        item.id,
        'factory',
        'enqueued',
        'second reader: 1 concern ([quality] x) sent to the agent (round 1 of 2)',
        undefined,
        undefined,
        'review_round',
      )
      items.loops.addRound(item.id, 1, 'h0', e)
      items.loops.answer(item.id, 1, 'r0', 'h1', 'answered')
    },
  })
  const events = items.events(item.id)
  expect(events.findLast((e) => e.kind === 'message')?.text).toContain(
    'This is review round 2 of 2',
  )
  expect(events.at(-1)).toMatchObject({
    kind: 'enqueued',
    text: 'second reader: 1 note ([note] pin it) sent to the agent (round 2 of 2)',
    cause: 'review_round',
  })
  expect(items.loops.rounds(item.id).map((r) => [r.n, r.event_id])).toEqual([
    [1, expect.any(Number)],
    [2, events.at(-1)?.id],
  ])
})

it('fix auto at level notes: a reading with only notes goes back to the agent, once per max_rounds', async () => {
  const prs: string[] = []
  const { items, factory, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    // notes have no failing case: only `counts: all` lets them start a round
    review: { fix: 'auto', level: 'notes', max_rounds: 1, counts: 'all' },
    reader: NOTES_ONLY,
    prs,
  })
  // the notes went back instead of a pull request
  expect(items.get(item.id)?.state).toBe('QUEUED')
  expect(prs).toEqual([])
  const events = items.events(item.id)
  const message = events.findLast((e) => e.kind === 'message')
  expect(message).toMatchObject({ actor: 'factory' })
  expect(message?.text).toContain('has notes on this change. This is review round 1 of 1')
  expect(message?.text).toContain('1. [note] `package.json` pin it: exactly')
  expect(events.at(-1)).toMatchObject({
    actor: 'factory',
    kind: 'enqueued',
    text: 'second reader: 1 note ([note] pin it) sent to the agent (round 1 of 1)',
    person: null,
    cause: 'review_round',
  })
  // the round's row is tied to its entry: that is what reads the run that answers it as a round
  expect(items.loops.rounds(item.id)).toMatchObject([{ n: 1, event_id: events.at(-1)?.id }])
  // the rounds are used up: the next reading's notes stay with the human, the PR opens
  await factory.execute(item.id)
  // the answer changed nothing (the agent writes the same file): read in full, the loop stops
  expect(items.pulls.review(item.id)?.scope).toBe('full')
  expect(items.loops.rounds(item.id)).toMatchObject([{ n: 1, state: 'no_change' }])
  expect(items.loops.stop(item.id)?.stop).toBe('no_change')
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  expect(prs).toHaveLength(1)
  expect(prs[0]).toContain('1 review round with the agent before this pull request')
  expect(
    items.events(item.id).filter((e) => e.kind === 'enqueued' && e.actor === 'factory'),
  ).toHaveLength(1)
})

it("a failed deep reading does not keep the second reader's notes from going back; it still weighs as an error", async () => {
  const prs: string[] = []
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    // the change touches package.json; the deep reader answers without a report, twice
    review: { fix: 'auto', level: 'notes', max_rounds: 1, deep: ['package.json'], counts: 'all' },
    reader: NOTES_ONLY,
    prs,
  })
  expect(items.pulls.review(item.id, 'deep')).toMatchObject({ verdict: 'error' })
  expect(items.events(item.id).map((e) => e.text?.split('\n')[0])).toContain(
    "deep reader failed: no JSON block in the deep reader's answer",
  )
  // the second reader's notes went back, as they would without a deep reading
  expect(items.get(item.id)?.state).toBe('QUEUED')
  expect(prs).toEqual([])
  const message = items.events(item.id).findLast((e) => e.kind === 'message')
  expect(message?.text).toMatch(/^A second reader \(/)
  expect(message?.text).toContain('1. [note] `package.json` pin it: exactly')
  expect(message?.text).not.toContain('deep reader')
})

it("a repository's file cannot switch the review loop on: the operator does, in tiller.yaml", async () => {
  const task = (pm: { files?: Record<string, string>; repoReview?: Record<string, unknown> }) =>
    lockfileTask({
      files: { 'pnpm-lock.yaml': T22_LOCK, ...pm.files },
      alerts: [t22Alert('< 4.17.22')],
      registry: T22_LODASH,
      write: resolvesTo('4.18.1'),
      passes: true,
      review: true,
      repoReview: pm.repoReview,
      reader: { summary: 's', findings: [OFF_BY_ONE] },
      agent: changing,
      prs: [],
    })
  // `fix: auto` in the repository's own file: the reader does not run, and says why
  const widened = await task({ files: { '.factory/factory.yaml': 'review: { fix: auto }\n' } })
  expect(widened.items.events(widened.item.id).map((e) => e.text)).toContainEqual(
    expect.stringMatching(
      /^second reader failed: \.factory\/factory\.yaml review: fix: auto would raise what the factory's tiller\.yaml sets for this repository \(fix: off\)/,
    ),
  )
  expect(widened.items.loops.rounds(widened.item.id)).toEqual([])
  expect(widened.items.get(widened.item.id)?.state).toBe('PR_OPEN')
  // the operator's entry for the repository turns it on; the file may then lower max_rounds
  const granted = await task({
    repoReview: { fix: 'auto', max_rounds: 3 },
    files: { '.factory/factory.yaml': 'review: { max_rounds: 1 }\n' },
  })
  expect(granted.items.loops.rounds(granted.item.id)).toMatchObject([{ n: 1, state: 'sent' }])
  expect(granted.items.get(granted.item.id)?.state).toBe('QUEUED')
})

it('fix auto at level concerns (the default) keeps a reading with only notes for the human', async () => {
  const prs: string[] = []
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    review: { fix: 'auto' },
    reader: NOTES_ONLY,
    prs,
  })
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  expect(prs).toHaveLength(1)
})

/** a concern with a failing case: it counts in the review loop */
const OFF_BY_ONE = {
  kind: 'quality',
  weight: 'change',
  file: 'package.json',
  title: 'off by one',
  detail: 'the range ends one early',
  scenario: '4.17.21 → allowed',
}

const NAMING = { kind: 'quality', weight: 'note', file: '', title: 'naming', detail: 'x' }

/** a concern the reader gives no failing case: it does not count with `counts: evidence` */
const NO_CASE = {
  kind: 'quality',
  weight: 'change',
  file: 'a.ts',
  title: 'feels wrong',
  detail: '',
  scenario: null,
}

/** a reader that answers a full reading with `full` and a round reading with `round` */
const loopReader = (full: object, round: object) => (prompt: string) =>
  prompt.includes('You read this change before') ? round : full

/** an agent that changes something in every run: each run's answer is a change */
const changing = (ws: string) => {
  const p = join(ws, 'n.txt')
  writeFileSync(p, String(Number(existsSync(p) ? readFileSync(p, 'utf8') : 0) + 1))
}

it('the review loop: a finding with a failing case goes back numbered, the answer is read as a round, fixed with its test, and the pull request says so', async () => {
  const prs: string[] = []
  const { items, factory, item, prompts } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    review: { fix: 'auto' },
    reader: loopReader(
      { summary: 's', findings: [OFF_BY_ONE, NAMING, NO_CASE] },
      { summary: 'r', answers: [{ finding: 1, resolved: true }], findings: [] },
    ),
    agent: (ws) => {
      changing(ws)
      // the answer adds the test it names
      if (readFileSync(join(ws, 'n.txt'), 'utf8') === '2') {
        mkdirSync(join(ws, 'src'), { recursive: true })
        writeFileSync(join(ws, 'src', 'range.test.ts'), 'test\n')
      }
    },
    summary: (n) => (n === 2 ? 'Fixed.\n\nFixed finding 1: `src/range.test.ts`' : 'Bumped.'),
    prs,
  })
  // round 1: only the finding with a failing case went back, numbered; the rest did not count
  expect(items.get(item.id)?.state).toBe('QUEUED')
  const message = items.events(item.id).findLast((e) => e.kind === 'message')
  expect(message?.text).toContain('1. [quality] `package.json` off by one')
  expect(message?.text).toContain('Fixed finding <n>: <test path>')
  expect(message?.text).not.toContain('naming')
  expect(message?.text).not.toContain('feels wrong')
  expect(items.loops.rounds(item.id)).toMatchObject([{ n: 1, state: 'sent', run_id: null }])
  await factory.execute(item.id)
  // the answer was read as a round: the round's change against the finding sent
  expect(items.pulls.review(item.id)?.scope).toBe('round')
  expect(prompts.at(-1)).toContain('You read this change before')
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  const [round] = items.loops.rounds(item.id)
  expect(round).toMatchObject({ n: 1, state: 'answered' })
  expect(round?.run_id).toBe(items.runs(item.id).at(-1)?.id)
  const byTitle = Object.fromEntries(items.loops.findings(item.id).map((f) => [f.title, f]))
  expect(byTitle['off by one']).toMatchObject({
    outcome: 'fixed',
    test: 'src/range.test.ts',
    round: 1,
    counts: true,
  })
  // the unsent findings of the first reading stay in the round reading: still not counting
  expect(byTitle.naming).toMatchObject({ outcome: 'note', counts: false })
  expect(byTitle['feels wrong']).toMatchObject({ outcome: 'note', counts: false })
  expect(items.loops.stop(item.id)).toMatchObject({ stop: 'no_findings', rounds: 1 })
  // one id per finding across the two readings: the round report lists `feels wrong` first and
  // `naming` second (open ones concerns first), yet each keeps its id, and the loop's row and the
  // sent list name it by that id
  const [full, read] = items.pulls.reviews(item.id)
  const idIn = (r: typeof full, title: string) =>
    r?.report?.findings.find((f) => f.title === title)?.id ??
    r?.report?.round?.resolved.find((f) => f.title === title)?.id
  expect(full?.report?.findings.map((f) => f.title)).toEqual([
    'off by one',
    'naming',
    'feels wrong',
  ])
  expect(read?.report?.findings.map((f) => f.title)).toEqual(['feels wrong', 'naming'])
  for (const title of ['off by one', 'naming', 'feels wrong']) {
    expect(idIn(full, title)).toEqual(expect.any(Number))
    expect(idIn(read, title)).toBe(idIn(full, title))
    expect(byTitle[title]?.finding_id).toBe(idIn(full, title))
  }
  expect(full?.sent).toEqual([idIn(full, 'off by one')])
  expect(
    items
      .events(item.id)
      .some(
        (e) =>
          e.text ===
          `review round 1 answered at ${round?.answer_head?.slice(0, 7)}: 1 fixed, 0 refused, 0 open`,
      ),
  ).toBe(true)
  // the pull request: rounds and cost, the finding with its test, the notes apart
  expect(prs).toHaveLength(1)
  const body = prs[0] as string
  expect(body).toContain('## Review rounds before this pull request')
  expect(body).toMatch(
    /1 round with the agent · \$\d+\.\d\d for readings and round runs · stopped: no finding that counts \(review.counts\) is left/,
  )
  expect(body).toContain(
    '- **fixed** in round 1 [second reader, quality] `package.json` off by one, test `src/range.test.ts`',
  )
  expect(body.indexOf('### Notes that did not start a round')).toBeGreaterThan(
    body.indexOf('**fixed**'),
  )
}, 30_000)

it('the review loop: a finding the reader no longer raises, without a test the round added, is fixed (no test)', async () => {
  const prs: string[] = []
  const { items, factory, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    review: { fix: 'auto' },
    reader: loopReader(
      { summary: 's', findings: [OFF_BY_ONE] },
      { summary: 'r', answers: [{ finding: 1, resolved: true }], findings: [] },
    ),
    agent: changing,
    // it names a test the round never wrote
    summary: (n) => (n === 2 ? 'Fixed finding 1: `src/nowhere.test.ts`' : 'Bumped.'),
    prs,
  })
  await factory.execute(item.id)
  expect(items.loops.findings(item.id)).toMatchObject([
    {
      title: 'off by one',
      outcome: 'fixed_no_test',
      test: null,
      reason:
        'the test the agent named, `src/nowhere.test.ts`, is not added or changed by the round',
    },
  ])
  expect(items.events(item.id).map((e) => e.text)).toContainEqual(
    expect.stringMatching(
      /^review round 1 answered at \w+: 1 fixed \(1 without a test\), 0 refused, 0 open$/,
    ),
  )
  expect(prs[0]).toContain(
    '- **fixed (no test)** in round 1 [second reader, quality] `package.json` off by one',
  )
}, 30_000)

it("the review loop: the deep reader's concern goes back unproven, its failing case shown; the second reader's concern without one does not", async () => {
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    // the change touches package.json; the deep reader does not prove
    review: { fix: 'auto', deep: ['package.json'], deep_prove: false },
    reader: { summary: 's', findings: [NO_CASE] },
    deepReader: {
      summary: 'd',
      findings: [
        {
          kind: 'quality',
          weight: 'change',
          file: 'package.json',
          line: 1,
          title: 'range lets 4.17.21 in',
          detail: 'traced',
          scenario: null,
        },
        {
          kind: 'quality',
          weight: 'note',
          file: 'package.json',
          title: 'maybe a way through',
          detail: '',
          scenario: 'an empty version → allowed',
        },
      ],
    },
  })
  expect(items.get(item.id)?.state).toBe('QUEUED')
  const message = items.events(item.id).findLast((e) => e.kind === 'message')?.text ?? ''
  expect(message).toMatch(/^A deep reader/)
  expect(message).toContain('1. [quality] `package.json:1` range lets 4.17.21 in')
  // a deep finding with a failing case is a concern by the same rule as the second reader's
  expect(message).toContain(
    '2. [quality] `package.json` maybe a way through (failing case: an empty version → allowed)',
  )
  expect(message).not.toContain('feels wrong')
  expect(
    Object.fromEntries(items.loops.findings(item.id).map((f) => [f.title, [f.reader, f.outcome]])),
  ).toEqual({
    'range lets 4.17.21 in': ['deep', 'sent'],
    'maybe a way through': ['deep', 'sent'],
    'feels wrong': ['second', 'note'],
  })
}, 30_000)

it('the review loop under classify: weight counts the reader concerns by weight, as before', async () => {
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    review: { fix: 'auto', classify: 'weight' },
    reader: { summary: 's', findings: [{ ...NO_CASE, scenario: undefined }, NAMING] },
  })
  expect(items.get(item.id)?.state).toBe('QUEUED')
  const message = items.events(item.id).findLast((e) => e.kind === 'message')?.text ?? ''
  expect(message).toContain('1. [quality] `a.ts` feels wrong')
  expect(message).not.toContain('naming')
  expect(items.loops.rounds(item.id)).toMatchObject([{ n: 1, state: 'sent' }])
}, 30_000)

it('the review loop: an answer that leaves the branch at the base commit closes the round as no change', async () => {
  const { items, factory, item, repo } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    review: { fix: 'auto' },
    reader: { summary: 's', findings: [OFF_BY_ONE] },
  })
  expect(items.loops.open(item.id)).toMatchObject({ n: 1 })
  // the branch is back at the base commit when the answering run is delivered
  const task = (
    factory as unknown as { base: { paths: { repo(id: string): TaskRepo } } }
  ).base.paths.repo(item.id)
  await task.git(['reset', '-q', '--hard', item.base_commit])
  const run = items.startRun({
    id: 'run-answer',
    item_id: item.id,
    config_id: items.runs(item.id)[0]?.config_id ?? '',
    session_id: null,
  })
  const delivery = (
    factory as unknown as {
      delivery: { deliver: (...a: unknown[]) => Promise<{ status: string }> }
    }
  ).delivery
  const d = await delivery.deliver(item, { run, label: 'run 2', dir: repo }, '', () => {})
  expect(d.status).toBe('none')
  expect(items.loops.open(item.id)).toBeUndefined()
  expect(items.loops.rounds(item.id)).toMatchObject([
    { n: 1, state: 'no_change', run_id: 'run-answer', answer_head: item.base_commit },
  ])
  expect(items.loops.findings(item.id)).toMatchObject([
    { outcome: 'open', reason: "the round's answer left no change on the branch" },
  ])
  expect(items.loops.stop(item.id)?.stop).toBe('no_change')
}, 30_000)

it('the review loop: a refused finding is not sent again in the same words; it reaches the person', async () => {
  const prs: string[] = []
  const { items, factory, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    review: { fix: 'auto', max_rounds: 3 },
    reader: loopReader(
      { summary: 's', findings: [OFF_BY_ONE] },
      // the round reader still raises it
      {
        summary: 'r',
        answers: [{ finding: 1, resolved: false, detail: 'still ends early' }],
        findings: [],
      },
    ),
    agent: changing,
    summary: (n) => (n === 2 ? '- Refuse finding 1: the task asks for this range' : 'Bumped.'),
    prs,
  })
  await factory.execute(item.id)
  // rounds were left, the reader still raises it: refused, so not sent again; the PR opens
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  expect(items.loops.rounds(item.id)).toHaveLength(1)
  expect(items.events(item.id).filter((e) => e.kind === 'message')).toHaveLength(1)
  expect(items.loops.findings(item.id)).toMatchObject([
    { title: 'off by one', outcome: 'refused', reason: 'the task asks for this range', round: 1 },
  ])
  expect(items.loops.stop(item.id)?.stop).toBe('no_findings')
  expect(prs[0]).toContain(
    '- **refused** [second reader, quality] `package.json` off by one (failing case: 4.17.21 → allowed): the task asks for this range',
  )
}, 30_000)

it('the review loop: a round whose answer fails verification stops the loop; the task goes to the person', async () => {
  const prs: string[] = []
  const { items, factory, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    review: { fix: 'auto' },
    reader: { summary: 's', findings: [OFF_BY_ONE] },
    agent: changing,
    // the second run's change breaks the test
    failsIn: (tree) =>
      existsSync(join(tree, 'n.txt')) && readFileSync(join(tree, 'n.txt'), 'utf8') === '2',
    prs,
  })
  expect(items.get(item.id)?.state).toBe('QUEUED')
  await factory.execute(item.id)
  expect(items.lastVerified(item.id)?.verdict).toMatchObject({ status: 'fail' })
  expect(items.get(item.id)?.state).toBe('REVIEW')
  expect(prs).toEqual([])
  expect(items.loops.rounds(item.id)).toMatchObject([{ n: 1, state: 'verification_failed' }])
  expect(items.loops.findings(item.id)).toMatchObject([
    { title: 'off by one', outcome: 'open', reason: "the round's change failed verification" },
  ])
  expect(items.loops.stop(item.id)?.stop).toBe('verification_failed')
}, 30_000)

it("the review loop: the task's budget stops it before a round; the finding stays open for the person", async () => {
  const prs: string[] = []
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    // the reading alone costs $0.01
    review: { fix: 'auto', budget_usd: 0.01 },
    reader: { summary: 's', findings: [OFF_BY_ONE] },
    prs,
  })
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  expect(items.loops.rounds(item.id)).toEqual([])
  expect(items.loops.stop(item.id)).toMatchObject({ stop: 'budget', rounds: 0, cost_usd: 0.01 })
  expect(items.loops.findings(item.id)).toMatchObject([
    {
      title: 'off by one',
      outcome: 'open',
      reason: "not sent: the task's review budget (review.budget_usd) is spent",
    },
  ])
  expect(prs[0]).toContain('0 rounds with the agent')
  expect(prs[0]).toContain('- **open** [second reader, quality] `package.json` off by one')
  expect(
    items
      .events(item.id)
      .some(
        (e) =>
          e.text ===
          "review loop stopped after 0 rounds: the task's review budget (review.budget_usd) is spent",
      ),
  ).toBe(true)
}, 30_000)

const BUDGET_SPENT = "the task's review budget (review.budget_usd) is spent"

it('the review budget within a round: once it is spent, the answer gets no deep reading; the loop stops at `budget`', async () => {
  const prs: string[] = []
  const { items, factory, item, prompts } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    // the first head: both readings $0.02, round 1 expected at $0.01: it starts. Its run ($0.04)
    // and round reading ($0.01) take the task past the budget
    review: { fix: 'auto', deep: ['package.json'], budget_usd: 0.04, round_cost_usd: 0.01 },
    reader: loopReader(
      { summary: 's', findings: [OFF_BY_ONE] },
      {
        summary: 'r',
        answers: [{ finding: 1, resolved: false, detail: 'still ends early' }],
        findings: [],
      },
    ),
    deepReader: { summary: 'd', findings: [] },
    agent: changing,
    prs,
  })
  expect(items.loops.rounds(item.id)).toMatchObject([{ n: 1, state: 'sent' }])
  const first = items.pulls.review(item.id, 'deep')?.head
  expect(first).toBeTruthy()
  await factory.execute(item.id)
  // the answer was read by the second reader (a round reading), never by the deep reader
  expect(prompts.filter((p) => p.startsWith('You are the deep reader'))).toHaveLength(1)
  expect(items.pulls.review(item.id, 'deep')?.head).toBe(first)
  expect(items.loops.rounds(item.id)).toMatchObject([{ n: 1, state: 'answered' }])
  expect(items.loops.stop(item.id)).toMatchObject({ stop: 'budget', rounds: 1 })
  // nothing went back on it: one round's message, and the pull request opened
  expect(items.events(item.id).filter((e) => e.kind === 'message')).toHaveLength(1)
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  const said = items.events(item.id).map((e) => e.text)
  expect(said).toContain(`deep reader not run: ${BUDGET_SPENT}`)
  expect(said).toContain(`review loop stopped after 1 round: ${BUDGET_SPENT}`)
  expect(prs[0]).toContain(`stopped: ${BUDGET_SPENT}`)
}, 30_000)

it('the review budget within a round: a report that does not parse is not read once more when the budget is spent; no deep reading, nothing sent', async () => {
  const prs: string[] = []
  let readings = 0
  const { items, item, prompts } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    // the first try alone ($0.01) spends the budget
    review: { fix: 'auto', deep: ['package.json'], budget_usd: 0.01, round_cost_usd: 0.01 },
    // a report the schema refuses, then one with a finding that would go back
    reader: () => (readings++ ? { summary: 's', findings: [OFF_BY_ONE] } : { findings: 'x' }),
    deepReader: { summary: 'd', findings: [] },
    prs,
  })
  expect(readings).toBe(1)
  expect(prompts.filter((p) => p.startsWith('You are the deep reader'))).toEqual([])
  expect(items.pulls.review(item.id, 'deep')).toBeUndefined()
  // the reading failed and stands as failed: nothing goes ahead on it
  expect(items.pulls.review(item.id)).toMatchObject({ verdict: 'error', report: null })
  expect(items.loops.rounds(item.id)).toEqual([])
  expect(items.loops.stop(item.id)).toMatchObject({ stop: 'budget', rounds: 0 })
  expect(items.events(item.id).filter((e) => e.kind === 'message')).toEqual([])
  const said = items.events(item.id).map((e) => e.text?.split('\n')[0])
  expect(said).toContainEqual(
    expect.stringMatching(
      /^second reader failed: .*; not read once more: the task's review budget \(review\.budget_usd\) is spent$/,
    ),
  )
  expect(said).not.toContainEqual(expect.stringMatching(/reading once more$/))
  expect(said).toContain(`deep reader not run: ${BUDGET_SPENT}`)
  expect(said).toContain(`review loop stopped after 0 rounds: ${BUDGET_SPENT}`)
}, 30_000)

it.each([
  ['0', 0],
  ['below round_cost_usd', 0.01],
])(
  'budget_usd %s: no round can start, but the first head still gets its deep reading',
  async (_, budget_usd) => {
    const { items, item, prompts } = await lockfileTask({
      files: { 'pnpm-lock.yaml': T22_LOCK },
      alerts: [t22Alert('< 4.17.22')],
      registry: T22_LODASH,
      write: resolvesTo('4.18.1'),
      passes: true,
      // the second reading ($0.01) reaches 0.01, but no round of $1 (round_cost_usd) fits it
      review: { fix: 'auto', deep: ['package.json'], budget_usd },
      reader: { summary: 's', findings: [OFF_BY_ONE] },
      deepReader: { summary: 'd', findings: [] },
      prs: [],
    })
    expect(prompts.filter((p) => p.startsWith('You are the deep reader'))).toHaveLength(1)
    expect(items.pulls.review(item.id, 'deep')).toMatchObject({ verdict: 'ok' })
    expect(items.events(item.id).map((e) => e.text)).not.toContain(
      `deep reader not run: ${BUDGET_SPENT}`,
    )
    expect(items.loops.rounds(item.id)).toEqual([])
    expect(items.loops.stop(item.id)).toMatchObject({ stop: 'budget', rounds: 0 })
  },
  30_000,
)

const READING: ReviewReport = {
  summary: 's',
  findings: [
    { kind: 'quality', weight: 'note', file: '', title: 'style', detail: 'x' },
    { kind: 'quality', weight: 'change', file: 'a.txt', line: 1, title: 'not asked', detail: '' },
  ],
}

it('a person sends chosen findings to the agent: recorded with who, not counted as a round, not capped', async () => {
  const { items, factory, item, repo, ws } = await taskWithPr()
  await expect(factory.sendReview(item.id, 'all', { reading: 'rv-1' })).rejects.toThrow(
    'the second reader has no findings on this task',
  )
  const read = async (run_id: string) =>
    items.pulls.addReview({
      run_id,
      item_id: item.id,
      head: await repo.head(),
      verdict: 'concerns',
      report: READING,
      cost_usd: 0.01,
      turns: 1,
      duration_s: 1,
    })
  await read('rv-1')
  const loopStep = (factory as unknown as { loopStep: { reviewRounds(id: string): number } })
    .loopStep
  // an entry that only says it is a round is none: the rounds are their rows
  items.event(
    item.id,
    'factory',
    'enqueued',
    'second reader: 1 concern (…) sent to the agent (round 1 of 1)',
  )
  expect(loopStep.reviewRounds(item.id)).toBe(0)
  // the automatic round was used up
  const roundEvent = items.event(
    item.id,
    'factory',
    'enqueued',
    'second reader: 1 concern (…) sent to the agent (round 1 of 1)',
    undefined,
    undefined,
    'review_round',
  )
  items.loops.addRound(item.id, 1, await repo.head(), roundEvent)
  expect(loopStep.reviewRounds(item.id)).toBe(1)
  // numbers count concerns first: 2 is the note
  const t = await factory.sendReview(item.id, [2], { reading: 'rv-1', person: 'alice' })
  expect(t.state).toBe('QUEUED')
  const [message, enqueued] = items.events(item.id).slice(-2)
  // the person's message, as if they had typed it: a human stepping in
  expect(message).toMatchObject({ actor: 'human', kind: 'message', person: 'alice' })
  expect(message?.text).toMatch(/^alice sends you these findings of a second reader/)
  expect(message?.text).toContain('- [note] style: x')
  expect(message?.text).not.toContain('not asked')
  expect(enqueued).toMatchObject({
    actor: 'human',
    kind: 'enqueued',
    text: 'findings of the second reader sent to the agent by hand: 1 note ([note] style)',
    person: 'alice',
    cause: 'findings_by_hand',
  })
  // not a round
  expect(loopStep.reviewRounds(item.id)).toBe(1)
  // a task already queued cannot be queued again
  await expect(factory.sendReview(item.id, 'all', { reading: 'rv-1' })).rejects.toThrow(
    "can't enqueue a QUEUED task",
  )
  seedState(items, item.id, ['QUEUED'], 'PR_OPEN')
  // a newer reading than the one the person saw is refused
  await read('rv-2')
  await expect(factory.sendReview(item.id, 'all', { reading: 'rv-1' })).rejects.toThrow(
    /read the change again since/,
  )
  // the reading is required of every caller
  await expect(factory.sendReview(item.id, 'all', { reading: '' })).rejects.toThrow(
    'which reading the findings are from is required',
  )
  await expect(factory.sendReview(item.id, [3], { reading: 'rv-2' })).rejects.toThrow(
    'no finding 3',
  )
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  // the agent committed after the reading (its findings may be worked on already): refused
  const read2 = await repo.head()
  writeFileSync(join(ws, 'a.txt'), 'worked on\n')
  await repo.commitAll('tiller: run 2')
  await expect(factory.sendReview(item.id, 'all', { reading: 'rv-2' })).rejects.toThrow(
    `the second reader read ${read2.slice(0, 7)}, the branch is at ${(await repo.head()).slice(0, 7)} since`,
  )
  expect(items.get(item.id)?.state).toBe('PR_OPEN')
  await read('rv-3')
  await factory.sendReview(item.id, 'all', { reading: 'rv-3' })
  expect(items.events(item.id).at(-1)?.text).toBe(
    'findings of the second reader sent to the agent by hand: 1 concern and 1 note ([quality] not asked; [note] style)',
  )
  expect(loopStep.reviewRounds(item.id)).toBe(1)
})

it("a person sends the deep reader's findings by hand: with their proven test, recorded with who and on the deep reading", async () => {
  const { items, factory, item, head } = await provingTask([], {})
  await expect(
    factory.sendReview(item.id, 'all', { reading: 'deep-1', reader: 'deep' }),
  ).rejects.toThrow('the deep reader has no findings on this task')
  items.pulls.addReview({
    run_id: 'deep-1',
    item_id: item.id,
    head,
    reader: 'deep',
    verdict: 'concerns',
    report: {
      summary: 'One proven.',
      findings: [
        {
          ...proofFinding('symlinked parent accepted', {
            test: PROOF_FILE,
            test_name: 'proof > through',
            assertion: 'accepted a symlinked parent',
          }),
          id: 5,
        },
      ],
    } as unknown as ReviewReport,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  items.pulls.addProof(
    'deep-1',
    item.id,
    {
      finding_id: 5,
      test: PROOF_FILE,
      test_name: 'proof > through',
      assertion: 'accepted a symlinked parent',
      state: 'proven',
      outcome: 'failed',
      detail: 'AssertionError: accepted a symlinked parent',
    },
    { content: 'through fail AssertionError: accepted a symlinked parent\n' },
  )
  // the second reader's reading is not the deep reader's: a send names the reading it saw
  await expect(
    factory.sendReview(item.id, 'all', { reading: 'review-x', reader: 'deep' }),
  ).rejects.toThrow('the deep reader has read the change again since')
  expect(await factory.deepSendable(item.id)).toBe(true)
  const t = await factory.sendReview(item.id, 'all', {
    reading: 'deep-1',
    person: 'alice',
    reader: 'deep',
  })
  expect(t.state).toBe('QUEUED')
  const [message, enqueued] = items.events(item.id).slice(-2)
  expect(message).toMatchObject({ actor: 'human', kind: 'message', person: 'alice' })
  expect(message?.text).toMatch(/^alice sends you these findings of a deep reader/)
  expect(message?.text).toContain('symlinked parent accepted')
  // proven: its test goes with it, as in the automatic round
  expect(message?.text).toContain(
    'Proven: the test `src/guard.proof.test.ts` › `proof > through` fails on your change',
  )
  expect(enqueued).toMatchObject({
    actor: 'human',
    kind: 'enqueued',
    text: 'findings of the deep reader sent to the agent by hand: 1 concern ([quality] symlinked parent accepted)',
    person: 'alice',
    cause: 'deep_findings_by_hand',
  })
  // recorded on the deep reading, by the finding's id: its proven test runs again on the head
  // that answers it
  expect(items.pulls.review(item.id, 'deep')?.sent).toEqual([5])
  // review.deep_send off: refused, and the page offers no send
  seedState(items, item.id, ['QUEUED'], 'PR_OPEN')
  const deps = (factory as unknown as { deps: FactoryDeps }).deps
  deps.review = { ...REVIEW_DEFAULTS, deep_send: false }
  expect(await factory.deepSendable(item.id)).toBe(false)
  await expect(
    factory.sendReview(item.id, 'all', { reading: 'deep-1', reader: 'deep' }),
  ).rejects.toThrow('review.deep_send is off')
})

it('findings sent by hand to a part of a split go the way of enqueue: it waits for the part before it', async () => {
  const { items, factory, item, repo } = await taskWithPr()
  const before = items.create({
    title: 'Part 1',
    body: 'b',
    repo: 'o/r',
    dataset: 'p',
    config: 'c',
    base_commit: item.base_commit,
    source: 'manual',
    external_url: null,
  })
  items.setOrder(item.id, { after_id: before.id, parent_id: before.id, position: 2, total: 2 })
  items.pulls.addReview({
    run_id: 'rv-1',
    item_id: item.id,
    head: await repo.head(),
    verdict: 'notes',
    report: READING,
    cost_usd: null,
    turns: null,
    duration_s: null,
  })
  await factory.sendReview(item.id, 'notes', { reading: 'rv-1' })
  expect(items.events(item.id).at(-1)).toMatchObject({
    actor: 'human',
    kind: 'enqueued',
    text: `findings of the second reader sent to the agent by hand: 1 note ([note] style); starts when ${before.id} (the part before it) is merged`,
    person: null,
  })
  expect(factory.orderOf(item.id)?.waitsFor?.id).toBe(before.id)
})

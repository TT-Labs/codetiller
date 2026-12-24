import { mkdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { Config } from '../config/config.js'
import { Store } from '../store/store.js'
import { tempDir } from '../util/temp-dir.testing.js'
import type { FactoryBase } from './base.js'
import { CUT_OFF_FRESH, CUT_OFF_RESUME } from './followup.js'
import {
  type ArmResult,
  cacheTiming,
  cacheTtlEstimate,
  cutBackSession,
  expectedReplayCost,
  FollowupReplay,
  type FollowupRound,
  followupRounds,
  followupSummary,
  type RoundResult,
  renderFollowupSummary,
  roundLine,
} from './followup-replay.js'
import { WorkItems } from './items.js'
import type { WorkRun } from './model.js'
import { RATE_LIMITED } from './model.js'
import type { Readers } from './readers.js'
import type { TaskRepo } from './repo.js'
import { bareVerdict } from './verdict.js'

/** minute `m` of 2026-12-01 */
const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 0, m)).toISOString()

/** a store whose clock is set by each step */
function fixture() {
  const store = new Store(':memory:', join(tempDir('followups-'), 'artifacts'))
  const clock = { m: 0 }
  ;(store.sql as { now: () => string }).now = () => at(clock.m)
  const items = new WorkItems(store)
  store.upsertConfig(
    'cfg',
    {
      name: 'c',
      harness: 'claude-code',
      model: 'm',
      skills: [],
      limits: { max_turns: 60, timeout_s: 1200, budget_usd: 1 },
    } as unknown as Config,
    'implement',
  )
  const task = (repo = 'o/r') =>
    items.create({
      title: 't',
      body: 'b',
      repo,
      dataset: 'p',
      config: 'c',
      base_commit: 'base',
      source: 'manual',
      external_url: null,
    } as Parameters<WorkItems['create']>[0])
  let n = 0
  /** a write run from minute `from` to `to` (none = unfinished); `cut` = the rate limit cut it off */
  const run = (
    id: string,
    from: number,
    to?: number,
    opts: { cut?: boolean; cost?: number } = {},
  ) => {
    clock.m = from
    const r = items.startRun({ id: `R${++n}`, item_id: id, config_id: 'cfg', session_id: null })
    items.event(id, 'factory', 'run_started', `run ${r.seq}`, { runId: r.id })
    if (to === undefined) return r
    clock.m = to
    items.finishRun(r.id, {
      session_id: `sess-${r.seq}`,
      duration_s: (to - from) * 60,
      cost_usd: opts.cost ?? 0.5,
      turns: 10,
      agent_exit: opts.cut ? 'error' : 'ok',
      signal: 'done',
      commit_sha: null,
      diff_files: 1,
      diff_lines: 1,
    })
    if (opts.cut)
      items.event(id, 'factory', 'state', `${RATE_LIMITED} on m; retrying`, { runId: r.id })
    return items.run(r.id) as WorkRun
  }
  const say = (id: string, m: number, actor: 'human' | 'factory', text: string) => {
    clock.m = m
    return items.event(id, actor, 'message', text)
  }
  return { store, items, task, run, say, clock }
}

it("selects the runs after a task's first that a human's message started, with the messages they carried and how soon they came", () => {
  const { items, task, run, say } = fixture()
  const a = task()
  run(a.id, 0, 10)
  say(a.id, 12, 'human', 'mind the edge case')
  say(a.id, 13, 'factory', 'CI failed: lint')
  const second = run(a.id, 20, 30)
  // the factory's review round alone: no human said anything
  say(a.id, 31, 'factory', 'the second reader found: …')
  run(a.id, 32, 40)
  // an answer after an hour, carried first by a run the rate limit cut off, then by its retry
  say(a.id, 105, 'human', 'and the docs')
  run(a.id, 110, 111, { cut: true })
  const retry = run(a.id, 120, 130)
  // still running
  say(a.id, 131, 'human', 'one more')
  run(a.id, 132)

  // an experiment: left out; another repository: left out by --repo
  const b = task()
  items.setExperiment(b.id, true)
  run(b.id, 0, 10)
  say(b.id, 11, 'human', 'x')
  run(b.id, 12, 20)
  const c = task('o/other')
  run(c.id, 0, 10)
  say(c.id, 11, 'human', 'y')
  run(c.id, 12, 20)

  const all = followupRounds(items, { since: at(0), repo: 'o/r' })
  expect(all.left).toEqual({ factory: 1, cut_off: 1, unfinished: 1 })
  expect(all.rounds.map((r) => [r.item.id, r.run.id, r.previous.id])).toEqual([
    [a.id, second.id, 'R1'],
    [a.id, retry.id, 'R4'],
  ])
  const [first, later] = all.rounds as [FollowupRound, FollowupRound]
  // the human's message and the factory's that came with it, in order
  expect(first.messages.map((m) => [m.actor, m.text])).toEqual([
    ['human', 'mind the edge case'],
    ['factory', 'CI failed: lint'],
  ])
  expect(first).toMatchObject({ answer_after_s: 120, start_after_s: 600 })
  // the cut-off run did not take the message: its retry carries it; the run before it is the
  // cut-off one, whose session the retry went on with
  expect(later.messages.map((m) => m.text)).toEqual(['and the docs'])
  expect(later.previous.id).toBe('R4')
  expect(later.start_after_s).toBe(9 * 60)

  // the period is of the run's start
  const period = followupRounds(items, { since: at(15), until: at(100) })
  expect(period.rounds.map((r) => r.run.id)).toEqual([second.id])
  expect(period.left).toEqual({ factory: 1, cut_off: 0, unfinished: 0 })
  expect(followupRounds(items, { since: at(0), id: c.id }).rounds.map((r) => r.item.id)).toEqual([
    c.id,
  ])
})

it('the expected cost is twice what the rounds cost when recorded, an unknown one at the mean', () => {
  const round = (cost: number | null) => ({ run: { cost_usd: cost } }) as FollowupRound
  expect(expectedReplayCost([round(0.5), round(1.5), round(null)])).toEqual({
    usd: 6,
    unknown: 1,
  })
})

/** a Claude Code session file: one entry per line, each with its timestamp */
function sessionDir(lines: string[]) {
  const dir = tempDir('state-')
  const project = join(dir, 'projects', '-workspace')
  mkdirSync(project, { recursive: true })
  const file = join(project, 'sess-1.jsonl')
  writeFileSync(file, lines.map((l) => `${l}\n`).join(''))
  // another session's file is left as it is
  writeFileSync(join(project, 'sess-2.jsonl'), `${entry(50, 'other')}\n`)
  return { dir, file }
}
const entry = (m: number, text: string, type = 'user') =>
  JSON.stringify({ type, timestamp: at(m), message: text })

it("cuts a copy of the session back to the entries from before the round's run", async () => {
  const { dir, file } = sessionDir([
    entry(1, 'task'),
    // an entry without a timestamp stays where it is
    JSON.stringify({ type: 'summary', summary: 's' }),
    entry(5, 'done'),
    entry(20, 'mind the edge case'),
    entry(25, 'fixed'),
  ])
  expect(await cutBackSession(dir, 'sess-1', at(20))).toEqual({ cut: 2 })
  expect(readFileSync(file, 'utf8')).toBe(
    `${entry(1, 'task')}\n${JSON.stringify({ type: 'summary', summary: 's' })}\n${entry(5, 'done')}\n`,
  )
  expect(readFileSync(join(dir, 'projects', '-workspace', 'sess-2.jsonl'), 'utf8')).toBe(
    `${entry(50, 'other')}\n`,
  )
  // a copy taken before the round has nothing to cut
  expect(await cutBackSession(dir, 'sess-1', at(20))).toEqual({ cut: 0 })
})

it('a session too large to be one is not read', async () => {
  const { dir, file } = sessionDir([entry(1, 'a')])
  truncateSync(file, 256 * 1024 * 1024 + 1)
  expect(await cutBackSession(dir, 'sess-1', at(20))).toEqual({
    why: 'the session sess-1.jsonl is larger than 268435456 bytes',
  })
})

it('says why a session cannot be cut back', async () => {
  expect(await cutBackSession(sessionDir([entry(1, 'a')]).dir, 'sess-9', at(20))).toEqual({
    why: 'the agent state has no file of session sess-9',
  })
  expect(await cutBackSession(sessionDir([entry(30, 'a')]).dir, 'sess-1', at(20))).toEqual({
    why: 'session sess-1 has no entry from before the round',
  })
  expect(await cutBackSession(sessionDir([entry(1, 'a'), '{oops']).dir, 'sess-1', at(20))).toEqual({
    why: 'line 2 of sess-1.jsonl is not an entry of the session',
  })
})

const arm = (
  name: 'resume' | 'fresh',
  cost: number,
  delivered: boolean,
  over: Partial<ArmResult> = {},
): ArmResult => ({
  arm: name,
  run_id: `${name}-run`,
  exit: 'ok',
  cost_usd: cost,
  tokens: { input: 10, output: 20, cache_read: name === 'resume' ? 9000 : 1000, cache_write: 2000 },
  turns: name === 'resume' ? 12 : 8,
  duration_s: 600,
  head: 'h',
  verification: 'pass',
  reader: delivered ? 'ok' : 'concerns',
  reader_cost_usd: 0.1,
  delivered,
  text: '',
  ...over,
})

const round = (n: number, answer: number | null, start: number | null): FollowupRound =>
  ({
    item: { id: `T-${n}` },
    run: { id: `R-${n}`, seq: 2, started_at: at(n), cost_usd: 1 },
    previous: { id: `P-${n}` },
    messages: [{ id: 1, text: 'm', actor: 'human', at: at(n) }],
    answer_after_s: answer,
    start_after_s: start,
  }) as FollowupRound

it('pairs the arms per round: deltas fresh − resume with a bootstrap interval; skipped and rate-limited rounds are in no figure', () => {
  const results: RoundResult[] = [
    {
      round: round(1, 60, 120),
      arms: { resume: arm('resume', 1, true), fresh: arm('fresh', 0.6, true) },
    },
    {
      round: round(2, 600, 900),
      arms: { resume: arm('resume', 1.2, true), fresh: arm('fresh', 0.7, false) },
    },
    {
      round: round(3, 4000, 4200),
      arms: { resume: arm('resume', 0.9, false), fresh: arm('fresh', 0.5, true) },
    },
    { round: round(4, 30, 60), skipped: 'the session cannot be cut back: …', arms: {} },
    {
      round: round(5, null, 30),
      arms: {
        resume: arm('resume', 0.3, false, { rateLimited: true }),
        fresh: arm('fresh', 0.2, true),
      },
    },
  ]
  const timing = cacheTiming(results.map((r) => r.round))
  // an arm whose dependencies could not be installed: not the setting's doing, not counted
  results.push({
    round: round(6, 60, 60),
    arms: {
      resume: arm('resume', 0, false, {
        failed: true,
        cost_usd: null,
        reader_cost_usd: null,
        text: 'failed: no dependencies',
      }),
      fresh: arm('fresh', 0.2, true),
    },
  })
  expect(timing).toEqual({
    rounds: 5,
    answer: { within_5m: 2, within_1h: 3, later: 1, unknown: 1 },
    start: { within_5m: 3, within_1h: 4, later: 1, unknown: 0 },
  })
  const s = followupSummary(results, { notRun: 2, timing })
  expect(s).toMatchObject({ rounds: 3, skipped: 1, rateLimited: 1, failed: 1, notRun: 2 })
  // every round's spend counts, also of the one not counted: agent runs and readings
  expect(s.cost_usd).toBeCloseTo(1 + 0.6 + 1.2 + 0.7 + 0.9 + 0.5 + 0.3 + 0.2 + 0.2 + 0.9)
  expect(s.arms.resume).toMatchObject({ delivered: 2, cache_read: 27000, turns: 36 })
  expect(s.arms.fresh).toMatchObject({ delivered: 2, cache_read: 3000, turns: 24 })
  expect(s.arms.resume.cost_usd).toBeCloseTo(3.1)
  // fresh is cheaper in every round: the interval excludes zero
  expect(s.deltas.cost_usd.mean).toBeCloseTo(-0.4333, 3)
  expect(s.deltas.cost_usd.hi).toBeLessThan(0)
  expect(s.deltas.cost_usd.holds).toBe(true)
  expect(s.deltas.cache_read).toMatchObject({ mean: -8000, lo: -8000, hi: -8000, holds: true })
  // delivered: 0, −1, +1 → the interval holds zero
  expect(s.deltas.delivered.mean).toBe(0)
  expect(s.deltas.delivered.lo).toBeLessThan(0)
  expect(s.deltas.delivered.hi).toBeGreaterThan(0)
  expect(s.deltas.delivered.holds).toBe(false)
  // seeded: the same results give the same interval
  expect(followupSummary(results, { timing }).deltas).toEqual(s.deltas)

  const text = renderFollowupSummary(s)
  expect(text).toContain(
    '3 rounds replayed in pairs, $6.50 in all; 1 skipped; 1 not counted (rate limit); 1 not counted (an arm could not be judged); 2 not run (the batch stopped)',
  )
  expect(text).toContain('cost              $1.03     $0.60  -$0.43 [-$0.50, -$0.40] *')
  expect(text).toContain('turns              12.0       8.0  -4.0 [-4.0, -4.0] *')
  expect(text).toContain('delivered           2/3       2/3  +0 pp [-100 pp, 100 pp]\n')
  expect(text).toContain(
    '  answer after the run before within 5 min 2 (40%) · within 1 h 3 (60%) · later 1 · unknown 1',
  )
  expect(roundLine(results[1] as RoundResult)).toBe(
    'T-2 R-2 (run 2, 1 message): resume $1.20 · 12 turns · 10 min · delivered | fresh $0.70 · 8 turns · 10 min · not delivered (reader: concerns)',
  )
  expect(roundLine(results[5] as RoundResult)).toContain(
    'resume ? · 12 turns · 10 min · not judged (failed: no dependencies) | fresh $0.20',
  )
  expect(roundLine(results[3] as RoundResult)).toBe(
    'T-4 R-4 (run 2, 1 message): skipped: the session cannot be cut back: …',
  )
})

it('cache_ttl 1h on the recorded rounds: every write costs the difference, the rounds between 5 min and 1 h read at most what they wrote', () => {
  const price = { input: 2, output: 10, cache_read: 0.2, cache_write_5m: 2.5, cache_write_1h: 4 }
  const e = cacheTtlEstimate(
    [
      { start_after_s: 60, model: 'm', cache_write: 1_000_000 },
      { start_after_s: 900, model: 'm', cache_write: 2_000_000 },
      { start_after_s: 7200, model: 'm', cache_write: 1_000_000 },
      // not counted: no tokens recorded, no price
      { start_after_s: 900, model: 'm', cache_write: null },
      { start_after_s: 900, model: 'unpriced', cache_write: 1_000_000 },
    ],
    { m: price },
  )
  expect(e.rounds).toBe(3)
  expect(e.between_5m_1h).toBe(1)
  expect(e.extra_usd).toBeCloseTo(4 * 1.5)
  expect(e.saved_max_usd).toBeCloseTo(2 * 2.3)
})

/** the prompts a replay of `round` sends, with the shipped templates and an empty diff */
async function promptsOf(items: WorkItems, round: FollowupRound) {
  const base = {
    items,
    paths: {
      prompt: async (name: string) =>
        readFileSync(
          new URL(`../../../../defaults/prompts/factory/${name}`, import.meta.url),
          'utf8',
        ),
    },
  } as unknown as FactoryBase
  const replay = new FollowupReplay(base, {} as Readers)
  const repo = { branchDiff: async () => '' } as unknown as TaskRepo
  return (
    replay as unknown as {
      prompts(r: FollowupRound, repo: TaskRepo, base: string): Promise<Record<string, string>>
    }
  ).prompts(round, repo, 'base')
}

it("a retry after a rate-limit cut-off is replayed with the notes its prompt had: the failed verification of the last run not cut off, and the cut-off note in each arm's words", async () => {
  const { items, task, run, say, clock } = fixture()
  const a = task()
  const first = run(a.id, 0, 10)
  clock.m = 11
  items.verified(a.id, 'verification failed: 1 test', bareVerdict('fail'), first.id)
  say(a.id, 12, 'human', 'please fix the test')
  run(a.id, 20, 21, { cut: true })
  run(a.id, 30, 40)
  const [round] = followupRounds(items, { since: at(0) }).rounds as [FollowupRound]
  expect(round.previous.seq).toBe(2)
  const failed =
    "The factory's verification of your last commit did not pass, and nothing was pushed:\n\nverification failed: 1 test"
  const { resume, fresh } = await promptsOf(items, round)
  expect(resume).toContain(`${CUT_OFF_RESUME}\n\n---\n\n${failed}\n\n---\n\nplease fix the test`)
  expect(resume).not.toContain(CUT_OFF_FRESH)
  expect(fresh).toContain(`${CUT_OFF_FRESH}\n\n---\n\n${failed}\n\n---\n\nplease fix the test`)
  expect(fresh).not.toContain(CUT_OFF_RESUME)
})

it('a round after a run that passed gets no notes', async () => {
  const { items, task, run, say, clock } = fixture()
  const a = task()
  const first = run(a.id, 0, 10)
  clock.m = 11
  items.verified(a.id, 'verification passed', bareVerdict('pass'), first.id)
  say(a.id, 12, 'human', 'rename it')
  run(a.id, 20, 30)
  const [round] = followupRounds(items, { since: at(0) }).rounds as [FollowupRound]
  const { resume } = await promptsOf(items, round)
  expect(resume).not.toContain('did not pass')
  expect(resume).not.toContain('rate limit')
  expect(resume).toContain('rename it')
})

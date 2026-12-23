import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type RereadCandidate, type RereadResult, type RereadSpend, Store } from '@codetiller/core'
import { Factory, WorkItems } from '@codetiller/core/testing'
import { expect, it } from 'vitest'
import { type Rereader, rereadCommand } from './reread.js'

const candidate = (
  id: string,
  verdict: 'notes' | 'ok',
  actedOn: boolean,
  cost: number | null,
): RereadCandidate =>
  ({
    item: { id: `T-${id}` },
    reading: {
      run_id: `R-${id}`,
      head: `${id}`.padEnd(40, 'a'),
      verdict,
      cost_usd: cost,
      created_at: '2026-12-01T10:00:00.000Z',
    },
    actedOn,
  }) as RereadCandidate

/** a factory whose recorded readings are `candidates` and whose reader answers `now` per run id */
function fake(candidates: RereadCandidate[], now: Record<string, RereadResult['verdict']>) {
  const calls: { run: string; classify?: string }[] = []
  const filters: unknown[] = []
  const spends: RereadSpend[] = []
  const factory: Rereader = {
    recordReread: (spend) => {
      spends.push(spend)
      return spend.id ?? 1
    },
    rereadCandidates: (filter) => {
      filters.push(filter)
      return { candidates, rounds: 2 }
    },
    reread: async (c, classify) => {
      calls.push({ run: c.reading.run_id, classify })
      return {
        candidate: c,
        verdict: now[c.reading.run_id] ?? 'error',
        classify: classify ?? 'scenario',
        run_id: `N-${c.reading.run_id}`,
        cost_usd: 0.25,
        text: 'second reader: …',
      }
    },
  }
  return { factory, calls, filters, spends }
}

const readings = [
  candidate('1', 'notes', true, 0.5),
  candidate('2', 'notes', true, 0.3),
  candidate('3', 'notes', false, null),
  candidate('4', 'ok', false, 0.4),
  candidate('5', 'ok', true, 0.4),
  candidate('6', 'ok', false, 0.4),
]
const answers = {
  'R-1': 'concerns',
  'R-2': 'notes',
  'R-3': 'concerns',
  'R-4': 'concerns',
  'R-5': 'concerns',
  'R-6': 'notes',
} as const

/** stdout, stderr and the batch's artifacts directory of one call */
function io(confirm: (q: string) => Promise<boolean> = async () => true) {
  const out: string[] = []
  const err: string[] = []
  const asked: string[] = []
  const artifacts = mkdtempSync(join(tmpdir(), 'reread-'))
  return {
    out,
    err,
    asked,
    artifacts,
    io: {
      artifacts,
      out: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
      confirm: async (q: string) => {
        asked.push(q)
        return confirm(q)
      },
      now: () => new Date('2026-12-21T10:00:00.000Z'),
    },
  }
}

const batchFile = (artifacts: string) =>
  join(artifacts, 'reread-2026-12-21T10-00-00-000Z', 'reread.json')

it('--reread says the expected cost and the cap first, asks, prints old against new and the total', async () => {
  const { factory, calls, filters } = fake(readings, answers)
  const t = io()
  await rereadCommand(
    factory,
    undefined,
    { since: '2026-12-01', until: '2026-12-08', repo: 'o/r' },
    t.io,
  )
  expect(filters).toEqual([
    { since: '2026-12-01T00:00:00.000Z', until: '2026-12-08T00:00:00.000Z', repo: 'o/r' },
  ])
  // what they cost when recorded, the one without a cost at the mean of the others (0.4); the cap
  // a quarter more, at least $1
  expect(t.asked).toEqual([
    "6 readings of 6 tasks (3 notes, 3 ok) (2 round readings left out), read again with each task's review.classify: expected cost about $2.40 (what they cost when recorded, 1 of them without a recorded cost); stops once it has spent $3.40 (--max-usd, default: the expected cost and a margin); counts toward no budget. Continue?",
  ])
  expect(calls.map((c) => c.run)).toEqual(['R-1', 'R-2', 'R-3', 'R-4', 'R-5', 'R-6'])
  const text = t.out.join('\n')
  expect(text).toContain('T-1 R-1 at 1aaaaaa: notes → concerns (a human message followed)')
  expect(text).toContain('T-4 R-4 at 4aaaaaa: ok → concerns (no human message)')
  expect(text).toContain(
    '6 readings read again with review.classify: scenario, $1.50; 2 round readings left out',
  )
  expect(text).toContain(
    'notes  3 readings · a human message followed 2 · of those now concerns 1 (50%) · without a human message now concerns 1',
  )
  expect(text).toContain(
    'ok     3 readings · now concerns without a human message (false alarms) 1 (33%) · now concerns after which a human message followed 1 · now notes 1',
  )
  expect(t.out.at(-1)).toBe(`spent $1.50 on 6 readings; written to ${batchFile(t.artifacts)}`)
  const batch = JSON.parse(readFileSync(batchFile(t.artifacts), 'utf8'))
  expect(batch).toMatchObject({ expected_usd: 2.4, max_usd: 3.4, spent_usd: 1.5, not_read: [] })
  expect(batch.readings).toHaveLength(6)
})

it('--reread stops once it has spent --max-usd, and says what it did not read', async () => {
  const { factory, calls } = fake(readings, answers)
  const t = io()
  // each reading costs $0.25: the cap is reached after three
  await rereadCommand(factory, undefined, { since: '2026-12-01', maxUsd: '0.6', yes: true }, t.io)
  expect(calls.map((c) => c.run)).toEqual(['R-1', 'R-2', 'R-3'])
  expect(t.asked).toEqual([])
  expect(t.err[0]).toContain('stops once it has spent $0.60 (--max-usd)')
  expect(t.out).toContain('stopped at --max-usd $0.60: 3 of 6 readings not read')
  expect(t.out.at(-1)).toBe(`spent $0.75 on 3 readings; written to ${batchFile(t.artifacts)}`)
  const batch = JSON.parse(readFileSync(batchFile(t.artifacts), 'utf8'))
  expect(batch).toMatchObject({ max_usd: 0.6, spent_usd: 0.75, not_read: ['R-4', 'R-5', 'R-6'] })
  for (const bad of ['0', '-1', 'lots', ''])
    await expect(
      rereadCommand(factory, undefined, { since: '2026-12-01', maxUsd: bad }, io().io),
    ).rejects.toThrow(/--max-usd: not an amount above 0/)
})

it('--reread reads nothing when the answer is no, and nothing without --since', async () => {
  const { factory, calls } = fake(readings, answers)
  const t = io(async () => false)
  await rereadCommand(factory, 'T-1', { since: '2026-12-01', json: true }, t.io)
  expect(calls).toEqual([])
  // the question and the message on stderr: stdout stays empty
  expect(t.asked.length).toBe(1)
  expect(t.err).toEqual(['nothing read'])
  expect(t.out).toEqual([])
  const none = io()
  await expect(rereadCommand(factory, undefined, {}, none.io)).rejects.toThrow(
    /--reread needs --since/,
  )
  await expect(rereadCommand(factory, undefined, { since: 'soon' }, none.io)).rejects.toThrow(
    /--since: not a date/,
  )
  await expect(
    rereadCommand(factory, undefined, { since: '2026-12-01', classify: 'strict' }, none.io),
  ).rejects.toThrow(/--classify must be one of scenario, weight/)
})

it('--reread --json: stdout carries only the JSON, the rest goes to stderr', async () => {
  const { factory, calls, filters } = fake([readings[0] as RereadCandidate], answers)
  const t = io()
  await rereadCommand(
    factory,
    'T-1',
    { since: '2026-12-01', classify: 'weight', yes: true, json: true },
    t.io,
  )
  expect(filters).toEqual([{ since: '2026-12-01T00:00:00.000Z', id: 'T-1' }])
  expect(calls).toEqual([{ run: 'R-1', classify: 'weight' }])
  expect(t.out.length).toBe(1)
  const json = JSON.parse(t.out[0] as string)
  expect(json.summary.notes).toEqual({
    readings: 1,
    actedOn: 1,
    actedOnNowConcerns: 1,
    otherNowConcerns: 0,
  })
  expect(json).toMatchObject({ spent_usd: 0.25, artifacts: batchFile(t.artifacts) })
  expect(json.readings[0]).toMatchObject({
    task: 'T-1',
    reading: 'R-1',
    acted_on: true,
    old: 'notes',
    new: 'concerns',
    classify: 'weight',
  })
  expect(t.err[0]).toContain('expected cost about $0.50')
  expect(t.err.at(-1)).toBe(`spent $0.25 on 1 reading; written to ${batchFile(t.artifacts)}`)
})

/** a reader that answers the rate limit (429) `limited` times per reading before it reads */
function limitedFake(limited: number, retryAfterS?: number) {
  const calls: string[] = []
  const factory: Rereader = {
    recordReread: (spend) => spend.id ?? 1,
    rereadCandidates: () => ({ candidates: readings.slice(0, 2), rounds: 0 }),
    reread: async (c) => {
      calls.push(c.reading.run_id)
      const n = calls.filter((r) => r === c.reading.run_id).length
      const base = { candidate: c, classify: 'scenario' as const, run_id: `N-${n}` }
      return n <= limited
        ? {
            ...base,
            verdict: 'error',
            cost_usd: 0,
            text: "second reader failed: agent error (the model API's rate limit)",
            rateLimited: retryAfterS === undefined ? {} : { retryAfterS },
          }
        : { ...base, verdict: 'concerns', cost_usd: 0.25, text: 'second reader: …' }
    },
  }
  return { factory, calls }
}

it('--reread waits out a 429 with the back-off of runs and reads that reading again: done, not an error', async () => {
  const { factory, calls } = limitedFake(2)
  const t = io()
  const slept: number[] = []
  await rereadCommand(
    factory,
    undefined,
    { since: '2026-12-01', yes: true },
    { ...t.io, sleep: async (ms) => void slept.push(ms) },
  )
  expect(calls).toEqual(['R-1', 'R-1', 'R-1', 'R-2', 'R-2', 'R-2'])
  // 5 min, then doubled; a reading that succeeds starts the doubling over
  expect(slept).toEqual([300_000, 600_000, 300_000, 600_000])
  expect(t.err).toContain("T-1 R-1: the model API's rate limit; reading it again in 300 s")
  const text = t.out.join('\n')
  expect(text).toContain('T-1 R-1 at 1aaaaaa: notes → concerns (a human message followed)')
  expect(text).not.toContain('errors')
  expect(text).not.toContain('not read')
  const batch = JSON.parse(readFileSync(batchFile(t.artifacts), 'utf8'))
  expect(batch.summary).toMatchObject({ readings: 2, errors: 0, notRead: 0 })
  expect(batch).toMatchObject({ waited_s: 1800, stopped: null, not_read: [] })
  expect(batch.readings.map((r: { new: string }) => r.new)).toEqual(['concerns', 'concerns'])
})

it("--reread waits at least the API's retry-after, and stops at --max-wait: the rest not read, not errors", async () => {
  const { factory, calls } = limitedFake(99, 900)
  const t = io()
  const slept: number[] = []
  await rereadCommand(
    factory,
    undefined,
    { since: '2026-12-01', yes: true, maxWait: '30' },
    { ...t.io, sleep: async (ms) => void slept.push(ms) },
  )
  // 900 s (the retry-after over 300), then 900 again (over 600); 1200 more would pass 30 min
  expect(slept).toEqual([900_000, 900_000])
  expect(calls).toEqual(['R-1', 'R-1', 'R-1'])
  expect(t.out).toContain(
    "stopped on the model API's rate limit: waiting 1200 s more would pass --max-wait 30 min (30 min waited): 2 of 2 readings not read",
  )
  expect(t.out.join('\n')).toContain('not read 2 readings: the batch stopped before them')
  const batch = JSON.parse(readFileSync(batchFile(t.artifacts), 'utf8'))
  expect(batch.summary).toMatchObject({ readings: 0, errors: 0, notRead: 2 })
  expect(batch).toMatchObject({ waited_s: 1800, not_read: ['R-1', 'R-2'] })
  for (const bad of ['-1', 'long', ''])
    await expect(
      rereadCommand(factory, undefined, { since: '2026-12-01', maxWait: bad }, io().io),
    ).rejects.toThrow(/--max-wait: not a number of minutes/)
})

it('--reread skips a reading whose base cannot be told: said on its line and in the summary, compared in none', async () => {
  const { factory } = fake(readings.slice(0, 2), answers)
  const reread = factory.reread
  factory.reread = async (c, classify) =>
    c.reading.run_id === 'R-2'
      ? {
          candidate: c,
          verdict: 'skipped',
          classify: null,
          run_id: null,
          cost_usd: null,
          text: 'the base it read against is not recorded and cannot be told: …',
        }
      : reread(c, classify)
  const t = io()
  await rereadCommand(factory, undefined, { since: '2026-12-01', yes: true }, t.io)
  const text = t.out.join('\n')
  expect(text).toContain(
    'T-2 R-2 at 2aaaaaa: notes → skipped (a human message followed): the base it read against is not recorded and cannot be told: …',
  )
  expect(text).toContain('1 readings read again with review.classify: scenario, $0.25')
  expect(text).toContain(
    'notes  1 readings · a human message followed 1 · of those now concerns 1 (100%)',
  )
  expect(text).toContain('skipped 1 readings: the base they read against cannot be told')
  expect(t.out.at(-1)).toBe(`spent $0.25 on 1 reading; written to ${batchFile(t.artifacts)}`)
  const batch = JSON.parse(readFileSync(batchFile(t.artifacts), 'utf8'))
  expect(batch.summary).toMatchObject({ readings: 1, skipped: 1, errors: 0 })
  expect(batch.readings[1]).toMatchObject({ reading: 'R-2', new: 'skipped' })
})

/** the factory's record of the batches (`factory_costs`), as `Factory.recordReread` keeps it */
function recorded() {
  const dir = mkdtempSync(join(tmpdir(), 'reread-db-'))
  const items = new WorkItems(new Store(join(dir, 'tiller.db'), join(dir, 'artifacts')))
  const record = (spend: RereadSpend) =>
    Factory.prototype.recordReread.call({ items } as unknown as Factory, spend)
  return { items, record }
}

it("--reread records what it spends as the factory's after each reading, and closes the record when done", async () => {
  const { factory, spends } = fake(readings.slice(0, 3), answers)
  const { items, record } = recorded()
  const t = io()
  factory.recordReread = (spend) => {
    spends.push(spend)
    return record(spend)
  }
  await rereadCommand(factory, undefined, { since: '2026-12-01', yes: true }, t.io)
  // made before the first reading, then once per reading, then closed
  expect(spends.map((s) => [s.cost_usd, s.readings, s.finished ?? false])).toEqual([
    [0, 0, false],
    [0.25, 1, false],
    [0.5, 2, false],
    [0.75, 3, false],
    [0.75, 3, true],
  ])
  expect(new Set(spends.slice(1).map((s) => s.id))).toEqual(new Set([1]))
  expect(items.costs.list()).toEqual([
    {
      id: 1,
      kind: 'reread',
      cost_usd: 0.75,
      readings: 3,
      started_at: '2026-12-21T10:00:00.000Z',
      finished_at: expect.any(String),
      artifact: batchFile(t.artifacts),
    },
  ])
  // nothing read: nothing recorded
  const no = io(async () => false)
  await rereadCommand(factory, undefined, { since: '2026-12-01' }, no.io)
  expect(items.costs.list()).toHaveLength(1)
})

it('--reread interrupted keeps what it spent up to then, the record left unfinished', async () => {
  const { factory } = fake(readings.slice(0, 3), answers)
  const { items, record } = recorded()
  factory.recordReread = record
  const reread = factory.reread
  factory.reread = async (c, classify) => {
    if (c.reading.run_id === 'R-3') throw new Error('interrupted')
    return reread(c, classify)
  }
  await expect(
    rereadCommand(factory, undefined, { since: '2026-12-01', yes: true }, io().io),
  ).rejects.toThrow('interrupted')
  expect(items.costs.list()).toMatchObject([
    { kind: 'reread', cost_usd: 0.5, readings: 2, finished_at: null },
  ])
})

it('--reread: a reading cut off by the rate limit adds what it cost, not a reading', async () => {
  const { factory } = limitedFake(1)
  const { items, record } = recorded()
  const spends: RereadSpend[] = []
  factory.recordReread = (spend) => {
    spends.push(spend)
    return record(spend)
  }
  await rereadCommand(
    factory,
    undefined,
    { since: '2026-12-01', yes: true },
    { ...io().io, sleep: async () => {} },
  )
  expect(spends.map((s) => s.readings)).toEqual([0, 0, 1, 1, 2, 2])
  expect(items.costs.list()).toMatchObject([{ cost_usd: 0.5, readings: 2 }])
})

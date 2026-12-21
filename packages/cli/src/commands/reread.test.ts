import type { RereadCandidate, RereadResult } from '@codetiller/core'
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
  const factory: Rereader = {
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
  return { factory, calls, filters }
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

it('--reread says the expected cost first, asks, and prints old against new verdicts', async () => {
  const { factory, calls, filters } = fake(readings, answers)
  const out: string[] = []
  const asked: string[] = []
  await rereadCommand(
    factory,
    undefined,
    { since: '2026-12-01', until: '2026-12-08', repo: 'o/r' },
    {
      log: (s) => out.push(s),
      confirm: async (q) => {
        asked.push(q)
        return true
      },
    },
  )
  expect(filters).toEqual([
    { since: '2026-12-01T00:00:00.000Z', until: '2026-12-08T00:00:00.000Z', repo: 'o/r' },
  ])
  // what they cost when recorded; the one without a cost at the mean of the others (0.4)
  expect(asked).toEqual([
    "6 readings of 6 tasks (3 notes, 3 ok) (2 round readings left out), read again with each task's review.classify: expected cost about $2.40 (what they cost when recorded, 1 of them without a recorded cost). Continue?",
  ])
  expect(calls.map((c) => c.run)).toEqual(['R-1', 'R-2', 'R-3', 'R-4', 'R-5', 'R-6'])
  const text = out.join('\n')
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
})

it('--reread reads nothing when the answer is no, and nothing without --since', async () => {
  const { factory, calls } = fake(readings, answers)
  const out: string[] = []
  await rereadCommand(
    factory,
    'T-1',
    { since: '2026-12-01' },
    { log: (s) => out.push(s), confirm: async () => false },
  )
  expect(calls).toEqual([])
  expect(out).toEqual(['nothing read'])
  await expect(rereadCommand(factory, undefined, {})).rejects.toThrow(/--reread needs --since/)
  await expect(rereadCommand(factory, undefined, { since: 'soon' })).rejects.toThrow(
    /--since: not a date/,
  )
  await expect(
    rereadCommand(factory, undefined, { since: '2026-12-01', classify: 'strict' }),
  ).rejects.toThrow(/--classify must be one of scenario, weight/)
})

it('--reread --yes --json: no question, the classification asked for, JSON only', async () => {
  const { factory, calls, filters } = fake([readings[0] as RereadCandidate], answers)
  const out: string[] = []
  await rereadCommand(
    factory,
    'T-1',
    { since: '2026-12-01', classify: 'weight', yes: true, json: true },
    {
      log: (s) => out.push(s),
      confirm: async () => {
        throw new Error('asked')
      },
    },
  )
  expect(filters).toEqual([{ since: '2026-12-01T00:00:00.000Z', id: 'T-1' }])
  expect(calls).toEqual([{ run: 'R-1', classify: 'weight' }])
  expect(out.length).toBe(1)
  const json = JSON.parse(out[0] as string)
  expect(json.summary.notes).toEqual({
    readings: 1,
    actedOn: 1,
    actedOnNowConcerns: 1,
    otherNowConcerns: 0,
  })
  expect(json.readings[0]).toMatchObject({
    task: 'T-1',
    reading: 'R-1',
    acted_on: true,
    old: 'notes',
    new: 'concerns',
    classify: 'weight',
  })
})

import { expect, it } from 'vitest'
import type { AgentResult } from '../agents/agent.js'
import type { GatewayUsage } from '../sandbox/gateway.js'
import { type ReadRun, type ReadTwiceOptions, readTwice } from './read-twice.js'

type Answer = Partial<AgentResult> & { usage?: Partial<GatewayUsage> }

/** a reading whose runs answer with `answers` in turn; `log` = what happened, in order */
function reading(answers: Answer[], over: Partial<ReadTwiceOptions<ReadRun, unknown>> = {}) {
  const log: string[] = []
  let n = 0
  const options: ReadTwiceOptions<ReadRun, unknown> = {
    read: async () => {
      const { usage, ...agent } = answers[n] as Answer
      const runId = `r${++n}`
      log.push(`read ${runId}`)
      return {
        runId,
        agent: { exit: 'ok', cost_usd: 1, duration_s: 1, ...agent } as AgentResult,
        usage: usage as GatewayUsage | undefined,
      }
    },
    parse: (run) => JSON.parse(run.agent.finalText ?? ''),
    failure: (run, limited) => `agent ${run.agent.exit}${limited ? ' (limit)' : ''}`,
    again: (why, run) => log.push(`again ${run.runId}: ${why}`),
    settle: async (run, report) => {
      log.push(`settle ${run.runId} ${JSON.stringify(report)}`)
    },
    ...over,
  }
  return { log, result: readTwice(options) }
}

const good = { finalText: '{"ok":true}' }
const bad = { finalText: 'no\n  json' }

it('a report that parses is read once', async () => {
  const { log, result } = reading([good])
  const r = await result
  expect(r).toMatchObject({ report: { ok: true }, failed: '', run: { runId: 'r1' } })
  expect(r.limited).toBeUndefined()
  expect(r.agents).toHaveLength(1)
  expect(log).toEqual(['read r1', 'settle r1 {"ok":true}'])
})

it('one that does not parse is read once more, after the first run is settled', async () => {
  const { log, result } = reading([bad, good])
  const r = await result
  expect(r).toMatchObject({ report: { ok: true }, failed: '', run: { runId: 'r2' } })
  // both runs are paid for
  expect(r.agents).toHaveLength(2)
  expect(log).toEqual([
    'read r1',
    // on one line, whatever the parser says
    expect.stringMatching(/^again r1: [^\n]+$/),
    'settle r1 null',
    'read r2',
    'settle r2 {"ok":true}',
  ])
})

it('twice unreadable: no report, why, and no third run', async () => {
  const { log, result } = reading([bad, bad, good])
  const r = await result
  expect(r).toMatchObject({ report: null, run: { runId: 'r2' } })
  expect(r.failed).toMatch(/JSON/)
  expect(r.agents).toHaveLength(2)
  expect(log.filter((l) => l.startsWith('again'))).toHaveLength(1)
})

it('an agent that did not end well is not run again; its answer is not parsed', async () => {
  const { log, result } = reading([{ ...good, exit: 'error' }])
  const r = await result
  expect(r).toMatchObject({ report: null, failed: 'agent error', limited: undefined })
  expect(log).toEqual(['read r1', 'settle r1 null'])
})

it('the rate limit ends the reading, on the first run or the second', async () => {
  const cut: Answer = { exit: 'error', usage: { rate_limited_last: true, retry_after_s: 60 } }
  const first = await reading([cut]).result
  expect(first).toMatchObject({
    report: null,
    failed: 'agent error (limit)',
    limited: { retryAfterS: 60 },
  })
  const second = await reading([bad, cut]).result
  expect(second).toMatchObject({ report: null, limited: { retryAfterS: 60 } })
  expect(second.agents).toHaveLength(2)
  // a reset said as a time is measured from the caller's clock
  const reset: Answer = {
    exit: 'error',
    result_is_error: true,
    finalText: 'Claude AI usage limit reached|1766224800',
  }
  const timed = await reading([reset], { now: () => (1766224800 - 90) * 1000 }).result
  expect(timed.limited).toEqual({ retryAfterS: 90 })
})

it('notAgain: the cost so far decides, once; its reason is in the failure', async () => {
  const asked: (number | null)[] = []
  const spent = reading([bad], {
    notAgain: (cost) => {
      asked.push(cost)
      return 'budget spent'
    },
  })
  const r = await spent.result
  expect(r.failed).toMatch(/JSON.*; not read once more: budget spent$/)
  expect(r.agents).toHaveLength(1)
  expect(spent.log.some((l) => l.startsWith('again'))).toBe(false)

  const left = reading([{ ...bad, cost_usd: null }, bad], {
    notAgain: (cost) => {
      asked.push(cost)
      return undefined
    },
  })
  expect((await left.result).agents).toHaveLength(2)
  // not asked after the second run: there is no third one to hold back
  expect(asked).toEqual([1, null])
})

it('stopped: the answer is not read, and a stop between the runs starts no second one', async () => {
  const at = reading([good], { stopped: () => true })
  expect(await at.result).toMatchObject({ report: null, failed: '' })
  expect(at.log).toEqual(['read r1', 'settle r1 null'])

  let stopped = false
  const between = reading([bad, good], {
    stopped: () => stopped,
    settle: async () => {
      stopped = true
    },
  })
  const r = await between.result
  expect(r).toMatchObject({ report: null, run: { runId: 'r1' } })
  expect(r.agents).toHaveLength(1)
})

it('settle runs when a callback throws, and the error is not taken for an unreadable report', async () => {
  const { log, result } = reading([bad, good], {
    again: () => {
      throw new Error('store closed')
    },
  })
  await expect(result).rejects.toThrow('store closed')
  expect(log).toEqual(['read r1', 'settle r1 null'])
})

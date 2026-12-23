import type { AgentResult } from '../agents/agent.js'
import type { GatewayUsage } from '../sandbox/gateway.js'
import { spentOver } from './launcher.js'
import { rateLimited } from './rate-limit.js'

/** one read-only agent run whose answer the factory parses */
export interface ReadRun {
  runId: string
  agent: AgentResult
  usage: GatewayUsage | undefined
}

export interface ReadTwiceOptions<R extends ReadRun, T> {
  /** one run of the reading agent */
  read(): Promise<R>
  /** the report in the run's answer; throws when it does not parse */
  parse(run: R): T
  /** in words, why there is no report when the agent did not end well */
  failure(run: R, limited: boolean): string
  /** the report did not parse (`why`) and is about to be read once more: say so */
  again(why: string, run: R): void
  /** the task needs no answer any more (cancelled): the run's is not read, and no other one starts */
  stopped?(): boolean
  /**
   * a report that did not parse is not read once more, and why; undefined = it is. `cost_usd` =
   * what the reading cost so far, null = it ran without a recorded cost
   */
  notAgain?(cost_usd: number | null): string | undefined
  /** after each run, whatever came of it (an error too) and before the next one */
  settle?(run: R, report: T | null): Promise<void>
  /** the clock a rate limit's reset is measured from */
  now?(): number
}

export interface ReadTwiceResult<R extends ReadRun, T> {
  /** null = there is none: `limited`, `failed`, or stopped */
  report: T | null
  /** why there is no report; empty when there is one, or when the reading was stopped */
  failed: string
  /** the model API's rate limit ended the reading: how long it asked to wait */
  limited: { retryAfterS?: number } | undefined
  /** the last run: the one whose answer decided */
  run: R
  /** the agent's result of every run: each one's cost counts */
  agents: AgentResult[]
}

/**
 * One reading by a read-only agent (the preflight, the approach, a second or deep reading). A
 * report that does not parse (cut off, malformed JSON) is a fault of the model's output, not a
 * finding about the task: it is read once more before the reading counts as failed. An agent that
 * did not end well, or that the rate limit cut off, is not run again here.
 */
export async function readTwice<R extends ReadRun, T>(
  o: ReadTwiceOptions<R, T>,
): Promise<ReadTwiceResult<R, T>> {
  const agents: AgentResult[] = []
  const once = async (first: boolean) => {
    const run = await o.read()
    agents.push(run.agent)
    const out: ReadTwiceResult<R, T> & { retry?: boolean } = {
      report: null,
      failed: '',
      limited: undefined,
      run,
      agents,
    }
    try {
      if (o.stopped?.()) return out
      out.limited = rateLimited(run.agent, run.usage, o.now?.())
      if (run.agent.exit !== 'ok') {
        out.failed = o.failure(run, out.limited !== undefined)
        return out
      }
      try {
        out.report = o.parse(run)
      } catch (e) {
        out.failed = (e as Error).message.replace(/\s+/g, ' ').slice(0, 300)
        const stop = first ? o.notAgain?.(spentOver(agents).cost_usd) : undefined
        if (stop) out.failed += `; not read once more: ${stop}`
        else if (first) {
          o.again(out.failed, run)
          out.retry = true
        }
      }
      return out
    } finally {
      await o.settle?.(run, out.report)
    }
  }
  const { retry, ...first } = await once(true)
  if (!retry || o.stopped?.()) return first
  return once(false)
}

import type { GatewayUsage, ModelAccess } from '../sandbox/gateway.js'
import type { AgentResult } from './agent.js'

/**
 * A run's result as the trusted side saw it: the cost the gateway counted in place of the
 * agent's own figure, and `budget` when the run ended because the gateway stopped serving it.
 *
 * `ceiling_usd`: the run went through the gateway (ModelAccess.ceiling_usd). When the gateway's
 * count is then missing (its reply did not read, it restarted and forgot the run) the run is
 * charged that ceiling, its whole budget. Not the agent's own figure: the agent writes it, and
 * a run that could lose its count would then choose its cost. Not "unknown": every sum over
 * runs (a task's cost, the review loop's budget) would take it for 0. The budget is the most the
 * gateway let the run spend, so the charge errs high, and `cost_source: budget` says so.
 */
export function accounted(
  agent: AgentResult,
  usage: GatewayUsage | undefined,
  ceiling_usd?: number,
): AgentResult {
  if (!usage) {
    if (ceiling_usd === undefined) return agent
    return {
      ...agent,
      cost_usd: ceiling_usd,
      cost_source: 'budget',
      agent_cost_usd: agent.cost_usd,
    }
  }
  return {
    ...agent,
    exit: usage.budget_hit && agent.exit === 'error' ? 'budget' : agent.exit,
    cost_usd: usage.spent_usd,
    cost_source: 'gateway',
    agent_cost_usd: agent.cost_usd,
  }
}

/**
 * Run the agent on an opened access and close the run at the gateway whatever happens, so its
 * key stops working with the container. Returns the accounted result and the gateway's count.
 */
export async function runAccounted(
  access: ModelAccess,
  run: () => Promise<AgentResult>,
): Promise<{ agent: AgentResult; usage: GatewayUsage | undefined }> {
  let result: AgentResult
  try {
    result = await run()
  } catch (e) {
    await access.close().catch(() => undefined)
    throw e
  }
  const usage = await access.close().catch(() => undefined)
  return { agent: accounted(result, usage, access.ceiling_usd), usage }
}

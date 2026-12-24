import type { GatewayUsage, ModelAccess } from '../sandbox/gateway.js'
import type { AgentResult } from './agent.js'

/**
 * Did the run end because the model API refused the factory's key? Only the gateway can say: it
 * saw who answered 401. The agent's own error text cannot be read for it, since the gateway
 * answers 401 too, for a run it does not know, and Claude Code words both alike. Without the
 * gateway's word (none, or one older than this count) it is an agent error as any other.
 */
export const keyRefused = (
  agent: Pick<AgentResult, 'exit' | 'limit'>,
  usage: GatewayUsage | undefined,
): boolean => agent.exit === 'error' && !agent.limit && usage?.key_refused_last === true

/**
 * A run's result as the trusted side saw it: the cost the gateway counted in place of the
 * agent's own figure, `budget` when the run ended because the gateway stopped serving it, and
 * `key_refused` when it ended on the model API refusing the factory's key.
 *
 * `ceiling_usd`: the run went through the gateway (ModelAccess.ceiling_usd). When the gateway's
 * count is then missing (its reply did not read, it was replaced by a new one that does not know the run) the run is
 * charged that ceiling, its whole budget. Not the agent's own figure: the agent writes it, and
 * a run that could lose its count would then choose its cost. Not "unknown": every sum over
 * runs (a task's cost, the review loop's budget) would take it for 0. The budget is the most the
 * gateway let the run spend, so the charge errs high, and `cost_source: budget` says so.
 */
export function accounted(
  result: AgentResult,
  usage: GatewayUsage | undefined,
  ceiling_usd?: number,
): AgentResult {
  const agent: AgentResult = keyRefused(result, usage)
    ? { ...result, key_refused: usage?.openai ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY' }
    : result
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

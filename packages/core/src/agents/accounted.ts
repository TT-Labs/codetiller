import type { GatewayUsage, ModelAccess } from '../sandbox/gateway.js'
import type { AgentResult } from './agent.js'

/**
 * A run's result as the trusted side saw it: the cost the gateway counted in place of the
 * agent's own figure, and `budget` when the run ended because the gateway stopped serving it.
 */
export function accounted(agent: AgentResult, usage: GatewayUsage | undefined): AgentResult {
  if (!usage) return agent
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
  return { agent: accounted(result, usage), usage }
}

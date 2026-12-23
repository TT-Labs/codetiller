import { expect, it } from 'vitest'
import type { GatewayUsage } from '../sandbox/gateway.js'
import { accounted } from './accounted.js'
import { type AgentResult, agentFailure } from './agent.js'

const LIMITS = { max_turns: 60, timeout_s: 1200, budget_usd: 5 }
const failed = (over: Partial<AgentResult> = {}): AgentResult => ({
  exit: 'error',
  cost_usd: 0,
  cost_source: 'reported',
  duration_s: 1,
  transcript: '',
  finalText: 'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
  result_is_error: true,
  ...over,
})
const usage = (over: Partial<GatewayUsage> = {}): GatewayUsage => ({
  label: 'run',
  budget_usd: 1,
  spent_usd: 0,
  requests: 0,
  refused: 0,
  reasons: {},
  budget_hit: false,
  tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  models: {},
  ...over,
})

it("only the gateway's word says that the model key was refused, never the agent's text", () => {
  const refused = (...a: Parameters<typeof accounted>) => accounted(...a).key_refused !== undefined
  expect(refused(failed({ finalText: 'x' }), usage({ key_refused_last: true }))).toBe(true)
  expect(refused(failed(), usage({ key_refused_last: false }))).toBe(false)
  // a run that ended otherwise did not end on it
  expect(refused(failed({ exit: 'ok' }), usage({ key_refused_last: true }))).toBe(false)
  expect(refused(failed({ limit: 'max_turns' }), usage({ key_refused_last: true }))).toBe(false)
  // A gateway older than the count, a count that was lost, no gateway: Claude Code says the same
  // of the gateway's own 401 (no open run for this key), so the run reads as it did before.
  for (const finalText of [
    'Invalid API key · Fix external API key',
    'Failed to authenticate. API Error: 401 {"type":"error"}',
    'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
  ])
    for (const [count, ceiling] of [[usage()], [undefined, 1], [undefined]] as const) {
      const agent = accounted(failed({ finalText }), count, ceiling)
      expect(agent.key_refused).toBeUndefined()
      expect(agentFailure(agent, LIMITS)).toBe('agent error')
    }
})

it('names the key that was refused: an OpenAI run ends on OPENAI_API_KEY, which doctor does not check', () => {
  const text = (over: Partial<GatewayUsage>) =>
    agentFailure(accounted(failed(), usage({ key_refused_last: true, ...over })), LIMITS)
  expect(text({ openai: true })).toBe(
    "OpenAI refused the factory's OPENAI_API_KEY (401): it is invalid, expired or revoked; replace it at the model gateway",
  )
  expect(text({})).toBe(
    "the model API refused the factory's key (401): it is invalid, expired or revoked; replace it (tiller doctor checks it)",
  )
})

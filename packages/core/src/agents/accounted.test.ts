import { expect, it } from 'vitest'
import type { GatewayUsage } from '../sandbox/gateway.js'
import { accounted } from './accounted.js'
import { type AgentResult, agentFailure } from './agent.js'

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

it("the gateway's count says whether the model key was refused; the agent's text only without one", () => {
  const refused = (...a: Parameters<typeof accounted>) => accounted(...a).key_refused !== undefined
  // counted: whatever the text says
  expect(refused(failed({ finalText: 'x' }), usage({ key_refused_last: true }))).toBe(true)
  expect(refused(failed(), usage({ key_refused_last: false }))).toBe(false)
  // a gateway older than the count, and no gateway: Claude Code's own error
  expect(refused(failed(), usage())).toBe(true)
  expect(refused(failed(), undefined)).toBe(true)
  // the agent's prose is never read for it
  expect(refused(failed({ result_is_error: undefined }), undefined)).toBe(false)
  // a gateway that restarted answers 401 for a run it forgot: that is not the key
  expect(refused(failed(), undefined, 1)).toBe(false)
  expect(
    refused(failed({ finalText: 'API Error: 401 gateway: no open run for this key' }), usage()),
  ).toBe(false)
  // a run that ended otherwise did not end on it
  expect(refused(failed({ exit: 'ok' }), usage({ key_refused_last: true }))).toBe(false)
  expect(refused(failed({ limit: 'max_turns' }), usage({ key_refused_last: true }))).toBe(false)
})

it('names the key that was refused: an OpenAI run ends on OPENAI_API_KEY, which doctor does not check', () => {
  const limits = { max_turns: 60, timeout_s: 1200, budget_usd: 5 }
  const text = (over: Partial<GatewayUsage>) =>
    agentFailure(accounted(failed(), usage({ key_refused_last: true, ...over })), limits)
  expect(text({ openai: true })).toBe(
    "OpenAI refused the factory's OPENAI_API_KEY (401): it is invalid, expired or revoked; replace it at the model gateway",
  )
  expect(text({})).toBe(
    "the model API refused the factory's key (401): it is invalid, expired or revoked; replace it (tiller doctor checks it)",
  )
})

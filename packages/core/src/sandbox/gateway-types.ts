import type { ModelPrice } from './prices.js'

// What the factory and the model gateway (images/gateway) say to each other. The gateway imports
// these as types only: nothing of this package is in its container.

/** What one agent run may do through the gateway. Enforced there, out of the agent's reach. */
export interface RunGrant {
  /** shown in the gateway's log and listings, e.g. `T-9 run 3` */
  label: string
  /** spend after which no further model call of this run is forwarded */
  budget_usd: number
  /** the only models the run may call */
  models: string[]
  /** USD per 1M tokens for each of `models`: what the spend is counted with; empty for a local run */
  prices: Record<string, ModelPrice>
  /**
   * the run's model is served by the local model server (tiller.yaml `factory.local_models`):
   * it costs nothing, and the run may call the gateway's `/local/v1` route only
   */
  local?: boolean
  /** the run's model is OpenAI's: its calls go to the gateway's `/openai/v1` route only */
  openai?: boolean
  /** model calls the run may have at once; absent = 8 */
  max_parallel?: number
  /** after this long the gateway forgets a run nobody closed */
  ttl_s: number
  /**
   * `1h`: the gateway marks every `ephemeral` cache_control of the run's /v1/messages bodies
   * `ttl: '1h'` (tiller.yaml `factory.followup.cache_ttl`, task runs only); absent = the bodies
   * pass as the agent sent them, the model API's 5-minute default
   */
  cache_ttl?: '5m' | '1h'
}

/** The gateway's own count of what a run did: from the model API's answers, not from the agent. */
export interface GatewayUsage {
  label: string
  /** a run on a local model: tokens counted, nothing spent */
  local?: boolean
  /** a run on an OpenAI model: its calls carry the gateway's OPENAI_API_KEY */
  openai?: boolean
  budget_usd: number
  spent_usd: number
  /** answered model calls */
  requests: number
  refused: number
  /** why calls were refused → how often */
  reasons: Record<string, number>
  /** the run reached its budget: calls after that were refused */
  budget_hit: boolean
  /** requests of the run the gateway is serving right now; absent from a gateway older than it */
  in_flight?: number
  /** bytes of those requests' bodies the gateway holds in memory (what its limits count) */
  held_bytes?: number
  /**
   * answers of the model API itself with 429 (its rate limit, not the gateway's own refusals);
   * absent from a gateway older than this count
   */
  rate_limited?: number
  /** the run's last model call was answered with such a 429: the run ended on the rate limit */
  rate_limited_last?: boolean
  /**
   * the `retry-after` (seconds) of the last of those answers; cleared by an answer that succeeds
   * after it
   */
  retry_after_s?: number
  /**
   * answers of the model API (of OpenAI, for an `openai` run) with 401: it refuses the gateway's
   * key; absent from a gateway older
   * than this count
   */
  key_refused?: number
  /** the run's last model call was answered so: the run ended on the refused key */
  key_refused_last?: boolean
  tokens: { input: number; output: number; cache_read: number; cache_write: number }
  models: Record<string, { requests: number; usd: number }>
  /**
   * the cache lifetime the gateway applied to the run's requests: `1h` when it marked them,
   * `5m` when it left them; absent from a gateway older than the setting, which ignores
   * {@link RunGrant.cache_ttl}
   */
  cache_ttl?: '5m' | '1h'
}

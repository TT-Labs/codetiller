import type { ModelGateway } from '../sandbox/gateway.js'
import { PRICES } from '../sandbox/prices.js'

/**
 * What the model API says of the factory's key: it takes it, it refuses it (401), or why that is
 * not known (it did not answer, or answered something else).
 */
export type KeyAnswer = 'accepted' | 'refused' | { unknown: string }

const MODEL_API = 'https://api.anthropic.com'
const TIMEOUT_MS = 15_000

/** the key as the model API takes it: an API key, or a subscription token (as the gateway does) */
const credential = (key: string): Record<string, string> =>
  key.startsWith('sk-ant-oat')
    ? { authorization: `Bearer ${key}`, 'anthropic-beta': 'oauth-2025-04-20' }
    : { 'x-api-key': key }

/** One call that needs the key and costs nothing: the list of models. */
async function ask(
  base: string,
  headers: Record<string, string>,
  fetcher: typeof fetch,
): Promise<KeyAnswer> {
  let res: Response
  let text: string
  try {
    res = await fetcher(`${base}/v1/models?limit=1`, {
      headers: { 'anthropic-version': '2023-06-01', ...headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    text = await res.text()
  } catch (e) {
    const cause = (e as { cause?: { code?: string; message?: string } }).cause
    const why = cause?.code ?? cause?.message ?? (e as Error).message
    return { unknown: `the model API does not answer: ${why}` }
  }
  if (res.ok) return 'accepted'
  let said = ''
  try {
    said = String((JSON.parse(text) as { error?: { message?: unknown } }).error?.message ?? '')
  } catch {}
  // the gateway's own refusal (`gateway: no open run for this key`) says nothing of the real key
  if (res.status === 401 && !said.startsWith('gateway:')) return 'refused'
  return { unknown: `the model API answered ${res.status}${said ? `: ${said.slice(0, 200)}` : ''}` }
}

/** The key the factory itself holds (a docker host). */
export const askWithKey = (key: string, fetcher: typeof fetch = fetch): Promise<KeyAnswer> =>
  ask(MODEL_API, credential(key), fetcher)

/** The key only the gateway holds (Kubernetes): asked through a run opened for this one call. */
export async function askThroughGateway(
  gateway: ModelGateway,
  fetcher: typeof fetch = fetch,
): Promise<KeyAnswer> {
  const [model, price] = Object.entries(PRICES)[0] as [string, (typeof PRICES)[string]]
  const run = await gateway.open({
    label: 'doctor',
    budget_usd: 0.01,
    models: [model],
    prices: { [model]: price },
    ttl_s: 60,
  })
  try {
    const { ANTHROPIC_BASE_URL: base = '', ANTHROPIC_API_KEY: token = '' } = run.env
    return await ask(base, { 'x-api-key': token }, fetcher)
  } finally {
    await run.close().catch(() => undefined)
  }
}

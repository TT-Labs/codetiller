import type { ModelGateway } from '../sandbox/gateway.js'
import { modelApi } from '../sandbox/model-api.js'
import { PRICES } from '../sandbox/prices.js'

/**
 * What the model API says of the factory's key: it takes it, it refuses it (401), there is none
 * (the gateway has no key for it), or why that is not known (it did not answer, or answered
 * something else).
 */
export type KeyAnswer = 'accepted' | 'refused' | 'none' | { unknown: string }

/** the two APIs that take a key of the factory */
type KeyedApi = 'anthropic' | 'openai'

/**
 * Per API: where it is, how the gateway refuses a run on it without a key
 * (images/gateway/gateway-providers.ts), and its route there.
 */
const APIS: Record<KeyedApi, { url: string; noKey: string; route: string; models: string }> = {
  anthropic: {
    url: 'https://api.anthropic.com',
    noKey: 'Anthropic models are not configured',
    route: '',
    models: '/v1/models?limit=1',
  },
  openai: {
    url: 'https://api.openai.com',
    noKey: 'OpenAI models are not configured',
    route: '/openai',
    models: '/v1/models',
  },
}
const TIMEOUT_MS = 15_000

/** text from elsewhere as doctor prints it: one line, no control or invisible characters */
export const plain = (text: string, max = 200) =>
  text
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .trim()
    .slice(0, max)

/** the key as the model API takes it: an API key, or a subscription token (as the gateway does) */
const credential = (key: string, api: KeyedApi): Record<string, string> =>
  api === 'openai'
    ? { authorization: `Bearer ${key}` }
    : key.startsWith('sk-ant-oat')
      ? { authorization: `Bearer ${key}`, 'anthropic-beta': 'oauth-2025-04-20' }
      : { 'x-api-key': key }

/** One call that needs the key and costs nothing: the list of models. */
async function ask(
  url: string,
  headers: Record<string, string>,
  fetcher: typeof fetch,
): Promise<KeyAnswer> {
  let res: Response
  let text: string
  try {
    res = await fetcher(url, {
      headers: { 'anthropic-version': '2023-06-01', ...headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    text = await res.text()
  } catch (e) {
    const cause = (e as { cause?: { code?: string; message?: string } }).cause
    const why = cause?.code ?? cause?.message ?? (e as Error).message
    return { unknown: `the model API does not answer: ${plain(String(why))}` }
  }
  if (res.ok) return 'accepted'
  let error: { type?: unknown; message?: unknown } | undefined
  try {
    error = (JSON.parse(text) as { error?: typeof error } | null)?.error
  } catch {}
  // the gateway's own refusal (`gateway: no open run for this key`) says nothing of the real key
  const own = String(error?.message ?? '').startsWith('gateway:')
  if (res.status === 401 && !own) return 'refused'
  // the status and the kind of error only: the message is the other side's text
  const type = typeof error?.type === 'string' ? plain(error.type, 60) : ''
  return {
    unknown: `the model ${own ? 'gateway' : 'API'} answered ${res.status}${type ? ` (${type})` : ''}`,
  }
}

/** The key the factory itself holds (a docker host). */
export const askWithKey = (
  key: string,
  fetcher: typeof fetch = fetch,
  api: KeyedApi = 'anthropic',
): Promise<KeyAnswer> => ask(`${APIS[api].url}${APIS[api].models}`, credential(key, api), fetcher)

/** The key only the gateway holds (Kubernetes): asked through a run opened for this one call. */
export async function askThroughGateway(
  gateway: ModelGateway,
  fetcher: typeof fetch = fetch,
  api: KeyedApi = 'anthropic',
): Promise<KeyAnswer> {
  const [model, price] = Object.entries(PRICES).find(([m]) => modelApi(m, undefined) === api) as [
    string,
    (typeof PRICES)[string],
  ]
  const run = await gateway
    .open({
      label: 'doctor',
      budget_usd: 0.01,
      models: [model],
      prices: { [model]: price },
      ...(api === 'openai' ? { openai: true } : {}),
      ttl_s: 60,
    })
    .catch((e: unknown) => {
      if (e instanceof Error && e.message.includes(APIS[api].noKey)) return undefined
      throw e
    })
  if (!run) return 'none'
  try {
    const { ANTHROPIC_BASE_URL: base = '', ANTHROPIC_API_KEY: token = '' } = run.env
    return await ask(
      `${base}${APIS[api].route}${APIS[api].models}`,
      { 'x-api-key': token },
      fetcher,
    )
  } finally {
    await run.close().catch(() => undefined)
  }
}

/**
 * The model list of the local model server as the gateway gets it (Kubernetes: the factory has no
 * way to the server itself), asked through a run opened for this one call. Rejects with the reason.
 */
export async function localModelsThroughGateway(
  gateway: ModelGateway,
  models: string[],
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const run = await gateway.open({
    label: 'doctor',
    budget_usd: 0.01,
    models,
    prices: {},
    local: true,
    ttl_s: 60,
  })
  try {
    const { ANTHROPIC_BASE_URL: base = '', ANTHROPIC_API_KEY: token = '' } = run.env
    const res = await fetcher(`${base}/local/v1/models`, {
      headers: { 'x-api-key': token },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status} ${plain(text)}`)
    return text
  } finally {
    await run.close().catch(() => undefined)
  }
}

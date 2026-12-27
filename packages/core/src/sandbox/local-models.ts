import type { Harness } from '../config/config.js'
import { UserError } from '../util/errors.js'

/**
 * tiller.yaml `factory.local_models`: an OpenAI-compatible model server (Ollama, llama.cpp) the
 * gateway forwards `/local/v1/...` to, and the model ids that run on it. A model in `models` is
 * local: it needs no price, costs 0, and its runs may use the local route only.
 */
export interface LocalModels {
  /** the server's OpenAI-compatible base, e.g. `http://host.docker.internal:11434/v1`; no trailing slash */
  url: string
  models: string[]
}

/** What an installation without any model is told: one of these is enough. */
export const NO_MODEL =
  'set ANTHROPIC_API_KEY (.env), or factory.local_models in tiller.yaml for models you run yourself (not with TILLER_EGRESS=direct)'

const fail = (what: string): never => {
  throw new UserError(`tiller.yaml factory.local_models${what}`)
}

/**
 * The base URL of a local model server: http or https, no credentials in it (it is passed on as
 * an environment variable and shown in logs), nothing after the path. Throws on anything else.
 */
export function localModelsUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim())
    return fail(
      '.url: the base URL of an OpenAI-compatible server, e.g. http://host.docker.internal:11434/v1',
    )
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return fail(`.url: ${JSON.stringify(raw.slice(0, 120))} is not a URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return fail(`.url: http or https, not ${url.protocol.replace(/:$/, '')}`)
  if (url.username || url.password)
    return fail('.url: no credentials in the URL (the gateway sends no key to a local server)')
  if (url.search || url.hash) return fail('.url: no query or fragment, a base URL only')
  return url.href.replace(/\/+$/, '')
}

/** tiller.yaml `factory.local_models`; undefined = off. A broken value throws. */
export function localModelsSetting(raw: unknown): LocalModels | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) return fail(': a map with url and models')
  const { url, models, ...rest } = raw as Record<string, unknown>
  const unknown = Object.keys(rest)[0]
  if (unknown !== undefined) return fail(`.${unknown.slice(0, 40)}: unknown (url, models)`)
  const list = models ?? []
  if (!Array.isArray(list) || list.some((m) => typeof m !== 'string' || !m.trim()))
    return fail('.models: a list of model ids, as the server names them')
  return { url: localModelsUrl(url), models: [...new Set(list as string[])] }
}

/** Is `model` served by the local model server? */
export const isLocalModel = (model: string, local: LocalModels | undefined) =>
  Boolean(local?.models.includes(model))

/**
 * Harnesses that speak the Anthropic Messages API only: the gateway refuses that API to a run on
 * a local model, so such a run would fail at its first call.
 */
const ANTHROPIC_ONLY: readonly Harness[] = ['claude-code']

/** Why `harness` cannot run the local model `model`, or undefined when it can (or it is not local). */
export function localModelRefusal(
  model: string,
  harness: Harness,
  local: LocalModels | undefined,
): string | undefined {
  if (!isLocalModel(model, local) || !ANTHROPIC_ONLY.includes(harness)) return undefined
  return `model ${model.slice(0, 80)} runs on the local model server (factory.local_models) and ${harness} speaks the Anthropic API only: choose it for a task whose agent config runs opencode (configs/opencode-local.yaml)`
}

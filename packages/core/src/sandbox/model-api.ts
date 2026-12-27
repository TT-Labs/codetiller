import type { Harness } from '../config/config.js'
import { isLocalModel, type LocalModels } from './local-models.js'

/** The model APIs the gateway serves, each on a route of its own; a run may use the one of its model. */
export type ModelApi = 'anthropic' | 'openai' | 'local'

/** how OpenAI names its models: gpt-6.2-sol, o3, chatgpt-…, codex-… */
const OPENAI_MODEL = /^(gpt-|o\d|chatgpt-|codex-)/

/**
 * The API a model is served by: the local server for a model listed for it (whatever its name:
 * `gpt-oss:20b` is one), OpenAI for a name of OpenAI's, else Anthropic.
 */
export function modelApi(model: string, local: LocalModels | undefined): ModelApi {
  if (isLocalModel(model, local)) return 'local'
  return OPENAI_MODEL.test(model) ? 'openai' : 'anthropic'
}

/** the APIs an agent speaks: the gateway refuses every other one to its run */
const SPEAKS: Record<Harness, readonly ModelApi[]> = {
  'claude-code': ['anthropic'],
  codex: ['openai'],
  opencode: ['anthropic', 'openai', 'local'],
}

const WHERE: Record<ModelApi, string> = {
  anthropic: 'on the Anthropic API',
  openai: 'on the OpenAI API',
  local: 'on the local model server (factory.local_models)',
}

/**
 * Why `harness` cannot run `model`, or undefined when it can: such a run would fail at its first
 * call. Said before anything is queued or started.
 */
export function modelRefusal(
  model: string,
  harness: Harness,
  local: LocalModels | undefined,
): string | undefined {
  const api = modelApi(model, local)
  if (SPEAKS[harness].includes(api)) return undefined
  return `model ${model.slice(0, 80)} runs ${WHERE[api]} and ${harness} speaks the ${harness === 'codex' ? 'OpenAI' : 'Anthropic'} API only: choose it for a task whose agent config runs opencode`
}

/** The key of the API, as the factory's environment names it; a local model needs none. */
export const API_KEY = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY' } as const

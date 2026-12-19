import { expect, it } from 'vitest'
import type { Config } from '../config/config.js'
import { grantFor, type ModelGateway, modelAccess, type RunGrant } from './gateway.js'
import { localModelsSetting } from './local-models.js'
import { PRICES } from './prices.js'

const local = { url: 'http://host.docker.internal:11434/v1', models: ['qwen3-coder:30b'] }
// a harness that speaks the OpenAI-compatible API; claude-code cannot run a local model
const config = (model: string, harness: Config['harness'] = 'codex'): Config => ({
  name: 'c',
  harness,
  model,
  skills: [],
  prompt_template: 'p',
  limits: { max_turns: 10, timeout_s: 600, budget_usd: 2 },
})

it('factory.local_models: an http(s) base URL without credentials, and the models it runs', () => {
  expect(localModelsSetting(undefined)).toBeUndefined()
  expect(localModelsSetting(null)).toBeUndefined()
  expect(
    localModelsSetting({ url: 'http://host.docker.internal:11434/v1/', models: ['a', 'b', 'a'] }),
  ).toEqual({ url: 'http://host.docker.internal:11434/v1', models: ['a', 'b'] })
  expect(localModelsSetting({ url: 'https://llm.internal/v1' })).toEqual({
    url: 'https://llm.internal/v1',
    models: [],
  })
  for (const [raw, why] of [
    [{ models: ['a'] }, 'factory.local_models.url: the base URL'],
    [{ url: 'host:11434/v1' }, 'factory.local_models.url: http or https, not host'],
    [{ url: 'not a url' }, 'is not a URL'],
    [{ url: 'file:///etc/passwd' }, 'http or https, not file'],
    [{ url: 'http://user:secret@h:11434/v1' }, 'no credentials in the URL'],
    [{ url: 'http://h:11434/v1?key=x' }, 'no query or fragment'],
    [{ url: 'http://h/v1', models: 'a' }, 'factory.local_models.models: a list of model ids'],
    [{ url: 'http://h/v1', models: [''] }, 'a list of model ids'],
    [{ url: 'http://h/v1', key: 'x' }, 'factory.local_models.key: unknown'],
    ['http://h/v1', 'a map with url and models'],
  ] as const)
    expect(() => localModelsSetting(raw)).toThrow(why)
})

it('a model of the local list needs no price: its grant is local and free', () => {
  expect(grantFor('T-1 run 1', config('qwen3-coder:30b'), PRICES, local)).toEqual({
    label: 'T-1 run 1',
    budget_usd: 2,
    models: ['qwen3-coder:30b'],
    prices: {},
    local: true,
    ttl_s: 1200,
  })
  // any other model keeps the rule: a price, and no local route
  const sonnet = grantFor('x', config('claude-sonnet-5-5'), PRICES, local)
  expect(sonnet.local).toBeUndefined()
  expect(sonnet.prices).toEqual({ 'claude-sonnet-5-5': PRICES['claude-sonnet-5-5'] })
  // without the setting a local model is a model without a price
  expect(() => grantFor('x', config('qwen3-coder:30b'), PRICES)).toThrow(
    'no price for model qwen3-coder:30b',
  )
  expect(() => grantFor('x', config('llama3:8b'), PRICES, local)).toThrow(
    'or under factory.local_models.models',
  )
  // Claude Code calls /v1/messages, which a local run may not: refused before the gateway is asked
  expect(() => grantFor('x', config('qwen3-coder:30b', 'claude-code'), PRICES, local)).toThrow(
    'model qwen3-coder:30b runs on the local model server (factory.local_models) and claude-code speaks the Anthropic API only',
  )
  expect(grantFor('x', config('claude-sonnet-5-5', 'claude-code'), PRICES, local).local).toBe(
    undefined,
  )
})

it('the gateway is asked for a local run when the model is local', async () => {
  const grants: RunGrant[] = []
  const gateway: ModelGateway = {
    open: async (grant) => {
      grants.push(grant)
      return { network: 'n', env: {}, close: async () => undefined }
    },
    stop: async () => {},
  }
  await modelAccess({}, gateway, {
    label: 'l',
    config: config('qwen3-coder:30b'),
    localModels: local,
  })
  expect(grants[0]).toMatchObject({ local: true, prices: {} })
})

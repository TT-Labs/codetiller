import { expect, it } from 'vitest'
import type { Config } from '../config/config.js'
import { DockerGateway, grantFor, type ModelGateway, modelAccess } from './gateway.js'
import { modelApi, modelRefusal } from './model-api.js'
import { PRICES, priceFor } from './prices.js'

const local = { url: 'http://h/v1', models: ['gpt-oss:20b'] }
const config = (model: string, harness = 'opencode') =>
  ({ harness, model, limits: { max_turns: 1, timeout_s: 600, budget_usd: 2 } }) as Config

it('tells the API of a model: listed as local, a name of OpenAI, else Anthropic', () => {
  expect(modelApi('gpt-oss:20b', local)).toBe('local')
  for (const m of ['gpt-6.2-sol', 'o3', 'chatgpt-x', 'codex-mini'])
    expect([m, modelApi(m, local)]).toEqual([m, 'openai'])
  for (const m of ['claude-sonnet-5-5', 'opus', 'olmo'])
    expect([m, modelApi(m, undefined)]).toEqual([m, 'anthropic'])
})

it('a harness is refused a model whose API it does not speak', () => {
  const ok = (m: string, h: Config['harness']) => modelRefusal(m, h, local) === undefined
  expect(['claude-sonnet-5-5', 'gpt-6.2-sol', 'gpt-oss:20b'].map((m) => ok(m, 'opencode'))).toEqual(
    [true, true, true],
  )
  expect(
    ['claude-sonnet-5-5', 'gpt-6.2-sol', 'gpt-oss:20b'].map((m) => ok(m, 'claude-code')),
  ).toEqual([true, false, false])
  expect(['claude-sonnet-5-5', 'gpt-6.2-sol', 'gpt-oss:20b'].map((m) => ok(m, 'codex'))).toEqual([
    false,
    true,
    false,
  ])
})

it('a run on an OpenAI model is opened as one, with its price and without the Anthropic cache', () => {
  const grant = grantFor('x', config('gpt-6.2-sol'), PRICES, local, '1h')
  expect(grant).toMatchObject({ openai: true, prices: { 'gpt-6.2-sol': PRICES['gpt-6.2-sol'] } })
  expect(grant).not.toHaveProperty('cache_ttl')
  const claude = grantFor('x', config('claude-sonnet-5-5'), PRICES, local, '1h')
  expect(claude).toMatchObject({ cache_ttl: '1h' })
  expect(claude).not.toHaveProperty('openai')
  expect(priceFor('gpt-6.2-sol-2026-10-01')).toEqual(PRICES['gpt-6.2-sol'])
  expect(PRICES['gpt-6.2-sol']).toEqual({
    input: 2,
    output: 10,
    cache_read: 0.1,
    cache_write_5m: 2.5,
    cache_write_1h: 5,
    long: {
      over: 272_000,
      input: 4,
      output: 15,
      cache_read: 0.2,
      cache_write_5m: 5,
      cache_write_1h: 10,
    },
  })
})

it('the agent is told the API of its model', async () => {
  const gateway: ModelGateway = {
    open: async () => ({ network: 'n', env: { A: '1' }, close: async () => undefined }),
    stop: async () => {},
  }
  const access = await modelAccess({}, gateway, { label: 'l', config: config('gpt-6.2-sol') })
  expect(access.env).toEqual({ A: '1', TILLER_MODEL_API: 'openai' })
})

it('a run on an API without a key is refused before a container starts; keys are never in argv', async () => {
  const calls: { args: string[]; env?: Record<string, string> }[] = []
  const gateway = (keys: { key: string; openaiKey?: string }) =>
    new DockerGateway({
      ...keys,
      script: new URL('../../../../images/gateway/gateway.ts', import.meta.url).pathname,
      docker: async (args, env) => {
        calls.push({ args, env })
        throw new Error('no docker')
      },
    })
  const gpt = grantFor('x', config('gpt-6.2-sol'))
  await expect(gateway({ key: 'k' }).open(gpt)).rejects.toThrow('OPENAI_API_KEY is not set')
  await expect(
    gateway({ key: '', openaiKey: 'o' }).open(grantFor('x', config('claude-sonnet-5-5'))),
  ).rejects.toThrow('ANTHROPIC_API_KEY is not set')
  expect(calls).toEqual([])
  await expect(gateway({ key: '', openaiKey: 'sk-secret' }).open(gpt)).rejects.toThrow('no docker')
  expect(calls.length).toBeGreaterThan(0)
  expect(JSON.stringify(calls.map((c) => c.args))).not.toContain('sk-secret')
})

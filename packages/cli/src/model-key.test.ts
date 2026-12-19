import { parseEnv } from 'node:util'
import { expect, it } from 'vitest'
import { modelKeyStatus, SUBSCRIPTION_NOTE, useSubscriptionToken } from './model-key.js'

/** The environment of a clone whose .env holds `dotenv`, as dotenv.ts leaves it. */
function clone(dotenv: string, real: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  // process.loadEnvFile: the real environment wins
  const env: NodeJS.ProcessEnv = { ...(parseEnv(dotenv) as NodeJS.ProcessEnv), ...real }
  useSubscriptionToken(env)
  return env
}

it('names a subscription token in a clone .env as such, whatever its prefix', () => {
  for (const token of ['sk-ant-oat01-abc', 'some-future-token-format']) {
    const env = clone(`CLAUDE_CODE_OAUTH_TOKEN=${token}\n`)
    expect(env.ANTHROPIC_API_KEY).toBe(token)
    expect(env.TILLER_MODEL_KEY_SOURCE).toBe('subscription')
    expect(modelKeyStatus(env)).toBe(SUBSCRIPTION_NOTE)
  }
})

it('names a subscription token passed as ANTHROPIC_API_KEY by its prefix', () => {
  expect(modelKeyStatus({ ANTHROPIC_API_KEY: 'sk-ant-oat01-abc' })).toBe(SUBSCRIPTION_NOTE)
})

it('prefers an API key over a subscription token', () => {
  const env = clone('ANTHROPIC_API_KEY=sk-ant-api03-x\nCLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-y\n')
  expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-api03-x')
  expect(env.TILLER_MODEL_KEY_SOURCE).toBeUndefined()
  expect(modelKeyStatus(env)).toBe(true)
})

it('reports a missing key', () => {
  expect(modelKeyStatus(clone(''))).toBe(false)
})

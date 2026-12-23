import { expect, it } from 'vitest'
import type { ModelGateway, RunGrant } from '../sandbox/gateway.js'
import { askThroughGateway, askWithKey } from './model-key.js'

const answering = (status: number, body: unknown = {}) => {
  const calls: { url: string; headers: Record<string, string> }[] = []
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> })
    return new Response(JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { calls, fetcher }
}

it('asks the model API for its models with the key: accepted, refused, or not known', async () => {
  const ok = answering(200)
  expect(await askWithKey('sk-ant-api', ok.fetcher)).toBe('accepted')
  expect(ok.calls[0]?.url).toBe('https://api.anthropic.com/v1/models?limit=1')
  expect(ok.calls[0]?.headers).toMatchObject({ 'x-api-key': 'sk-ant-api' })
  // a subscription token goes as the gateway sends it
  await askWithKey('sk-ant-oat01', ok.fetcher)
  expect(ok.calls[1]?.headers).toMatchObject({
    authorization: 'Bearer sk-ant-oat01',
    'anthropic-beta': 'oauth-2025-04-20',
  })
  expect(ok.calls[1]?.headers).not.toHaveProperty('x-api-key')

  const said = (message: string) => ({ type: 'error', error: { message } })
  expect(await askWithKey('k', answering(401, said('invalid x-api-key')).fetcher)).toBe('refused')
  expect(await askWithKey('k', answering(529, said('Overloaded')).fetcher)).toEqual({
    unknown: 'the model API answered 529: Overloaded',
  })
  const down = (async () => {
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } })
  }) as unknown as typeof fetch
  expect(await askWithKey('k', down)).toEqual({
    unknown: 'the model API does not answer: ENOTFOUND',
  })
})

it('a key only the gateway holds is asked through a run of its own, closed after', async () => {
  const grants: RunGrant[] = []
  let closed = 0
  const gateway: ModelGateway = {
    open: async (grant) => {
      grants.push(grant)
      return {
        network: 'n',
        env: { ANTHROPIC_BASE_URL: 'http://10.0.0.9:8080', ANTHROPIC_API_KEY: 'tiller-run-1' },
        close: async () => {
          closed++
          return undefined
        },
      }
    },
    stop: async () => {},
  }
  const dead = answering(401, { error: { message: 'invalid x-api-key' } })
  expect(await askThroughGateway(gateway, dead.fetcher)).toBe('refused')
  expect(dead.calls[0]).toMatchObject({
    url: 'http://10.0.0.9:8080/v1/models?limit=1',
    headers: { 'x-api-key': 'tiller-run-1' },
  })
  expect(grants[0]?.label).toBe('doctor')
  // the gateway's own 401 says nothing of the key it holds
  const own = answering(401, { error: { message: 'gateway: no open run for this key' } })
  expect(await askThroughGateway(gateway, own.fetcher)).toEqual({
    unknown: 'the model API answered 401: gateway: no open run for this key',
  })
  expect(closed).toBe(2)
})

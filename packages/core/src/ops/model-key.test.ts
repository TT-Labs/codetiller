import { expect, it } from 'vitest'
import type { ModelGateway, RunGrant } from '../sandbox/gateway.js'
import { askThroughGateway, askWithKey, localModelsThroughGateway } from './model-key.js'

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

  const said = (message: string, type?: string) => ({ type: 'error', error: { type, message } })
  expect(await askWithKey('k', answering(401, said('invalid x-api-key')).fetcher)).toBe('refused')
  expect(await askWithKey('k', answering(529, said('Overloaded')).fetcher)).toEqual({
    unknown: 'the model API answered 529',
  })
  // the status and the error type, never the message; nothing that moves a terminal's cursor
  const hostile = said('org acme-secret is disabled', 'permission\u001b[2J_error\r\nok\u202e')
  expect(await askWithKey('k', answering(403, hostile).fetcher)).toEqual({
    unknown: 'the model API answered 403 (permission [2J_error ok)',
  })
  for (const odd of ['<html>', null, { error: 'text' }, { error: { type: { a: 1 } } }])
    expect(await askWithKey('k', answering(500, odd).fetcher)).toEqual({
      unknown: 'the model API answered 500',
    })
  const down = (async () => {
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } })
  }) as unknown as typeof fetch
  expect(await askWithKey('k', down)).toEqual({
    unknown: 'the model API does not answer: ENOTFOUND',
  })
  const reset = (async () => {
    throw new Error('reset\u0007\u001b]0;title\nby peer')
  }) as unknown as typeof fetch
  expect(await askWithKey('k', reset)).toEqual({
    unknown: 'the model API does not answer: reset ]0;title by peer',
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
    unknown: 'the model gateway answered 401',
  })
  expect(closed).toBe(2)
})

it('a gateway without a key says so, and lists the local models of its server', async () => {
  const refuses: ModelGateway = {
    open: async (grant) => {
      if (!grant.local)
        throw new Error(
          'model gateway POST /admin/runs: 400 {"error":"Anthropic models are not configured (ANTHROPIC_API_KEY)"}',
        )
      return {
        network: 'n',
        env: { ANTHROPIC_BASE_URL: 'http://10.0.0.9:8080', ANTHROPIC_API_KEY: 'tiller-run-1' },
        close: async () => undefined,
      }
    },
    stop: async () => {},
  }
  expect(await askThroughGateway(refuses)).toBe('none')
  const list = answering(200, { data: [{ id: 'm' }] })
  expect(await localModelsThroughGateway(refuses, ['m'], list.fetcher)).toBe(
    '{"data":[{"id":"m"}]}',
  )
  expect(list.calls[0]).toMatchObject({
    url: 'http://10.0.0.9:8080/local/v1/models',
    headers: { 'x-api-key': 'tiller-run-1' },
  })
  const down = answering(502, { error: { message: 'upstream error: ECONNREFUSED' } })
  await expect(localModelsThroughGateway(refuses, ['m'], down.fetcher)).rejects.toThrow(
    /HTTP 502 .*ECONNREFUSED/,
  )
  // another refusal is not an answer about the key
  const broken = { ...refuses, open: () => Promise.reject(new Error('ECONNREFUSED')) }
  await expect(askThroughGateway(broken)).rejects.toThrow('ECONNREFUSED')
})

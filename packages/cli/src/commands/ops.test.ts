import { type Config, UserError } from '@codetiller/core'
import { expect, it } from 'vitest'
import { olderServices, probedConfig, secretPlace, uiPort, uiSite } from './ops.js'

it('`tiller ui --url` and `--port` that cannot be one are user errors, said before anything starts', () => {
  expect(uiSite(undefined)).toBeUndefined()
  expect(uiSite('https://tiller.example.com/')?.host).toBe('tiller.example.com')
  expect(uiSite('http://10.0.0.5:8080')?.origin).toBe('http://10.0.0.5:8080')
  for (const bad of ['tiller.example.com', 'localhost:4317', '', 'ftp://x'])
    expect(() => uiSite(bad)).toThrow(UserError)
  expect(uiPort('4317')).toBe(4317)
  for (const bad of ['', 'http', '-1', '70000', '43.17'])
    expect(() => uiPort(bad)).toThrow(UserError)
})

it('on Kubernetes a credential goes into its Secret, and the pod that reads it is restarted', () => {
  expect(secretPlace('TILLER_GITHUB_TOKEN', 'tiller')).toBe(
    `the Secret tiller-secrets: kubectl -n tiller patch secret tiller-secrets --type merge -p '{"stringData":{"TILLER_GITHUB_TOKEN":"..."}}' && kubectl -n tiller rollout restart deploy/tiller`,
  )
  // the model key is the gateway's alone
  expect(secretPlace('ANTHROPIC_API_KEY', 'ns')).toMatch(/-n ns .*restart deploy\/tiller-gateway$/)
  expect(secretPlace('TILLER_GITHUB_APP_ID', 'ns')).toContain('the Secret tiller-github-app')
})

it('`tiller gateway stop` names the containers of an older release that are there, by name and label', async () => {
  const asked: string[] = []
  const docker = (there: string[]) => async (args: string[]) => {
    asked.push(args.join(' '))
    return there.filter((n) => args.includes(`name=^/?${n}$`)).join('\n')
  }
  expect(await olderServices(docker([]))).toEqual([])
  expect(await olderServices(docker(['tiller-gateway']))).toEqual(['tiller-gateway'])
  expect(await olderServices(docker(['tiller-registry', 'tiller-gateway']))).toEqual([
    'tiller-gateway',
    'tiller-registry',
  ])
  expect(asked.every((a) => a.startsWith('ps -a ') && a.includes('label=tiller.'))).toBe(true)
  expect(await olderServices(() => Promise.reject(new Error('no docker')))).toEqual([])
})

it('`tiller audit` opens its runs on a model there is a key for, or a local one', () => {
  const config = { model: 'claude-sonnet-5-5', harness: 'claude-code' } as Config
  const local = { url: 'http://h/v1', models: ['m', 'n'] }
  const none = { anthropic: false, openai: false }
  expect(probedConfig(config, { anthropic: true, openai: false }, local)).toBe(config)
  expect(probedConfig(config, none, local)).toEqual({ model: 'm', harness: 'opencode' })
  const own = { model: 'n', harness: 'opencode' } as Config
  expect(probedConfig(own, none, local)).toBe(own)
  expect(probedConfig(config, none, undefined)).toBe(config)
  expect(probedConfig(config, { anthropic: false, openai: true })).toEqual({
    model: 'gpt-6-luna',
    harness: 'opencode',
  })
  const gpt = { model: 'gpt-6.2-sol', harness: 'opencode' } as Config
  expect(probedConfig(gpt, { anthropic: true, openai: true }, local)).toBe(gpt)
})

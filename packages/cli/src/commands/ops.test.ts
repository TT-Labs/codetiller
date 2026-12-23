import { UserError } from '@codetiller/core'
import { expect, it } from 'vitest'
import { olderServices, secretPlace, uiPort, uiSite } from './ops.js'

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

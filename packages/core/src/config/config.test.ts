import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { type Config, configHash, loadConfig, mergeConfig } from './config.js'

const base: Config = {
  name: 'c0',
  harness: 'claude-code',
  model: 'claude-sonnet-5-5',
  skills: [],
  prompt_template: 'prompts/default.md',
  limits: { max_turns: 60, timeout_s: 1200, budget_usd: 5 },
}

describe('config', () => {
  it('merges extends, child wins, limits deep-merged', () => {
    const merged = mergeConfig(base, { name: 'c1', skills: ['hono@1'], limits: { budget_usd: 3 } })
    expect(merged.name).toBe('c1')
    expect(merged.skills).toEqual(['hono@1'])
    expect(merged.limits).toEqual({ max_turns: 60, timeout_s: 1200, budget_usd: 3 })
  })

  it('hash ignores name, depends on prompt text', () => {
    expect(configHash(base, 'p')).toBe(configHash({ ...base, name: 'other' }, 'p'))
    expect(configHash(base, 'p')).not.toBe(configHash(base, 'q'))
  })

  it('repo_map: absent keeps the hash it had; the shipped repo-map config is default plus the map', async () => {
    // pinned: configs without the setting keep their ids (and their runs stay comparable)
    expect(configHash(base, 'p')).toBe('674b61165d6fa9d6')
    expect(configHash({ ...base, repo_map: true }, 'p')).not.toBe(configHash(base, 'p'))
    expect(configHash({ ...base, repo_map: false }, 'p')).not.toBe(configHash(base, 'p'))
    const dir = fileURLToPath(new URL('../../../../defaults/configs/', import.meta.url))
    const plain = await loadConfig(`${dir}default.yaml`)
    const mapped = await loadConfig(`${dir}repo-map.yaml`)
    expect(plain.repo_map).toBeUndefined()
    expect(mapped).toEqual({ ...plain, name: 'repo-map', repo_map: true })
  })
})

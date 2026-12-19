import { expect, it } from 'vitest'
import { Models, modelsByHarness } from './models.js'

it('factory.models: a list per harness, or the older flat list read as claude-code', () => {
  expect(modelsByHarness(undefined)).toEqual({})
  expect(modelsByHarness(['claude-sonnet-5-5', 'claude-opus-5-5'])).toEqual({
    'claude-code': ['claude-sonnet-5-5', 'claude-opus-5-5'],
  })
  expect(modelsByHarness({ 'claude-code': ['claude-sonnet-5-5'], codex: ['gpt-x'] })).toEqual({
    'claude-code': ['claude-sonnet-5-5'],
    codex: ['gpt-x'],
  })
  expect(modelsByHarness({ codex: null })).toEqual({ codex: [] })
  expect(modelsByHarness({ opencode: ['qwen3-coder:30b'] })).toEqual({
    opencode: ['qwen3-coder:30b'],
  })
  expect(() => modelsByHarness({ aider: ['x'] })).toThrow(
    'factory.models.aider: not a harness (claude-code, codex, opencode)',
  )
  expect(() => modelsByHarness({ codex: 'gpt-x' })).toThrow(
    'factory.models.codex must be a list of strings',
  )
  expect(() => modelsByHarness([1])).toThrow('factory.models must be a list of strings')
  expect(() => modelsByHarness('claude-sonnet-5-5')).toThrow('a list, or a list per harness')
})

it('a model of the local model server may be chosen without a price; others still need one', () => {
  const price = { input: 1, output: 2, cache_read: 0.1, cache_write_5m: 1.25, cache_write_1h: 2 }
  const models = new Models({
    items: undefined as never,
    models: {
      'claude-code': ['priced', 'unpriced', 'qwen3-coder:30b'],
      opencode: ['qwen3-coder:30b'],
    },
    prices: { priced: price },
    localModels: { url: 'http://host.docker.internal:11434/v1', models: ['qwen3-coder:30b'] },
  })
  expect(() => models.check('priced', 'claude-code')).not.toThrow()
  expect(() => models.check('qwen3-coder:30b', 'opencode')).not.toThrow()
  // Claude Code speaks the Anthropic API only: a local model there would fail at its first call
  expect(() => models.check('qwen3-coder:30b', 'claude-code')).toThrow(
    'model qwen3-coder:30b runs on the local model server (factory.local_models) and claude-code speaks the Anthropic API only',
  )
  expect(() => models.check('unpriced', 'claude-code')).toThrow(
    'model unpriced has no price: add it under prices in tiller.yaml, or under factory.local_models.models',
  )
})

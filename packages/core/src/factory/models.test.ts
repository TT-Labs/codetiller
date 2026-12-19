import { expect, it } from 'vitest'
import { modelsByHarness } from './models.js'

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

import { expect, it } from 'vitest'
import {
  describeRunLimits,
  modelLimitsSetting,
  runLimitSources,
  runLimits,
} from './model-limits.js'

const config = { limits: { max_turns: 150, timeout_s: 1800, budget_usd: 5 } }

it('reads factory.model_limits; a broken entry is an error naming the model and the key', () => {
  expect(modelLimitsSetting(undefined)).toEqual({})
  expect(modelLimitsSetting(null)).toEqual({})
  expect(
    modelLimitsSetting({
      'claude-haiku-5-5': { max_files: 5, max_concepts: 2, max_turns: 60, budget_usd: 2 },
      'claude-opus-5-5': null,
    }),
  ).toEqual({
    'claude-haiku-5-5': { max_files: 5, max_concepts: 2, max_turns: 60, budget_usd: 2 },
    'claude-opus-5-5': {},
  })
  expect(() => modelLimitsSetting(['claude-opus-5-5'])).toThrow(/factory\.model_limits: a map/)
  expect(() => modelLimitsSetting({ 'claude-opus-5-5': { max_files: 0 } })).toThrow(
    /factory\.model_limits\.claude-opus-5-5\.max_files/,
  )
  // a typo is not silently ignored
  expect(() => modelLimitsSetting({ m: { max_turn: 10 } })).toThrow(/factory\.model_limits\.m/)
})

it('run limits: the model entry over the agent config, field by field', () => {
  expect(runLimits(config, { max_turns: 200, budget_usd: 10, max_files: 20 })).toEqual({
    max_turns: 200,
    timeout_s: 1800,
    budget_usd: 10,
  })
  expect(runLimitSources({ max_turns: 200, budget_usd: 10, max_files: 20 })).toEqual({
    max_turns: 'model',
    timeout_s: 'config',
    budget_usd: 'model',
  })
  // a model without an entry keeps the config's limits; size-only entries leave them alone
  expect(runLimits(config, undefined)).toEqual(config.limits)
  expect(runLimits(config, { max_files: 5 })).toEqual(config.limits)
  expect(runLimitSources(undefined)).toEqual({
    max_turns: 'config',
    timeout_s: 'config',
    budget_usd: 'config',
  })
})

it('describes run limits with their sources, and without for older manifests', () => {
  expect(
    describeRunLimits(
      { max_turns: 200, timeout_s: 1800, budget_usd: 10 },
      { max_turns: 'model', timeout_s: 'config', budget_usd: 'model' },
    ),
  ).toBe('200 turns (model) · 1800 s (config) · $10.00 (model)')
  expect(describeRunLimits(config.limits)).toBe('150 turns · 1800 s · $5.00')
})

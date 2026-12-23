import { UserError } from '@codetiller/core'
import { Command } from 'commander'
import { expect, it } from 'vitest'
import { register as benchmark } from './benchmark.js'
import { register as compare } from './compare.js'
import { register as dataset } from './dataset.js'
import { register as improve } from './improve.js'
import { amountOption, countOption } from './number-option.js'

/** what the command says; every one of these stops before it reads a file or opens the store */
const refusal = async (...args: string[]) => {
  const p = new Command('tiller').exitOverride()
  for (const register of [benchmark, compare, dataset, improve]) register(p)
  const e = await p.parseAsync(args, { from: 'user' }).then(
    () => undefined,
    (x) => x,
  )
  expect(e).toBeInstanceOf(UserError)
  return (e as Error).message
}

it('reads an amount and a count, and refuses what is none', () => {
  expect(amountOption('--budget', '2.5')).toBe(2.5)
  expect(countOption('--repeats', '3')).toBe(3)
  for (const bad of ['$5', '5usd', '5,5', '', ' ', '0', '-1', 'Infinity'])
    expect(() => amountOption('--budget', bad)).toThrow(`--budget: not an amount above 0: ${bad}`)
  for (const bad of ['1.5', '0', '-1', 'two', ''])
    expect(() => countOption('--repeats', bad)).toThrow(
      `--repeats: not a whole number above 0: ${bad}`,
    )
})

const BENCHMARK = ['benchmark', '--dataset', 'no-such', '--config', 'no-such']

it.each(['$5', '5usd', '5,5'])('benchmark --budget %s is refused, not a cap of NaN', async (v) => {
  expect(await refusal(...BENCHMARK, '--budget', v)).toBe(`--budget: not an amount above 0: ${v}`)
})

const COUNT = 'not a whole number above 0'
const IMPROVE = ['improve', '--benchmark', 'b', '--dataset', 'no-such', '--skill', 's']
it.each([
  [[...BENCHMARK, '--repeats', '1.5'], `--repeats: ${COUNT}: 1.5`],
  [[...BENCHMARK, '--concurrency', 'x'], `--concurrency: ${COUNT}: x`],
  [['dataset', 'mine', 'no-such', '--repo', 'o/r', '--limit', 'x'], `--limit: ${COUNT}: x`],
  [['dataset', 'infer', 'no-such', '--repeats', '0'], `--repeats: ${COUNT}: 0`],
  [['dataset', 'validate', 'no-such', '--repeats', 'x'], `--repeats: ${COUNT}: x`],
  [['dataset', 'split', 'no-such', '--holdout', '40%'], '--holdout: not a ratio from 0 to 1: 40%'],
  [['dataset', 'split', 'no-such', '--holdout', '40'], '--holdout: not a ratio from 0 to 1: 40'],
  [['dataset', 'split', 'no-such', '--seed', 'x'], '--seed: not a whole number: x'],
  [[...IMPROVE, '--max-words', 'x'], `--max-words: ${COUNT}: x`],
  [['noise', '--dataset', 'no-such', '--delta', '5pp'], '--delta: not a number above 0: 5pp'],
])('%j is refused in one line', async (args, message) => {
  expect(await refusal(...args)).toBe(message)
})

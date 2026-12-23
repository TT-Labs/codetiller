import { UserError } from '@codetiller/core'
import { Command } from 'commander'
import { afterEach, expect, it, vi } from 'vitest'
import { registerRepo } from './repo.js'

/** the factory the commands open: set per test */
const env = vi.hoisted(() => ({ factory: undefined as unknown }))
vi.mock('../env.js', async (original) => ({
  ...(await original<typeof import('../env.js')>()),
  withFactory: async (fn: (f: unknown) => unknown) => fn(env.factory),
}))

afterEach(() => vi.restoreAllMocks())

const tiller = (...args: string[]) => {
  const p = new Command('tiller').exitOverride()
  registerRepo(p)
  return p.parseAsync(['repo', ...args], { from: 'user' })
}

it('`repo remove` of a repository that was not onboarded says so; a known one is confirmed', async () => {
  const known = new Set(['o/r'])
  const removed: string[] = []
  env.factory = {
    items: {
      repos: {
        get: (repo: string) => (known.has(repo) ? { repo } : undefined),
        remove: (repo: string) => void removed.push(repo),
      },
    },
  }
  const out: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')))
  const e = await tiller('remove', 'o/typo').then(
    () => undefined,
    (x) => x,
  )
  expect(e).toBeInstanceOf(UserError)
  expect((e as Error).message).toBe(
    'o/typo is not an onboarded repository (see `tiller repo list`)',
  )
  expect(removed).toEqual([])
  await tiller('remove', 'o/r')
  expect(removed).toEqual(['o/r'])
  expect(out).toEqual(['o/r forgotten; its tasks stay'])
})

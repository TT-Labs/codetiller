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
    forgetRepo: (repo: string) => {
      if (!known.has(repo)) return false
      removed.push(repo)
      return true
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

it('`repo list`: where the profile is from, the last check, what is on, the unstable tests', async () => {
  const unstable = [
    {
      suite: 'main',
      test_id: 'a > b',
      outcomes: ['fail', 'pass'],
      seen_at: '2026-12-01T10:00:00.000Z',
      clean_runs: 1,
    },
  ]
  const onboarded: Record<string, unknown> = {
    'o/a': { proposed: true, checked: { head: 'abcdef1234567', ok: true, summary: '3 tests' } },
    'o/b': { proposed: false, checked: { head: 'abcdef1234567', ok: false, summary: 'no report' } },
    'o/c': { proposed: false, checked: null },
  }
  env.factory = {
    repositories: () => [
      { repo: 'o/a', label: 'tiller', on: ['dependabot alerts'], unstable },
      { repo: 'o/b', label: null, on: [], unstable: [] },
      { repo: 'o/c', label: null, on: [], unstable: [] },
      { repo: 'o/d', label: 'tiller', on: [], unstable: [] },
    ],
    onboardedRepo: (repo: string) => onboarded[repo],
    pendingRepoSettings: () => [],
  }
  const out: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')))
  await tiller('list')
  const pad = ' '.repeat(29)
  expect(out).toEqual([
    `o/a${pad} onboarding profile         label tiller  ok at abcdef12: 3 tests`,
    `   ${pad} security: dependabot alerts`,
    `   ${pad} unstable tests: 1`,
    `   ${pad}   main · a > b  (fail then pass, seen 2026-12-01)`,
    `o/b${pad} own .factory/factory.yaml  label —  FAILS at abcdef12: no report`,
    `   ${pad} security: off`,
    `o/c${pad} own .factory/factory.yaml  label —  not checked`,
    `   ${pad} security: off`,
    `o/d${pad} tiller.yaml project        label tiller`,
    `   ${pad} security: off`,
  ])
})

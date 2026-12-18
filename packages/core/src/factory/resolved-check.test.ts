import { expect, it } from 'vitest'
import type { AlertRow } from './dependabot.js'
import type { RegistryFacts } from './registry-facts.js'
import { checkResolved, checksResolved } from './resolved-check.js'

const alert = (number: number, range: string | null): AlertRow => ({
  repo: 'o/r',
  source: 'dependabot',
  number,
  item_id: 'T-1',
  ecosystem: 'npm',
  package: 'lodash',
  manifest: 'pnpm-lock.yaml',
  at: '',
  vulnerable_range: range,
  first_patched: null,
})
const facts: RegistryFacts = {
  ecosystem: 'npm',
  package: 'lodash',
  resolved: ['4.17.20'],
  targets: [
    {
      current: '4.17.20',
      from: ['pnpm-lock.yaml'],
      target: { version: '4.18.1', majorBump: false },
    },
  ],
  alternatives: ['5.0.0'],
  deprecated: ['4.18.0'],
}
const at = (...versions: string[]) => versions.map((version) => ({ version, from: 'x' }))

it('applies to Dependabot tasks of npm alerts only', () => {
  expect(checksResolved('dependabot', [alert(1, '< 2')])).toBe(true)
  expect(checksResolved('github', [alert(1, '< 2')])).toBe(false)
  expect(checksResolved('dependabot', [])).toBe(false)
  expect(checksResolved('dependabot', [{ ...alert(1, '< 2'), ecosystem: 'go' }])).toBe(false)
})

it('fails on each version that is deprecated or vulnerable, naming why', () => {
  const r = checkResolved(
    [alert(1, '< 4.17.22'), alert(2, '>= 4.17.0, < 4.17.21')],
    facts,
    at('4.18.0', '4.17.20', '4.18.1'),
  )
  expect(r.status).toBe('fail')
  expect(r.lines).toEqual([
    'resolved lodash 4.17.20: not allowed (inside the vulnerable range < 4.17.22 of alert #1; inside the vulnerable range >= 4.17.0, < 4.17.21 of alert #2)',
    'resolved lodash 4.18.0: not allowed (deprecated on the registry)',
    'resolved lodash 4.18.1: allowed (target)',
  ])
  expect(r.message?.split('\n')[0]).toBe(
    'verification failed: lodash resolved to 4.17.20, 4.18.0, which is not allowed',
  )
})

it('passes an allowed version, with a note when it is not the target', () => {
  expect(checkResolved([alert(1, '< 4.17.22')], facts, at('5.0.0'))).toEqual({
    status: 'pass',
    lines: ['resolved lodash 5.0.0: allowed, not the target (target: 4.18.1)'],
  })
  // the alerts looked fixed: no target to compare with
  expect(
    checkResolved([alert(1, '< 4.0.0')], { ...facts, targets: [] }, at('4.17.20')).lines,
  ).toEqual(['resolved lodash 4.17.20: allowed'])
  // no registry facts: the ranges are checked, deprecation is not known
  expect(checkResolved([alert(1, '< 4.17.22')], null, at('4.18.0')).lines[0]).toMatch(
    /^resolved lodash 4\.18\.0: allowed \(outside the vulnerable ranges; no registry facts/,
  )
})

it('says what was skipped: rows without a range, no version found', () => {
  expect(checkResolved([alert(1, null)], null, at('4.18.0'))).toEqual({
    status: 'skipped',
    lines: ['resolved-version check skipped: alert #1: no stored vulnerable range'],
  })
  const partly = checkResolved([alert(1, '< 4.17.22'), alert(2, null)], facts, at('4.18.1'))
  expect(partly.status).toBe('pass')
  expect(partly.lines).toEqual([
    'resolved lodash 4.18.1: allowed (target)',
    'resolved-version check of alert #2 skipped: no stored vulnerable range',
  ])
  expect(checkResolved([alert(1, '< 4.17.22')], facts, []).lines).toEqual([
    'resolved-version check skipped: no version of lodash found at the new head in pnpm-lock.yaml',
  ])
})

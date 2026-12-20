import { expect, it } from 'vitest'
import type { AlertRow } from './dependabot.js'
import type { RegistryFacts, ResolvedReading } from './registry-facts.js'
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
  allDeprecated: ['4.18.0', '5.0.0-rc.1', '6.0.0'],
}
const LOCK = 'pnpm-lock.yaml'
const at = (...versions: string[]) => versions.map((version) => ({ version, from: LOCK }))
/** the head's lockfile, read, resolving lodash to `versions` */
const head = (...versions: string[]): ResolvedReading => ({
  found: at(...versions),
  read: [LOCK],
  unreadable: [],
})
const BASE = at('4.17.20')
const check = (
  alerts: AlertRow[],
  h: ResolvedReading,
  o: { facts?: RegistryFacts | null; base?: { version: string; from: string }[] } = {},
) =>
  checkResolved({
    alerts,
    facts: o.facts === undefined ? facts : o.facts,
    head: h,
    base: o.base ?? BASE,
  })

it('applies to Dependabot tasks; skips, not proven, only an ecosystem it does not cover', () => {
  expect(checksResolved('dependabot', [alert(1, '< 2')])).toBe(true)
  expect(checksResolved('github', [alert(1, '< 2')])).toBe(false)
  expect(checksResolved('dependabot', [])).toBe(false)
  expect(checksResolved('dependabot', [{ ...alert(1, '< 2'), ecosystem: 'go' }])).toBe(true)
  const maven = { ...alert(1, '< 2'), ecosystem: 'maven', manifest: 'pom.xml' }
  expect(check([maven], head('1.0.0'))).toEqual({
    status: 'skipped',
    lines: [
      'resolved-version check skipped: the alerts are of maven packages, not proven (it reads npm, Go and pip lockfiles)',
    ],
  })
  // a file of a covered ecosystem it does not read is not skipped: the reading fails closed on it
  const pipfile = { ...alert(3, '< 2'), ecosystem: 'pip', manifest: 'Pipfile.lock' }
  expect(checksResolved('dependabot', [pipfile])).toBe(true)
  expect(check([pipfile], head('1.0.0')).status).not.toBe('skipped')
  expect(
    check([alert(1, '< 2'), { ...alert(2, '< 2'), ecosystem: 'pip' }], head('1.0.0')).status,
  ).toBe('skipped')
})

it('fails on each version that is deprecated or vulnerable, naming why', () => {
  const r = check(
    [alert(1, '< 4.17.22'), alert(2, '>= 4.17.0, < 4.17.21')],
    head('4.18.0', '4.17.20', '4.18.1'),
    { base: [] },
  )
  expect(r.status).toBe('fail')
  expect(r.lines).toEqual([
    'resolved lodash 4.17.20: not allowed (inside the vulnerable range < 4.17.22 of alert #1; inside the vulnerable range >= 4.17.0, < 4.17.21 of alert #2)',
    'resolved lodash 4.18.0: not allowed (deprecated on the registry)',
    'resolved lodash 4.18.1: allowed (target)',
    'no version of lodash was read at the base commit: whether the alerts held it is not known',
  ])
  expect(r.message?.split('\n')[0]).toBe(
    'verification failed: lodash resolved to 4.17.20, 4.18.0, which is not allowed',
  )
})

it('passes an allowed version, with a note when it is not the target', () => {
  expect(check([alert(1, '< 4.17.22')], head('5.0.0'))).toEqual({
    status: 'pass',
    lines: ['resolved lodash 5.0.0: allowed, not the target (target: 4.18.1)'],
    // next to the lines, the step from base to head as data
    steps: [{ package: 'lodash', from: '4.17.20', to: '5.0.0', step: 'major' }],
  })
  // the alerts looked fixed: the registry was not read, there is no target to compare with
  const fixed = { ...facts, targets: [], deprecated: [], allDeprecated: undefined }
  expect(check([alert(1, '< 4.0.0')], head('4.17.20'), { facts: fixed }).lines).toEqual([
    'resolved lodash 4.17.20: allowed (outside the vulnerable ranges; the registry was not read, so not checked for deprecation)',
    'alert #1: its vulnerable range < 4.0.0 holds none of the versions the base commit resolves (4.17.20): the alert may be stale',
  ])
  // no registry facts: the ranges are checked, deprecation is not known
  expect(check([alert(1, '< 4.17.22')], head('4.18.0'), { facts: null }).lines[0]).toMatch(
    /^resolved lodash 4\.18\.0: allowed \(outside the vulnerable ranges; no registry facts/,
  )
})

it('fails closed on an alert whose range is not known: every version counts as vulnerable', () => {
  for (const range of [null, 'whatever this is']) {
    const r = check([alert(1, '< 4.17.22'), alert(2, range)], head('4.18.1'))
    expect(r.status).toBe('fail')
    expect(r.message?.split('\n')[0]).toBe(
      'verification failed: cannot read the vulnerable range of alert #2; a human decides',
    )
    expect(r.lines[0]).toBe(
      'resolved lodash 4.18.1: not allowed (the vulnerable range of alert #2 cannot be read)',
    )
    expect(r.message).toContain('A human decides')
  }
  // nothing resolved at all: still not shown to be outside the range
  expect(check([alert(1, null)], head()).status).toBe('fail')
})

it('tells a lockfile without the package (removed: passes) from one that cannot be read (fails)', () => {
  expect(check([alert(1, '< 4.17.22')], head())).toEqual({
    status: 'pass',
    lines: ['lodash is in none of pnpm-lock.yaml: removed'],
    // removed: a version gone without one to go to, which the merge decision takes as no fix
    steps: [{ package: 'lodash', from: '4.17.20', to: null, step: 'major' }],
  })
  const unreadable = check([alert(1, '< 4.17.22')], {
    found: [],
    read: [],
    unreadable: [{ path: 'bun.lockb', why: 'bun.lockb is binary' }],
  })
  expect(unreadable.status).toBe('fail')
  expect(unreadable.lines).toEqual(['cannot read bun.lockb: bun.lockb is binary'])
  expect(unreadable.message?.split('\n')[0]).toBe('verification failed: cannot read bun.lockb')
  // one lockfile read, another not: still a failure
  expect(
    check([alert(1, '< 4.17.22')], {
      ...head('4.18.1'),
      unreadable: [{ path: 'b/package-lock.json', why: 'v1' }],
    }).status,
  ).toBe('fail')
  // no lockfile at all, nothing pinned: which version resolves cannot be told
  const none = check([alert(1, '< 4.17.22')], { found: [], read: [], unreadable: [] })
  expect(none.status).toBe('fail')
  expect(none.lines[0]).toMatch(/^no lockfile at the new head was read/)
})

it('a deprecated version the base already resolved there is a note; a vulnerable one still fails', () => {
  const kept = check([alert(1, '< 4.17.22')], head('4.18.0', '4.18.1'), {
    base: at('4.17.20', '4.18.0'),
  })
  expect(kept).toEqual({
    status: 'pass',
    lines: [
      'resolved lodash 4.18.0: allowed, not the target (target: 4.18.1) (deprecated on the registry, but the base commit already resolved it there)',
      'resolved lodash 4.18.1: allowed (target)',
    ],
    // every step kept: 4.17.20, gone, went to the lowest version above it
    steps: [
      { package: 'lodash', from: '4.18.0', to: '4.18.1', step: 'patch' },
      { package: 'lodash', from: '4.17.20', to: '4.18.0', step: 'minor' },
    ],
  })
  // the same version brought into another lockfile is a copy the change introduced
  const elsewhere = check(
    [alert(1, '< 4.17.22')],
    {
      found: [...at('4.18.0'), { version: '4.18.0', from: 'b/pnpm-lock.yaml' }],
      read: [LOCK, 'b/pnpm-lock.yaml'],
      unreadable: [],
    },
    { base: at('4.18.0') },
  )
  expect(elsewhere.status).toBe('fail')
  // vulnerable at base and still there: fails
  expect(check([alert(1, '< 4.17.22')], head('4.17.20')).status).toBe('fail')
})

it('holds a version against every deprecated version the registry named, not only the listed ones', () => {
  // a prerelease, and a version past the listed ten: neither is in `deprecated`
  for (const v of ['5.0.0-rc.1', '6.0.0'])
    expect(check([alert(1, '< 4.17.22')], head(v)).lines).toEqual([
      `resolved lodash ${v}: not allowed (deprecated on the registry)`,
    ])
  // facts recorded before the full set was kept: the listed ones, and the line says so
  const old = { ...facts, allDeprecated: undefined }
  expect(check([alert(1, '< 4.17.22')], head('4.18.0'), { facts: old }).status).toBe('fail')
  expect(check([alert(1, '< 4.17.22')], head('6.0.0'), { facts: old }).lines).toEqual([
    'resolved lodash 6.0.0: allowed, not the target (target: 4.18.1) (deprecation checked against the listed deprecated versions only: registry facts from before the full list was kept)',
  ])
  // below what the facts cover: not known, and said so
  expect(check([alert(1, '>= 4.17.20, < 4.17.22')], head('4.17.1')).lines[0]).toBe(
    'resolved lodash 4.17.1: allowed, not the target (target: 4.18.1) (below the versions the registry facts cover, so not checked for deprecation)',
  )
})

it('skips a task of more than one package', () => {
  expect(check([alert(1, '< 2'), { ...alert(2, '< 2'), package: 'x' }], head('1.0.0')).status).toBe(
    'skipped',
  )
})

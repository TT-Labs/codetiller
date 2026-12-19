import { expect, it } from 'vitest'
import { unstableSection, verifySettings } from './unstable.js'
import {
  backsCriterion,
  judge,
  proof,
  unproven,
  unstableKey,
  type Verification,
  verdictOf,
  withUnstable,
} from './verdict.js'
import { UNSTABLE, verificationSummary } from './verify-text.js'

const c = (id: string, passed: boolean) => ({ id, passed })
const known = new Set([unstableKey('main', 'a > flaky')])

/** `a > flaky` failed newly; `again` = what its second run saw */
const failedOnce = (again: boolean | undefined, mode: 'block' | 'report'): Verification => {
  const v = judge([c('a > flaky', false), c('a > ok', true)], {
    failing: [],
    passing: ['a > flaky', 'a > ok'],
  })
  const seen = new Map<string, boolean>()
  if (again !== undefined) seen.set(unstableKey('main', 'a > flaky'), again)
  return withUnstable(v, known, seen, mode)
}

it('a known-unstable failure that passes once more blocks with `block`, saying unstable', () => {
  const v = failedOnce(true, 'block')
  expect(v).toMatchObject({
    status: 'fail',
    failed: ['a > flaky'],
    unstable: [{ suite: 'main', id: 'a > flaky', failed: 1, runs: 2, counted: true }],
  })
  const text = verificationSummary(v)
  expect(text.split('\n')[0]).toBe(
    'verification failed: 1 of 2 tests newly failing (1 known unstable)',
  )
  expect(text).toContain('- a > flaky (unstable, failed 1 of 2)')
  expect(text).not.toContain(UNSTABLE)
  expect(verdictOf(v)).toMatchObject({
    status: 'fail',
    failing: ['a > flaky'],
    unstable: ['a > flaky (unstable, failed 1 of 2)'],
  })
})

it('with `report` it does not block and is reported apart', () => {
  const v = failedOnce(true, 'report')
  expect(v).toMatchObject({
    status: 'pass',
    failed: [],
    unstable: [{ id: 'a > flaky', failed: 1, runs: 2, counted: false }],
  })
  expect(verificationSummary(v)).toBe(
    ['verification passed: 2 tests', '', UNSTABLE, '- a > flaky (unstable, failed 1 of 2)'].join(
      '\n',
    ),
  )
  expect(verdictOf(v)).toMatchObject({
    status: 'pass',
    failing: [],
    unstable: ['a > flaky (unstable, failed 1 of 2)'],
  })
})

it('a known-unstable test that failed every run, or ran once, blocks whatever the mode', () => {
  for (const mode of ['block', 'report'] as const) {
    expect(failedOnce(false, mode)).toMatchObject({
      status: 'fail',
      failed: ['a > flaky'],
      unstable: [{ failed: 2, runs: 2, counted: true }],
    })
    expect(failedOnce(undefined, mode)).toMatchObject({
      status: 'fail',
      unstable: [{ failed: 1, runs: 1, counted: true }],
    })
  }
  // another failure still blocks with `report`
  const v = withUnstable(
    judge([c('a > flaky', false), c('a > real', false)], { failing: [], passing: ['a > flaky'] }),
    known,
    new Map([[unstableKey('main', 'a > flaky'), true]]),
    'report',
  )
  expect(v).toMatchObject({ status: 'fail', failed: ['a > real'] })
  // listed for another suite: not this test
  const other = withUnstable(
    judge([c('a > flaky', false)], { failing: [], passing: ['a > flaky'] }),
    new Set([unstableKey('web', 'a > flaky')]),
    new Map(),
    'report',
  )
  expect(other).toMatchObject({ status: 'fail', failed: ['a > flaky'] })
  expect(other.unstable).toBeUndefined()
})

it('an unstable test backs no criterion and is no proof', () => {
  const t = {
    suite: 'main',
    id: 'a > x',
    origin: 'added' as const,
    outcome: 'pass' as const,
    failsWithoutChange: 'yes' as const,
  }
  expect(backsCriterion(t)).toBe(true)
  expect(proof({ status: 'pass', tests: [t] }, undefined, 'code-scanning')).toBe('proven')
  const flaky = { ...t, unstable: true as const }
  expect(backsCriterion(flaky)).toBe(false)
  expect(proof({ status: 'pass', tests: [flaky] }, undefined, 'code-scanning')).toBe('unproven')
})

it('`verify.unstable` of the repository: block by default, report when set, an error when broken', () => {
  expect(verifySettings(undefined)).toEqual({ unstable: 'block' })
  expect(verifySettings('preflight: { max_files: 3 }\n')).toEqual({ unstable: 'block' })
  expect(verifySettings('verify: { unstable: report }\n')).toEqual({ unstable: 'report' })
  expect(() => verifySettings('verify: { unstable: ignore }\n')).toThrow(
    /\.factory\/factory\.yaml verify/,
  )
  expect(() => verifySettings('verify: { flaky: report }\n')).toThrow(/verify/)
})

it('the run is told the repository’s unstable tests', () => {
  expect(unstableSection([])).toBe('')
  const text = unstableSection([
    { suite: 'main', test_id: 'src/a.test.ts > x' },
    { suite: 'api', test_id: 'tests.test_b.test_y' },
  ])
  expect(text).toContain('## Known unstable tests')
  expect(text).toContain('do not chase it')
  expect(text).toContain('- src/a.test.ts > x')
  expect(text).toContain('- api: tests.test_b.test_y')
  const many = unstableSection(
    Array.from({ length: 60 }, (_, i) => ({ suite: 'main', test_id: `t${i}` })),
  )
  expect(many).toContain('- … 10 more')
})

it('only the recorded test qualifies: not an added test with a listed id, not one in a file the change edited', () => {
  const again = new Map([[unstableKey('main', 'a > flaky'), true]])
  // added by the change (not in the baseline), with an id that happens to be listed
  const added = withUnstable(
    judge([c('a > flaky', false)], { failing: [], passing: [] }),
    known,
    again,
    'report',
  )
  expect(added).toMatchObject({ status: 'fail', failed: ['a > flaky'] })
  expect(added.unstable).toBeUndefined()
  // an original test whose file the change edited
  const edited = withUnstable(
    judge([c('a > flaky', false)], { failing: [], passing: ['a > flaky'] }, { changed: ['a'] }),
    known,
    again,
    'report',
  )
  expect(edited.tests[0]).toMatchObject({ origin: 'original', fileChanged: true })
  expect(edited).toMatchObject({ status: 'fail', failed: ['a > flaky'] })
  expect(edited.unstable).toBeUndefined()
})

it('an id that counts in one suite is never excused for another', () => {
  const both = new Set([unstableKey('main', 'a > flaky'), unstableKey('web', 'a > flaky')])
  const cases = [c('a > flaky', false)]
  const v = withUnstable(
    judge(
      cases,
      { failing: [], passing: ['a > flaky'] },
      {
        suites: [
          { name: 'main', cases },
          { name: 'web', cases },
        ],
      },
    ),
    both,
    // passed again in main, failed again in web
    new Map([
      [unstableKey('main', 'a > flaky'), true],
      [unstableKey('web', 'a > flaky'), false],
    ]),
    'report',
  )
  expect(v).toMatchObject({ status: 'fail', failed: ['a > flaky'] })
  expect(v.unstable).toEqual([
    { suite: 'main', id: 'a > flaky', failed: 1, runs: 2, counted: false },
    { suite: 'web', id: 'a > flaky', failed: 2, runs: 2, counted: true },
  ])
  // a file failing as a whole has no record of its own: never excused
  const placeholder = withUnstable(
    judge([c('a > flaky', false), c('a > (file)', false)], {
      failing: [],
      passing: ['a > flaky'],
    }),
    known,
    new Map([[unstableKey('main', 'a > flaky'), true]]),
    'report',
  )
  expect(placeholder).toMatchObject({ status: 'fail', failed: ['a > (file)'] })
})

it('an added test listed as unstable is named as backing no criterion', () => {
  const v = judge([c('a > new', true)], { failing: [], passing: [] })
  expect(unproven(v)).toEqual([])
  const t = v.tests[0]
  if (t) t.unstable = true
  expect(unproven(v)).toEqual(['a > new (known unstable)'])
  expect(verdictOf(v).unproven).toEqual(['a > new (known unstable)'])
})

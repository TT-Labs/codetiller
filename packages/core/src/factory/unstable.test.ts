import { expect, it } from 'vitest'
import { Store } from '../store/store.js'
import { parseJUnitXml } from '../verify/junit.js'
import { WorkItems } from './items.js'
import { cutShort, reportedTests } from './onboard.js'
import { unstableSection, verifySettings } from './unstable.js'
import {
  backsCriterion,
  cleanRuns,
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
  const defaults = { unstable: 'block', unstable_clear_after: 10 }
  expect(verifySettings(undefined)).toEqual(defaults)
  expect(verifySettings('preflight: { max_files: 3 }\n')).toEqual(defaults)
  expect(verifySettings('verify: { unstable: report }\n')).toEqual({
    ...defaults,
    unstable: 'report',
  })
  expect(verifySettings('verify: { unstable_clear_after: 3 }\n')).toEqual({
    ...defaults,
    unstable_clear_after: 3,
  })
  for (const n of ['0', '-1', '2.5', 'many'])
    expect(() => verifySettings(`verify: { unstable_clear_after: ${n} }\n`)).toThrow(/verify/)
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

it('a clean run: the recorded test passed in its suite at the base commit and with the change', () => {
  const listed = new Set(
    ['a > flaky', 'a > red at base', 'a > failing', 'b > edited', 'a > new', 'a > other suite'].map(
      (id) => unstableKey('main', id),
    ),
  )
  const atBase = {
    failing: ['a > red at base', 'a > failing'],
    passing: ['a > flaky', 'b > edited', 'a > other suite'],
  }
  // `a > other suite` passed at base only in the suite `web`, not in `main`
  const base = {
    ...atBase,
    suites: [
      { name: 'main', failing: atBase.failing, passing: ['a > flaky', 'b > edited'] },
      { name: 'web', failing: [], passing: ['a > other suite'] },
    ],
  }
  const v = judge(
    [
      c('a > flaky', true),
      c('a > red at base', true),
      c('a > failing', false),
      c('b > edited', true),
      c('a > new', true),
      c('a > other suite', true),
    ],
    base,
    { changed: ['b'] },
  )
  expect(cleanRuns(v, base, listed)).toEqual([{ suite: 'main', id: 'a > flaky' }])
  expect(cleanRuns(v, base, new Set())).toEqual([])
  // a baseline cached before it was kept per suite: nothing is counted
  expect(cleanRuns(v, atBase, listed)).toEqual([])
  // the same test reported twice in a suite, failing once: no clean run
  const twice = judge([c('a > flaky', true), c('a > flaky', false)], base)
  expect(cleanRuns(twice, base, listed)).toEqual([])
})

it('no clean run where the change touched the files that decide the checks, accepted or not', () => {
  const listed = new Set([unstableKey('main', 'a > flaky')])
  const base = {
    failing: [],
    passing: ['a > flaky'],
    suites: [{ name: 'main', failing: [], passing: ['a > flaky'] }],
  }
  const v = judge([c('a > flaky', true)], base)
  expect(cleanRuns(v, base, listed)).toEqual([{ suite: 'main', id: 'a > flaky' }])
  // a human accepted the changed vitest.config.ts: no base-config run, still no clean run
  expect(cleanRuns({ ...v, sensitive: ['vitest.config.ts'] }, base, listed)).toEqual([])
})

it('where the suite ran again with the base checks, only a positive pass there counts', () => {
  const listed = new Set([unstableKey('main', 'a > flaky')])
  const base = {
    failing: [],
    passing: ['a > flaky'],
    suites: [{ name: 'main', failing: [], passing: ['a > flaky'] }],
  }
  const v = judge([c('a > flaky', true)], base)
  const passed = judge([c('a > flaky', true)], base).tests
  const failed = judge([c('a > flaky', false)], base).tests
  const ran = { ...v, baseChecks: { status: 'pass' as const, failed: [], checks: [] } }
  expect(cleanRuns(ran, base, listed, passed)).toEqual([{ suite: 'main', id: 'a > flaky' }])
  expect(cleanRuns(ran, base, listed, failed)).toEqual([])
  // not in that run's report, or no report at all: no clean run
  expect(cleanRuns(ran, base, listed, [])).toEqual([])
  expect(
    cleanRuns(
      { ...v, baseChecks: { status: 'error', failed: [], checks: [] } },
      base,
      listed,
      passed,
    ),
  ).toEqual([])
  // a run in another suite under the same id is not this test
  const web = judge([c('a > flaky', true)], base, {
    suites: [{ name: 'web', cases: [c('a > flaky', true)] }],
  }).tests
  expect(cleanRuns(ran, base, listed, web)).toEqual([])
})

it('clean runs are counted once per task and base commit, the test cleared at the limit; one seen differ starts again', () => {
  const items = new WorkItems(new Store(':memory:', '/tmp/unused'))
  const repos = items.repos
  repos.recordBaseline('o/r', [
    {
      suite: 'main',
      reported: null,
      unstable: [
        { id: 'a > flaky', outcomes: ['pass', 'fail'] },
        { id: 'a > other', outcomes: ['fail', 'pass'] },
      ],
    },
  ])
  const flaky = { suite: 'main', id: 'a > flaky' }
  const other = { suite: 'main', id: 'a > other' }
  const runs = () => repos.unstable('o/r').map((t) => [t.test_id, t.clean_runs, t.outcomes])
  const T1 = { task: 'T-1', base: 'b1' }
  const clean = (of: { task: string; base: string }, ...ts: (typeof flaky)[]) =>
    repos.recordCleanRuns('o/r', of, { clean: ts, differ: [] }, 3)
  expect(clean(T1, flaky, other)).toEqual([])
  // the same task verified again at the same base: no second clean run, however often
  for (let i = 0; i < 5; i++) expect(clean(T1, flaky, other)).toEqual([])
  expect(runs()).toEqual([
    ['a > flaky', 1, ['pass', 'fail']],
    ['a > other', 1, ['fail', 'pass']],
  ])
  // the same task at another base commit counts, as does another task
  expect(clean({ task: 'T-1', base: 'b2' }, flaky)).toEqual([])
  expect(runs()[0]).toEqual(['a > flaky', 2, ['pass', 'fail']])
  // failed and passed when run once more: counts from 0 again, the tasks before no longer count
  repos.recordCleanRuns('o/r', T1, { clean: [], differ: [other] }, 3)
  expect(runs()[1]).toEqual(['a > other', 0, ['fail', 'pass']])
  expect(clean(T1, other)).toEqual([])
  expect(runs()[1]).toEqual(['a > other', 1, ['fail', 'pass']])
  // the third task takes `a > flaky` off the list
  expect(clean({ task: 'T-2', base: 'b1' }, flaky, other)).toEqual([flaky])
  expect(runs()).toEqual([['a > other', 2, ['fail', 'pass']]])
  // recorded again by onboarding: counted from 0, its earlier tasks count again
  repos.recordBaseline('o/r', [
    { suite: 'main', reported: null, unstable: [{ id: 'a > flaky', outcomes: ['fail', 'pass'] }] },
  ])
  expect(clean(T1, flaky)).toEqual([])
  expect(runs()[0]).toEqual(['a > flaky', 1, ['fail', 'pass']])
  // a test not listed (another suite, another repository): nothing happens
  expect(
    repos.recordCleanRuns(
      'o/r',
      { task: 'T-9', base: 'b9' },
      { clean: [{ suite: 'web', id: 'a > other' }], differ: [] },
      1,
    ),
  ).toEqual([])
  expect(repos.recordCleanRuns('o/x', T1, { clean: [other], differ: [] }, 1)).toEqual([])
  expect(runs()).toEqual([
    ['a > flaky', 1, ['fail', 'pass']],
    ['a > other', 2, ['fail', 'pass']],
  ])
  // forgetting the repository forgets what it counted
  repos.remove('o/r')
  expect(items.store.sql.all('SELECT * FROM repo_unstable_clean')).toEqual([])
})

it('a module pytest could not collect keeps every unstable row of its suite at the next onboarding', () => {
  const repos = new WorkItems(new Store(':memory:', '/tmp/unused')).repos
  repos.recordBaseline('o/r', [
    {
      suite: 'main',
      reported: null,
      unstable: [
        { id: 'tests.test_cart > test_total', outcomes: ['pass', 'fail'] },
        { id: 'tests.test_shop > test_x', outcomes: ['fail', 'pass'] },
      ],
    },
  ])
  // pytest's default: a collection error stops the session, the report holds the error alone
  const report = parseJUnitXml(
    '<testsuites><testsuite name="pytest" errors="1" tests="1">' +
      '<testcase classname="" name="tests.test_cart" time="0.0">' +
      '<error message="collection failure">ImportError: no module named cartlib</error>' +
      '</testcase></testsuite></testsuites>',
  )
  expect(report).toMatchObject([{ id: 'pytest > tests.test_cart', errored: true }])
  expect(reportedTests(report, report, false)).toBeNull()
  repos.recordBaseline('o/r', [
    {
      suite: 'main',
      reported: reportedTests(report, report, false),
      cut: cutShort(report),
      unstable: [],
    },
  ])
  expect(repos.unstable('o/r').map((t) => t.test_id)).toEqual([
    'tests.test_cart > test_total',
    'tests.test_shop > test_x',
  ])
  // a setup error is no collection error: what the runs reported still decides
  const setup = [
    { id: 'tests.test_shop > test_x', passed: true },
    {
      id: 'tests.test_a > test_y',
      passed: false,
      errored: true,
      message: 'failed on setup with x',
    },
  ]
  expect(reportedTests(setup, setup, false)).toEqual(
    new Set(['tests.test_shop > test_x', 'tests.test_a > test_y']),
  )
  // collected again and gone: the row goes
  repos.recordBaseline('o/r', [
    {
      suite: 'main',
      reported: reportedTests(setup, setup, false),
      cut: cutShort(setup),
      unstable: [],
    },
  ])
  expect(repos.unstable('o/r').map((t) => t.test_id)).toEqual(['tests.test_shop > test_x'])
  // one run only, or a second run without a report: nothing can be told
  expect(reportedTests(setup, null, true)).not.toBeNull()
  expect(reportedTests(setup, null, false)).toBeNull()
  expect(reportedTests(null, setup, false)).toBeNull()
})

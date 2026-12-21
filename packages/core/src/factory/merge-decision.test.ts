import { expect, it } from 'vitest'
import type { FileChange } from './bump-diff.js'
import {
  ciForDecision,
  type MergeInput,
  type MergeRule,
  mergeDecision,
  mergeDecisionText,
} from './merge-decision.js'
import { resolvedSteps, semverStep } from './resolved-check.js'
import { ECOSYSTEMS } from './resolved-ecosystems.js'
import { VerdictSchema } from './verdict.js'

const step = { package: 'lodash', from: '4.17.20', to: '4.17.21', step: 'patch' as const }

const pkgJson = (deps: Record<string, string>) =>
  JSON.stringify({ name: 'web', dependencies: deps }, null, 2)
const lockJson = (installed: Record<string, string>, deps: Record<string, string>) =>
  JSON.stringify(
    {
      name: 'web',
      lockfileVersion: 3,
      packages: {
        '': { name: 'web', dependencies: deps },
        ...Object.fromEntries(
          Object.entries(installed).map(([n, v]) => [
            `node_modules/${n}`,
            { version: v, resolved: `https://registry.npmjs.org/${n}/-/${n}-${v}.tgz` },
          ]),
        ),
      },
    },
    null,
    2,
  )

/** lodash ^4.17.20 → ^4.17.21 in web/, and what else `head` asks for and installs */
const changes = (
  more: Record<string, string> = {},
  installed: Record<string, string> = {},
): FileChange[] => [
  {
    path: 'web/package.json',
    base: pkgJson({ lodash: '^4.17.20', qs: '^6.11.0' }),
    head: pkgJson({ lodash: '^4.17.21', qs: '^6.11.0', ...more }),
  },
  {
    path: 'web/package-lock.json',
    base: lockJson({ lodash: '4.17.20', qs: '6.11.0' }, { lodash: '^4.17.20', qs: '^6.11.0' }),
    head: lockJson(
      { lodash: '4.17.21', qs: '6.11.0', ...installed },
      { lodash: '^4.17.21', qs: '^6.11.0', ...more },
    ),
  },
]

const HEAD = 'a'.repeat(40)

/** every rule holds */
const ok = (): MergeInput => ({
  repo: 'o/r',
  settings: { merge: 'auto', merge_only: ['patch'] },
  source: 'dependabot',
  head: HEAD,
  verdict: VerdictSchema.parse({
    status: 'pass',
    proof: 'proven',
    steps: [step],
    lockfiles: ['web/package-lock.json'],
    head: HEAD,
  }),
  ci: { state: 'passed', failing: [] },
  review: 'ok',
  changes: changes(),
  alerts: [{ ecosystem: 'npm', manifest: 'web/package.json', package: 'lodash' }],
})

const rules = (input: MergeInput) => mergeDecision(input).failed.map((f) => f.rule)

it('all rules hold: may merge without a human', () => {
  const d = mergeDecision(ok())
  expect(d).toEqual({ decision: 'merge', failed: [], steps: [step] })
  expect(mergeDecisionText(d)).toBe(
    'merge decision: may merge without a human (lodash 4.17.20 → 4.17.21 (patch))',
  )
  // notes of the second reader are no concerns
  expect(mergeDecision({ ...ok(), review: 'notes' }).decision).toBe('merge')
  // a deep reading of the head without concerns: as good as none needed
  expect(mergeDecision({ ...ok(), deep: 'ok' }).decision).toBe('merge')
  expect(mergeDecision({ ...ok(), deep: 'notes' }).decision).toBe('merge')
})

it('each rule failing on its own keeps the pull request for a human and names the rule', () => {
  const verdict = (v: Record<string, unknown>) => ({
    verdict: VerdictSchema.parse({ ...ok().verdict, ...v }),
  })
  const cases: [MergeRule, Partial<MergeInput>, RegExp][] = [
    [
      'merge',
      { settings: { merge: 'manual', merge_only: ['patch'] } },
      /security\.merge is manual/,
    ],
    ['source', { source: 'code-scanning' }, /comes from code-scanning/],
    ['source', { source: 'github' }, /comes from github/],
    ['verification', verdict({ status: 'fail' }), /did not pass \(fail\)/],
    ['verification', { verdict: null }, /no verification verdict/],
    [
      'verification',
      verdict({ head: 'b'.repeat(40) }),
      /latest verdict is of bbbbbbbb, not of the head aaaaaaaa/,
    ],
    ['verification', verdict({ head: undefined }), /does not say which commit/],
    ['proof', verdict({ proof: 'unproven' }), /not proven \(unproven\)/],
    ['proof', verdict({ proof: undefined }), /records no proof/],
    ['sensitive', verdict({ sensitive: ['vitest.config.ts'] }), /vitest\.config\.ts/],
    ['removed', verdict({ removed: ['a.test.ts > x'] }), /a\.test\.ts > x/],
    ['gone', verdict({ gone: ['b.test.ts > y'] }), /b\.test\.ts > y/],
    // a passing verdict (`unstable: report`) that excused a known-unstable failure
    [
      'unstable',
      verdict({ unstable: ['src/a.test.ts > x (unstable, failed 1 of 2)'] }),
      /known to be unstable failed in verification: src\/a\.test\.ts > x \(unstable, failed 1 of 2\)/,
    ],
    ['base_checks', verdict({ baseChecks: ['c.test.ts > z'] }), /base commit's checks: c\.test/],
    ['ci', { ci: { state: 'failed', failing: ['lint'] } }, /CI fails on the head: lint/],
    ['review', { review: 'concerns' }, /raised concerns/],
    ['review', { review: 'error' }, /could not read/],
    ['review', { review: null }, /has not read the head/],
    ['review', { deep: 'concerns' }, /^the deep reader raised concerns$/],
    ['review', { deep: 'error' }, /^the deep reader could not read the change$/],
    ['review', { deep: null }, /^the deep reader has not read the head$/],
    // a head a setting left unread after the pull request opened: the setting is named
    [
      'review',
      { review: null, unread: 'review.after_pr_budget_usd ($2.00) is spent for this task' },
      /^the second reader did not read the head: review\.after_pr_budget_usd \(\$2\.00\) is spent for this task$/,
    ],
    [
      'review',
      { review: 'ok', deep: null, unread: 'review.skip_base_update_readings is on' },
      /^the deep reader did not read the head: review\.skip_base_update_readings is on$/,
    ],
    [
      'review',
      { deep: 'off' },
      /^the head touches a path of review\.deep, but the second reader is off \(review\.enabled: false\), so the deep reader never reads it$/,
    ],
    [
      'review',
      { deep: 'unknown' },
      /^whether the change touches a path of review\.deep could not be told$/,
    ],
    [
      'review',
      { proven: ['audit line dropped'] },
      /^a finding proven by a test is open at the head \(the test does not pass there\): audit line dropped$/,
    ],
    [
      'review',
      { proven: ['a', 'b'] },
      /^2 findings proven by a test are open at the head \(the test does not pass there\): a, b$/,
    ],
    [
      'diff',
      { changes: [...changes(), { path: 'src/a.ts', base: 'a', head: 'b' }] },
      /src\/a\.ts: a file the alerts do not name/,
    ],
    ['diff', { changes: null }, /could not be read/],
    ['diff', verdict({ lockfiles: undefined }), /records no lockfiles/],
    // the reviewer's cases: a new dependency, an override, a second lockfile's major bump
    [
      'diff',
      { changes: changes({ evil: '^1.0.0' }, { evil: '1.0.0' }) },
      /^the change does more than bump lodash: web\/package\.json: changes more than the version of lodash; web\/package-lock\.json: changes more/,
    ],
    [
      'diff',
      {
        changes: [
          {
            path: 'web/package.json',
            base: pkgJson({ lodash: '^4.17.20' }),
            head: JSON.stringify({
              name: 'web',
              dependencies: { lodash: '^4.17.21' },
              overrides: { qs: 'npm:evil@1.0.0' },
            }),
          },
        ],
      },
      /web\/package\.json: changes more than the version of lodash/,
    ],
    [
      'diff',
      {
        changes: [
          ...changes(),
          {
            path: 'api/package-lock.json',
            base: lockJson({ qs: '6.11.0' }, { qs: '^6.11.0' }),
            head: lockJson({ qs: '7.0.0' }, { qs: '^7.0.0' }),
          },
        ],
      },
      /api\/package-lock\.json: a file the alerts do not name/,
    ],
    [
      'diff',
      {
        alerts: [
          { ecosystem: 'npm', manifest: 'web/package.json', package: 'lodash' },
          { ecosystem: 'npm', manifest: 'web/package.json', package: 'qs' },
        ],
      },
      /not of exactly one package/,
    ],
    ['version_changed', verdict({ steps: [] }), /stale alert, or the package removed/],
    // removed from the lockfile: a version gone, none to go to
    [
      'version_changed',
      {
        ...verdict({ steps: [{ ...step, to: null, step: 'major' }] }),
        // on its own: even with major allowed, a removal is no fix
        settings: { merge: 'auto', merge_only: ['patch', 'major'] },
      },
      /stale alert, or the package removed/,
    ],
    ['version_changed', verdict({ steps: undefined }), /records no resolved version/],
    [
      'semver',
      verdict({ steps: [{ ...step, to: '5.0.0', step: 'major' }] }),
      /lodash 4\.17\.20 → 5\.0\.0 \(major\): merge_only allows patch/,
    ],
    ['semver', { settings: { merge: 'auto', merge_only: [] } }, /merge_only allows none/],
  ]
  for (const [rule, change, why] of cases) {
    const d = mergeDecision({ ...ok(), ...change })
    expect(d.decision, rule).toBe('human')
    expect(d.failed.map((f) => f.rule)).toEqual([rule])
    expect(d.failed[0]?.why).toMatch(why)
    expect(mergeDecisionText(d)).toMatch(
      new RegExp(`^merge decision: a human merges, the pull request stays a draft\\n- ${rule}: `),
    )
  }
})

it('a truncated list still counts', () => {
  const verdict = VerdictSchema.parse({ ...ok().verdict, more: { gone: 3 } })
  expect(mergeDecision({ ...ok(), verdict }).failed).toEqual([
    { rule: 'gone', why: expect.stringContaining('3 of them') },
  ])
})

it('CI that has not finished or was not read is not yet, not a failure', () => {
  expect(mergeDecision({ ...ok(), ci: { state: 'pending', failing: [] } })).toMatchObject({
    decision: 'not_yet',
    failed: [{ rule: 'ci', why: 'CI is still running on the head' }],
  })
  expect(mergeDecision({ ...ok(), ci: null }).decision).toBe('not_yet')
  expect(mergeDecision({ ...ok(), ci: { state: 'none', failing: [] } }).decision).toBe('not_yet')
  // a rule that fails wins over waiting
  expect(mergeDecision({ ...ok(), ci: null, review: 'concerns' }).decision).toBe('human')
})

it('default settings (merge: manual, merge_only: []) never merge', () => {
  expect(rules({ ...ok(), settings: { merge: 'manual', merge_only: [] } })).toEqual([
    'merge',
    'semver',
  ])
})

it('several failing rules are all named', () => {
  expect(
    rules({
      ...ok(),
      source: 'code-scanning',
      review: 'concerns',
      changes: [{ path: 'x', base: '', head: 'y' }],
    }),
  ).toEqual(['source', 'review', 'diff'])
})

it('the semver step: unknown, prerelease and 0.x minor count as major', () => {
  const { npm, go, pip } = ECOSYSTEMS
  expect(semverStep(npm, '1.2.3', '1.2.4')).toBe('patch')
  expect(semverStep(npm, '1.2.3', '1.3.0')).toBe('minor')
  expect(semverStep(npm, '1.2.3', '2.0.0')).toBe('major')
  expect(semverStep(npm, '0.2.3', '0.2.4')).toBe('patch')
  // below 0.1.0 every step may break
  expect(semverStep(npm, '0.0.3', '0.0.4')).toBe('major')
  expect(semverStep(npm, null, null)).toBe('major')
  expect(semverStep(npm, '1.2.3', null)).toBe('major')
  expect(semverStep(npm, '0.2.3', '0.3.0')).toBe('major')
  expect(semverStep(npm, '1.2.3', '1.2.4-rc.1')).toBe('major')
  expect(semverStep(npm, '1.2.4-rc.1', '1.2.4')).toBe('major')
  expect(semverStep(npm, null, '1.2.4')).toBe('major')
  expect(semverStep(npm, 'not-a-version', '1.2.4')).toBe('major')
  expect(semverStep(npm, '1.2.4', '1.2.3')).toBe('major')
  expect(semverStep(go, 'v1.2.3', 'v1.2.4')).toBe('patch')
  expect(semverStep(go, 'v2.0.0+incompatible', 'v2.1.0+incompatible')).toBe('minor')
  expect(semverStep(go, 'v0.0.0-20210101000000-abcdef123456', 'v0.1.0')).toBe('major')
  expect(semverStep(pip, '2.31.0', '2.31.1')).toBe('patch')
  expect(semverStep(pip, '2.31', '2.32.0')).toBe('minor')
  expect(semverStep(pip, '2.31.0', '2.31.0.post1')).toBe('patch')
  expect(semverStep(pip, '2.31.0', '2.32.0rc1')).toBe('major')
  expect(semverStep(pip, '2.31.0', '2.31.1.dev1')).toBe('major')
  expect(semverStep(pip, '2.31.0', '1!2.31.1')).toBe('major')
  expect(semverStep(pip, '2.31.0', '2.31.1+cpu')).toBe('major')
})

it('resolved steps: from the head and from the base, every step kept', () => {
  const { npm } = ECOSYSTEMS
  const at = (from: string, ...versions: string[]) => versions.map((version) => ({ version, from }))
  expect(
    resolvedSteps(
      npm,
      'qs',
      [...at('package-lock.json', '6.5.2', '6.11.0'), ...at('web/package-lock.json', '6.11.0')],
      [...at('package-lock.json', '6.5.3', '6.11.0'), ...at('web/package-lock.json', '6.11.1')],
    ),
  ).toEqual([
    { package: 'qs', from: '6.5.2', to: '6.5.3', step: 'patch' },
    { package: 'qs', from: '6.11.0', to: '6.11.1', step: 'patch' },
  ])
  // the reviewer's case: 1.2.3, gone, went to 2.0.1: a major step next to the patch
  expect(resolvedSteps(npm, 'qs', at('l', '1.2.3', '2.0.0'), at('l', '2.0.1'))).toEqual([
    { package: 'qs', from: '2.0.0', to: '2.0.1', step: 'patch' },
    { package: 'qs', from: '1.2.3', to: '2.0.1', step: 'major' },
  ])
  // a version gone goes to the lowest at or above it, not the highest
  expect(resolvedSteps(npm, 'qs', at('l', '1.2.3'), at('l', '1.2.4', '2.0.0'))).toEqual([
    { package: 'qs', from: '1.2.3', to: '1.2.4', step: 'patch' },
    { package: 'qs', from: '1.2.3', to: '2.0.0', step: 'major' },
  ])
  // unchanged: no step; removed: gone with nothing to go to
  expect(resolvedSteps(npm, 'qs', at('l', '6.5.2'), at('l', '6.5.2'))).toEqual([])
  expect(resolvedSteps(npm, 'qs', at('l', '6.5.2'), [])).toEqual([
    { package: 'qs', from: '6.5.2', to: null, step: 'major' },
  ])
  // moved to another file: from none there, and gone from the first
  expect(resolvedSteps(npm, 'qs', at('l', '6.5.2'), at('m', '6.5.3'))).toEqual([
    { package: 'qs', from: '6.5.2', to: null, step: 'major' },
    { package: 'qs', from: null, to: '6.5.3', step: 'major' },
  ])
  // a step down: from the highest at base, and the base version has nothing at or above it
  expect(resolvedSteps(npm, 'qs', at('l', '6.5.2'), at('l', '6.5.1'))).toEqual([
    { package: 'qs', from: '6.5.2', to: '6.5.1', step: 'major' },
    { package: 'qs', from: '6.5.2', to: null, step: 'major' },
  ])
})

it('a merge decision names a major step a gone base version takes', () => {
  const steps = [step, { ...step, from: '3.10.1', step: 'major' as const }]
  const verdict = VerdictSchema.parse({ ...ok().verdict, steps })
  expect(mergeDecision({ ...ok(), verdict }).failed).toEqual([
    {
      rule: 'semver',
      why: 'lodash 3.10.1 → 4.17.21 (major): merge_only allows patch',
    },
  ])
})

it('a partial CI reading is not read: its passed is not yet, its failure is a failure', () => {
  const partial = 'not readable: GitHub GET /repos/o/r/commits/a/status: 403'
  const passed = ciForDecision({ state: 'passed', failing: [], total: 1, partial })
  expect(passed).toBeNull()
  expect(mergeDecision({ ...ok(), ci: passed }).decision).toBe('not_yet')
  const failed = ciForDecision({
    state: 'failed',
    failing: [{ name: 'web', url: null }],
    total: 1,
    partial,
  })
  expect(failed).toEqual({ state: 'failed', failing: ['web'] })
  expect(ciForDecision({ state: 'passed', failing: [], total: 3 })).toEqual({
    state: 'passed',
    failing: [],
  })
})

it('proven findings: one still open at the head holds the merge back; none open, or not looked at, decides as before', () => {
  // the agent's run fixed every proven finding: their tests pass at the head
  expect(mergeDecision({ ...ok(), proven: [] })).toMatchObject({ decision: 'merge', failed: [] })
  // not looked at (absent): as before proofs
  expect(mergeDecision(ok()).decision).toBe('merge')
  // a test that still fails: whatever the reading's verdict, a human decides
  const d = mergeDecision({ ...ok(), review: 'ok', proven: ['audit line dropped'] })
  expect(d.decision).toBe('human')
  expect(d.failed).toEqual([
    {
      rule: 'review',
      why: 'a finding proven by a test is open at the head (the test does not pass there): audit line dropped',
    },
  ])
})

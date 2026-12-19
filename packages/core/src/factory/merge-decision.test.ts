import { expect, it } from 'vitest'
import {
  type MergeInput,
  type MergeRule,
  mergeDecision,
  mergeDecisionText,
  namedFiles,
} from './merge-decision.js'
import { resolvedSteps, semverStep } from './resolved-check.js'
import { ECOSYSTEMS } from './resolved-ecosystems.js'
import { VerdictSchema } from './verdict.js'

const step = { package: 'lodash', from: '4.17.20', to: '4.17.21', step: 'patch' as const }

/** every rule holds */
const ok = (): MergeInput => ({
  repo: 'o/r',
  settings: { merge: 'auto', merge_only: ['patch'] },
  source: 'dependabot',
  verdict: VerdictSchema.parse({ status: 'pass', proof: 'proven', steps: [step] }),
  ci: { state: 'passed', failing: [] },
  review: 'ok',
  changed: ['package.json', 'package-lock.json'],
  alerts: [{ ecosystem: 'npm', manifest: 'package-lock.json' }],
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
})

it('each rule failing on its own keeps the pull request for a human and names the rule', () => {
  const verdict = (v: Record<string, unknown>) => ({
    verdict: VerdictSchema.parse({ status: 'pass', proof: 'proven', steps: [step], ...v }),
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
    ['proof', verdict({ proof: 'unproven' }), /not proven \(unproven\)/],
    ['proof', verdict({ proof: undefined }), /records no proof/],
    ['sensitive', verdict({ sensitive: ['vitest.config.ts'] }), /vitest\.config\.ts/],
    ['removed', verdict({ removed: ['a.test.ts > x'] }), /a\.test\.ts > x/],
    ['gone', verdict({ gone: ['b.test.ts > y'] }), /b\.test\.ts > y/],
    ['base_checks', verdict({ baseChecks: ['c.test.ts > z'] }), /base commit's checks: c\.test/],
    ['ci', { ci: { state: 'failed', failing: ['lint'] } }, /CI fails on the head: lint/],
    ['review', { review: 'concerns' }, /raised concerns/],
    ['review', { review: 'error' }, /could not read/],
    ['review', { review: null }, /has not read the head/],
    ['diff', { changed: ['package.json', 'src/a.ts'] }, /do not name: src\/a\.ts/],
    ['diff', { changed: null }, /could not be read/],
    ['version_changed', verdict({ steps: [] }), /stale alert, or the package removed/],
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
  const verdict = VerdictSchema.parse({
    status: 'pass',
    proof: 'proven',
    steps: [step],
    more: { gone: 3 },
  })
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
  expect(rules({ ...ok(), source: 'code-scanning', review: 'concerns', changed: ['x'] })).toEqual([
    'source',
    'review',
    'diff',
  ])
})

it('the files the alerts name: the alert file, its manifest and lockfiles, lockfiles above', () => {
  const npm = namedFiles([{ ecosystem: 'npm', manifest: 'web/package.json' }])
  expect(npm('web/package.json')).toBe(true)
  expect(npm('web/package-lock.json')).toBe(true)
  expect(npm('pnpm-lock.yaml')).toBe(true)
  expect(npm('package.json')).toBe(false)
  expect(npm('web/src/a.ts')).toBe(false)
  expect(npm('other/pnpm-lock.yaml')).toBe(false)
  const go = namedFiles([{ ecosystem: 'go', manifest: 'svc/go.sum' }])
  expect(go('svc/go.mod')).toBe(true)
  expect(go('svc/go.sum')).toBe(true)
  expect(go('go.mod')).toBe(false)
  const req = namedFiles([{ ecosystem: 'pip', manifest: 'requirements.txt' }])
  expect(req('requirements.txt')).toBe(true)
  expect(req('uv.lock')).toBe(false)
  const py = namedFiles([{ ecosystem: 'pip', manifest: 'app/pyproject.toml' }])
  expect(py('app/uv.lock')).toBe(true)
  expect(py('uv.lock')).toBe(true)
  expect(py('pyproject.toml')).toBe(false)
  // an ecosystem the factory does not know: the alert's own file only
  const other = namedFiles([{ ecosystem: 'maven', manifest: 'pom.xml' }])
  expect(other('pom.xml')).toBe(true)
  expect(other('package.json')).toBe(false)
})

it('the semver step: unknown, prerelease and 0.x minor count as major', () => {
  const { npm, go, pip } = ECOSYSTEMS
  expect(semverStep(npm, '1.2.3', '1.2.4')).toBe('patch')
  expect(semverStep(npm, '1.2.3', '1.3.0')).toBe('minor')
  expect(semverStep(npm, '1.2.3', '2.0.0')).toBe('major')
  expect(semverStep(npm, '0.2.3', '0.2.4')).toBe('patch')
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

it('resolved steps: each version a file resolves that it did not at base, from the one below', () => {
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
  // unchanged, removed: no step; a file that did not have it: from none, major
  expect(resolvedSteps(npm, 'qs', at('l', '6.5.2'), at('l', '6.5.2'))).toEqual([])
  expect(resolvedSteps(npm, 'qs', at('l', '6.5.2'), [])).toEqual([])
  expect(resolvedSteps(npm, 'qs', at('l', '6.5.2'), at('m', '6.5.3'))).toEqual([
    { package: 'qs', from: null, to: '6.5.3', step: 'major' },
  ])
  // a step down is measured from the highest at base
  expect(resolvedSteps(npm, 'qs', at('l', '6.5.2'), at('l', '6.5.1'))).toEqual([
    { package: 'qs', from: '6.5.2', to: '6.5.1', step: 'major' },
  ])
})

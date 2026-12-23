import { expect, it } from 'vitest'
import { DockerSandbox } from '../sandbox/sandbox.js'
import { Store } from '../store/store.js'
import { GitWorkspaces } from '../workspace/git.js'
import type { FactoryDeps } from './deps.js'
import { checkEventRows } from './event-rows.testing.js'
import { Factory } from './factory.js'
import { WorkItems } from './items.js'
import { repoSandbox } from './onboard.js'
import {
  isBranchName,
  pendingRepoWarning,
  rejectRepoSecurity,
  repoSettings,
  SECURITY_OFF,
  securitySummary,
  unknownRepos,
} from './security.js'

checkEventRows()

it('is all off without a block, and a missing block changes nothing', () => {
  expect(repoSettings(undefined)).toEqual({})
  expect(repoSettings(null)).toEqual({})
  expect(SECURITY_OFF).toEqual({
    sources: [],
    queue: 'manual',
    merge: 'manual',
    merge_only: [],
    code_scanning_tools: ['CodeQL'],
    min_severity: 'medium',
  })
  expect(repoSettings({ 'o/r': {} })).toEqual({ 'o/r': { security: SECURITY_OFF } })
  expect(repoSettings({ 'o/r': null })).toEqual({ 'o/r': { security: SECURITY_OFF } })
  expect(securitySummary(SECURITY_OFF)).toEqual([])
})

it('reads every key of the block', () => {
  const s = repoSettings({
    'acme/shop': {
      security: {
        sources: ['dependabot', 'code-scanning', 'issues'],
        queue: 'auto',
        merge: 'auto',
        merge_only: ['patch', 'minor'],
        max_per_day: 5,
        max_cost_usd_per_day: 12.5,
      },
    },
  })['acme/shop']?.security
  expect(s).toEqual({
    sources: ['dependabot', 'code-scanning', 'issues'],
    queue: 'auto',
    merge: 'auto',
    merge_only: ['patch', 'minor'],
    max_per_day: 5,
    max_cost_usd_per_day: 12.5,
    code_scanning_tools: ['CodeQL'],
    min_severity: 'medium',
  })
  expect(securitySummary(s ?? SECURITY_OFF)).toEqual([
    'sources dependabot, code-scanning, issues',
    'queue auto',
    'merge auto',
    'merge only patch, minor',
    'max 5/day',
    'max $12.5/day',
  ])
})

it('refuses an unknown source or value, naming the repository and what is wrong', () => {
  const bad = (security: unknown) => () => repoSettings({ 'acme/shop': { security } })
  expect(bad({ sources: ['dependabot', 'snyk'] })).toThrow(
    /tiller\.yaml factory\.repos\.acme\/shop: security\.sources\.1: "snyk" is not one of dependabot, code-scanning, issues/,
  )
  expect(bad({ queue: 'yes' })).toThrow(
    /acme\/shop: security\.queue: "yes" is not one of manual, auto/,
  )
  expect(bad({ merge: true })).toThrow(/acme\/shop: security\.merge: true is not one of/)
  expect(bad({ merge_only: ['patch', 'huge'] })).toThrow(
    /acme\/shop: security\.merge_only\.1: "huge" is not one of patch, minor, major/,
  )
  expect(bad({ sources: ['issues', 'issues'] })).toThrow(/acme\/shop: security\.sources: .*twice/)
  for (const n of [0, -1, '3'])
    expect(bad({ max_cost_usd_per_day: n })).toThrow(/acme\/shop: security\.max_cost_usd_per_day/)
  for (const n of [0, 1.5])
    expect(bad({ max_per_day: n })).toThrow(/acme\/shop: security\.max_per_day/)
  expect(bad({ min_severity: 'none' })).toThrow(
    /acme\/shop: security\.min_severity: "none" is not one of low, medium, high, critical/,
  )
  expect(bad({ code_scanning_tools: [] })).toThrow(/acme\/shop: security\.code_scanning_tools/)
  expect(bad({ code_scanning_tools: ['CodeQL', 'CodeQL'] })).toThrow(/twice/)
  expect(bad({ auto_merge: true })).toThrow(/acme\/shop: security: unknown key auto_merge/)
  expect(() => repoSettings({ 'acme/shop': { secuirty: {} } })).toThrow(
    /acme\/shop: unknown key secuirty/,
  )
  expect(() => repoSettings({ shop: {} })).toThrow(
    /factory\.repos\.shop: the key must be owner\/name/,
  )
  expect(() => repoSettings(['acme/shop'])).toThrow(/factory\.repos: a map/)
})

it('reads the code scanning keys', () => {
  const s = repoSettings({
    'acme/shop': {
      security: {
        sources: ['code-scanning'],
        code_scanning_tools: ['CodeQL', 'Semgrep OSS'],
        min_severity: 'high',
      },
    },
  })['acme/shop']?.security
  expect(s).toMatchObject({ code_scanning_tools: ['CodeQL', 'Semgrep OSS'], min_severity: 'high' })
})

it('names repositories the factory does not know', () => {
  const s = repoSettings({ 'o/known': {}, 'o/typo': {} })
  expect(unknownRepos(s, ['o/known', 'o/other'])).toEqual(['o/typo'])
})

// autonomy is granted by the factory's operator only, never by the repository it is about
it('refuses a security block in the repository .factory/factory.yaml', () => {
  const file = 'sandbox:\n  toolchains: []\nsecurity:\n  queue: auto\n'
  expect(() => rejectRepoSecurity(file, '.factory/factory.yaml')).toThrow(
    /\.factory\/factory\.yaml: `security:` is not allowed in a repository/,
  )
  // every task and every onboarding read the file through here
  expect(() => repoSandbox(file)).toThrow(/`security:` is not allowed in a repository/)
  expect(() => repoSandbox('security: {}\n')).toThrow(/not allowed/)
  // even empty: no one should think it took effect
  expect(() => repoSandbox('security:\n')).toThrow(/not allowed/)
  expect(() => rejectRepoSecurity('preflight: { max_files: 3 }\n', 'x')).not.toThrow()
  expect(() => rejectRepoSecurity(undefined, 'x')).not.toThrow()
})

function factoryWith(deps: Partial<FactoryDeps>) {
  const items = new WorkItems(new Store(':memory:', '/tmp/unused'))
  const make = (more: Partial<FactoryDeps> = {}) =>
    new Factory({
      items,
      sandbox: new DockerSandbox(),
      workspaces: new GitWorkspaces('/tmp/unused-cache'),
      root: '/tmp/unused-root',
      ...deps,
      ...more,
    })
  return { items, make }
}

// not a load error: `tiller repo add` must still work with the entry already in tiller.yaml
it('keeps settings for a repository the factory does not know yet, and applies them once it does', () => {
  const repos = repoSettings({
    'o/listed': {},
    'o/later': { security: { sources: ['dependabot'] } },
    'o/typo': {},
  })
  const { items, make } = factoryWith({
    repos,
    projects: [{ repo: 'o/listed', profile: 'p', config: 'c', label: 'tiller' }],
  })
  const factory = make()
  expect(factory.pendingRepoSettings()).toEqual(['o/later', 'o/typo'])
  expect(factory.repositories().map((r) => r.repo)).toEqual(['o/listed'])
  expect(pendingRepoWarning('o/typo')).toMatch(
    /factory\.repos\.o\/typo: not a repository of the factory yet/,
  )
  // onboarded later: the entry applies, no restart of the settings needed
  items.repos.set({ repo: 'o/later', profile: null, config: 'c', label: null, checked: null })
  expect(factory.pendingRepoSettings()).toEqual(['o/typo'])
  expect(factory.repositories().find((r) => r.repo === 'o/later')?.on).toEqual([
    'sources dependabot',
  ])
})

it('lists every known repository with what is switched on', () => {
  const { items, make } = factoryWith({
    repos: repoSettings({
      'o/listed': { security: { sources: ['dependabot'], merge_only: ['patch'] } },
    }),
    projects: [{ repo: 'o/listed', profile: 'p', config: 'c', label: 'deps' }],
  })
  items.repos.set({ repo: 'o/added', profile: null, config: 'c', label: null, checked: null })
  const factory = make()
  expect(
    factory.repositories().map(({ repo, source, label, on }) => [repo, source, label, on]),
  ).toEqual([
    ['o/added', 'onboarded', null, []],
    ['o/listed', 'tiller.yaml', 'deps', ['sources dependabot', 'merge only patch']],
  ])
})

it('reads base, a branch name, and refuses one git would not take', () => {
  expect(repoSettings({ 'o/r': { base: 'next' } })['o/r']?.base).toBe('next')
  expect(repoSettings({ 'o/r': { base: 'release/1.x' } })['o/r']?.base).toBe('release/1.x')
  // none: the default branch, and the key is not there at all
  expect(repoSettings({ 'o/r': {} })['o/r']).not.toHaveProperty('base')
  expect(isBranchName('next')).toBe(true)
  for (const bad of [
    '',
    '-next',
    '.next',
    'a..b',
    'a//b',
    'next/',
    'next.',
    'next.lock',
    'a/.b',
    'HEAD',
    'x y',
    'a~1',
    'a^',
    'a:b',
    'a@{1}',
    'refs\\heads',
    'x'.repeat(202),
  ]) {
    expect(isBranchName(bad), bad).toBe(false)
    expect(() => repoSettings({ 'o/r': { base: bad } }), bad).toThrow(
      `tiller.yaml factory.repos.o/r: base: ${JSON.stringify(bad)} is not a valid branch name`,
    )
  }
  expect(() => repoSettings({ 'o/r': { base: 5 } })).toThrow(
    /tiller.yaml factory.repos.o\/r: base: .*expected string/,
  )
})

it("reads the operator's review settings for a repository, checked as factory.review is", () => {
  expect(
    repoSettings({ 'acme/shop': { review: { enabled: true, fix: 'auto', max_rounds: 3 } } }),
  ).toEqual({
    'acme/shop': { security: SECURITY_OFF, review: { enabled: true, fix: 'auto', max_rounds: 3 } },
  })
  expect(() => repoSettings({ 'acme/shop': { review: { fix: 'always' } } })).toThrow(
    /tiller\.yaml factory\.repos\.acme\/shop: review\.fix: "always" is not one of off, auto/,
  )
  expect(() => repoSettings({ 'acme/shop': { review: { rounds: 2 } } })).toThrow(
    /acme\/shop: review: unknown key rounds/,
  )
})

it('a repository may set its own queue.overlap; absent = the factory setting', () => {
  expect(repoSettings({ 'o/r': { queue: { overlap: 'off' } } })).toEqual({
    'o/r': { security: SECURITY_OFF, queue: { overlap: 'off' } },
  })
  expect(repoSettings({ 'o/r': { queue: {} } })).toEqual({ 'o/r': { security: SECURITY_OFF } })
  expect(() => repoSettings({ 'o/r': { queue: { overlap: 'wait' } } })).toThrow(
    /factory\.repos\.o\/r: queue\.overlap: "wait" is not one of hold, off/,
  )
  expect(() => repoSettings({ 'o/r': { queue: { overlpa: 'off' } } })).toThrow(
    /factory\.repos\.o\/r: queue: unknown key overlpa/,
  )
})

it('approach.paths: globs per repository whose change wants an approach; a bad glob or key names the repository', () => {
  expect(
    repoSettings({ 'o/r': { approach: { paths: ['src/auth/**', 'db/schema.sql'] } } }),
  ).toEqual({
    'o/r': { security: SECURITY_OFF, approach: { paths: ['src/auth/**', 'db/schema.sql'] } },
  })
  // none set: no `approach` key at all
  expect(repoSettings({ 'o/r': { base: 'next' } })['o/r']).not.toHaveProperty('approach')
  expect(() => repoSettings({ 'o/r': { approach: { paths: ['src/../x'] } } })).toThrow(
    'tiller.yaml factory.repos.o/r: approach.paths.0: "src/../x" has a . or .. segment',
  )
  expect(() => repoSettings({ 'o/r': { approach: { paths: 'src/**' } } })).toThrow(
    /factory\.repos\.o\/r: approach\.paths/,
  )
  expect(() => repoSettings({ 'o/r': { approach: { paths: [], on: true } } })).toThrow(
    'tiller.yaml factory.repos.o/r: approach: unknown key on',
  )
})

import { expect, it } from 'vitest'
import {
  branchName,
  commitMessage,
  issueKey,
  NAMING_DEFAULTS,
  namingSettings,
  prTitle,
  resolveNaming,
} from './naming.js'

const gh = {
  id: 'T-10',
  title: 'Onboarding: propose a build check',
  repo: 'o/r',
  external_url: 'https://github.com/o/r/issues/74',
}
const jira = { ...gh, external_url: 'https://acme.atlassian.net/browse/ABC-123' }
const manual = { ...gh, external_url: null }

it('by default: tiller/<id>-<slug>, the agent subject, the title', () => {
  expect(branchName(NAMING_DEFAULTS, gh)).toBe('tiller/t-10-onboarding-propose-a-build-check')
  expect(commitMessage(NAMING_DEFAULTS, gh, 'Propose a build check', 2)).toBe(
    'Propose a build check\n\nTiller-Task: T-10\nTiller-Run: 2\nRefs: #74',
  )
  expect(commitMessage(NAMING_DEFAULTS, manual, undefined)).toBe(
    'Onboarding: propose a build check\n\nTiller-Task: T-10',
  )
  expect(prTitle(NAMING_DEFAULTS, gh)).toBe('Onboarding: propose a build check')
})

it('the key of the issue: Jira, the own repository, another one, none', () => {
  expect(issueKey(jira)).toBe('ABC-123')
  expect(issueKey(gh)).toBe('#74')
  expect(issueKey({ ...gh, external_url: 'https://github.com/x/y/issues/3' })).toBe('x/y#3')
  expect(issueKey(manual)).toBe('T-10')
})

it('a Jira convention: the key first in branch, commit and pull request', () => {
  const s = namingSettings({
    branch: 'feature/{key}-{slug}',
    commit: '[{key}][{author}] {subject}',
    pr_title: '[{key}] {title}',
    author: 'JSM',
  })
  expect(branchName(s, jira)).toBe('feature/ABC-123-onboarding-propose-a-build-check')
  expect(commitMessage(s, jira, 'Propose a build check', 1)).toBe(
    '[ABC-123][JSM] Propose a build check\n\nTiller-Task: T-10\nTiller-Run: 1\nRefs: ABC-123',
  )
  expect(prTitle(s, jira)).toBe('[ABC-123] Onboarding: propose a build check')
  // a GitHub key loses its # in a branch; with no key the id stands in
  expect(branchName(s, gh)).toBe('feature/74-onboarding-propose-a-build-check')
  expect(branchName(s, manual)).toBe('feature/T-10-onboarding-propose-a-build-check')
})

it('values never make a bad branch name: no spaces, no diacritics, no empty parts', () => {
  const s = namingSettings({ branch: '{author}/{id}-{slug}' })
  expect(branchName(s, { ...manual, title: 'Příliš žluťoučký kůň: `úpěl` ďábelské ódy!' })).toBe(
    'TLR/t-10-prilis-zlutoucky-kun-upel-dabelske-ody',
  )
  // nothing usable in the title: no dangling dash
  expect(branchName(s, { ...manual, title: '!!! ???' })).toBe('TLR/t-10')
  // whole words up to 40 characters
  expect(branchName(NAMING_DEFAULTS, { ...manual, title: `${'a'.repeat(30)} second word` })).toBe(
    `tiller/t-10-${'a'.repeat(30)}-second`,
  )
})

it('refuses masks git or the factory cannot use, and says why', () => {
  expect(() => namingSettings({ branch: 'tiller/{id} {slug}' })).toThrow(/a space/)
  expect(() => namingSettings({ branch: '[{key}]-{slug}' })).toThrow('"[" is not allowed')
  expect(() => namingSettings({ branch: 'tiller/{slug}' })).toThrow(/needs \{id\} or \{key\}/)
  expect(() => namingSettings({ branch: 'tiller/{id}..x' })).toThrow(/"\.\."/)
  expect(() => namingSettings({ branch: '/{id}' })).toThrow(/empty part/)
  expect(() => namingSettings({ commit: '{subjekt}' })).toThrow(/unknown placeholder \{subjekt\}/)
  expect(() => namingSettings({ pr_title: '{subject}' })).toThrow(/unknown placeholder/)
  expect(() => namingSettings({ author: 'J S' })).toThrow()
  expect(() => namingSettings({ bogus: 1 })).toThrow()
})

it("the repository's .factory/factory.yaml wins field by field", () => {
  const factory = namingSettings({ commit: '[{author}] {subject}', author: 'TLR' })
  expect(resolveNaming(factory, 'git:\n  author: JSM\n')).toEqual({ ...factory, author: 'JSM' })
  expect(resolveNaming(factory, 'review: { fix: off }\n')).toEqual(factory)
  expect(resolveNaming(factory, undefined)).toEqual(factory)
  expect(() => resolveNaming(factory, 'git:\n  branch: "a b/{id}"\n')).toThrow(
    /^\.factory\/factory\.yaml git: branch: a space/,
  )
})

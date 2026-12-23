import { expect, it } from 'vitest'
import { parseSignal } from './model.js'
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

/** what shows as nothing: format and control characters, but the two joiners of scripts and emoji */
const INVISIBLE = /(?![‌‍])\p{Cf}|\p{Cc}/u

/**
 * What the forge could still act on in a title or a subject, wherever it stands: checked on the
 * line as it is, with its entities decoded, and with its backslashes dropped.
 */
function active(line: string): string[] {
  const decoded = line
    .replace(/&#(\d+);?/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);?/gi, (_, n: string) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&(commat|num);/g, (_, n: string) => (n === 'num' ? '#' : '@'))
  const found: string[] = []
  for (const text of [line, decoded, decoded.replace(/\\(?=[@#&])/g, '')]) {
    if (/@[A-Za-z0-9_-]/.test(text)) found.push('mention')
    if (/#\d|GH-\d/i.test(text)) found.push('reference')
    if (/\/(issues|pulls?|commits?|discussions)\/[0-9a-z]/i.test(text)) found.push('url')
  }
  return [...new Set(found)]
}

it('a title or subject cannot close an issue or notify from a commit or a pull request title', () => {
  const loud = {
    ...manual,
    title: 'Fix x, fixes #12 and o/r#3, GH-4, cc @octocat, see https://github.com/o/r/issues/5',
  }
  // broken by a space that shows, at the place a zero-width space would be in a comment
  const want =
    'Fix x, fixes # 12 and o/r# 3, GH- 4, cc @ octocat, see https://github.com/o/r/issues/ 5'
  expect(prTitle(NAMING_DEFAULTS, loud)).toBe(want)
  expect(commitMessage(NAMING_DEFAULTS, loud, undefined).split('\n')[0]).toBe(want)
  expect(
    commitMessage(NAMING_DEFAULTS, manual, 'thanks.@octocat closes GH-12').split('\n')[0],
  ).toBe('thanks.@ octocat closes GH- 12')
  // the factory's own key and trailer stay links
  const keyed = { ...NAMING_DEFAULTS, commit: '{key} {title}', pr_title: '{key} {title}' }
  const own = { ...loud, title: 'Plain title', external_url: 'https://github.com/o/r/issues/74' }
  expect(prTitle(keyed, own)).toBe('#74 Plain title')
  expect(commitMessage(keyed, own, undefined)).toContain('Refs: #74')
  // an ordinary title is as it was
  for (const title of [
    'Add a flag (v2) & docs',
    'Fix Map<string, T> in R&D mode, a && b; colour #fff!',
    'Support C# and F#, 50% faster [x]',
    'Use `<img>` for ![alt] text',
  ])
    expect(prTitle(NAMING_DEFAULTS, { ...manual, title })).toBe(title)
})

it('a title or subject has nothing invisible in it and can be searched for its words', () => {
  const bump = { ...manual, title: 'Bump @types/node from 1 to 2' }
  const title = prTitle(NAMING_DEFAULTS, bump)
  const subject = commitMessage(NAMING_DEFAULTS, bump, undefined).split('\n')[0] as string
  expect(title).toBe('Bump @ types/node from 1 to 2')
  expect(subject).toBe(title)
  // `git log --grep types/node` finds it; no character but the space was added, none taken
  expect(subject).toContain('types/node')
  expect(subject.replaceAll(' ', '')).toBe(bump.title.replaceAll(' ', ''))
  expect(INVISIBLE.test(subject)).toBe(false)
  // an agent's subject for the same change
  expect(
    commitMessage(NAMING_DEFAULTS, bump, 'Update @babel/core and @types/node').split('\n')[0],
  ).toBe('Update @ babel/core and @ types/node')
  // invisible characters a title came with are not kept: none hides in the result
  const hidden = {
    ...manual,
    title: 'Fix​ the⁠ par­ser ‮evil‬ ﻿now\u0007 @​bob #​7',
  }
  expect(prTitle(NAMING_DEFAULTS, hidden)).toBe('Fix the parser evil now @ bob # 7')
  // the joiners that a script or an emoji is written with stay
  const joined = { ...manual, title: 'می‌خواهم 👨‍👩‍👧' }
  expect(prTitle(NAMING_DEFAULTS, joined)).toBe(joined.title)
  // made safe twice (the agent's subject is, when it is read and when it is used) is the same
  const once = prTitle(NAMING_DEFAULTS, { ...manual, title: '@a #1 GH-2 /pull/3 &#64;b' })
  expect(prTitle(NAMING_DEFAULTS, { ...manual, title: once })).toBe(once)
})

it('no way of writing a mention or a reference stays active in a title or a subject', () => {
  const cases = [
    // where the earlier rules for subjects looked at what stands before the sign
    'thanks.@octocat and /@octocat and x@octocat',
    '(@octocat) "@octocat" `@octocat` -@octocat _@octocat',
    '@octocat',
    '@acme/security please look',
    '@-octocat @_octocat',
    'GH-12 gh-12 Gh-12',
    'fixes #12, closes o/r#12, resolves o-1/r.2#12, x#12',
    'fixes https://github.com/o/r/issues/12, closes https://github.com/o/r/pull/7',
    'see https://ghe.corp/o/r/pulls/7 https://github.com/o/r/commit/abc123 /discussions/9',
    // code is no shelter, nor a backslash
    '`@octocat fixes #12`',
    '``` @octocat fixes #12',
    '\\@octocat \\#12',
    // entities, should a forge decode them
    '&#64;octocat &#x40;octocat &commat;octocat &#35;12 &num;12 @&#111;ctocat #&#49;2 &#64octocat',
    // an invisible character between the sign and the name, or one hiding the name's start
    '@​octocat #​12 GH-​12 /issues/​12',
    '@⁠octocat #﻿12 @­octocat #‮12',
    // more than one line
    'Fix it\n\nfixes #12\ncc @octocat',
  ]
  for (const text of cases) {
    const item = { ...manual, title: text }
    const lines = [
      prTitle(NAMING_DEFAULTS, item),
      commitMessage(NAMING_DEFAULTS, item, undefined).split('\n')[0] as string,
      commitMessage(NAMING_DEFAULTS, manual, text).split('\n')[0] as string,
      // the agent's own subject, as it is read from its last message
      parseSignal(`done\nTILLER-COMMIT: ${text.replace(/\n/g, ' ')}\nTILLER: DONE`).subject ?? '',
    ]
    for (const line of lines) {
      expect(active(line), JSON.stringify(text)).toEqual([])
      expect(INVISIBLE.test(line), JSON.stringify(text)).toBe(false)
    }
  }
  // any mix of the parts: a fixed sequence, the same strings on every run
  const parts = [
    ...['`', '```', '\\', ' ', '.', '/', '(', '_', '-', '@', '#', '&', ';', '7', 'a'],
    ...['@user', '@org/team', '#1', 'o/r#22', 'GH-3', '&#64;', '&#x23;', '&commat;', '&num;'],
    ...['fixes ', 'https://github.com/o/r/issues/4', '​', '⁠', '‮', '﻿'],
  ]
  let seed = 20261223
  const next = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed % n
  }
  for (let i = 0; i < 500; i++) {
    const text = Array.from({ length: 1 + next(12) }, () => parts[next(parts.length)]).join('')
    const line = prTitle(NAMING_DEFAULTS, { ...manual, title: text })
    expect(active(line), JSON.stringify(text)).toEqual([])
    expect(INVISIBLE.test(line), JSON.stringify(text)).toBe(false)
  }
})

import { expect, it } from 'vitest'
import {
  allowedVersions,
  chooseTarget,
  compareVersions,
  githubRangeToSemver,
  inVulnerableRange,
  isPrerelease,
  isVersion,
  parseVersion,
} from './npm-versions.js'

it('parses strict versions only', () => {
  for (const v of ['1.2.3', '0.0.0', '1.2.3-beta.1', '1.2.3+build.5', '1.2.3-rc.1+sha.abc']) {
    expect(isVersion(v), v).toBe(true)
  }
  for (const v of ['v1.2.3', '=1.2.3', ' 1.2.3', '1.2', '1', '01.2.3', '1.2.3-01', '1.2.3 ', '']) {
    expect(isVersion(v), v).toBe(false)
  }
  expect(isVersion(`1.2.3-${'a'.repeat(300)}`)).toBe(false)
  expect(parseVersion('1.2.3-beta.1')?.prerelease).toEqual(['beta', 1])
})

it('compares by semver precedence', () => {
  expect(compareVersions('1.2.3', '1.10.0')).toBeLessThan(0)
  expect(compareVersions('1.0.0-beta', '1.0.0')).toBeLessThan(0)
  expect(compareVersions('1.0.0-alpha.2', '1.0.0-alpha.10')).toBeLessThan(0)
  expect(compareVersions('1.0.0+a', '1.0.0+b')).toBe(0)
  expect(() => compareVersions('1.0', '1.0.0')).toThrow(/not an npm version: 1.0/)
})

it('tells prereleases', () => {
  expect(isPrerelease('4.18.0-rc.1')).toBe(true)
  expect(isPrerelease('4.18.0')).toBe(false)
  expect(isPrerelease('4.18.0+build')).toBe(false)
})

it('converts the GitHub range forms to semver ranges', () => {
  expect(githubRangeToSemver('>= 4.0.0, < 4.17.21')).toBe('>=4.0.0 <4.17.21')
  expect(githubRangeToSemver('< 1.2.3')).toBe('<1.2.3')
  expect(githubRangeToSemver('<= 1.2.3')).toBe('<=1.2.3')
  expect(githubRangeToSemver('> 1.0.0, <= 1.5.0')).toBe('>1.0.0 <=1.5.0')
  expect(githubRangeToSemver('= 2.0.0')).toBe('=2.0.0')
  expect(githubRangeToSemver('>=4.0.0,<4.17.21')).toBe('>=4.0.0 <4.17.21')
  expect(githubRangeToSemver('< 2.0.0-beta.3')).toBe('<2.0.0-beta.3')
})

it('refuses ranges not of the GitHub form', () => {
  for (const r of [
    '',
    '^1.2.3',
    '~1.2.3',
    '1.2.3',
    '< 1.2',
    '>= 1.0.0 || < 0.5.0',
    '< v1.2.3',
    '>= 1.0.0,',
    '!= 1.0.0',
  ]) {
    expect(githubRangeToSemver(r), r).toBeNull()
  }
})

it('decides range membership', () => {
  const r = '>= 4.0.0, < 4.17.21'
  expect(inVulnerableRange('4.0.0', r)).toBe(true)
  expect(inVulnerableRange('4.17.20', r)).toBe(true)
  expect(inVulnerableRange('4.17.21', r)).toBe(false)
  expect(inVulnerableRange('3.10.1', r)).toBe(false)
  expect(inVulnerableRange('1.2.2', '< 1.2.3')).toBe(true)
  expect(inVulnerableRange('1.2.3', '< 1.2.3')).toBe(false)
  expect(inVulnerableRange('2.0.0', '= 2.0.0')).toBe(true)
  expect(inVulnerableRange('2.0.1', '= 2.0.0')).toBe(false)
})

it('places prereleases in ranges by their order', () => {
  const r = '>= 4.0.0, < 4.17.21'
  expect(inVulnerableRange('4.17.21-rc.1', r)).toBe(true)
  expect(inVulnerableRange('4.17.21-rc.1', '< 4.17.20')).toBe(false)
  expect(inVulnerableRange('4.0.0-beta', r)).toBe(false)
})

it('treats a range it cannot read as holding every version', () => {
  expect(inVulnerableRange('9.9.9', '^1.0.0')).toBe(true)
  expect(allowedVersions(['1.0.0', '2.0.0'], [], ['whatever'])).toEqual([])
})

it('allows released, non-prerelease, non-deprecated versions outside every range', () => {
  const versions = ['2.0.0', '1.0.0', '1.1.0', '1.2.0-beta.1', '1.2.0', '1.3.0', 'garbage', '1.4.0']
  expect(allowedVersions(versions, ['1.3.0'], ['< 1.1.0', '= 1.2.0'])).toEqual([
    '1.1.0',
    '1.4.0',
    '2.0.0',
  ])
  expect(allowedVersions(versions, [], [])).toEqual([
    '1.0.0',
    '1.1.0',
    '1.2.0',
    '1.3.0',
    '1.4.0',
    '2.0.0',
  ])
})

it('chooses the lowest allowed version in the current major', () => {
  expect(chooseTarget('1.0.0', ['1.4.0', '1.2.0', '2.0.0'])).toEqual({
    version: '1.2.0',
    majorBump: false,
  })
})

it('chooses the lowest allowed version overall as a major bump when the major has none', () => {
  expect(chooseTarget('1.0.0', ['3.0.0', '2.1.0', '2.0.0'])).toEqual({
    version: '2.0.0',
    majorBump: true,
  })
})

it('chooses nothing when nothing is allowed above the current version', () => {
  expect(chooseTarget('1.5.0', [])).toBeNull()
  expect(chooseTarget('1.5.0', ['1.0.0', '1.4.0', '0.9.0'])).toBeNull()
  expect(chooseTarget('not-a-version', ['1.0.0'])).toBeNull()
})

it('T-22: lodash skips the deprecated 4.18.0', () => {
  const versions = ['4.17.20', '4.17.21', '4.17.22', '4.18.0-rc.1', '4.18.0', '4.18.1', '5.0.0']
  const deprecated = ['4.18.0']
  const ranges = ['>= 4.0.0, < 4.18.0']
  const allowed = allowedVersions(versions, deprecated, ranges)
  expect(allowed).toEqual(['4.18.1', '5.0.0'])
  expect(chooseTarget('4.17.20', allowed)).toEqual({ version: '4.18.1', majorBump: false })
})

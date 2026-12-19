import { expect, it } from 'vitest'
import {
  compareGoVersions,
  goRangeReadable,
  inGoVulnerableRange,
  isGoVersion,
  isPseudoVersion,
} from './go-versions.js'

it('reads release versions, with or without v; a pseudo-version is none', () => {
  for (const v of ['v0.17.0', '0.17.0', 'v2.0.0+incompatible', 'v1.0.0-rc.1'])
    expect(isGoVersion(v), v).toBe(true)
  for (const v of [
    'v0.0.0-20231011155231-abcdef123456',
    'v1.2.4-0.20231011155231-abcdef123456',
    'v1.2.3-pre.0.20231011155231-abcdef123456',
  ]) {
    expect(isPseudoVersion(v), v).toBe(true)
    expect(isGoVersion(v), v).toBe(false)
  }
  for (const v of ['v1.2', 'latest', 'v1.2.3.4', '']) expect(isGoVersion(v), v).toBe(false)
  expect(isPseudoVersion('v1.0.0-rc.1')).toBe(false)
})

it('orders by semver, +incompatible aside', () => {
  expect(['v1.10.0', 'v1.2.0', 'v1.2.0-rc.1', '1.3.0'].sort(compareGoVersions)).toEqual([
    'v1.2.0-rc.1',
    'v1.2.0',
    '1.3.0',
    'v1.10.0',
  ])
  expect(compareGoVersions('v2.0.0+incompatible', 'v2.0.0')).toBe(0)
  expect(() => compareGoVersions('v0.0.0-20231011155231-abcdef123456', 'v1.0.0')).toThrow()
})

it("holds a version against GitHub's vulnerable ranges", () => {
  expect(goRangeReadable('< 0.17.0')).toBe(true)
  expect(goRangeReadable('>= v1.0.0, < v1.5.3')).toBe(true)
  expect(goRangeReadable('< 0.17')).toBe(false)
  expect(inGoVulnerableRange('v0.16.0', '< 0.17.0')).toBe(true)
  expect(inGoVulnerableRange('v0.17.0', '< 0.17.0')).toBe(false)
  expect(inGoVulnerableRange('v0.17.0-rc.1', '< 0.17.0')).toBe(true)
  expect(inGoVulnerableRange('v1.5.3', '>= 1.0.0, < 1.5.3')).toBe(false)
  expect(inGoVulnerableRange('v2.0.0+incompatible', '= 2.0.0')).toBe(true)
  expect(inGoVulnerableRange('v9.0.0', 'nonsense')).toBe(true)
})

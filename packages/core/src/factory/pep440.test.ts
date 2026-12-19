import { expect, it } from 'vitest'
import {
  comparePep440,
  inPipVulnerableRange,
  isPep440,
  parsePep440,
  pipRangeReadable,
} from './pep440.js'

it('reads PEP 440 versions, normalized spellings included, and nothing else', () => {
  for (const v of [
    '1',
    '1.0',
    '2.31.0',
    '1!2.0',
    '1.0a1',
    '1.0.alpha.1',
    '1.0-rc.2',
    '1.0c3',
    '1.0.post1',
    '1.0-1',
    '1.0.dev3',
    '1.0a1.post2.dev3',
    '1.0+ubuntu.1',
    'v1.0',
  ])
    expect(isPep440(v), v).toBe(true)
  for (const v of [
    '',
    'latest',
    '1.0.*',
    '1..0',
    '1.0-beta-x',
    '==1.0',
    '1.0+',
    'git+https://x',
    '1.0 2.0',
  ])
    expect(isPep440(v), v).toBe(false)
  expect(parsePep440('1!2.0.0-RC.1.post2.dev3+Local.7')).toEqual({
    epoch: 1,
    release: [2],
    pre: ['rc', 1],
    post: 2,
    dev: 3,
    local: ['local', 7],
  })
})

it('orders versions as PEP 440 does', () => {
  const sorted = [
    '1.0.dev0',
    '1.0a1.dev1',
    '1.0a1',
    '1.0b2',
    '1.0rc1',
    '1.0',
    '1.0+abc',
    '1.0+5',
    '1.0.post1.dev0',
    '1.0.post1',
    '1.1.dev1',
    '1.1',
    '1.10',
    '2!0.1',
  ]
  const shuffled = [...sorted].reverse()
  expect(shuffled.sort(comparePep440)).toEqual(sorted)
  expect(comparePep440('1.0', '1.0.0')).toBe(0)
  expect(comparePep440('1.0c1', '1.0rc1')).toBe(0)
  expect(comparePep440('1.0-1', '1.0.post1')).toBe(0)
  expect(() => comparePep440('1.0', 'x')).toThrow('not a PEP 440 version: x')
})

it("holds a version against GitHub's vulnerable ranges", () => {
  expect(pipRangeReadable('>= 2.0, < 2.31.0')).toBe(true)
  expect(pipRangeReadable('< 2.31')).toBe(true)
  expect(pipRangeReadable('~= 2.0')).toBe(false)
  expect(pipRangeReadable('[1.0, 2.0)')).toBe(false)
  expect(pipRangeReadable('')).toBe(false)
  expect(inPipVulnerableRange('2.30.0', '>= 2.0, < 2.31.0')).toBe(true)
  expect(inPipVulnerableRange('2.31.0', '>= 2.0, < 2.31.0')).toBe(false)
  expect(inPipVulnerableRange('2.31', '< 2.31.0')).toBe(false)
  // a prerelease of the fixed version is before it: inside
  expect(inPipVulnerableRange('2.31.0rc1', '< 2.31.0')).toBe(true)
  expect(inPipVulnerableRange('1.9.post1', '<= 1.9')).toBe(false)
  expect(inPipVulnerableRange('1.9', '= 1.9.0')).toBe(true)
  // a local build is its public version
  expect(inPipVulnerableRange('1.9+ubuntu1', '= 1.9')).toBe(true)
  expect(inPipVulnerableRange('1.9+ubuntu1', '<= 1.9')).toBe(true)
  // a range that cannot be read holds every version
  expect(inPipVulnerableRange('99.0', 'whatever')).toBe(true)
})

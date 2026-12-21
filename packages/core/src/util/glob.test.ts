import { expect, it } from 'vitest'
import { globToRegExp, matchGlobs } from './glob.js'

const m = (glob: string, path: string) => globToRegExp(glob).test(path)

it('matches the whole path, literally where there is no wildcard', () => {
  expect(m('src/gateway.ts', 'src/gateway.ts')).toBe(true)
  expect(m('src/gateway.ts', 'pkg/src/gateway.ts')).toBe(false)
  expect(m('src/gateway.ts', 'src/gateway.ts.bak')).toBe(false)
  expect(m('gateway.ts', 'src/gateway.ts')).toBe(false)
  // regex characters are literal
  expect(m('a.b(c)+[d]$', 'a.b(c)+[d]$')).toBe(true)
  expect(m('a.b', 'axb')).toBe(false)
})

it('`*` and `?` stay within one path segment', () => {
  expect(m('src/*.ts', 'src/gateway.ts')).toBe(true)
  expect(m('src/*.ts', 'src/sandbox/gateway.ts')).toBe(false)
  expect(m('src/*', 'src/')).toBe(true)
  expect(m('src/gate?ay.ts', 'src/gateway.ts')).toBe(true)
  expect(m('src/gate?ay.ts', 'src/gate/ay.ts')).toBe(false)
  expect(m('*', 'a/b')).toBe(false)
})

it('`**` spans any number of segments, none included', () => {
  expect(m('src/**', 'src/a.ts')).toBe(true)
  expect(m('src/**', 'src/a/b/c.ts')).toBe(true)
  expect(m('src/**', 'srcx/a.ts')).toBe(false)
  expect(m('src/**', 'src')).toBe(false)
  expect(m('**/gateway.ts', 'gateway.ts')).toBe(true)
  expect(m('**/gateway.ts', 'a/b/gateway.ts')).toBe(true)
  expect(m('**/gateway.ts', 'a/b/my-gateway.ts')).toBe(false)
  expect(m('src/**/verify/*.ts', 'src/verify/a.ts')).toBe(true)
  expect(m('src/**/verify/*.ts', 'src/x/y/verify/a.ts')).toBe(true)
  expect(m('src/**/verify/*.ts', 'src/x/verify/y/a.ts')).toBe(false)
  expect(m('**', 'anything/at/all')).toBe(true)
})

it('a trailing slash means everything below; a leading ./ is dropped', () => {
  expect(m('packages/core/src/sandbox/', 'packages/core/src/sandbox/gateway.ts')).toBe(true)
  expect(m('packages/core/src/sandbox/', 'packages/core/src/sandboxes/x.ts')).toBe(false)
  expect(m('./src/*.ts', 'src/a.ts')).toBe(true)
})

it('matchGlobs keeps the paths any glob matches, in order', () => {
  const paths = ['README.md', 'src/sandbox/gateway.ts', 'src/util/x.ts', 'src/verify/run.ts']
  expect(matchGlobs(paths, ['src/sandbox/**', 'src/verify/**'])).toEqual([
    'src/sandbox/gateway.ts',
    'src/verify/run.ts',
  ])
  expect(matchGlobs(paths, [])).toEqual([])
})

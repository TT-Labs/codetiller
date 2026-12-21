import { expect, it } from 'vitest'
import { globProblem, globToRegExp, matchGlobs } from './glob.js'

const m = (glob: string, path: string) => globToRegExp(glob).test(path)

it('matches the whole path, literally where there is no wildcard', () => {
  expect(m('src/gateway.ts', 'src/gateway.ts')).toBe(true)
  expect(m('src/gateway.ts', 'pkg/src/gateway.ts')).toBe(false)
  expect(m('src/gateway.ts', 'src/gateway.ts.bak')).toBe(false)
  expect(m('gateway.ts', 'src/gateway.ts')).toBe(false)
  expect(m('src/*.ts', 'src/gateway.ts.bak')).toBe(false)
  // regex characters are literal
  expect(m('a.b(c)+$', 'a.b(c)+$')).toBe(true)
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

it('an entry is read as meant: no entry that names a path silently matches nothing', () => {
  // a directory written without a slash: itself and everything below it, nothing beside it
  expect(m('src/auth', 'src/auth/token.ts')).toBe(true)
  expect(m('src/auth', 'src/auth/deep/a.ts')).toBe(true)
  expect(m('src/auth', 'src/auth')).toBe(true)
  expect(m('src/auth', 'src/authz/a.ts')).toBe(false)
  expect(m('src/auth', 'src/auth.ts')).toBe(false)
  // a leading slash is the repository's root
  expect(m('/src/auth/', 'src/auth/token.ts')).toBe(true)
  expect(m('/src/*.ts', 'src/a.ts')).toBe(true)
  expect(m('/src/*.ts', 'x/src/a.ts')).toBe(false)
  // surrounding whitespace, as YAML leaves it from a quoted entry
  expect(m(' src/auth/** ', 'src/auth/a.ts')).toBe(true)
  expect(m('src/gateway.ts\t', 'src/gateway.ts')).toBe(true)
})

it('entries that cannot name a path of the repository are refused, saying why', () => {
  for (const ok of ['src/auth', '/src/auth/', ' **/x.ts ', './a/*.ts', 'a b/c.ts'])
    expect(globProblem(ok)).toBeUndefined()
  expect(globProblem('  ')).toBe('is empty')
  expect(globProblem('/')).toBe('is empty')
  expect(globProblem('src/../auth')).toBe('has a . or .. segment')
  expect(globProblem('src/./auth')).toBe('has a . or .. segment')
  expect(globProblem('src//auth')).toBe('has an empty segment (//)')
  expect(globProblem('src\\auth')).toMatch(/backslash/)
  expect(globProblem('src/[ab].ts')).toMatch(/only \*, \*\* and \? are wildcards/)
  expect(globProblem('src/{a,b}.ts')).toMatch(/only/)
})

it('a name with a newline or other odd characters does not escape a glob', () => {
  expect(m('src/auth/', 'src/auth/a\nb.ts')).toBe(true)
  expect(m('src/auth', 'src/auth/```\n## x.ts')).toBe(true)
  expect(m('src/**', 'src/x\n/y.ts')).toBe(true)
  expect(m('**/gateway.ts', 'a\nb/gateway.ts')).toBe(true)
  // `*` and `?` match a newline within a segment, still not a slash
  expect(m('src/*.ts', 'src/a\nb.ts')).toBe(true)
  expect(m('src/?.ts', 'src/\n.ts')).toBe(true)
  expect(m('src/*.ts', 'src/a/b.ts')).toBe(false)
})

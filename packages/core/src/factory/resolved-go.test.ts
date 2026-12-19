import { expect, it } from 'vitest'
import { goModVersions } from './resolved-go.js'

const mod = (body: string, go = '1.21') =>
  `module example.com/app\n\ngo ${go}\n\ntoolchain go1.21.5\n\n${body}\n`

it('reads the version go.mod requires, direct or indirect, in a block or on one line', () => {
  const text = mod(`require (
\tgithub.com/pkg/errors v0.9.1
\tgolang.org/x/net v0.17.0 // indirect
)

require golang.org/x/text v0.13.0
`)
  expect(goModVersions(text, 'golang.org/x/net')).toEqual({ versions: ['v0.17.0'] })
  expect(goModVersions(text, 'golang.org/x/text')).toEqual({ versions: ['v0.13.0'] })
  // a package path is held against the version of the module that provides it
  expect(goModVersions(text, 'golang.org/x/net/http2')).toEqual({ versions: ['v0.17.0'] })
  // not required by a tidy go.mod of go >= 1.17: not in the build
  expect(goModVersions(text, 'golang.org/x/crypto')).toEqual({ versions: [] })
  expect(goModVersions(text, 'golang.org/x/netx')).toEqual({ versions: [] })
})

it('applies a replace to the same module; another module or a directory cannot tell', () => {
  const req = 'require golang.org/x/net v0.10.0\n'
  expect(
    goModVersions(
      mod(`${req}replace golang.org/x/net => golang.org/x/net v0.17.0`),
      'golang.org/x/net',
    ),
  ).toEqual({ versions: ['v0.17.0'] })
  expect(
    goModVersions(
      mod(`${req}replace golang.org/x/net v0.10.0 => golang.org/x/net v0.18.0`),
      'golang.org/x/net',
    ),
  ).toEqual({ versions: ['v0.18.0'] })
  // a replace of another version does not apply
  expect(
    goModVersions(
      mod(`${req}replace golang.org/x/net v0.9.0 => golang.org/x/net v0.18.0`),
      'golang.org/x/net',
    ),
  ).toEqual({ versions: ['v0.10.0'] })
  expect(
    goModVersions(mod(`${req}replace golang.org/x/net => ../net`), 'golang.org/x/net'),
  ).toEqual({
    why: 'it replaces golang.org/x/net with the directory ../net: no release to check',
  })
  expect(
    goModVersions(
      mod(`${req}replace (\n\tgolang.org/x/net => github.com/fork/net v0.17.0\n)`),
      'golang.org/x/net',
    ),
  ).toEqual({
    why: 'it replaces golang.org/x/net with another module, github.com/fork/net v0.17.0',
  })
})

it('fails closed on a pseudo-version, an old go.mod that need not list the module, and text it cannot read', () => {
  expect(
    goModVersions(
      mod('require golang.org/x/net v0.0.0-20231011155231-abcdef123456'),
      'golang.org/x/net',
    ),
  ).toEqual({
    why: 'it resolves golang.org/x/net to the pseudo-version v0.0.0-20231011155231-abcdef123456, a commit and not a release: it cannot be held against the vulnerable ranges',
  })
  expect(
    goModVersions(mod('require github.com/pkg/errors v0.9.1', '1.16'), 'golang.org/x/net'),
  ).toEqual({
    why: 'it declares go 1.16, before 1.17, and need not list every module the build uses; golang.org/x/net is not in it',
  })
  // an old go.mod that does list it is read
  expect(
    goModVersions(mod('require golang.org/x/net v0.17.0', '1.16'), 'golang.org/x/net'),
  ).toEqual({ versions: ['v0.17.0'] })
  expect(
    goModVersions(mod('require (\n\tgolang.org/x/net v0.17.0\n'), 'golang.org/x/net'),
  ).toMatchObject({ why: expect.stringMatching(/^it does not parse/) })
  expect(goModVersions('{"not": "go.mod"}', 'golang.org/x/net')).toMatchObject({
    why: expect.any(String),
  })
  expect(goModVersions(mod('require golang.org/x/net latest'), 'golang.org/x/net')).toEqual({
    why: 'it resolves golang.org/x/net to latest, which is not a module version',
  })
})

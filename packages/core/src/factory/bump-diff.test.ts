import { describe, expect, it } from 'vitest'
import { type BumpInput, bumpProblems, type FileChange } from './bump-diff.js'

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`
const reg = (name: string, v: string) =>
  `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${v}.tgz`

/** package.json asking for the given dependencies */
const manifest = (deps: Record<string, string>, extra: Record<string, unknown> = {}) =>
  json({ name: 'web', version: '1.0.0', dependencies: deps, ...extra })

/** package-lock.json v3 with the given installed versions (and what the root asks for) */
const lock = (
  installed: Record<string, string>,
  deps: Record<string, string>,
  resolved: (name: string, v: string) => string = reg,
) =>
  json({
    name: 'web',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'web', version: '1.0.0', dependencies: deps },
      ...Object.fromEntries(
        Object.entries(installed).map(([n, v]) => [
          `node_modules/${n}`,
          { version: v, resolved: resolved(n, v), integrity: `sha512-${n}${v}` },
        ]),
      ),
    },
  })

const npm = (changes: FileChange[], o: Partial<BumpInput> = {}): string[] =>
  bumpProblems({
    ecosystem: 'npm',
    package: 'lodash',
    manifests: ['web/package.json'],
    lockfiles: ['web/package-lock.json'],
    changes,
    ...o,
  })

/** the bump itself: lodash ^4.17.20 → ^4.17.21, installed 4.17.20 → 4.17.21, qs stays */
const bump = (
  head: { deps?: Record<string, string>; extra?: Record<string, unknown> } = {},
  installed: Record<string, string> = {},
) => {
  const deps = head.deps ?? { lodash: '^4.17.21', qs: '^6.11.0' }
  return [
    {
      path: 'web/package.json',
      base: manifest({ lodash: '^4.17.20', qs: '^6.11.0' }),
      head: manifest(deps, head.extra),
    },
    {
      path: 'web/package-lock.json',
      base: lock({ lodash: '4.17.20', qs: '6.11.0' }, { lodash: '^4.17.20', qs: '^6.11.0' }),
      head: lock({ lodash: '4.17.21', qs: '6.11.0', ...installed }, deps),
    },
  ]
}

describe('npm', () => {
  it('the bump alone: nothing to say', () => {
    expect(npm(bump())).toEqual([])
    // the lockfile alone, the manifest unchanged (a transitive bump)
    expect(npm(bump().slice(1))).toEqual([])
  })

  it('a new dependency in package.json, and in the lockfile, is more than the bump', () => {
    const changes = bump(
      { deps: { lodash: '^4.17.21', qs: '^6.11.0', evil: '^1.0.0' } },
      { evil: '1.0.0' },
    )
    expect(npm(changes)).toEqual([
      'web/package.json: changes more than the version of lodash',
      'web/package-lock.json: changes more than the version of lodash',
    ])
  })

  it('overrides and resolutions are more than the bump, of any package', () => {
    expect(npm(bump({ extra: { overrides: { qs: 'npm:evil-qs@1.0.0' } } }))).toEqual([
      'web/package.json: changes more than the version of lodash',
    ])
    expect(npm(bump({ extra: { overrides: { lodash: '4.17.21' } } }))).toEqual([
      'web/package.json: changes more than the version of lodash',
    ])
    expect(npm(bump({ extra: { resolutions: { qs: '6.11.1' } } }))).toEqual([
      'web/package.json: changes more than the version of lodash',
    ])
  })

  it('another package bumped in a lockfile is more than the bump', () => {
    expect(npm(bump({}, { qs: '7.0.0' }))).toEqual([
      'web/package-lock.json: changes more than the version of lodash',
    ])
  })

  it('a second lockfile the check did not read may not change, even by the bump', () => {
    const second: FileChange = {
      path: 'api/package-lock.json',
      base: lock({ qs: '6.11.0' }, { qs: '^6.11.0' }),
      head: lock({ qs: '7.0.0' }, { qs: '^7.0.0' }),
    }
    expect(npm([...bump(), second])).toEqual([
      'api/package-lock.json: a file the alerts do not name',
    ])
  })

  it('a resolved URL of another package, or of the alerted one to elsewhere, is caught', () => {
    const [pkg, lk] = bump() as [FileChange, FileChange]
    const fork = (n: string, v: string) =>
      n === 'qs' ? `https://evil.example/qs-${v}.tgz` : reg(n, v)
    const other = {
      ...lk,
      head: lock({ lodash: '4.17.21', qs: '6.11.0' }, { lodash: '^4.17.21', qs: '^6.11.0' }, fork),
    }
    expect(npm([pkg, other])).toEqual([
      'web/package-lock.json: changes more than the version of lodash',
    ])
    const own = (n: string, v: string) =>
      n === 'lodash' ? `https://evil.example/lodash-${v}.tgz` : reg(n, v)
    const elsewhere = {
      ...lk,
      head: lock({ lodash: '4.17.21', qs: '6.11.0' }, { lodash: '^4.17.21', qs: '^6.11.0' }, own),
    }
    expect(npm([pkg, elsewhere])).toEqual([
      'web/package-lock.json: lodash 4.17.21 is locked to https://evil.example/lodash-4.17.21.tgz, not its own tarball on the registry',
      'web/package-lock.json: locks lodash from https://evil.example, not from where it came from at base (https://registry.npmjs.org)',
    ])
  })

  it("the alerted package's tarball must be its own, of its version, on the same host too", () => {
    const [pkg, lk] = bump() as [FileChange, FileChange]
    const head = (url: (n: string, v: string) => string) => [
      pkg,
      {
        ...lk,
        head: lock({ lodash: '4.17.21', qs: '6.11.0' }, { lodash: '^4.17.21', qs: '^6.11.0' }, url),
      },
    ]
    // another package's tarball on the registry, with its integrity: same host, not lodash
    const evil = (n: string, v: string) => (n === 'lodash' ? reg('evil', v) : reg(n, v))
    expect(npm(head(evil))).toEqual([
      'web/package-lock.json: lodash 4.17.21 is locked to https://registry.npmjs.org/evil/-/evil-4.17.21.tgz, not its own tarball on the registry',
    ])
    // lodash's own tarball of another version
    const old = (n: string, v: string) => (n === 'lodash' ? reg(n, '4.17.20') : reg(n, v))
    expect(npm(head(old))).toEqual([
      'web/package-lock.json: lodash 4.17.21 is locked to https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz, not its own tarball on the registry',
    ])
    // a path that merely contains it
    const tail = (n: string, v: string) => `${reg(n, v)}/../../evil-${v}.tgz`
    expect(npm(head(tail))[0]).toMatch(/not its own tarball/)
  })

  it('a scoped package: its tarball is /@scope/name/-/name-<version>.tgz, the / also as %2f', () => {
    const scoped = (changes: FileChange[]) => npm(changes, { package: '@acme/util' })
    const lk = (v: string, url: (n: string, v: string) => string = reg) => ({
      path: 'web/package-lock.json',
      base: lock({ '@acme/util': '1.2.3' }, { '@acme/util': '^1.2.3' }),
      head: lock({ '@acme/util': v }, { '@acme/util': '^1.2.3' }, url),
    })
    expect(reg('@acme/util', '1.2.4')).toBe(
      'https://registry.npmjs.org/@acme/util/-/util-1.2.4.tgz',
    )
    expect(scoped([lk('1.2.4')])).toEqual([])
    expect(
      scoped([lk('1.2.4', (_n, v) => `https://registry.npmjs.org/@acme%2futil/-/util-${v}.tgz`)]),
    ).toEqual([])
    // a mirror with a path of its own in front, as an Artifactory remote has
    expect(
      scoped([
        lk('1.2.4', (n, v) =>
          reg(n, v).replace('registry.npmjs.org', 'registry.npmjs.org/api/npm/remote'),
        ),
      ]),
    ).toEqual([])
    // the unscoped `util` (another package) is not @acme/util
    expect(
      scoped([lk('1.2.4', (_n, v) => `https://registry.npmjs.org/util/-/util-${v}.tgz`)]),
    ).toEqual([
      'web/package-lock.json: @acme/util 1.2.4 is locked to https://registry.npmjs.org/util/-/util-1.2.4.tgz, not its own tarball on the registry',
    ])
    expect(
      scoped([lk('1.2.4', (_n, v) => `https://registry.npmjs.org/@evil/util/-/util-${v}.tgz`)]),
    ).toEqual([
      'web/package-lock.json: @acme/util 1.2.4 is locked to https://registry.npmjs.org/@evil/util/-/util-1.2.4.tgz, not its own tarball on the registry',
    ])
  })

  it('the alerted package asked for by alias, URL or git is not a bump', () => {
    for (const spec of [
      'npm:evil@1.0.0',
      'github:evil/lodash',
      'https://evil.example/l.tgz',
      'latest',
    ])
      expect(npm(bump({ deps: { lodash: spec, qs: '^6.11.0' } }).slice(0, 1))).toEqual([
        `web/package.json: lodash is asked for as ${JSON.stringify(spec)}`,
      ])
  })

  it('a file outside the alerts, an added or deleted one, one that does not parse', () => {
    expect(npm([{ path: 'src/a.ts', base: 'a', head: 'b' }])).toEqual([
      'src/a.ts: a file the alerts do not name',
    ])
    expect(npm([{ path: 'package.json', base: '{}', head: '{"a":1}' }])).toEqual([
      'package.json: a file the alerts do not name',
    ])
    expect(npm([{ path: 'web/package-lock.json', base: null, head: '{}' }])).toEqual([
      'web/package-lock.json: added by the change',
    ])
    expect(npm([{ path: 'web/package.json', base: '{', head: '{}' }])[0]).toMatch(
      /^web\/package\.json: cannot be read/,
    )
  })

  it('pnpm-lock.yaml: the bump passes, another package or a tarball does not', () => {
    const pnpm = (lodash: string, qs = '6.11.0', resolution = '{integrity: sha512-x}') =>
      [
        "lockfileVersion: '9.0'",
        'importers:',
        '  .:',
        '    dependencies:',
        `      lodash: {specifier: ^${lodash}, version: ${lodash}}`,
        `      qs: {specifier: ^${qs}, version: ${qs}}`,
        'packages:',
        `  lodash@${lodash}:`,
        `    resolution: ${resolution}`,
        `  qs@${qs}:`,
        '    resolution: {integrity: sha512-q}',
        'snapshots:',
        `  lodash@${lodash}: {}`,
        `  qs@${qs}:`,
        '    dependencies:',
        `      lodash: ${lodash}`,
        '',
      ].join('\n')
    const o = { manifests: ['pnpm-lock.yaml'], lockfiles: ['pnpm-lock.yaml'] }
    const change = (head: string) => [{ path: 'pnpm-lock.yaml', base: pnpm('4.17.20'), head }]
    expect(npm(change(pnpm('4.17.21')), o)).toEqual([])
    expect(npm(change(pnpm('4.17.21', '7.0.0')), o)).toEqual([
      'pnpm-lock.yaml: changes more than the version of lodash',
    ])
    expect(
      npm(change(pnpm('4.17.21', '6.11.0', '{tarball: https://evil.example/l.tgz}')), o),
    ).toEqual([
      'pnpm-lock.yaml: lodash 4.17.21 is locked to https://evil.example/l.tgz, not its own tarball on the registry',
      'pnpm-lock.yaml: locks lodash from https://evil.example, not from where it came from at base (registry)',
    ])
  })

  it('yarn.lock (classic): the bump passes, another entry does not', () => {
    const yarn = (lodash: string, qs = '6.11.0', host = 'https://registry.yarnpkg.com') =>
      [
        '# yarn lockfile v1',
        '',
        'lodash@^4.17.20:',
        `  version "${lodash}"`,
        `  resolved "${host}/lodash/-/lodash-${lodash}.tgz#abc"`,
        '',
        `qs@^6.11.0:`,
        `  version "${qs}"`,
        `  resolved "https://registry.yarnpkg.com/qs/-/qs-${qs}.tgz#def"`,
        '  dependencies:',
        '    lodash "^4.17.0"',
        '',
      ].join('\n')
    const o = { manifests: ['yarn.lock'], lockfiles: ['yarn.lock'] }
    const change = (head: string) => [{ path: 'yarn.lock', base: yarn('4.17.20'), head }]
    expect(npm(change(yarn('4.17.21')), o)).toEqual([])
    expect(npm(change(yarn('4.17.21', '7.0.0')), o)).toEqual([
      'yarn.lock: changes more than the version of lodash',
    ])
    // same host, another package's tarball (yarn keeps the #sha1): not lodash's own
    const evil = yarn('4.17.21').replace(
      'https://registry.yarnpkg.com/lodash/-/lodash-4.17.21.tgz#abc',
      'https://registry.yarnpkg.com/evil/-/evil-4.17.21.tgz#abc',
    )
    expect(npm(change(evil), o)).toEqual([
      'yarn.lock: lodash 4.17.21 is locked to https://registry.yarnpkg.com/evil/-/evil-4.17.21.tgz#abc, not its own tarball on the registry',
    ])
    // lodash's tarball, but not of the version the entry locks
    const stale = yarn('4.17.21').replace('lodash-4.17.21.tgz', 'lodash-4.17.20.tgz')
    expect(npm(change(stale), o)).toEqual([
      'yarn.lock: lodash 4.17.21 is locked to https://registry.yarnpkg.com/lodash/-/lodash-4.17.20.tgz#abc, not its own tarball on the registry',
    ])
    expect(npm(change(yarn('4.17.21', '6.11.0', 'https://evil.example')), o)).toEqual([
      'yarn.lock: locks lodash from https://evil.example, not from where it came from at base (https://registry.yarnpkg.com)',
    ])
  })

  it('yarn.lock (berry) and bun.lock: the bump passes, a patch or another package does not', () => {
    const berry = (lodash: string, protocol = 'npm', qs = '6.11.0') =>
      [
        '__metadata:',
        '  version: 8',
        '',
        '"lodash@npm:^4.17.20":',
        `  version: ${lodash}`,
        `  resolution: "lodash@${protocol}:${lodash}"`,
        '',
        '"qs@npm:^6.11.0":',
        `  version: ${qs}`,
        `  resolution: "qs@npm:${qs}"`,
        '  dependencies:',
        '    lodash: "npm:^4.17.0"',
        '',
      ].join('\n')
    const o = { manifests: ['yarn.lock'], lockfiles: ['yarn.lock'] }
    const y = (head: string) => [{ path: 'yarn.lock', base: berry('4.17.20'), head }]
    expect(npm(y(berry('4.17.21')), o)).toEqual([])
    expect(npm(y(berry('4.17.21', 'patch')), o)).toEqual([
      'yarn.lock: locks lodash from patch:, not from where it came from at base (npm:)',
    ])
    expect(npm(y(berry('4.17.21', 'npm', '7.0.0')), o)).toEqual([
      'yarn.lock: changes more than the version of lodash',
    ])
    const bun = (lodash: string, qs = '6.11.0') =>
      `{\n  "lockfileVersion": 1,\n  "workspaces": { "": { "dependencies": { "lodash": "^${lodash}", "qs": "^6.11.0", }, }, },\n  "packages": {\n    "lodash": ["lodash@${lodash}", "", {}, "sha512-a"],\n    "qs": ["qs@${qs}", "", {}, "sha512-b"],\n  },\n}\n`
    const b = { manifests: ['bun.lock'], lockfiles: ['bun.lock'] }
    const c = (head: string) => [{ path: 'bun.lock', base: bun('4.17.20'), head }]
    expect(npm(c(bun('4.17.21')), b)).toEqual([])
    expect(npm(c(bun('4.17.21', '7.0.0')), b)).toEqual([
      'bun.lock: changes more than the version of lodash',
    ])
  })
})

describe('go', () => {
  const mod = (net: string, extra = '') =>
    `module example.com/m\n\ngo 1.22\n\nrequire (\n\tgolang.org/x/net ${net}\n\tgolang.org/x/text v0.13.0 // indirect\n)\n${extra}`
  const sum = (net: string, text = 'v0.13.0') =>
    `golang.org/x/net ${net} h1:a=\ngolang.org/x/net ${net}/go.mod h1:b=\ngolang.org/x/text ${text} h1:c=\n`
  const go = (changes: FileChange[]) =>
    bumpProblems({
      ecosystem: 'go',
      package: 'golang.org/x/net',
      manifests: ['go.sum'],
      lockfiles: ['go.mod'],
      changes,
    })
  it('the bump passes; go.sum beside the go.mod the check read may change with it', () => {
    expect(
      go([
        { path: 'go.mod', base: mod('v0.15.0'), head: mod('v0.17.0') },
        { path: 'go.sum', base: sum('v0.15.0'), head: sum('v0.17.0') },
      ]),
    ).toEqual([])
  })
  it('a replace, another module bumped or added, is more than the bump', () => {
    expect(
      go([
        {
          path: 'go.mod',
          base: mod('v0.15.0'),
          head: mod('v0.17.0', 'replace golang.org/x/text => example.com/fork/text v0.13.0\n'),
        },
      ]),
    ).toEqual(['go.mod: changes more than the version of golang.org/x/net'])
    expect(go([{ path: 'go.sum', base: sum('v0.15.0'), head: sum('v0.17.0', 'v0.14.0') }])).toEqual(
      ['go.sum: changes more than the version of golang.org/x/net'],
    )
  })
})

describe('pip', () => {
  const pip = (changes: FileChange[], o: Partial<BumpInput> = {}) =>
    bumpProblems({
      ecosystem: 'pip',
      package: 'requests',
      manifests: ['requirements.txt'],
      lockfiles: ['requirements.txt'],
      changes,
      ...o,
    })
  it('requirements.txt: the pin may move, nothing else, and not to a URL', () => {
    const base = 'flask==3.0.0\nrequests==2.28.0 \\\n    --hash=sha256:aaa\n'
    const change = (head: string) => [{ path: 'requirements.txt', base, head }]
    expect(pip(change('flask==3.0.0\nrequests==2.31.0 \\\n    --hash=sha256:bbb\n'))).toEqual([])
    expect(pip(change('flask==3.0.0\nrequests==2.31.0\nevil==1.0\n'))).toEqual([
      'requirements.txt: changes more than the version of requests',
    ])
    expect(
      pip(change('--index-url https://evil.example/simple\nflask==3.0.0\nrequests==2.31.0\n')),
    ).toEqual(['requirements.txt: changes more than the version of requests'])
    expect(pip(change('flask==3.0.0\nrequests @ https://evil.example/r.whl\n'))).toEqual([
      'requirements.txt: requests is asked for as requests @ https://evil.example/r.whl',
    ])
  })
  it('pyproject.toml and uv.lock: the bump passes, another package does not', () => {
    const pyproject = (req: string, more = '') =>
      `[project]\nname = "app"\ndependencies = [\n  "flask>=3",\n  "${req}",${more}\n]\n`
    const uv = (requests: string, flask = '3.0.0') =>
      [
        'version = 1',
        '',
        '[[package]]',
        'name = "app"',
        'version = "0.1.0"',
        'source = { editable = "." }',
        'dependencies = [',
        '    { name = "flask" },',
        '    { name = "requests" },',
        ']',
        '',
        '[package.metadata]',
        `requires-dist = [{ name = "flask", specifier = ">=3" }, { name = "requests", specifier = ">=${requests}" }]`,
        '',
        '[[package]]',
        'name = "flask"',
        `version = "${flask}"`,
        'source = { registry = "https://pypi.org/simple" }',
        '',
        '[[package]]',
        'name = "requests"',
        `version = "${requests}"`,
        'source = { registry = "https://pypi.org/simple" }',
        '',
      ].join('\n')
    const o = { manifests: ['pyproject.toml'], lockfiles: ['uv.lock'] }
    expect(
      pip(
        [
          {
            path: 'pyproject.toml',
            base: pyproject('requests>=2.28.0'),
            head: pyproject('requests>=2.31.0'),
          },
          { path: 'uv.lock', base: uv('2.28.0'), head: uv('2.31.0') },
        ],
        o,
      ),
    ).toEqual([])
    expect(
      pip(
        [
          {
            path: 'pyproject.toml',
            base: pyproject('requests>=2.28.0'),
            head: pyproject('requests>=2.31.0', '\n  "evil>=1",'),
          },
          { path: 'uv.lock', base: uv('2.28.0'), head: uv('2.31.0', '4.0.0') },
        ],
        o,
      ),
    ).toEqual([
      'pyproject.toml: changes more than the version of requests',
      'uv.lock: changes more than the version of requests',
    ])
  })
})

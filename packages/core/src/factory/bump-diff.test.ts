import { describe, expect, it } from 'vitest'
import {
  type BumpInput,
  bumpProblems,
  type FileChange,
  isDistFile,
  isOwnTarball,
  lastPackage,
  sameTarballPath,
} from './bump-diff.js'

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
      'web/package-lock.json: lodash 4.17.21 is locked to https://evil.example/lodash-4.17.21.tgz, which is not where lodash was at base (https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz) with the version changed',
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
      'web/package-lock.json: lodash 4.17.21 is locked to https://registry.npmjs.org/evil/-/evil-4.17.21.tgz, which is not where lodash was at base (https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz) with the version changed',
    ])
    // lodash's own tarball of another version
    const old = (n: string, v: string) => (n === 'lodash' ? reg(n, '4.17.20') : reg(n, v))
    expect(npm(head(old))).toEqual([
      'web/package-lock.json: lodash 4.17.21 is locked to https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz, not its own tarball on the registry',
      'web/package-lock.json: lodash 4.17.21 is locked to https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz, which is not where lodash was at base (https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz) with the version changed',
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
    // a mirror with a path of its own in front, as an Artifactory remote has: the same at base
    const mirror = (n: string, v: string) =>
      reg(n, v).replace('registry.npmjs.org', 'registry.npmjs.org/api/npm/remote')
    const viaMirror = (v: string) => ({
      path: 'web/package-lock.json',
      base: lock({ '@acme/util': '1.2.3' }, { '@acme/util': '^1.2.3' }, mirror),
      head: lock({ '@acme/util': v }, { '@acme/util': '^1.2.3' }, mirror),
    })
    expect(scoped([viaMirror('1.2.4')])).toEqual([])
    // moving to the mirror's path between base and head is not the bump
    expect(scoped([lk('1.2.4', mirror)])).toEqual([
      'web/package-lock.json: @acme/util 1.2.4 is locked to https://registry.npmjs.org/api/npm/remote/@acme/util/-/util-1.2.4.tgz, which is not where @acme/util was at base (https://registry.npmjs.org/@acme/util/-/util-1.2.3.tgz) with the version changed',
    ])
    // the unscoped `util` (another package) is not @acme/util
    expect(
      scoped([lk('1.2.4', (_n, v) => `https://registry.npmjs.org/util/-/util-${v}.tgz`)]),
    ).toEqual([
      'web/package-lock.json: @acme/util 1.2.4 is locked to https://registry.npmjs.org/util/-/util-1.2.4.tgz, not its own tarball on the registry',
      'web/package-lock.json: @acme/util 1.2.4 is locked to https://registry.npmjs.org/util/-/util-1.2.4.tgz, which is not where @acme/util was at base (https://registry.npmjs.org/@acme/util/-/util-1.2.3.tgz) with the version changed',
    ])
    expect(
      scoped([lk('1.2.4', (_n, v) => `https://registry.npmjs.org/@evil/util/-/util-${v}.tgz`)]),
    ).toEqual([
      'web/package-lock.json: @acme/util 1.2.4 is locked to https://registry.npmjs.org/@evil/util/-/util-1.2.4.tgz, not its own tarball on the registry',
      'web/package-lock.json: @acme/util 1.2.4 is locked to https://registry.npmjs.org/@evil/util/-/util-1.2.4.tgz, which is not where @acme/util was at base (https://registry.npmjs.org/@acme/util/-/util-1.2.3.tgz) with the version changed',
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
      'pnpm-lock.yaml: lodash 4.17.21 is locked to https://evil.example/l.tgz, and no copy at base names a tarball to compare it with',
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
      'yarn.lock: lodash 4.17.21 is locked to https://registry.yarnpkg.com/evil/-/evil-4.17.21.tgz#abc, which is not where lodash was at base (https://registry.yarnpkg.com/lodash/-/lodash-4.17.20.tgz#abc) with the version changed',
    ])
    // lodash's tarball, but not of the version the entry locks
    const stale = yarn('4.17.21').replace('lodash-4.17.21.tgz', 'lodash-4.17.20.tgz')
    expect(npm(change(stale), o)).toEqual([
      'yarn.lock: lodash 4.17.21 is locked to https://registry.yarnpkg.com/lodash/-/lodash-4.17.20.tgz#abc, not its own tarball on the registry',
      'yarn.lock: lodash 4.17.21 is locked to https://registry.yarnpkg.com/lodash/-/lodash-4.17.20.tgz#abc, which is not where lodash was at base (https://registry.yarnpkg.com/lodash/-/lodash-4.17.20.tgz#abc) with the version changed',
    ])
    expect(npm(change(yarn('4.17.21', '6.11.0', 'https://evil.example')), o)).toEqual([
      'yarn.lock: locks lodash from https://evil.example, not from where it came from at base (https://registry.yarnpkg.com)',
      'yarn.lock: lodash 4.17.21 is locked to https://evil.example/lodash/-/lodash-4.17.21.tgz#abc, which is not where lodash was at base (https://registry.yarnpkg.com/lodash/-/lodash-4.17.20.tgz#abc) with the version changed',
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
      'yarn.lock: entry lodash@npm:^4.17.20: resolves to "lodash@patch:4.17.21", not lodash@npm:<version>',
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

  it('bun.lock: an entry under the package must be the package itself, from the default registry', () => {
    /** bun.lock with the given `packages` entries (and lodash asked for at ^4.17.21) */
    const bun = (packages: Record<string, unknown[]>, spec = '^4.17.21') =>
      `${JSON.stringify(
        {
          lockfileVersion: 1,
          workspaces: { '': { dependencies: { lodash: spec, qs: '^6.11.0' } } },
          packages,
        },
        null,
        2,
      )}\n`
    const qs = ['qs@6.11.0', '', { dependencies: { lodash: '^4.17.0' } }, 'sha512-q']
    const own = (v: string, registry = '') => [`lodash@${v}`, registry, {}, `sha512-${v}`]
    const base = bun({ lodash: own('4.17.20'), qs }, '^4.17.20')
    const b = { manifests: ['bun.lock'], lockfiles: ['bun.lock'] }
    const c = (packages: Record<string, unknown[]>) =>
      npm([{ path: 'bun.lock', base, head: bun(packages) }], b)
    // the bump, also with a nested copy of its own
    expect(c({ lodash: own('4.17.21'), qs })).toEqual([])
    expect(c({ lodash: own('4.17.21'), qs, 'qs/lodash': own('4.17.21') })).toEqual([])
    // the reviewer's case: another package under the name, the genuine one nested
    expect(
      c({ lodash: ['evil@4.17.21', '', {}, 'sha512-e'], qs, 'qs/lodash': own('4.17.21') }),
    ).toEqual([
      'bun.lock: lodash installs "evil@4.17.21", not lodash@<version> from the default registry',
    ])
    // an alias protocol, a URL, a git source, or another registry: not the package from the default one
    for (const id of [
      'lodash@npm:evil@4.17.21',
      'lodash@https://evil.example/l.tgz',
      'lodash@github:evil/lodash',
    ])
      expect(c({ lodash: [id, '', {}, 'sha512-e'], qs })[0], id).toBe(
        `bun.lock: lodash installs ${JSON.stringify(id)}, not lodash@<version> from the default registry`,
      )
    expect(c({ lodash: own('4.17.21', 'https://evil.example/'), qs })).toEqual([
      'bun.lock: lodash installs "lodash@4.17.21" from https://evil.example/, not lodash@<version> from the default registry',
      'bun.lock: locks lodash from https://evil.example, not from where it came from at base (default)',
    ])
    // an entry that is no array at all under the name
    expect(c({ lodash: 'lodash@4.17.21' as unknown as unknown[], qs })[0]).toMatch(
      /^bun\.lock: lodash installs "lodash@4\.17\.21", not lodash@<version>/,
    )
    // a scoped package, top-level and nested
    const scoped = (packages: Record<string, unknown[]>) =>
      npm(
        [
          {
            path: 'bun.lock',
            base: bun({ '@acme/util': ['@acme/util@1.2.3', '', {}, 'sha512-a'], qs }),
            head: bun(packages),
          },
        ],
        { ...b, package: '@acme/util' },
      )
    expect(scoped({ '@acme/util': ['@acme/util@1.2.4', '', {}, 'sha512-b'], qs })).toEqual([])
    expect(
      scoped({
        '@acme/util': ['@acme/util@1.2.4', '', {}, 'sha512-b'],
        qs,
        'qs/@acme/util': ['@evil/util@1.2.4', '', {}, 'sha512-c'],
      }),
    ).toEqual([
      'bun.lock: qs/@acme/util installs "@evil/util@1.2.4", not @acme/util@<version> from the default registry',
    ])
  })
})

describe('aliases: an entry under the alerted package that is not the package itself fails', () => {
  const evilTgz = 'https://registry.npmjs.org/evil/-/evil-1.0.0.tgz'
  const lodashTgz = (v: string) => `https://registry.npmjs.org/lodash/-/lodash-${v}.tgz`
  const pkgJson = (spec: string) =>
    JSON.stringify({ name: 'web', dependencies: { lodash: spec, qs: '^6.11.0' } }, null, 2)
  const pkgLock = (spec: string, lodash: Record<string, unknown>) =>
    JSON.stringify(
      {
        name: 'web',
        lockfileVersion: 3,
        packages: {
          '': { name: 'web', dependencies: { lodash: spec, qs: '^6.11.0' } },
          'node_modules/lodash': lodash,
          'node_modules/qs': {
            version: '6.11.0',
            resolved: 'https://registry.npmjs.org/qs/-/qs-6.11.0.tgz',
          },
        },
      },
      null,
      2,
    )
  const own = (v: string) => ({ version: v, resolved: lodashTgz(v), integrity: `sha512-${v}` })
  const pnpm = (importer: string, entry: string, snapshotDep: string) =>
    [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      `      lodash: ${importer}`,
      '      qs: {specifier: ^6.11.0, version: 6.11.0}',
      'packages:',
      entry,
      '  qs@6.11.0:',
      '    resolution: {integrity: sha512-q}',
      'snapshots:',
      '  qs@6.11.0:',
      '    dependencies:',
      `      lodash: ${snapshotDep}`,
      '',
    ].join('\n')
  const pnpmOwn = (v: string) => `  lodash@${v}:\n    resolution: {integrity: sha512-${v}}`
  const yarn = (header: string, version: string, resolved: string, dep = '"^4.17.0"') =>
    [
      '# yarn lockfile v1',
      '',
      `${header}:`,
      `  version "${version}"`,
      `  resolved "${resolved}#abc"`,
      '',
      'qs@^6.11.0:',
      '  version "6.11.0"',
      '  resolved "https://registry.yarnpkg.com/qs/-/qs-6.11.0.tgz#def"',
      '  dependencies:',
      `    lodash ${dep}`,
      '',
    ].join('\n')
  const berry = (key: string, resolution: string, dep = 'npm:^4.17.21') =>
    [
      '__metadata:',
      '  version: 8',
      '',
      `"${key}":`,
      '  version: 4.17.21',
      `  resolution: "${resolution}"`,
      '',
      '"web@workspace:.":',
      '  version: 0.0.0-use.local',
      '  resolution: "web@workspace:."',
      '  dependencies:',
      `    lodash: "${dep}"`,
      '',
    ].join('\n')
  const bun = (spec: string, entry: string) =>
    `{\n  "lockfileVersion": 1,\n  "workspaces": { "": { "dependencies": { "lodash": "${spec}" } } },\n  "packages": {\n    "lodash": ${entry},\n  },\n}\n`

  /** [format, file, base, the genuine bump, the alias, what the problem says] */
  const cases: [string, string, string, string, string, RegExp][] = [
    [
      'package.json: npm: alias',
      'package.json',
      pkgJson('^4.17.20'),
      pkgJson('^4.17.21'),
      pkgJson('npm:evil@^1.0.0'),
      /lodash is asked for as "npm:evil@\^1\.0\.0"/,
    ],
    [
      'package.json: git',
      'package.json',
      pkgJson('^4.17.20'),
      pkgJson('^4.17.21'),
      pkgJson('git+https://evil.example/lodash.git'),
      /lodash is asked for as "git\+https/,
    ],
    [
      'package-lock: another package installed under the name',
      'package-lock.json',
      pkgLock('^4.17.20', own('4.17.20')),
      pkgLock('^4.17.21', own('4.17.21')),
      pkgLock('^4.17.21', { name: 'evil', version: '1.0.0', resolved: evilTgz }),
      /packages\.node_modules\/lodash is .*"name":"evil".*not lodash itself/,
    ],
    [
      'package-lock: a link (file:)',
      'package-lock.json',
      pkgLock('^4.17.20', own('4.17.20')),
      pkgLock('^4.17.21', own('4.17.21')),
      pkgLock('file:../evil', { resolved: '../evil', link: true }),
      /not lodash itself|not a version range/,
    ],
    [
      'package-lock: the root spec an alias',
      'package-lock.json',
      pkgLock('^4.17.20', own('4.17.20')),
      pkgLock('^4.17.21', own('4.17.21')),
      pkgLock('npm:evil@^1.0.0', own('4.17.21')),
      /dependencies\.lodash: lodash is asked for as "npm:evil@\^1\.0\.0"/,
    ],
    [
      'package-lock: a tarball URL of another package',
      'package-lock.json',
      pkgLock('^4.17.20', own('4.17.20')),
      pkgLock('^4.17.21', own('4.17.21')),
      pkgLock('^4.17.21', { version: '4.17.21', resolved: evilTgz }),
      /lodash 4\.17\.21 is locked to .*evil-1\.0\.0\.tgz, not its own tarball/,
    ],
    [
      'pnpm: importer npm: alias (the reviewer case)',
      'pnpm-lock.yaml',
      pnpm('{specifier: ^4.17.20, version: 4.17.20}', pnpmOwn('4.17.20'), '4.17.20'),
      pnpm('{specifier: ^4.17.21, version: 4.17.21}', pnpmOwn('4.17.21'), '4.17.21'),
      pnpm('{specifier: npm:evil@^1, version: evil@1.0.0}', pnpmOwn('4.17.21'), '4.17.21'),
      /importers\.\.\.dependencies\.lodash: lodash is asked for as "npm:evil@\^1"/,
    ],
    [
      'pnpm: importer link:',
      'pnpm-lock.yaml',
      pnpm('{specifier: ^4.17.20, version: 4.17.20}', pnpmOwn('4.17.20'), '4.17.20'),
      pnpm('{specifier: ^4.17.21, version: 4.17.21}', pnpmOwn('4.17.21'), '4.17.21'),
      pnpm('{specifier: link:../evil, version: link:../evil}', pnpmOwn('4.17.21'), '4.17.21'),
      /lodash is asked for as "link:\.\.\/evil"/,
    ],
    [
      'pnpm: snapshot dependency on another package',
      'pnpm-lock.yaml',
      pnpm('{specifier: ^4.17.20, version: 4.17.20}', pnpmOwn('4.17.20'), '4.17.20'),
      pnpm('{specifier: ^4.17.21, version: 4.17.21}', pnpmOwn('4.17.21'), '4.17.21'),
      pnpm('{specifier: ^4.17.21, version: 4.17.21}', pnpmOwn('4.17.21'), 'evil@1.0.0'),
      /snapshots\.qs@6\.11\.0\.dependencies\.lodash: lodash resolves to "evil@1\.0\.0"/,
    ],
    [
      'pnpm: package from git',
      'pnpm-lock.yaml',
      pnpm('{specifier: ^4.17.20, version: 4.17.20}', pnpmOwn('4.17.20'), '4.17.20'),
      pnpm('{specifier: ^4.17.21, version: 4.17.21}', pnpmOwn('4.17.21'), '4.17.21'),
      pnpm(
        '{specifier: ^4.17.21, version: 4.17.21}',
        '  lodash@4.17.21:\n    resolution: {type: git, repo: https://evil.example/l.git, commit: abc}',
        '4.17.21',
      ),
      /packages\.lodash@4\.17\.21 resolves to .*"type":"git".*not lodash from the registry/,
    ],
    [
      'yarn classic: npm: alias in the entry',
      'yarn.lock',
      yarn('lodash@^4.17.20', '4.17.20', lodashTgz('4.17.20')),
      yarn('lodash@^4.17.20', '4.17.21', lodashTgz('4.17.21')),
      yarn('lodash@npm:evil@^1.0.0', '1.0.0', evilTgz),
      /lodash@npm:evil@\^1\.0\.0 is not lodash by a version range/,
    ],
    [
      'yarn classic: github: dependency line',
      'yarn.lock',
      yarn('lodash@^4.17.20', '4.17.20', lodashTgz('4.17.20')),
      yarn('lodash@^4.17.20', '4.17.21', lodashTgz('4.17.21')),
      yarn('lodash@^4.17.20', '4.17.21', lodashTgz('4.17.21'), '"github:evil/lodash"'),
      /entry qs@\^6\.11\.0: lodash is asked for as "github:evil\/lodash"/,
    ],
    [
      'yarn berry: file: resolution',
      'yarn.lock',
      berry('lodash@npm:^4.17.20', 'lodash@npm:4.17.20'),
      berry('lodash@npm:^4.17.20', 'lodash@npm:4.17.21'),
      berry('lodash@npm:^4.17.20', 'lodash@file:../evil'),
      /resolves to "lodash@file:\.\.\/evil", not lodash@npm:<version>/,
    ],
    [
      'yarn berry: npm: alias in a dependency',
      'yarn.lock',
      berry('lodash@npm:^4.17.20', 'lodash@npm:4.17.20'),
      berry('lodash@npm:^4.17.20', 'lodash@npm:4.17.21'),
      berry('lodash@npm:^4.17.20', 'lodash@npm:4.17.21', 'npm:evil@^1.0.0'),
      /dependencies\.lodash: lodash is asked for as "npm:evil@\^1\.0\.0"/,
    ],
    [
      'yarn berry: another package by the name',
      'yarn.lock',
      berry('lodash@npm:^4.17.20', 'lodash@npm:4.17.20'),
      berry('lodash@npm:^4.17.20', 'lodash@npm:4.17.21'),
      berry('lodash@npm:evil@^1.0.0', 'evil@npm:1.0.0'),
      /entry lodash@npm:evil@\^1\.0\.0: resolves to "evil@npm:1\.0\.0", not lodash@npm:<version>/,
    ],
    [
      'bun: another package under the name',
      'bun.lock',
      bun('^4.17.20', '["lodash@4.17.20", "", {}, "sha512-a"]'),
      bun('^4.17.21', '["lodash@4.17.21", "", {}, "sha512-b"]'),
      bun('^4.17.21', '["evil@1.0.0", "", {}, "sha512-e"]'),
      /lodash installs "evil@1\.0\.0", not lodash@<version>/,
    ],
    [
      'bun: github: workspace dependency',
      'bun.lock',
      bun('^4.17.20', '["lodash@4.17.20", "", {}, "sha512-a"]'),
      bun('^4.17.21', '["lodash@4.17.21", "", {}, "sha512-b"]'),
      bun('github:evil/lodash', '["lodash@github:evil/lodash#abc", "", {}, "sha512-e"]'),
      /workspaces\.\.dependencies\.lodash: lodash is asked for as "github:evil\/lodash"|lodash installs "lodash@github/,
    ],
  ]
  it.each(cases)('%s', (_name, path, base, bumped, alias, says) => {
    const run = (head: string) =>
      bumpProblems({
        ecosystem: 'npm',
        package: 'lodash',
        manifests: [path],
        lockfiles: [path],
        changes: [{ path, base, head }],
      })
    // the genuine bump in the same format passes: the case fails for the alias alone
    expect(run(bumped)).toEqual([])
    expect(run(alias)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(new RegExp(`^${path.replace('.', '\\.')}: .*${says.source}`)),
      ]),
    )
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

describe('re-review at 9065397', () => {
  it("1. another scope's tarball is not an unscoped package's, and head keeps base's path", () => {
    const scoped = [
      'https://registry.npmjs.org/@evil/lodash/-/lodash-4.17.21.tgz',
      'https://registry.npmjs.org/@evil%2flodash/-/lodash-4.17.21.tgz',
      'https://registry.npmjs.org/%40evil/lodash/-/lodash-4.17.21.tgz',
    ]
    expect(isOwnTarball(reg('lodash', '4.17.21'), 'lodash', '4.17.21')).toBe(true)
    for (const url of scoped) expect(isOwnTarball(url, 'lodash', '4.17.21'), url).toBe(false)
    // a scoped package's own scope is fine, another scope in front of it is not
    expect(isOwnTarball(reg('@acme/util', '1.2.4'), '@acme/util', '1.2.4')).toBe(true)
    expect(
      isOwnTarball('https://r.example/@evil/@acme/util/-/util-1.2.4.tgz', '@acme/util', '1.2.4'),
    ).toBe(false)
    expect(
      sameTarballPath(
        { url: reg('lodash', '4.17.20'), version: '4.17.20' },
        { url: reg('lodash', '4.17.21'), version: '4.17.21' },
      ),
    ).toBe(true)
    expect(
      sameTarballPath(
        { url: reg('lodash', '4.17.20'), version: '4.17.20' },
        { url: scoped[0] as string, version: '4.17.21' },
      ),
    ).toBe(false)

    // package-lock (and shrinkwrap, the same reader)
    const pkgLock = (url: string) => [
      {
        path: 'web/package-lock.json',
        base: lock({ lodash: '4.17.20' }, { lodash: '^4.17.20' }),
        head: lock({ lodash: '4.17.21' }, { lodash: '^4.17.20' }, (n, v) =>
          n === 'lodash' ? url : reg(n, v),
        ),
      },
    ]
    for (const url of scoped) {
      const problems = npm(pkgLock(url))
      expect(problems[0], url).toBe(
        `web/package-lock.json: lodash 4.17.21 is locked to ${url}, not its own tarball on the registry`,
      )
      expect(problems.at(-1)).toMatch(
        /which is not where lodash was at base .* with the version changed$/,
      )
    }
    expect(npm(pkgLock(reg('lodash', '4.17.21')))).toEqual([])

    // yarn classic
    const yarn = (url: string) =>
      `# yarn lockfile v1\n\nlodash@^4.17.20:\n  version "${url.includes('4.17.21') ? '4.17.21' : '4.17.20'}"\n  resolved "${url}#abc"\n`
    const y = (url: string) =>
      npm([{ path: 'yarn.lock', base: yarn(reg('lodash', '4.17.20')), head: yarn(url) }], {
        manifests: ['yarn.lock'],
        lockfiles: ['yarn.lock'],
      })
    expect(y(reg('lodash', '4.17.21'))).toEqual([])
    expect(y(scoped[0] as string)[0]).toMatch(/not its own tarball on the registry$/)

    // pnpm resolution.tarball
    const pnpm = (url: string, v: string) =>
      `lockfileVersion: '9.0'\npackages:\n  lodash@${v}:\n    resolution: {integrity: sha512-${v}, tarball: '${url}'}\n`
    const p = (url: string) =>
      npm(
        [
          {
            path: 'pnpm-lock.yaml',
            base: pnpm(reg('lodash', '4.17.20'), '4.17.20'),
            head: pnpm(url, '4.17.21'),
          },
        ],
        { manifests: ['pnpm-lock.yaml'], lockfiles: ['pnpm-lock.yaml'] },
      )
    expect(p(reg('lodash', '4.17.21'))).toEqual([])
    expect(p(scoped[1] as string)[0]).toMatch(/not its own tarball on the registry$/)
  })

  it("2. uv.lock: the alerted package's sdist and wheels must be its files, from a host it came from", () => {
    const uv = (version: string, sdist: string, wheel: string) =>
      [
        'version = 1',
        '',
        '[[package]]',
        'name = "requests"',
        `version = "${version}"`,
        'source = { registry = "https://pypi.org/simple" }',
        `sdist = { url = "${sdist}", hash = "sha256:a", size = 1 }`,
        'wheels = [',
        `    { url = "${wheel}", hash = "sha256:b", size = 2 },`,
        ']',
        '',
      ].join('\n')
    const files = 'https://files.pythonhosted.org/packages/ab/cd'
    const base = uv(
      '2.31.0',
      `${files}/requests-2.31.0.tar.gz`,
      `${files}/requests-2.31.0-py3-none-any.whl`,
    )
    const run = (head: string) =>
      bumpProblems({
        ecosystem: 'pip',
        package: 'requests',
        manifests: ['uv.lock'],
        lockfiles: ['uv.lock'],
        changes: [{ path: 'uv.lock', base, head }],
      })
    expect(
      run(
        uv(
          '2.32.0',
          `${files}/requests-2.32.0.tar.gz`,
          `${files}/requests-2.32.0-py3-none-any.whl`,
        ),
      ),
    ).toEqual([])
    // the reviewer's case: a wheel from another host
    expect(
      run(
        uv(
          '2.32.0',
          `${files}/requests-2.32.0.tar.gz`,
          'https://evil.example/requests-2.32.0-py3-none-any.whl',
        ),
      ),
    ).toEqual([
      'uv.lock: requests is locked to https://evil.example/requests-2.32.0-py3-none-any.whl, not from a host it came from at base (https://files.pythonhosted.org)',
    ])
    // the same host, but another package's file, or another version's
    expect(
      run(uv('2.32.0', `${files}/evil-2.32.0.tar.gz`, `${files}/requests-2.32.0-py3-none-any.whl`)),
    ).toEqual([
      `uv.lock: requests 2.32.0 is locked to ${files}/evil-2.32.0.tar.gz, not a file of requests 2.32.0`,
    ])
    expect(
      run(
        uv(
          '2.32.0',
          `${files}/requests-2.32.0.tar.gz`,
          `${files}/requests-2.31.0-py3-none-any.whl`,
        ),
      ),
    ).toEqual([
      `uv.lock: requests 2.32.0 is locked to ${files}/requests-2.31.0-py3-none-any.whl, not a file of requests 2.32.0`,
    ])
    expect(isDistFile('Requests-2.32.0.tar.gz', 'requests', '2.32.0')).toBe(true)
    expect(
      isDistFile('typing_extensions-4.12.0-py3-none-any.whl', 'typing-extensions', '4.12.0'),
    ).toBe(true)
    expect(isDistFile('python-dateutil-2.9.0.tar.gz', 'python_dateutil', '2.9.0')).toBe(true)
    expect(isDistFile('requests-2.32.0.post1.tar.gz', 'requests', '2.32.0')).toBe(false)
    expect(isDistFile('requests-2.32.01.tar.gz', 'requests', '2.32.0')).toBe(false)
  })

  it('3. yarn classic: only the entry’s own keys count, and a key given twice fails', () => {
    const own = (v: string) => `https://registry.yarnpkg.com/lodash/-/lodash-${v}.tgz#abc`
    const base = `# yarn lockfile v1\n\nlodash@^4.17.20:\n  version "4.17.20"\n  resolved "${own('4.17.20')}"\n  integrity sha512-a\n`
    const run = (head: string) =>
      npm([{ path: 'yarn.lock', base, head }], {
        manifests: ['yarn.lock'],
        lockfiles: ['yarn.lock'],
      })
    const entry = (lines: string[]) =>
      `# yarn lockfile v1\n\nlodash@^4.17.20:\n${lines.join('\n')}\n`
    expect(
      run(entry(['  version "4.17.21"', `  resolved "${own('4.17.21')}"`, '  integrity sha512-b'])),
    ).toEqual([])
    // yarn takes the last of a key given twice; the check takes neither
    for (const key of ['version', 'resolved', 'integrity']) {
      const lines = [
        '  version "4.17.21"',
        `  resolved "${own('4.17.21')}"`,
        '  integrity sha512-b',
      ]
      const twice = lines.find((l) => l.startsWith(`  ${key}`)) as string
      expect(run(entry([...lines, twice]))[0], key).toBe(
        `yarn.lock: entry lodash@^4.17.20: ${key} given more than once`,
      )
    }
    // a deeper-indented `resolved` is not the entry's: the entry's own is what is read (its
    // tarball is fine), and the deeper line is what it is to yarn, a new dependency
    const deeper = run(
      entry([
        '  version "4.17.21"',
        '  dependencies:',
        '    resolved "https://evil.example/lodash-4.17.21.tgz"',
        `  resolved "${own('4.17.21')}"`,
      ]),
    )
    expect(deeper).toEqual([
      'yarn.lock: lodash at head asks for resolved@https://evil.example/lodash-4.17.21.tgz, which it did not at base',
    ])
  })

  it('4. requirements.txt and pyproject.toml: extras and the marker stay, only the specifier moves', () => {
    const run = (path: string, base: string, head: string) =>
      bumpProblems({
        ecosystem: 'pip',
        package: 'requests',
        manifests: [path],
        lockfiles: [path],
        changes: [{ path, base, head }],
      })
    const req = (line: string) => `flask==3.0.0\n${line}\n`
    expect(run('requirements.txt', req('requests==2.31.0'), req('requests==2.32.0'))).toEqual([])
    expect(
      run(
        'requirements.txt',
        req('requests[socks]==2.31.0 ; python_version >= "3.8"'),
        req('Requests[SOCKS]==2.32.0 ; python_version >= "3.8"'),
      ),
    ).toEqual([])
    // the reviewer's case: extras added
    expect(
      run('requirements.txt', req('requests==2.31.0'), req('requests[socks]==2.32.0')),
    ).toEqual(['requirements.txt: changes more than the version of requests'])
    // a marker added, or changed
    expect(
      run(
        'requirements.txt',
        req('requests==2.31.0'),
        req('requests==2.32.0 ; sys_platform == "win32"'),
      ),
    ).toEqual(['requirements.txt: changes more than the version of requests'])
    const py = (dep: string) => `[project]\nname = "app"\ndependencies = [\n  "${dep}",\n]\n`
    expect(run('pyproject.toml', py('requests>=2.31.0'), py('requests>=2.32.0'))).toEqual([])
    expect(run('pyproject.toml', py('requests>=2.31.0'), py('requests[socks]>=2.32.0'))).toEqual([
      'pyproject.toml: changes more than the version of requests',
    ])
  })

  it('5. overrides of the alerted package stay in the comparison; bun tells @types/lodash from lodash', () => {
    const o = { manifests: ['pnpm-lock.yaml'], lockfiles: ['pnpm-lock.yaml'] }
    const pnpm = (v: string, overrides = '') =>
      `lockfileVersion: '9.0'\n${overrides}packages:\n  lodash@${v}:\n    resolution: {integrity: sha512-${v}}\n`
    const run = (head: string) => npm([{ path: 'pnpm-lock.yaml', base: pnpm('4.17.20'), head }], o)
    expect(run(pnpm('4.17.21'))).toEqual([])
    expect(run(pnpm('4.17.21', 'overrides:\n  lodash: 4.17.21\n'))).toEqual([
      'pnpm-lock.yaml: changes more than the version of lodash',
    ])
    // bun: overrides the same
    const bun = (v: string, types: string, overrides = '') =>
      `{\n  "lockfileVersion": 1,\n  "workspaces": { "": { "dependencies": { "lodash": "^4.17.20", "@types/lodash": "^4.14.0" } } },${overrides}\n  "packages": {\n    "lodash": ["lodash@${v}", "", {}, "sha512-${v}"],\n    "@types/lodash": ["@types/lodash@${types}", "", {}, "sha512-t${types}"],\n  },\n}\n`
    const b = (head: string) =>
      npm([{ path: 'bun.lock', base: bun('4.17.20', '4.14.0'), head }], {
        manifests: ['bun.lock'],
        lockfiles: ['bun.lock'],
      })
    // @types/lodash is another package: unchanged it is nothing to say, changed it is more than the bump
    expect(b(bun('4.17.21', '4.14.0'))).toEqual([])
    expect(b(bun('4.17.21', '4.17.0'))).toEqual([
      'bun.lock: changes more than the version of lodash',
    ])
    expect(b(bun('4.17.21', '4.14.0', '\n  "overrides": { "lodash": "4.17.21" },'))).toEqual([
      'bun.lock: changes more than the version of lodash',
    ])
    expect(lastPackage('lodash')).toBe('lodash')
    expect(lastPackage('qs/lodash')).toBe('lodash')
    expect(lastPackage('@types/lodash')).toBe('@types/lodash')
    expect(lastPackage('qs/@types/lodash')).toBe('@types/lodash')
  })
})

describe('yarn classic: every line of the alerted entry is read, quoted keys too', () => {
  const own = (v: string) => `https://registry.yarnpkg.com/lodash/-/lodash-${v}.tgz#abc`
  const entry = (lines: string[]) => `# yarn lockfile v1\n\nlodash@^4.17.20:\n${lines.join('\n')}\n`
  const base = entry([
    '  version "4.17.20"',
    `  resolved "${own('4.17.20')}"`,
    '  integrity sha512-a',
  ])
  const run = (lines: string[]) =>
    npm([{ path: 'yarn.lock', base, head: entry(lines) }], {
      manifests: ['yarn.lock'],
      lockfiles: ['yarn.lock'],
    })
  const good = ['  version "4.17.21"', `  resolved "${own('4.17.21')}"`, '  integrity sha512-b']

  it('quoted keys are the same keys: read, and a duplicate across both forms fails', () => {
    // all quoted, as yarn also writes them: the bump passes
    expect(
      run(['  "version" "4.17.21"', `  "resolved" "${own('4.17.21')}"`, '  "integrity" sha512-b']),
    ).toEqual([])
    // the reviewer's case: a quoted `resolved` next to the genuine one
    expect(run([...good, '  "resolved" "https://evil.example/evil.tgz"'])[0]).toBe(
      'yarn.lock: entry lodash@^4.17.20: resolved given more than once',
    )
    // the quoted one first, the plain one after: the same
    expect(run(['  "resolved" "https://evil.example/evil.tgz"', ...good])[0]).toBe(
      'yarn.lock: entry lodash@^4.17.20: resolved given more than once',
    )
    expect(run([...good, '  "version" "4.17.21"'])[0]).toBe(
      'yarn.lock: entry lodash@^4.17.20: version given more than once',
    )
    // a quoted `resolved` alone is read as the resolved: an evil one fails as any would
    expect(
      run([
        '  version "4.17.21"',
        '  "resolved" "https://registry.yarnpkg.com/evil/-/evil-4.17.21.tgz"',
      ]),
    ).toContain(
      'yarn.lock: lodash 4.17.21 is locked to https://registry.yarnpkg.com/evil/-/evil-4.17.21.tgz, not its own tarball on the registry',
    )
  })

  it('a line the reader cannot classify fails; a dependency block is fine', () => {
    // the same blocks at base and head
    const blocks = [
      '  dependencies:',
      '    qs "^6.11.0"',
      '  optionalDependencies:',
      '    fsevents "^2"',
    ]
    expect(
      npm(
        [
          {
            path: 'yarn.lock',
            base: entry([
              '  version "4.17.20"',
              `  resolved "${own('4.17.20')}"`,
              '  integrity sha512-a',
              ...blocks,
            ]),
            head: entry([...good, ...blocks]),
          },
        ],
        { manifests: ['yarn.lock'], lockfiles: ['yarn.lock'] },
      ),
    ).toEqual([])
    expect(run([...good, '  languageName node', '  linkType hard'])).toEqual([])
    const fails: [string[], string][] = [
      [[...good, '  tarball "https://evil.example/evil.tgz"'], 'an unknown key "tarball"'],
      [[...good, '  "uid" "x"'], 'an unknown key "uid"'],
      [
        [...good, '    resolved "https://evil.example/evil.tgz"'],
        'a line outside a dependency block: resolved "https://evil.example/evil.tgz"',
      ],
      [
        [...good, '   resolved "https://evil.example/evil.tgz"'],
        'a line it cannot read: resolved "https://evil.example/evil.tgz"',
      ],
      [
        [...good, '\tresolved "https://evil.example/evil.tgz"'],
        'a line it cannot read: resolved "https://evil.example/evil.tgz"',
      ],
      [[...good, '  dependencies "x"'], 'dependencies is not a block: dependencies "x"'],
      [
        ['  version "4.17.21" extra', `  resolved "${own('4.17.21')}"`],
        'version has no value it can read: version "4.17.21" extra',
      ],
      // a block ends at the next own key: a deeper line after it is outside one
      [
        [...good, '  dependencies:', '    qs "^6"', '  languageName node', '    evil "^1"'],
        'a line outside a dependency block: evil "^1"',
      ],
    ]
    for (const [lines, says] of fails)
      expect(run(lines), says).toContain(`yarn.lock: entry lodash@^4.17.20: ${says}`)
  })
})

describe("a dependency added only under the alerted package's entry fails", () => {
  const tgz = (v: string) => `https://registry.npmjs.org/lodash/-/lodash-${v}.tgz`
  const packageLock = (v: string, deps?: Record<string, string>) =>
    json({
      name: 'web',
      lockfileVersion: 3,
      packages: {
        '': { name: 'web', dependencies: { lodash: '^4.17.20' } },
        'node_modules/lodash': {
          version: v,
          resolved: tgz(v),
          integrity: `sha512-${v}`,
          ...(deps ? { dependencies: deps } : {}),
        },
      },
    })
  const yarnV1 = (v: string, deps = '') =>
    `# yarn lockfile v1\n\nlodash@^4.17.20:\n  version "${v}"\n  resolved "https://registry.yarnpkg.com/lodash/-/lodash-${v}.tgz#abc"\n  integrity sha512-${v}\n${deps}`
  const berry = (v: string, deps = '') =>
    `__metadata:\n  version: 8\n\n"lodash@npm:^4.17.20":\n  version: ${v}\n  resolution: "lodash@npm:${v}"\n${deps}`
  const bun = (v: string, info = '{}') =>
    `{\n  "lockfileVersion": 1,\n  "workspaces": { "": { "dependencies": { "lodash": "^4.17.20" } } },\n  "packages": {\n    "lodash": ["lodash@${v}", "", ${info}, "sha512-${v}"],\n  },\n}\n`
  const pnpm9 = (v: string, deps = '') =>
    `lockfileVersion: '9.0'\npackages:\n  lodash@${v}:\n    resolution: {integrity: sha512-${v}}\nsnapshots:\n  lodash@${v}:${deps ? `\n${deps}` : ' {}'}\n`
  const pnpm6 = (v: string, deps = '') =>
    `lockfileVersion: '6.0'\npackages:\n  /lodash@${v}:\n    resolution: {integrity: sha512-${v}}\n${deps}`
  const files = 'https://files.pythonhosted.org/packages/ab/cd'
  const uv = (v: string, more = '') =>
    [
      'version = 1',
      '',
      '[[package]]',
      'name = "requests"',
      `version = "${v}"`,
      'source = { registry = "https://pypi.org/simple" }',
      `dependencies = [{ name = "idna" }${more}]`,
      `sdist = { url = "${files}/requests-${v}.tar.gz", hash = "sha256:a" }`,
      '',
    ].join('\n')
  const poetry = (v: string, more = '') =>
    [
      '[[package]]',
      'name = "requests"',
      `version = "${v}"`,
      `files = [{ file = "requests-${v}.tar.gz", hash = "sha256:a" }]`,
      '',
      '[package.dependencies]',
      'idna = ">=2.5"',
      more,
      '',
      '[metadata]',
      'content-hash = "x"',
      '',
    ].join('\n')

  /** [format, ecosystem, file, base, the genuine bump, the bump with a dependency added, what it asks for] */
  const rows: [string, 'npm' | 'pip', string, string, string, string, string][] = [
    [
      'package-lock',
      'npm',
      'package-lock.json',
      packageLock('4.17.20'),
      packageLock('4.17.21'),
      packageLock('4.17.21', { 'evil-postinstall': '^1.0.0' }),
      'evil-postinstall@^1.0.0',
    ],
    [
      'yarn v1',
      'npm',
      'yarn.lock',
      yarnV1('4.17.20'),
      yarnV1('4.17.21'),
      yarnV1('4.17.21', '  dependencies:\n    evil-postinstall "^1.0.0"\n'),
      'evil-postinstall@^1.0.0',
    ],
    [
      'yarn berry',
      'npm',
      'yarn.lock',
      berry('4.17.20'),
      berry('4.17.21'),
      berry('4.17.21', '  dependencies:\n    evil-postinstall: "npm:^1.0.0"\n'),
      'evil-postinstall@npm:^1.0.0',
    ],
    [
      'bun',
      'npm',
      'bun.lock',
      bun('4.17.20'),
      bun('4.17.21'),
      bun('4.17.21', '{ "dependencies": { "evil-postinstall": "^1.0.0" } }'),
      'evil-postinstall@^1.0.0',
    ],
    [
      'pnpm v9 (snapshots)',
      'npm',
      'pnpm-lock.yaml',
      pnpm9('4.17.20'),
      pnpm9('4.17.21'),
      pnpm9('4.17.21', '    dependencies:\n      evil-postinstall: 1.0.0'),
      'evil-postinstall@1.0.0',
    ],
    [
      'pnpm v6 (packages)',
      'npm',
      'pnpm-lock.yaml',
      pnpm6('4.17.20'),
      pnpm6('4.17.21'),
      pnpm6('4.17.21', '    dependencies:\n      evil-postinstall: 1.0.0\n'),
      'evil-postinstall@1.0.0',
    ],
    [
      'uv',
      'pip',
      'uv.lock',
      uv('2.31.0'),
      uv('2.32.0'),
      uv('2.32.0', ', { name = "evil-postinstall" }'),
      'evil-postinstall',
    ],
    [
      'poetry',
      'pip',
      'poetry.lock',
      poetry('2.31.0'),
      poetry('2.32.0'),
      poetry('2.32.0', 'evil_postinstall = ">=1"'),
      'evil-postinstall',
    ],
  ]

  it.each(rows)('%s', (_format, ecosystem, path, base, bumped, added, asks) => {
    const pkg = ecosystem === 'npm' ? 'lodash' : 'requests'
    const run = (head: string) =>
      bumpProblems({
        ecosystem,
        package: pkg,
        manifests: [path],
        lockfiles: [path],
        changes: [{ path, base, head }],
      })
    expect(run(bumped)).toEqual([])
    // the only thing that tells: nothing else in the file changed
    expect(run(added)).toEqual([
      `${path}: ${pkg} at head asks for ${asks}, which it did not at base`,
    ])
  })

  it('what it asked for at base may stay, or go; a changed range is a new ask', () => {
    const base = packageLock('4.17.20', { qs: '^6.11.0' })
    const run = (head: string) =>
      npm([{ path: 'package-lock.json', base, head }], {
        manifests: ['package-lock.json'],
        lockfiles: ['package-lock.json'],
      })
    expect(run(packageLock('4.17.21', { qs: '^6.11.0' }))).toEqual([])
    expect(run(packageLock('4.17.21'))).toEqual([])
    expect(run(packageLock('4.17.21', { qs: '^7.0.0' }))).toEqual([
      'package-lock.json: lodash at head asks for qs@^7.0.0, which it did not at base',
    ])
  })
})

describe('a lockfile is read as its package manager reads it, or not at all', () => {
  const only = (path: string, base: string, head: string, pkg = 'lodash') =>
    bumpProblems({
      ecosystem: pkg === 'lodash' ? 'npm' : 'pip',
      package: pkg,
      manifests: [path],
      lockfiles: [path],
      changes: [{ path, base, head }],
    })

  const files = 'https://files.pythonhosted.org/packages/ab/cd'
  const uv = (v: string, deps = '', more = '') =>
    [
      'version = 1',
      '',
      '[[package]]',
      'name = "requests"',
      `version = "${v}"`,
      'source = { registry = "https://pypi.org/simple" }',
      'dependencies = [',
      '    { name = "idna" },',
      deps,
      ']',
      `sdist = { url = "${files}/requests-${v}.tar.gz", hash = "sha256:a" }`,
      '',
      '[[package]]',
      'name = "idna"',
      'version = "3.7"',
      'source = { registry = "https://pypi.org/simple" }',
      more,
    ].join('\n')

  it('uv.lock: a quoted key and a bracket in a multi-line string hide nothing', () => {
    expect(only('uv.lock', uv('2.31.0'), uv('2.32.0'), 'requests')).toEqual([])
    const hidden =
      '[[package]]\nname = "evilpkg"\nversion = "1.0.0"\nsource = { registry = "https://pypi.org/simple" }\n'
    // each alone: a quoted `name` among the package's dependencies, a package added
    expect(
      only('uv.lock', uv('2.31.0'), uv('2.32.0', '    { "name" = "evilpkg" },'), 'requests'),
    ).toEqual(['uv.lock: requests at head asks for evilpkg, which it did not at base'])
    expect(only('uv.lock', uv('2.31.0'), uv('2.32.0', '', hidden), 'requests')).toEqual([
      'uv.lock: changes more than the version of requests',
    ])
    // a dependency added to another package
    expect(
      only(
        'uv.lock',
        uv('2.31.0'),
        uv('2.32.0', '', 'dependencies = [{ name = "evilpkg" }]'),
        'requests',
      ),
    ).toEqual(['uv.lock: changes more than the version of requests'])
  })

  it('uv.lock: brackets in multi-line strings do not fold the next package into the alerted one', () => {
    // read line by line, counting brackets: the `]` closes the dependencies early for a reader
    // that takes `"""` for an empty string and an open one, the `[[` keeps the wheels open over
    // the package that follows, and `]]]` closes them again. To TOML all three are text.
    const lock = (v: string, dep = '', hash = '"sha256:b"', more = '') =>
      [
        'version = 1',
        '',
        '[[package]]',
        'name = "requests"',
        `version = "${v}"`,
        'source = { registry = "https://pypi.org/simple" }',
        'dependencies = [',
        '    { name = "idna" },',
        dep,
        ']',
        `sdist = { url = "${files}/requests-${v}.tar.gz", hash = "sha256:a" }`,
        'wheels = [',
        `    { url = "${files}/requests-${v}-py3-none-any.whl", hash = ${hash} },`,
        ']',
        more,
      ].join('\n')
    const head = lock(
      '2.32.0',
      '    { "name" = "evilpkg", marker = """\nx]""" },',
      '"""\n[["""',
      '\n[[package]]\nname = "evilpkg"\nversion = "1.0.0"\nsource = { registry = "https://pypi.org/simple" }\nsummary = """\n]]]"""\n',
    )
    expect(only('uv.lock', lock('2.31.0'), lock('2.32.0'), 'requests')).toEqual([])
    expect(only('uv.lock', lock('2.31.0'), head, 'requests')).toEqual([
      'uv.lock: changes more than the version of requests',
      'uv.lock: requests at head asks for evilpkg, which it did not at base',
    ])
  })

  it('uv.lock and poetry.lock: what a TOML parser rejects cannot be read', () => {
    for (const bad of [
      uv('2.32.0', '', 'name = "idna"'), // a key given twice
      uv('2.32.0', '    { name = "x" ', ''), // an inline table left open
      `${uv('2.32.0')}\n[[package]]\nversion = "1"\n`, // a package without a name
      'package = "none"\n',
    ])
      expect(only('uv.lock', uv('2.31.0'), bad, 'requests'), bad).toEqual([
        expect.stringMatching(/^uv\.lock: cannot be read \(/),
      ])
    const poetry = (v: string, more = '') =>
      `[[package]]\nname = "requests"\nversion = "${v}"\nfiles = [{ file = "requests-${v}.tar.gz", hash = "sha256:a" }]\n${more}\n[metadata]\ncontent-hash = "${v}"\n`
    expect(only('poetry.lock', poetry('2.31.0'), poetry('2.32.0'), 'requests')).toEqual([])
    expect(
      only('poetry.lock', poetry('2.31.0'), poetry('2.32.0', 'name = "other"'), 'requests'),
    ).toEqual([expect.stringMatching(/^poetry\.lock: cannot be read \(/)])
    // a mention keeps what is not its version: a marker or a source of it may not change
    const mention = (v: string, rest = '') =>
      `${poetry(v)}\n[[package]]\nname = "app"\nversion = "1"\n\n[package.dependencies]\nrequests = { version = ">=${v}"${rest} }\n`
    expect(only('poetry.lock', mention('2.31.0'), mention('2.32.0'), 'requests')).toEqual([])
    expect(
      only(
        'poetry.lock',
        mention('2.31.0'),
        mention('2.32.0', ', git = "https://evil.example/r.git"'),
        'requests',
      ),
    ).toEqual(['poetry.lock: changes more than the version of requests'])
  })

  it('poetry.lock: files kept apart in [metadata.files] are checked the same way', () => {
    const old = (v: string, file = `requests-${v}.tar.gz`) =>
      `[[package]]\nname = "requests"\nversion = "${v}"\n\n[metadata]\ncontent-hash = "${v}"\n\n[metadata.files]\nrequests = [{ file = "${file}", hash = "sha256:a" }]\nidna = []\n`
    expect(only('poetry.lock', old('2.31.0'), old('2.32.0'), 'requests')).toEqual([])
    expect(
      only('poetry.lock', old('2.31.0'), old('2.32.0', 'evil-2.32.0.tar.gz'), 'requests'),
    ).toEqual([
      'poetry.lock: requests is locked to evil-2.32.0.tar.gz, not a file of a version it locks',
    ])
  })

  const berry = (version: string, resolution: string) =>
    [
      '__metadata:',
      '  version: 8',
      '',
      '"lodash@npm:^4.17.20":',
      `  version: ${version}`,
      `  resolution: "${resolution}"`,
      '',
    ].join('\n')

  it('yarn.lock (berry): version must be the version of the resolution, which is what yarn installs', () => {
    const base = berry('4.17.20', 'lodash@npm:4.17.20')
    expect(only('yarn.lock', base, berry('4.17.21', 'lodash@npm:4.17.21'))).toEqual([])
    // only `version` moved: yarn still installs 4.17.20
    expect(only('yarn.lock', base, berry('4.17.21', 'lodash@npm:4.17.20'))).toEqual([
      'yarn.lock: entry lodash@npm:^4.17.20: version "4.17.21" is not the version it resolves to (lodash@npm:4.17.20)',
    ])
    // a patch-looking `version` over a resolution to another
    expect(only('yarn.lock', base, berry('4.17.21', 'lodash@npm:5.0.0'))).toEqual([
      'yarn.lock: entry lodash@npm:^4.17.20: version "4.17.21" is not the version it resolves to (lodash@npm:5.0.0)',
    ])
  })

  const pnpm = (v: string, entry = '    resolution: {integrity: sha512-x}', top = '') =>
    [
      "lockfileVersion: '9.0'",
      top,
      'importers:',
      '  .:',
      '    dependencies:',
      '      lodash:',
      '        specifier: ^4.17.20',
      `        version: ${v}`,
      'packages:',
      `  lodash@${v}:`,
      entry,
      'snapshots:',
      `  lodash@${v}: {}`,
      '',
    ].join('\n')

  it('pnpm-lock.yaml: an anchor, an alias, a merge key or a tag cannot be read', () => {
    expect(only('pnpm-lock.yaml', pnpm('4.17.20'), pnpm('4.17.21'))).toEqual([])
    const cases: [string, string, RegExp][] = [
      // pnpm merges `<<` into the entry: a tarball from elsewhere, where this reader sees a key
      ['    <<: {resolution: {tarball: https://evil.example/l.tgz}}', '', /a YAML merge key/],
      ['    <<: *evil', 'x: &evil {resolution: {tarball: https://evil.example/l.tgz}}', /a YAML a/],
      ['    resolution: &r {integrity: sha512-x}', '', /a YAML anchor/],
      ['    resolution: !!map {integrity: sha512-x}', '', /a YAML tag/],
    ]
    for (const [entry, top, why] of cases) {
      const problems = only('pnpm-lock.yaml', pnpm('4.17.20'), pnpm('4.17.21', entry, top))
      expect(problems, entry).toEqual([
        expect.stringMatching(/^pnpm-lock\.yaml: cannot be read \(/),
      ])
      expect(problems[0], entry).toMatch(why)
    }
    // Yarn Berry's yarn.lock is YAML too
    expect(
      only(
        'yarn.lock',
        berry('4.17.20', 'lodash@npm:4.17.20'),
        `${berry('4.17.21', 'lodash@npm:4.17.21')}  <<: {resolution: "lodash@npm:4.17.20"}\n`,
      ),
    ).toEqual(['yarn.lock: cannot be read (a YAML merge key)'])
  })

  /** package-lock.json v2: `packages`, and the legacy `dependencies` tree npm 6 installs from */
  const v2 = (
    v: string,
    legacy: Record<string, unknown> | null = { version: v, resolved: reg('lodash', v) },
  ) =>
    json({
      name: 'web',
      lockfileVersion: 2,
      requires: true,
      packages: {
        '': { name: 'web', dependencies: { lodash: '^4.17.20' } },
        'node_modules/lodash': { version: v, resolved: reg('lodash', v) },
        'node_modules/qs': { version: '6.11.0', resolved: reg('qs', '6.11.0') },
      },
      ...(legacy
        ? {
            dependencies: {
              lodash: legacy,
              qs: { version: '6.11.0', resolved: reg('qs', '6.11.0') },
            },
          }
        : {}),
    })

  it('package-lock.json v2: the legacy dependencies tree locks what packages locks', () => {
    expect(only('package-lock.json', v2('4.17.20'), v2('4.17.21'))).toEqual([])
    // packages bumped, the tree npm 6 installs from left at the vulnerable version
    expect(
      only(
        'package-lock.json',
        v2('4.17.20'),
        v2('4.17.21', { version: '4.17.20', resolved: reg('lodash', '4.17.20') }),
      ),
    ).toEqual([
      'package-lock.json: cannot be read (packages locks lodash at 4.17.21, the legacy dependencies tree at 4.17.20)',
    ])
    // a copy only the tree has, nested under another package
    const nested = JSON.parse(v2('4.17.21')) as { dependencies: { qs: Record<string, unknown> } }
    nested.dependencies.qs.dependencies = {
      lodash: { version: '3.10.1', resolved: reg('lodash', '3.10.1') },
    }
    expect(only('package-lock.json', v2('4.17.20'), json(nested))).toEqual([
      'package-lock.json: cannot be read (packages locks lodash at 4.17.21, the legacy dependencies tree at 3.10.1, 4.17.21)',
    ])
    // v3 has no such tree
    expect(
      only(
        'package-lock.json',
        v2('4.17.20'),
        v2('4.17.21').replace('"lockfileVersion": 2', '"lockfileVersion": 3'),
      ),
    ).toEqual([
      'package-lock.json: cannot be read (it is of lockfileVersion 3 and has a legacy dependencies tree)',
    ])
    expect(
      only(
        'package-lock.json',
        v2('4.17.20'),
        v2('4.17.21').replace('"lockfileVersion": 2', '"lockfileVersion": 1'),
      ),
    ).toEqual(['package-lock.json: cannot be read (its lockfileVersion is 1, not 2 or 3)'])
  })

  it('JSON: a key given twice cannot be read, however it is written', () => {
    const head = v2('4.17.21', null)
    expect(only('package-lock.json', v2('4.17.20', null), head)).toEqual([])
    const twice = (key: string) =>
      head.replace(
        '"node_modules/qs"',
        `${key}: { "version": "4.17.20", "resolved": "${reg('lodash', '4.17.20')}" },\n    "node_modules/qs"`,
      )
    for (const key of ['"node_modules/lodash"', '"node_modules/lod\\u0061sh"'])
      expect(only('package-lock.json', v2('4.17.20', null), twice(key)), key).toEqual([
        'package-lock.json: cannot be read (the key "node_modules/lodash" is given twice)',
      ])
    // the same key in two objects is not twice; a brace or a quote in a string is no structure
    expect(
      only(
        'package-lock.json',
        json({ lockfileVersion: 3, packages: { a: { x: 'a "}{" b\\', y: [{ x: 1 }, { x: 2 }] } } }),
        json({ lockfileVersion: 3, packages: { a: { x: 'a "}{" b\\', y: [{ x: 1 }, { x: 2 }] } } }),
      ),
    ).toEqual([])
    expect(
      only(
        'package.json',
        manifest({ lodash: '^4.17.20' }),
        '{"dependencies": {"lodash": "^4.17.21"}, "dependencies": {"lodash": "^4.17.21"}}',
      ),
    ).toEqual(['package.json: cannot be read (the key "dependencies" is given twice)'])
  })
})

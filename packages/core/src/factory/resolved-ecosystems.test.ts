import { describe, expect, it } from 'vitest'
import type { AlertRow } from './dependabot.js'
import { checkResolved } from './resolved-check.js'
import { ECOSYSTEMS, ecosystemOf, readResolvedOf } from './resolved-ecosystems.js'

const alert = (
  ecosystem: string,
  pkg: string,
  manifest: string,
  range: string | null,
  number = 1,
): AlertRow => ({
  repo: 'o/r',
  source: 'dependabot',
  number,
  item_id: 'T-1',
  ecosystem,
  package: pkg,
  manifest,
  at: '',
  vulnerable_range: range,
  first_patched: null,
})

type Files = Record<string, string>
const reader = (files: Files) => async (path: string) => files[path] ?? null

/** the check as delivery runs it: the alerts' files read at the base and at the head */
async function verify(alerts: AlertRow[], base: Files, head: Files) {
  const eco = ecosystemOf(alerts[0]?.ecosystem ?? '')
  if (!eco) throw new Error('no ecosystem')
  const manifests = [...new Set(alerts.map((a) => a.manifest))].sort()
  const name = alerts[0]?.package ?? ''
  const atBase = await readResolvedOf(eco, reader(base), manifests, name)
  const atHead = await readResolvedOf(eco, reader(head), manifests, name)
  return checkResolved({ alerts, facts: null, head: atHead, base: atBase.found })
}

const goMod = (net: string) =>
  `module example.com/app\n\ngo 1.21\n\nrequire (\n\tgolang.org/x/net ${net} // indirect\n\tgithub.com/pkg/errors v0.9.1\n)\n`

describe('go', () => {
  const alerts = [
    alert('go', 'golang.org/x/net', 'go.mod', '< 0.17.0', 1),
    alert('go', 'golang.org/x/net', 'go.sum', '>= 0.15.0, < 0.17.0', 2),
  ]
  const base = { 'go.mod': goMod('v0.15.0'), 'go.sum': 'golang.org/x/net v0.15.0 h1:x=\n' }

  it('a bump that leaves the vulnerable version resolved fails', async () => {
    const r = await verify(alerts, base, { 'go.mod': goMod('v0.16.0') })
    expect(r.status).toBe('fail')
    expect(r.lines[0]).toBe(
      'resolved golang.org/x/net v0.16.0: not allowed (inside the vulnerable range < 0.17.0 of alert #1; inside the vulnerable range >= 0.15.0, < 0.17.0 of alert #2)',
    )
    expect(r.message?.split('\n')[0]).toBe(
      'verification failed: golang.org/x/net resolved to v0.16.0, which is not allowed',
    )
  })

  it('one that resolves outside every range passes, saying what is not checked', async () => {
    expect(await verify(alerts, base, { 'go.mod': goMod('v0.17.0') })).toEqual({
      status: 'pass',
      lines: [
        'resolved golang.org/x/net v0.17.0: allowed (outside the vulnerable ranges; the factory reads no Go module proxy, so not checked for retracted versions)',
      ],
      // a 0.x minor step counts as major
      steps: [{ package: 'golang.org/x/net', from: 'v0.15.0', to: 'v0.17.0', step: 'major' }],
    })
  })

  it('a pseudo-version or a go.mod that is not there fails closed', async () => {
    const pseudo = await verify(alerts, base, {
      'go.mod': goMod('v0.17.1-0.20231011155231-abcdef123456'),
    })
    expect(pseudo.status).toBe('fail')
    expect(pseudo.message?.split('\n')[0]).toBe('verification failed: cannot read go.mod')
    expect(pseudo.lines).toContain(
      'cannot read go.mod: it resolves golang.org/x/net to the pseudo-version v0.17.1-0.20231011155231-abcdef123456, a commit and not a release: it cannot be held against the vulnerable ranges',
    )
    expect(pseudo.message).toContain('The factory reads the go.mod beside each go.mod or go.sum')
    const gone = await verify(alerts, base, {})
    expect(gone.status).toBe('fail')
    expect(gone.lines[0]).toMatch(/^no lockfile at the new head was read for go\.mod, go\.sum/)
  })

  it('an alert whose range holds no version of the base may be stale: said, never failed', async () => {
    const r = await verify([alert('go', 'golang.org/x/net', 'go.mod', '< 0.10.0')], base, {
      'go.mod': goMod('v0.17.0'),
    })
    expect(r.status).toBe('pass')
    expect(r.lines).toContain(
      'alert #1: its vulnerable range < 0.10.0 holds none of the versions the base commit resolves (v0.15.0): the alert may be stale',
    )
  })

  it('reads the go.mod beside a go.sum, in a module below the root too', async () => {
    const read = await ECOSYSTEMS.go.read(
      reader({ 'svc/go.mod': goMod('v0.17.0') }),
      ['svc/go.sum'],
      'golang.org/x/net',
    )
    expect(read).toEqual({
      found: [{ version: 'v0.17.0', from: 'svc/go.mod' }],
      read: ['svc/go.mod'],
      unreadable: [],
    })
  })
})

describe('pip', () => {
  const range = '>= 2.0.0, < 2.31.0'

  it('requirements.txt: a vulnerable pin fails, a fixed one passes, an unpinned one fails closed', async () => {
    const alerts = [alert('pip', 'requests', 'requirements.txt', range)]
    const base = { 'requirements.txt': 'requests==2.28.0\n' }
    const still = await verify(alerts, base, { 'requirements.txt': 'requests==2.30.0\n' })
    expect(still.status).toBe('fail')
    expect(still.lines[0]).toBe(
      `resolved requests 2.30.0: not allowed (inside the vulnerable range ${range} of alert #1)`,
    )
    expect(await verify(alerts, base, { 'requirements.txt': 'requests==2.31.0\n' })).toEqual({
      status: 'pass',
      lines: [
        'resolved requests 2.31.0: allowed (outside the vulnerable ranges; the factory reads no Python package index, so not checked for yanked releases)',
      ],
      steps: [{ package: 'requests', from: '2.28.0', to: '2.31.0', step: 'minor' }],
    })
    // the pin deleted: a dependency of another package may still bring the vulnerable version in
    const deleted = await verify(alerts, base, { 'requirements.txt': 'flask==3.0.0\n' })
    expect(deleted.status).toBe('fail')
    expect(deleted.lines[0]).toMatch(/^cannot read requirements\.txt: it does not name requests: /)
    const loose = await verify(alerts, base, { 'requirements.txt': 'requests>=2.31.0\n' })
    expect(loose.status).toBe('fail')
    expect(loose.lines).toEqual([
      'cannot read requirements.txt: it does not pin requests with == to one version: requests>=2.31.0',
    ])
  })

  it('poetry.lock: a vulnerable version fails, a fixed one passes, a lockfile that does not parse fails closed', async () => {
    const lock = (v: string) =>
      `[[package]]\nname = "requests"\nversion = "${v}"\n\n[metadata]\nlock-version = "2.0"\n`
    const alerts = [
      alert('pip', 'requests', 'pyproject.toml', range, 1),
      alert('pip', 'requests', 'poetry.lock', range, 2),
    ]
    const pyproject = '[tool.poetry.dependencies]\nrequests = "^2.28"\n'
    const base = { 'pyproject.toml': pyproject, 'poetry.lock': lock('2.28.0') }
    expect(
      (await verify(alerts, base, { 'pyproject.toml': pyproject, 'poetry.lock': lock('2.30.0') }))
        .status,
    ).toBe('fail')
    const fixed = await verify(alerts, base, {
      'pyproject.toml': pyproject,
      'poetry.lock': lock('2.31.0'),
    })
    expect(fixed.status).toBe('pass')
    expect(fixed.lines[0]).toMatch(/^resolved requests 2\.31\.0: allowed /)
    const broken = await verify(alerts, base, {
      'pyproject.toml': pyproject,
      'poetry.lock': '[[package]]\nname = "requests\n',
    })
    expect(broken.status).toBe('fail')
    expect(broken.message?.split('\n')[0]).toBe(
      'verification failed: cannot read poetry.lock, pyproject.toml',
    )
  })

  it('uv.lock: found from the pyproject.toml below it; vulnerable fails, fixed passes, a git source fails closed', async () => {
    const lock = (v: string, source = '{ registry = "https://pypi.org/simple" }') =>
      `version = 1\n\n[[package]]\nname = "requests"\nversion = "${v}"\nsource = ${source}\n`
    const alerts = [alert('pip', 'requests', 'apps/api/pyproject.toml', range)]
    const pyproject = '[project]\nname = "api"\ndependencies = ["requests>=2.28"]\n'
    const files = (v: string, source?: string) => ({
      'apps/api/pyproject.toml': pyproject,
      'uv.lock': lock(v, source),
    })
    expect((await verify(alerts, files('2.28.0'), files('2.29.0'))).status).toBe('fail')
    const fixed = await verify(alerts, files('2.28.0'), files('2.32.3'))
    expect(fixed.status).toBe('pass')
    expect(fixed.lines[0]).toMatch(/^resolved requests 2\.32\.3: allowed /)
    // a lockfile that no longer lists it: removed, whatever the pyproject.toml says
    const removed = await verify(alerts, files('2.28.0'), {
      'apps/api/pyproject.toml': pyproject,
      'uv.lock': 'version = 1\n',
    })
    expect(removed).toEqual({
      status: 'pass',
      lines: ['requests is in none of uv.lock: removed'],
      steps: [{ package: 'requests', from: '2.28.0', to: null, step: 'major' }],
    })
    const git = await verify(
      alerts,
      files('2.28.0'),
      files('2.32.3', '{ git = "https://example.com/requests.git" }'),
    )
    expect(git.status).toBe('fail')
    expect(git.lines).toContain(
      'cannot read uv.lock: it locks requests from a git source, not a release from an index',
    )
  })

  it('pyproject.toml without a lockfile: an exact pin is read, a range or a poetry table fails closed', async () => {
    const alerts = [alert('pip', 'requests', 'pyproject.toml', range)]
    const project = (dep: string) =>
      `[project]\nname = "api"\ndependencies = [\n  "flask==3.0.0",\n  "${dep}",\n]\n\n[tool.ruff]\nline-length = 100\n`
    const base = { 'pyproject.toml': project('requests==2.28.0') }
    expect(
      (await verify(alerts, base, { 'pyproject.toml': project('requests[socks]==2.31.0') })).lines,
    ).toEqual([
      'resolved requests 2.31.0: allowed (outside the vulnerable ranges; the factory reads no Python package index, so not checked for yanked releases)',
    ])
    expect(
      (await verify(alerts, base, { 'pyproject.toml': project('requests>=2.31.0') })).status,
    ).toBe('fail')
    // the pin deleted from a pyproject.toml without a lockfile: cannot tell, fails
    const deleted = await verify(alerts, base, { 'pyproject.toml': project('flask==3.0.0') })
    expect(deleted.status).toBe('fail')
    expect(deleted.lines[0]).toMatch(/^cannot read pyproject\.toml: it does not name requests: /)
    const poetry = await verify(alerts, base, {
      'pyproject.toml': '[tool.poetry.dependencies]\nrequests = "2.31.0"\n',
    })
    expect(poetry.status).toBe('fail')
    expect(poetry.lines[0]).toMatch(/^cannot read pyproject\.toml: it names requests outside/)
  })
})

describe('npm', () => {
  const shrinkwrap = (v: string, lockfileVersion = 3) =>
    JSON.stringify({
      name: 'app',
      lockfileVersion,
      // v1 has `dependencies` only, no `packages`
      ...(lockfileVersion === 1
        ? { dependencies: { lodash: { version: v } } }
        : { packages: { '': { name: 'app' }, 'node_modules/lodash': { version: v } } }),
    })
  const alerts = [alert('npm', 'lodash', 'npm-shrinkwrap.json', '< 4.17.21')]
  const base = { 'npm-shrinkwrap.json': shrinkwrap('4.17.20') }

  it('npm-shrinkwrap.json is read as package-lock.json: vulnerable fails, fixed passes', async () => {
    const still = await verify(alerts, base, { 'npm-shrinkwrap.json': shrinkwrap('4.17.20') })
    expect(still.status).toBe('fail')
    expect(still.lines[0]).toBe(
      'resolved lodash 4.17.20: not allowed (inside the vulnerable range < 4.17.21 of alert #1)',
    )
    const fixed = await verify(alerts, base, { 'npm-shrinkwrap.json': shrinkwrap('4.17.21') })
    expect(fixed.status).toBe('pass')
    expect(fixed.lines[0]).toMatch(/^resolved lodash 4\.17\.21: allowed /)
  })

  it('a v1 npm-shrinkwrap.json fails closed, naming it', async () => {
    const v1 = await verify(alerts, base, { 'npm-shrinkwrap.json': shrinkwrap('4.17.21', 1) })
    expect(v1.status).toBe('fail')
    expect(v1.message?.split('\n')[0]).toBe('verification failed: cannot read npm-shrinkwrap.json')
  })

  it('the nearest lockfile above a package.json may be an npm-shrinkwrap.json', async () => {
    const read = await readResolvedOf(
      ECOSYSTEMS.npm,
      reader({ 'apps/web/package.json': '{}', 'npm-shrinkwrap.json': shrinkwrap('4.17.21') }),
      ['apps/web/package.json'],
      'lodash',
    )
    expect(read.found).toEqual([{ version: '4.17.21', from: 'npm-shrinkwrap.json' }])
  })
})

it('an alert on a file a covered ecosystem does not read fails closed, naming it; it is not skipped', async () => {
  for (const [ecosystem, pkg, manifest] of [
    ['npm', 'lodash', 'apps/web/.pnpmfile.cjs'],
    ['go', 'golang.org/x/net', 'vendor/modules.txt'],
    ['pip', 'requests', 'Pipfile.lock'],
  ] as const) {
    const r = await verify([alert(ecosystem, pkg, manifest, '< 9.0.0')], {}, { [manifest]: 'x' })
    expect(r.status, manifest).toBe('fail')
    expect(r.message?.split('\n')[0], manifest).toBe(`verification failed: cannot read ${manifest}`)
    expect(r.lines, manifest).toContain(
      `cannot read ${manifest}: the factory does not read ${manifest.split('/').at(-1)} for ${ecosystem} alerts (it reads ${ECOSYSTEMS[ecosystem].reads})`,
    )
  }
  // one alert on a file it reads, another on one it does not: still a failure
  const mixed = await verify(
    [
      alert('pip', 'requests', 'requirements.txt', '< 2.31.0', 1),
      alert('pip', 'requests', 'Pipfile.lock', '< 2.31.0', 2),
    ],
    { 'requirements.txt': 'requests==2.30.0\n' },
    { 'requirements.txt': 'requests==2.31.0\n' },
  )
  expect(mixed.status).toBe('fail')
  expect(mixed.lines[0]).toMatch(/^resolved requests 2\.31\.0: allowed/)
})

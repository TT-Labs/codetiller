import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { doctor, renderDoctor, type Sandbox } from '@codetiller/core'
import { expect, it } from 'vitest'

/**
 * deploy/install.sh's `prune_older_releases`, run against a stub `docker` that logs its calls.
 * `used` = images a container uses; `refused` = images `docker image rm` refuses to remove.
 */
function prune(
  version: string,
  tags: Record<string, string[]>,
  opts: { used?: string[]; refused?: string[] } = {},
) {
  const script = readFileSync(new URL('../../../deploy/install.sh', import.meta.url), 'utf8')
  const fn = /^prune_older_releases\(\) \{\n[\s\S]*?\n\}\n/m.exec(script)?.[0]
  if (!fn) throw new Error('prune_older_releases not found in deploy/install.sh')
  const dir = mkdtempSync(join(tmpdir(), 'tiller-install-'))
  const log = join(dir, 'log')
  writeFileSync(
    join(dir, 'docker'),
    [
      '#!/bin/sh',
      `echo "$*" >> ${log}`,
      'case "$*" in',
      ...Object.entries(tags).map(
        ([repo, list]) =>
          `  "image ls --format {{.Tag}} ${repo}") printf '%s\\n' ${list.join(' ')} ;;`,
      ),
      ...(opts.used ?? []).map((ref) => `  "ps -aq --filter ancestor=${ref}") echo 0123abcd ;;`),
      ...(opts.refused ?? []).map(
        (ref) =>
          `  "image rm ${ref}") echo "Error response from daemon: conflict: unable to remove repository reference \\"${ref}\\"" >&2; exit 1 ;;`,
      ),
      'esac',
    ].join('\n'),
  )
  chmodSync(join(dir, 'docker'), 0o755)
  writeFileSync(join(dir, 'fn.sh'), fn)
  // as install.sh runs it: `set -eu`
  const res = spawnSync(
    'sh',
    ['-c', `set -eu; . ${join(dir, 'fn.sh')}; prune_older_releases "$1"; echo done`, 'sh', version],
    { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' },
  )
  const calls = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
  return {
    out: res.stdout,
    err: res.stderr,
    status: res.status,
    /** the images `docker image rm` was asked to remove */
    tried: calls.filter((c) => c.startsWith('image rm ')).map((c) => c.slice(9)),
    /** the ones the function reports as removed */
    removed: res.stdout
      .split('\n')
      .filter((l) => l.startsWith('removed '))
      .map((l) => l.slice(8)),
  }
}

const BASE = 'ghcr.io/tt-labs/codetiller-base'
const FACTORY = 'ghcr.io/tt-labs/codetiller-factory'

it('an upgrade removes the images of older releases and keeps the one before', () => {
  const { out, removed, tried, status } = prune(
    '0.1.17',
    {
      [BASE]: ['0.1.2', '0.1.10', '0.1.9', '0.1.16', '0.1.17', 'latest', '0.2.0'],
      [FACTORY]: ['0.1.15', '0.1.16', '0.1.17'],
    },
    { used: [`${BASE}:0.1.9`] },
  )
  expect(tried).toEqual([`${BASE}:0.1.2`, `${BASE}:0.1.10`, `${FACTORY}:0.1.15`])
  expect(removed).toEqual(tried)
  expect(out).toContain(`kept ${BASE}:0.1.9: a container uses it`)
  expect(status).toBe(0)
})

it('an image docker refuses to remove is left, with docker saying why; the rest goes on', () => {
  const { out, err, removed, tried, status } = prune(
    '0.1.17',
    { [BASE]: ['0.1.2', '0.1.10', '0.1.16', '0.1.17'], [FACTORY]: ['0.1.15', '0.1.16'] },
    { refused: [`${BASE}:0.1.2`] },
  )
  expect(tried).toEqual([`${BASE}:0.1.2`, `${BASE}:0.1.10`, `${FACTORY}:0.1.15`])
  expect(removed).toEqual([`${BASE}:0.1.10`, `${FACTORY}:0.1.15`])
  expect(err).toContain(`conflict: unable to remove repository reference "${BASE}:0.1.2"`)
  // under `set -e` the installation does not stop there
  expect(status).toBe(0)
  expect(out.trimEnd().split('\n').at(-1)).toBe('done')
})

it('without a release version (a build from a checkout) nothing is removed', () => {
  expect(prune('', { [BASE]: ['0.1.2', '0.1.3'] }).tried).toEqual([])
  // the first install: nothing older
  expect(prune('0.1.0', { [BASE]: ['0.1.0'] }).tried).toEqual([])
})

/**
 * The whole of deploy/install.sh against a stub `docker` that logs its calls and answers
 * `tiller setup` with `setup` (what it prints, its exit code).
 */
function install(
  env: Record<string, string>,
  setup = { out: 'ok   docker  29.0', code: 0 },
  /** prepares the pretend docker host (a directory that stands for its `/`) */
  prepare: (host: string) => void = () => {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-install-'))
  const host = join(dir, 'host')
  mkdirSync(host)
  prepare(host)
  const log = join(dir, 'log')
  copyFileSync(new URL('../../../deploy/install.sh', import.meta.url), join(dir, 'install.sh'))
  mkdirSync(join(dir, 'bin'))
  writeFileSync(
    join(dir, 'bin', 'docker'),
    [
      '#!/bin/sh',
      `echo "$*" >> ${log}`,
      'case "$*" in',
      '  *"stat -c %g"*) echo 999 ;;',
      // the root step, run here on a pretend host: its /parent is the mounted directory under
      // `host`, and chown is left out (no root here)
      '  *":/parent "*)',
      '    while [ "$1" != -c ]; do',
      '      case "$1" in *:/parent) mount=$(echo "$1" | cut -d: -f1) ;; esac',
      '      shift',
      '    done',
      `    mkdir -p "${host}$mount"`,
      `    printf "%s" "$2" | sed "s#/parent#${host}$mount#g" > ${join(dir, 'root-step')}`,
      `    sh -c 'chown() { :; }; . "$0"' ${join(dir, 'root-step')} "$4"`,
      '    exit $? ;;',
      `  *"tiller setup") cat <<'OUT'\n${setup.out}\nOUT\n    exit ${setup.code} ;;`,
      'esac',
    ].join('\n'),
  )
  chmodSync(join(dir, 'bin', 'docker'), 0o755)
  const res = spawnSync('sh', [join(dir, 'install.sh')], {
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: '/home/op', ...env },
    encoding: 'utf8',
  })
  const calls = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
  return { status: res.status, out: res.stdout, err: res.stderr, calls, host }
}

it('a working dir that is /, a system or home directory, or not a plain path is refused before docker is touched', () => {
  const refused = [
    '/',
    '//',
    'tiller',
    '/etc',
    '/etc/tiller',
    '/usr/local',
    '/var',
    '/var/lib',
    '/var/lib/',
    '/var/lib/tiller/..',
    '/srv/../etc',
    '/srv/./tiller/.',
    '/srv//tiller',
    '/home',
    '/home/op',
    '/home/other',
    '/root',
  ]
  for (const home of refused) {
    const r = install({ TILLER_HOME: home })
    expect([home, r.status, r.calls]).toEqual([home, 1, []])
    expect(r.err, home).toMatch(/^TILLER_HOME must /)
  }
  const own = install({ TILLER_HOME: '/Users/op', HOME: '/Users/op' })
  expect([own.status, own.calls]).toEqual([1, []])
  for (const home of ['/var/lib/tiller', '/srv/tiller/', '/home/op/tiller', '/data']) {
    const r = install({ TILLER_HOME: home })
    expect([home, r.status]).toEqual([home, 0])
    // the parent is mounted, the directory named by its last part
    const made = r.calls.find((c) => c.includes(':/parent'))
    const plain = home.replace(/\/$/, '')
    expect(made).toContain(`-v ${plain.slice(0, plain.lastIndexOf('/')) || '/'}:/parent`)
    expect(r.calls).toContain(`  fi sh ${plain.slice(plain.lastIndexOf('/') + 1)}`)
  }
  // unset or empty: the default
  expect(install({ TILLER_HOME: '' }).calls.join('\n')).toContain('-v /var/lib:/parent')
})

it('a failed setup fails the script; a missing model key alone, on a new installation, does not', async () => {
  const ok = install({})
  expect(ok.status).toBe(0)
  expect(ok.out).toContain('the link:')

  // the lines as `tiller doctor` prints them: a new wording there fails here, not at an install
  const failing = await doctor({
    home: mkdtempSync(join(tmpdir(), 'tiller-doctor-')),
    sandbox: {
      imageId: async () => null,
      exec: async () => ({ exitCode: 1, timedOut: false, stdout: '', stderr: '', duration_s: 0 }),
    } as unknown as Sandbox,
    image: 'codetiller/base:dev',
    runtime: { name: 'docker', version: async () => 'daemon 29.5.2 linux/arm64\n', fix: 'start' },
    sharedFix: 'mount it',
    git: async () => 'git version 2.47.0\n',
    uid: 1000,
    modelKey: false,
    repos: [],
    repoAccess: async () => ({ push: true, ci: true }),
    schema: 1,
    freeBytes: async () => 50 * 1024 ** 3,
    maxConcurrent: 2,
  })
  const key = failing.filter((c) => c.status === 'FAIL' && c.detail.includes('ANTHROPIC_API_KEY'))
  expect(key).toHaveLength(1)
  expect(failing.filter((c) => c.status === 'FAIL').length).toBeGreaterThan(1)
  const noKey = renderDoctor([...failing.filter((c) => c.status !== 'FAIL'), ...key])
  const fresh = install({}, { out: noKey, code: 1 })
  expect(fresh.status).toBe(0)
  expect(fresh.out).toContain(noKey)
  expect(fresh.out).toMatch(/next: +put the model key/)

  // the sandbox image was not pulled: no doctor ran at all
  const pull = install({}, { out: 'error: docker pull failed (exit 1)', code: 1 })
  expect(pull.status).toBe(1)
  expect(pull.err).toMatch(/setup failed \(exit 1\)/)
  expect(pull.out).toContain('the link:')

  // another check failed next to the model key
  const other = install({}, { out: renderDoctor(failing), code: 1 })
  expect(other.status).toBe(1)
  // a failure without a word of why
  expect(install({}, { out: '', code: 137 }).status).toBe(1)
})

it('on the docker host only a new or empty directory, or a working dir of tiller, is taken', {
  timeout: 30_000,
}, () => {
  const at = (host: string, path: string) => join(host, path)
  const made = install({ TILLER_HOME: '/data/tiller' })
  expect(made.status).toBe(0)
  expect(readFileSync(at(made.host, 'data/tiller/.env'), 'utf8')).toContain('ANTHROPIC_API_KEY=')

  const empty = install({ TILLER_HOME: '/data/tiller' }, undefined, (host) =>
    mkdirSync(at(host, 'data/tiller'), { recursive: true }),
  )
  expect(empty.status).toBe(0)

  // an installation there already: taken again, its secrets kept
  const again = install({ TILLER_HOME: '/data/tiller' }, undefined, (host) => {
    mkdirSync(at(host, 'data/tiller/artifacts'), { recursive: true })
    writeFileSync(at(host, 'data/tiller/.env'), 'ANTHROPIC_API_KEY=kept\n')
    writeFileSync(at(host, 'data/tiller/tiller.db'), '')
  })
  expect(again.status).toBe(0)
  expect(readFileSync(at(again.host, 'data/tiller/.env'), 'utf8')).toBe('ANTHROPIC_API_KEY=kept\n')

  // an install that stopped after the root step left only the .env it wrote: taken again; so is
  // one whose .env was edited since and sets a variable of tiller
  const first = readFileSync(at(made.host, 'data/tiller/.env'), 'utf8')
  for (const env of [first, 'ANTHROPIC_API_KEY=k\nTILLER_GITHUB_TOKEN=t\n']) {
    const r = install({ TILLER_HOME: '/data/tiller' }, undefined, (host) => {
      mkdirSync(at(host, 'data/tiller'), { recursive: true })
      writeFileSync(at(host, 'data/tiller/.env'), env)
    })
    expect([env, r.status]).toEqual([env, 0])
  }
  // the .env of another application marks nothing
  const app = install({ TILLER_HOME: '/data/app' }, undefined, (host) => {
    mkdirSync(at(host, 'data/app'), { recursive: true })
    writeFileSync(
      at(host, 'data/app/.env'),
      'DATABASE_URL=x\nANTHROPIC_API_KEY=k\nNOT_TILLER_X=1\n',
    )
  })
  expect(app.status).toBe(1)
  expect(app.err).toMatch(/not a working dir of tiller/)

  // something else lives there (the list of system directories does not know it)
  for (const home of ['/usr/local/bin', '/root/.ssh', '/var/lib/postgresql', '/opt/app']) {
    const r = install({ TILLER_HOME: home }, undefined, (host) => {
      mkdirSync(at(host, home), { recursive: true })
      writeFileSync(at(host, `${home}/authorized_keys`), 'x')
    })
    expect([home, r.status]).toEqual([home, 1])
    expect(r.err, home).toMatch(/not empty and is not a working dir of tiller/)
    expect(existsSync(at(r.host, `${home}/.env`)), home).toBe(false)
    // nothing was started
    expect(
      r.calls.some((c) => c.startsWith('compose') && c.includes(' up ')),
      home,
    ).toBe(false)
  }

  // a link leads elsewhere: to the host's /, or to a neighbour under the same parent
  for (const target of ['/', 'docker']) {
    const r = install({ TILLER_HOME: '/data/tiller' }, undefined, (host) => {
      mkdirSync(at(host, 'data/docker'), { recursive: true })
      symlinkSync(target, at(host, 'data/tiller'))
    })
    expect([target, r.status]).toEqual([target, 1])
    expect(r.err, target).toMatch(/is a symbolic link/)
    expect(existsSync(at(r.host, 'data/docker/.env')), target).toBe(false)
  }

  const file = install({ TILLER_HOME: '/data/tiller' }, undefined, (host) => {
    mkdirSync(at(host, 'data'))
    writeFileSync(at(host, 'data/tiller'), 'x')
  })
  expect(file.status).toBe(1)
  expect(file.err).toMatch(/not a directory/)
})

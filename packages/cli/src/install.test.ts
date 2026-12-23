import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
function install(env: Record<string, string>, setup = { out: 'ok   docker  29.0', code: 0 }) {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-install-'))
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
  return { status: res.status, out: res.stdout, err: res.stderr, calls }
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

it('a failed setup fails the script; a missing model key alone, on a new installation, does not', () => {
  const ok = install({})
  expect(ok.status).toBe(0)
  expect(ok.out).toContain('the link:')

  const noKey =
    'ok   docker     29.0\nFAIL model key  ANTHROPIC_API_KEY is not set: tasks can be queued, not run'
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
  const other = install({}, { out: `FAIL docker     does not answer\n${noKey}`, code: 1 })
  expect(other.status).toBe(1)
  // a failure without a word of why
  expect(install({}, { out: '', code: 137 }).status).toBe(1)
})

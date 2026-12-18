import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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

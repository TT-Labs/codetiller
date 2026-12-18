import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

/** deploy/install.sh's `prune_older_releases`, run against a stub `docker` that logs its calls. */
function prune(version: string, tags: Record<string, string[]>, used: string[] = []) {
  const script = readFileSync(new URL('../../../deploy/install.sh', import.meta.url), 'utf8')
  const fn = /^prune_older_releases\(\) \{\n[\s\S]*?\n\}\n/m.exec(script)?.[0]
  if (!fn) throw new Error('prune_older_releases not found in deploy/install.sh')
  const dir = mkdtempSync(join(tmpdir(), 'tiller-install-'))
  const log = join(dir, 'log')
  const lines = Object.entries(tags).map(
    ([repo, list]) => `  "image ls --format {{.Tag}} ${repo}") printf '%s\\n' ${list.join(' ')} ;;`,
  )
  writeFileSync(
    join(dir, 'docker'),
    [
      '#!/bin/sh',
      `echo "$*" >> ${log}`,
      'case "$*" in',
      ...lines,
      ...used.map((ref) => `  "ps -aq --filter ancestor=${ref}") echo 0123abcd ;;`),
      'esac',
    ].join('\n'),
  )
  chmodSync(join(dir, 'docker'), 0o755)
  writeFileSync(join(dir, 'fn.sh'), fn)
  const out = execFileSync(
    'sh',
    ['-c', `. ${join(dir, 'fn.sh')}; prune_older_releases "$1"`, 'sh', version],
    {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      encoding: 'utf8',
    },
  )
  const calls = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
  return { out, removed: calls.filter((c) => c.startsWith('image rm')).map((c) => c.slice(9)) }
}

const BASE = 'ghcr.io/tt-labs/codetiller-base'
const FACTORY = 'ghcr.io/tt-labs/codetiller-factory'

it('an upgrade removes the images of older releases and keeps the one before', () => {
  const { out, removed } = prune(
    '0.1.17',
    {
      [BASE]: ['0.1.2', '0.1.10', '0.1.9', '0.1.16', '0.1.17', 'latest', '0.2.0'],
      [FACTORY]: ['0.1.15', '0.1.16', '0.1.17'],
    },
    [`${BASE}:0.1.9`],
  )
  expect(removed).toEqual([`${BASE}:0.1.2`, `${BASE}:0.1.10`, `${FACTORY}:0.1.15`])
  expect(out).toContain(`kept ${BASE}:0.1.9: a container uses it`)
  expect(out).toContain(`removed ${FACTORY}:0.1.15`)
})

it('without a release version (a build from a checkout) nothing is removed', () => {
  expect(prune('', { [BASE]: ['0.1.2', '0.1.3'] }).removed).toEqual([])
  // the first install: nothing older
  expect(prune('0.1.0', { [BASE]: ['0.1.0'] }).removed).toEqual([])
})

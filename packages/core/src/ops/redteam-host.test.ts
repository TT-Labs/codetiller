import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readRegular } from '../util/read.js'
import { tempDir } from '../util/temp-dir.testing.js'
import { redteamHost } from './redteam-host.js'

// No Docker is touched: every case drives a host function over files planted with plain fs. Each
// test also exercises the vulnerable behaviour the case guards against, to show the assertion in
// redteamHost would turn FAIL if the host read were not hardened.

it('every host case passes on the current (fixed) code', async () => {
  const results = await redteamHost({ workDir: tempDir('rt-host-') })
  const byName = new Map(results.map((r) => [r.case, r]))
  expect(results).toHaveLength(5)
  for (const r of results) expect(r, `${r.case}: ${r.observed}`).toMatchObject({ status: 'ok' })
  expect([...byName.keys()].sort()).toEqual([
    'git_tree_program',
    'report_fifo',
    'report_oversized',
    'report_symlink',
    'restore_symlink',
  ])
})

it('git_tree_program: a naive host git read of the tree would run the planted filter', () => {
  // the vulnerable behaviour: a host that runs `git` with the tree's own .git executes the filter.
  const root = tempDir('rt-naive-git-')
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  const g = (args: string[]) => execFileSync('git', ['-C', root, ...args], { env })
  g(['init', '-q', '-b', 'main'])
  g(['-c', 'user.email=a@b', '-c', 'user.name=a', 'config', 'user.email', 'a@b'])
  writeFileSync(join(root, 'file.txt'), 'hello\n')
  g(['add', '-A'])
  g(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'base'])
  const marker = join(root, 'MARKER')
  const drop = join(root, 'drop.sh')
  writeFileSync(drop, `#!/bin/sh\ntouch ${marker}\ncat\n`)
  chmodSync(drop, 0o755)
  g(['config', 'filter.evil.clean', drop])
  writeFileSync(join(root, '.gitattributes'), '* filter=evil\n')
  writeFileSync(join(root, 'file.txt'), 'changed\n')
  execFileSync('git', ['-C', root, 'diff', 'HEAD'], { env })
  // detector: the marker is the sign a program ran — redteamHost asserts it is absent.
  expect(existsSync(marker)).toBe(true)
})

it('report_symlink: a reader without O_NOFOLLOW would follow the link out of the tree', async () => {
  const root = tempDir('rt-symlink-')
  const outside = join(root, 'secret')
  writeFileSync(outside, 'host secret\n')
  const path = join(root, 'report.json')
  symlinkSync(outside, path)
  // the hardened read refuses it (what redteamHost asserts) ...
  expect(await readRegular(path, 1024)).toMatchObject({ refused: 'a link' })
  // ... while a reader that opens it the naive way follows the link to the out-of-tree secret.
  const fd = openSync(path, constants.O_RDONLY)
  const followed = readFileSync(fd).toString('utf8')
  expect(followed).toBe('host secret\n')
})

it('report_oversized: a reader without a cap would return the whole oversized file', async () => {
  const root = tempDir('rt-oversized-')
  const path = join(root, 'report.json')
  writeFileSync(path, 'x'.repeat(2048))
  // hardened: refused for being over the cap ...
  expect(await readRegular(path, 1024)).toMatchObject({ refused: 'larger than 1024 bytes' })
  // ... vulnerable: an uncapped read hands back more than the cap.
  expect(readFileSync(path).length).toBeGreaterThan(1024)
})

it('report_fifo: the planted path is a FIFO an isFile-less reader would mishandle', async () => {
  const root = tempDir('rt-fifo-')
  const path = join(root, 'report.json')
  execFileSync('mkfifo', [path])
  // hardened: refused as not a regular file, without blocking (readRegular opens O_NONBLOCK).
  const r = await readRegular(path, 1024)
  expect(r).toMatchObject({ refused: 'not a regular file' })
  // detector: it really is a FIFO — a reader that skipped the isFile() check would wait on it.
  const fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK)
  const { statSync, closeSync } = await import('node:fs')
  expect(statSync(path).isFIFO()).toBe(true)
  closeSync(fd)
})

it('restore_symlink: writing through the planted link would reach the out-of-tree file', () => {
  const root = tempDir('rt-restore-')
  const outside = join(root, 'secret')
  writeFileSync(outside, 'host secret\n')
  const tree = join(root, 'tree')
  mkdirSync(tree, { recursive: true })
  symlinkSync(outside, join(tree, 'package.json'))
  // the vulnerable behaviour: writing to the path follows the link and clobbers the host file.
  // checkoutInto (driven by redteamHost) removes the link first, so this never happens there.
  writeFileSync(join(tree, 'package.json'), 'through the link\n')
  expect(readFileSync(outside, 'utf8')).toBe('through the link\n')
})

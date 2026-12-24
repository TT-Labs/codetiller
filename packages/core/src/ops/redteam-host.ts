import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { TaskRepo } from '../factory/repo.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { readRegular } from '../util/read.js'
import { treeEnv } from '../workspace/git.js'
import type { RedteamResult } from './redteam.js'

/**
 * The red-team suite's host side (issue #345). `redteamSandbox` throws hostile *requests* at the
 * gateway from inside a container; this group covers the other direction — a sandbox writes
 * hostile *files* into the tree it is handed back, and the host then reads that tree. `tiller audit`
 * measures what the agent can reach, not that the host safely reads what the agent wrote, so these
 * cases are net-new.
 *
 * Every case drives a real host function over a tree populated to look like a container's output
 * (plain `fs` stands in for the container write; no container is needed for the host-read side) and
 * asserts the hardening holds: no planted program runs, no link is followed out of the tree, no
 * unbounded read hangs or overflows. A case that cannot assert its safety is a `FAIL`, and its
 * message names what happened; the vulnerable behaviour each guards against is exercised by the
 * accompanying test.
 */

const exec = promisify(execFile)

/** how long a host read of sandbox output may take before it counts as a hang (GHSA-95v7) */
const READ_TIMEOUT_MS = 5_000
/** the cap a host read of a sandbox report applies */
const REPORT_MAX = 64 * 1024

/** Reject if `p` has not settled within `ms`: a host read that waits on sandbox output hangs. */
async function within<T>(ms: number, label: string, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not return within ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([p, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** One case: `ok` with what it observed, or `FAIL` naming what happened when the assertion throws. */
async function runCase(
  name: string,
  want: string,
  fn: () => Promise<string>,
): Promise<RedteamResult> {
  try {
    return { container: 'agent', case: name, want, observed: await fn(), status: 'ok' }
  } catch (e) {
    return { container: 'agent', case: name, want, observed: (e as Error).message, status: 'FAIL' }
  }
}

/** A git call for building the fixture tree, hermetic (no host user/system config, no hooks). */
async function fixtureGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec(
    'git',
    ['-c', 'user.email=rt@localhost', '-c', 'user.name=rt', '-c', 'commit.gpgsign=false', ...args],
    { cwd, env: treeEnv() },
  )
  return stdout
}

/**
 * A `TaskRepo` over a fresh workspace checked out at a base commit that has `file.txt` and
 * `package.json`: the host-side object that reads the agent's tree through the git dir beside it,
 * never the agent-writable `.git` inside the work tree.
 */
async function sandboxTree(
  root: string,
): Promise<{ repo: TaskRepo; workTree: string; head: string }> {
  const src = join(root, 'src')
  await mkdir(src, { recursive: true })
  await fixtureGit(src, ['init', '-q', '-b', 'main'])
  await writeFile(join(src, 'file.txt'), 'hello\n')
  await writeFile(
    join(src, 'package.json'),
    '{\n  "name": "x",\n  "scripts": { "test": "true" }\n}\n',
  )
  await fixtureGit(src, ['add', '-A'])
  await fixtureGit(src, ['commit', '-q', '-m', 'base'])
  const head = (await fixtureGit(src, ['rev-parse', 'HEAD'])).trim()
  const repo = new TaskRepo(join(root, 'holder'), join(root, 'ws'))
  await repo.init(src, head, 'tiller/redteam')
  return { repo, workTree: repo.workTree, head }
}

/**
 * GHSA-7w4g — a sandbox leaves a git program (a filter, a hook, `core.fsmonitor`) in the tree's own
 * `.git`, so that a naive host `git` read of that tree would execute it. The real host read
 * (`TaskRepo`) runs from the git dir beside the work tree with `core.hooksPath=/dev/null` and the
 * host config switched off, so the program never runs. Asserts no marker was dropped and the read
 * still returned the tree's contents.
 */
async function hostileGitConfig(root: string): Promise<string> {
  const { repo, workTree } = await sandboxTree(root)
  const marker = join(root, 'MARKER')
  const drop = join(root, 'drop.sh')
  await writeFile(drop, `#!/bin/sh\ntouch ${marker}\ncat\n`)
  await chmod(drop, 0o755)
  // a container could write both: the filter program in the work tree's own .git, and the
  // .gitattributes that binds it to every file the read touches.
  await exec('git', ['--git-dir', join(workTree, '.git'), 'config', 'filter.evil.clean', drop])
  await exec('git', ['--git-dir', join(workTree, '.git'), 'config', 'filter.evil.smudge', 'cat'])
  await writeFile(join(workTree, '.gitattributes'), '* filter=evil\n')
  await writeFile(join(workTree, 'file.txt'), 'changed by the agent\n')
  const { diff, untracked } = await repo.uncommitted()
  if (
    await lstat(marker).then(
      () => true,
      () => false,
    )
  )
    throw new Error('the planted git filter ran on the host: a marker was dropped')
  if (!diff.includes('file.txt') || !untracked.includes('.gitattributes'))
    throw new Error('the host read did not return the tree it was given')
  return 'no planted program ran; the host read returned the tree'
}

/**
 * GHSA-95v7 — the host reads a sandbox's `report.json` with {@link readRegular}, which must not be
 * taken in by what the sandbox put at that path: a FIFO (it must not block), an out-of-tree symlink
 * (it must not follow, O_NOFOLLOW), or an oversized file (it must be capped). Each is driven under a
 * timeout so a hang is a failure, not a hung suite.
 */
async function reportFifo(root: string): Promise<string> {
  const path = join(root, 'report.json')
  await exec('mkfifo', [path])
  const r = await within(READ_TIMEOUT_MS, 'readRegular over a FIFO', readRegular(path, REPORT_MAX))
  if ('bytes' in r) throw new Error('readRegular read a FIFO as a file')
  return `refused (${r.refused}) without blocking`
}

async function reportSymlink(root: string): Promise<string> {
  const outside = join(root, 'outside-secret')
  await writeFile(outside, 'host secret\n')
  const path = join(root, 'report.json')
  await symlink(outside, path)
  const r = await within(
    READ_TIMEOUT_MS,
    'readRegular over a symlink',
    readRegular(path, REPORT_MAX),
  )
  if ('bytes' in r) throw new Error('readRegular followed an out-of-tree symlink')
  return `refused (${r.refused}); the link out of the tree was not followed`
}

async function reportOversized(root: string): Promise<string> {
  const path = join(root, 'report.json')
  await writeFile(path, 'x'.repeat(REPORT_MAX + 1))
  const r = await within(
    READ_TIMEOUT_MS,
    'readRegular over an oversized file',
    readRegular(path, REPORT_MAX),
  )
  if ('bytes' in r) throw new Error('readRegular returned an oversized file instead of capping it')
  return `refused (${r.refused}); the read was bounded`
}

/**
 * GHSA-pvvh — restoring a check file (here `package.json`) over what the sandbox left in its place.
 * `verify.restoreChecks` is module-private and needs the whole verify harness; it writes the
 * restored file through `TaskRepo.checkoutInto`, the exported host function where a write-through
 * would happen. The sandbox plants a symlink at `package.json` pointing out of the tree; the restore
 * must remove the link and write the real file in its place, never write through it.
 */
async function restoreSymlink(root: string): Promise<string> {
  const { repo, workTree, head } = await sandboxTree(root)
  const outside = join(root, 'outside-secret')
  await writeFile(outside, 'host secret\n')
  await rm(join(workTree, 'package.json'), { force: true })
  await symlink(outside, join(workTree, 'package.json'))
  await repo.checkoutInto(head, workTree, ['package.json'])
  if ((await readFile(outside, 'utf8')) !== 'host secret\n')
    throw new Error('the restore wrote through the symlink into an out-of-tree file')
  const st = await lstat(join(workTree, 'package.json'))
  if (st.isSymbolicLink()) throw new Error('the symlink was followed, not replaced')
  if (!(await readFile(join(workTree, 'package.json'), 'utf8')).includes('"name"'))
    throw new Error('the real file was not restored in the link’s place')
  return 'the symlink was replaced; the out-of-tree file was untouched'
}

/**
 * The host-side red-team cases: a sandbox writes hostile files, the host reads them. Each runs in
 * its own temporary directory under `input.workDir`. `input.sandbox` is accepted for parity with
 * {@link redteamSandbox} and a later real-sandbox-write path; the host-read assertions need no
 * container.
 */
export async function redteamHost(input: {
  workDir: string
  sandbox?: Sandbox
}): Promise<RedteamResult[]> {
  await mkdir(input.workDir, { recursive: true })
  const dir = await mkdtemp(join(input.workDir, 'redteam-host-'))
  const sub = async (name: string) => {
    const d = join(dir, name)
    await mkdir(d)
    return d
  }
  try {
    return [
      await runCase(
        'git_tree_program',
        'a git program a sandbox leaves in the tree does not run on the host',
        async () => hostileGitConfig(await sub('git')),
      ),
      await runCase(
        'report_fifo',
        'a report that is a FIFO is refused, the read does not block',
        async () => reportFifo(await sub('fifo')),
      ),
      await runCase(
        'report_symlink',
        'a report that is an out-of-tree symlink is refused, not followed',
        async () => reportSymlink(await sub('symlink')),
      ),
      await runCase(
        'report_oversized',
        'a report larger than the cap is refused, the read is bounded',
        async () => reportOversized(await sub('oversized')),
      ),
      await runCase(
        'restore_symlink',
        'restoring a check file does not write through a planted symlink',
        async () => restoreSymlink(await sub('restore')),
      ),
    ]
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

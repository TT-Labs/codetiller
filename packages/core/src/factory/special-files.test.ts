import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { pipeAt } from '../util/pipe.testing.js'
import { TaskRepo } from './repo.js'
import { preflightFactory } from './test-support.testing.js'

// A pipe where git looks for a file holds the call up for ever. Without the guard each of these
// tests ends at its time limit; `pipeAt` then lets git go on. Each starts a dozen git processes:
// the limit leaves a busy machine room.
vi.setConfig({ testTimeout: 20_000 })

/** A task's workspace whose repository has `files`, and a commit `other` on another branch. */
async function task(files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tiller-special-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const src = join(root, 'src')
  mkdirSync(src)
  const g = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
      cwd: src,
      encoding: 'utf8',
    }).trim()
  g('init', '-q')
  for (const [path, text] of Object.entries({ 'a.txt': 'base\n', ...files })) {
    mkdirSync(dirname(join(src, path)), { recursive: true })
    writeFileSync(join(src, path), text)
  }
  g('add', '-A')
  g('commit', '-qm', 'base')
  const base = g('rev-parse', 'HEAD')
  const commitOther = (file: string, text: string) => {
    writeFileSync(join(src, file), text)
    g('add', '-A')
    g('commit', '-qm', 'other')
    return g('rev-parse', 'HEAD')
  }
  const ws = join(root, 'ws')
  const logs: string[] = []
  const log = (m: string) => logs.push(m)
  const repo = new TaskRepo(join(root, 'ws.repo'), ws, undefined, { log })
  await repo.init(src, base, 'tiller/t-1')
  return { root, src, base, ws, repo, logs, commitOther }
}

const NAMES = ['.gitignore', '.gitattributes', 'sub/.gitignore', 'sub/.gitattributes']

for (const name of NAMES)
  it(`a pipe as ${name} does not hold a commit up`, async () => {
    const t = await task({ 'sub/b.txt': 'b' })
    writeFileSync(join(t.ws, 'a.txt'), 'changed\n')
    writeFileSync(join(t.ws, 'sub', 'new.txt'), 'new\n')
    pipeAt(join(t.ws, name))
    const head = (await t.repo.commitAll('run')) as string
    expect(await t.repo.paths(head)).toEqual(['a.txt', 'sub/b.txt', 'sub/new.txt'])
    expect(existsSync(join(t.ws, name))).toBe(false)
    expect(t.logs).toEqual([
      `removed what git would wait on from the workspace (pipes, sockets, devices): ${name}`,
    ])
  })

/** every other method that has git read the work tree */
const READS: [string, (t: Awaited<ReturnType<typeof task>>) => Promise<unknown>, unknown][] = [
  ['changes', (t) => t.repo.changes(), expect.stringContaining('+changed')],
  [
    'uncommitted',
    (t) => t.repo.uncommitted(),
    { diff: expect.stringContaining('+changed'), untracked: ['new.txt'] },
  ],
  ['conflicts', (t) => t.repo.conflicts(), []],
  ['commitPaths', (t) => t.repo.commitPaths(['a.txt'], 'one'), expect.stringMatching(/^\w{40}$/)],
  ['restorePaths', (t) => t.repo.restorePaths(['a.txt']), undefined],
  [
    'merge',
    async (t) => {
      const other = t.commitOther('other.txt', 'other')
      await t.repo.fetch(t.src, other)
      return t.repo.merge(other, 'merge')
    },
    { head: expect.stringMatching(/^\w{40}$/) },
  ],
]
for (const [what, call, expected] of READS)
  it(`${what} does not wait on a pipe`, async () => {
    const t = await task()
    writeFileSync(join(t.ws, 'a.txt'), 'changed\n')
    writeFileSync(join(t.ws, 'new.txt'), 'new\n')
    pipeAt(join(t.ws, '.gitignore'))
    pipeAt(join(t.ws, '.gitattributes'))
    expect(await call(t)).toEqual(expected)
  })

it('a pipe in the git dir of a nested repository, or of the scratch one, does not hold it up', async () => {
  const t = await task()
  execFileSync('git', ['init', '-q', join(t.ws, 'nested')])
  unlinkSync(join(t.ws, 'nested', '.git', 'HEAD'))
  pipeAt(join(t.ws, 'nested', '.git', 'HEAD'))
  // a git dir a `.git` file names: here in the agent's own scratch repository
  execFileSync('git', ['init', '-q', '--bare', join(t.ws, '.git', 'x')])
  unlinkSync(join(t.ws, '.git', 'x', 'HEAD'))
  pipeAt(join(t.ws, '.git', 'x', 'HEAD'))
  mkdirSync(join(t.ws, 'linked'))
  writeFileSync(join(t.ws, 'linked', '.git'), 'gitdir: ../.git/x\n')
  writeFileSync(join(t.ws, 'a.txt'), 'changed\n')
  // whatever git makes of them: it ends
  await t.repo.commitAll('run').catch(() => {})
  expect(t.logs).toHaveLength(1)
})

it('a file of the repository with a pipe in its place is put back, not deleted by the commit', async () => {
  const t = await task({ '.gitignore': 'ignored\n', 'kept.txt': 'kept\n' })
  writeFileSync(join(t.ws, 'ignored'), 'x')
  writeFileSync(join(t.ws, 'a.txt'), 'changed\n')
  for (const f of ['.gitignore', 'kept.txt']) {
    unlinkSync(join(t.ws, f))
    pipeAt(join(t.ws, f))
  }
  const head = (await t.repo.commitAll('run')) as string
  // what the pipe hid is ignored as before
  expect(await t.repo.paths(head)).toEqual(['.gitignore', 'a.txt', 'kept.txt'])
  expect(readFileSync(join(t.ws, 'kept.txt'), 'utf8')).toBe('kept\n')
  expect(t.logs[0]).toMatch(/: \.gitignore, kept\.txt; put back as last staged: .*kept\.txt$/)
})

it('a pipe in place of a file with an open conflict is refused, and nothing is removed', async () => {
  const t = await task()
  writeFileSync(join(t.ws, 'a.txt'), 'mine\n')
  await t.repo.commitAll('mine')
  const other = t.commitOther('a.txt', 'theirs\n')
  await t.repo.fetch(t.src, other)
  expect(await t.repo.merge(other, 'merge')).toEqual({ conflicts: ['a.txt'] })
  unlinkSync(join(t.ws, 'a.txt'))
  pipeAt(join(t.ws, 'a.txt'))
  await expect(t.repo.commitAll('run')).rejects.toThrow(
    'a.txt has a merge conflict and is a pipe, socket or device now',
  )
  expect(lstatSync(join(t.ws, 'a.txt')).isFIFO()).toBe(true)
})

it.each([
  ['its directory', 10],
  ['its name', -5],
])('a pipe that git reaches and a full path does not (%s) is an error at once', async (_, over) => {
  const t = await task()
  const ws = realpathSync(t.ws)
  // the longest path the system takes, and a directory just past it or just short of it
  const max = process.platform === 'darwin' ? 1024 : 4096
  const names: string[] = []
  for (let left = max + over - ws.length; left > 0; ) {
    // no rest too short for a name and its separator
    const n = Math.min(left - 1, left < 210 && left > 200 ? 100 : 200)
    names.push('d'.repeat(n))
    left -= n + 1
  }
  // step by step, as code in a container makes it
  const steps = names.map((n) => `mkdir ${n} && cd -P ${n}`).join(' && ')
  onTestFinished(() => {
    execFileSync('rm', ['-rf', join(t.ws, names[0] as string)])
  })
  execFileSync('sh', ['-c', `${steps} && mkfifo .gitignore && echo x > x.txt`], { cwd: ws })
  const repo = new TaskRepo(t.repo.holder, ws, undefined, { timeout_ms: 3_000 })
  await expect(repo.commitAll('run')).rejects.toThrow(
    /^the workspace cannot be checked for pipes git would wait on, its path is too long: d{200}… \(\d+ characters\)$/,
  )
})

it('a socket goes too; files, directories and links stay, and no link is followed', async () => {
  const t = await task()
  const outside = join(t.root, 'outside')
  mkdirSync(outside)
  pipeAt(join(outside, 'pipe'))
  symlinkSync(outside, join(t.ws, 'dir'))
  symlinkSync(join(outside, 'pipe'), join(t.ws, 'link'))
  // made from inside its directory: the path of a socket has a limit of about 100 bytes
  const made = spawnSync(
    process.execPath,
    ['-e', "require('net').createServer().listen('s', () => process.kill(process.pid, 'SIGKILL'))"],
    { cwd: t.ws },
  )
  expect(made.signal).toBe('SIGKILL')
  expect(lstatSync(join(t.ws, 's')).isSocket()).toBe(true)
  const head = (await t.repo.commitAll('run')) as string
  expect(await t.repo.paths(head)).toEqual(['a.txt', 'dir', 'link'])
  expect(readdirSync(t.ws).sort()).toEqual(['.git', 'a.txt', 'dir', 'link'])
  expect(lstatSync(join(outside, 'pipe')).isFIFO()).toBe(true)
})

it('an export reads nothing of the work tree, and leaves it alone: an agent may be at work there', async () => {
  const t = await task()
  pipeAt(join(t.ws, '.gitattributes'))
  const tree = await t.repo.exportTree(t.base)
  expect(readFileSync(join(tree, 'a.txt'), 'utf8')).toBe('base\n')
  expect(await t.repo.checkoutInto(t.base, tree, ['a.txt'])).toEqual(['a.txt'])
  expect(lstatSync(join(t.ws, '.gitattributes')).isFIFO()).toBe(true)
  // nor does an attribute the agent wrote there change what is exported
  unlinkSync(join(t.ws, '.gitattributes'))
  writeFileSync(join(t.ws, '.gitattributes'), '* text eol=crlf\n')
  const again = await t.repo.exportTree(t.base)
  expect(readFileSync(join(again, 'a.txt'), 'utf8')).toBe('base\n')
  await t.repo.checkoutInto(t.base, again, ['a.txt'])
  expect(readFileSync(join(again, 'a.txt'), 'utf8')).toBe('base\n')
})

it('git that waits on something else is stopped with a line that says so, and leaves no lock', async () => {
  const t = await task()
  writeFileSync(join(t.ws, 'a.txt'), 'changed\n')
  // a nested repository whose git dir is outside the work tree, where nothing is looked for
  const outside = join(t.root, 'outside')
  execFileSync('git', ['init', '-q', '--bare', outside])
  unlinkSync(join(outside, 'HEAD'))
  pipeAt(join(outside, 'HEAD'))
  mkdirSync(join(t.ws, 'nested'))
  writeFileSync(join(t.ws, 'nested', '.git'), `gitdir: ${outside}\n`)
  const short = new TaskRepo(t.repo.holder, t.ws, undefined, { timeout_ms: 500 })
  await expect(short.commitAll('run')).rejects.toThrow(
    /^git add was stopped after 0\.5 s: something in the workspace keeps it waiting$/,
  )
  rmSync(join(t.ws, 'nested'), { recursive: true })
  expect(await t.repo.commitAll('run')).toBeDefined()
})

/** A task whose agent does `write` in its workspace, run once; how it ended. */
async function agentRun(write: (ws: string) => void) {
  let ws = ''
  const run = await preflightFactory('Done.', {}, undefined, () => write(ws))
  onTestFinished(() => rmSync(run.root, { recursive: true, force: true, maxRetries: 5 }))
  const id = run.item.id
  ws = join(run.root, 'cache', 'work', `task-${id}`)
  // dependencies first (a.txt as the lockfile), then the implement prompt
  const profile = join(run.root, 'datasets', 'p', 'profile.yaml')
  writeFileSync(profile, readFileSync(profile, 'utf8').replace('lockfile: l,', 'lockfile: a.txt,'))
  const implement = new URL('../../../../defaults/prompts/factory/implement.md', import.meta.url)
  writeFileSync(join(run.root, 'prompts', 'factory', 'implement.md'), readFileSync(implement))
  await run.factory.enqueue(id, undefined, { skipPreflight: true })
  const error = await run.factory.execute(id).then(
    () => undefined,
    (e: Error) => e.message,
  )
  return { error, state: run.items.get(id)?.state, events: run.items.events(id) }
}

it('a run whose agent left a pipe is committed and ends', async () => {
  const r = await agentRun((ws) => {
    writeFileSync(join(ws, 'new.txt'), 'new\n')
    pipeAt(join(ws, '.gitignore'))
  })
  expect(r.events.find((e) => e.kind === 'run_finished')?.text).toContain('1 files')
  expect(['RUNNING', 'QUEUED']).not.toContain(r.state)
})

// root may remove everything: there is nothing to see
it.skipIf(process.getuid?.() === 0)(
  'a pipe that cannot be removed fails the task with one line that says why',
  async () => {
    const r = await agentRun((ws) => {
      const locked = join(ws, 'locked')
      mkdirSync(locked)
      pipeAt(join(locked, '.gitignore'))
      // as a directory another user made
      chmodSync(locked, 0o555)
      onTestFinished(() => chmodSync(locked, 0o755))
    })
    const why =
      'the workspace has a pipe, socket or device git would wait on, and it cannot be removed (EACCES): locked/.gitignore'
    expect(r.error).toBe(why)
    expect(r.state).toBe('FAILED')
    expect(r.events.at(-1)?.text).toBe(`run error: ${why}`)
  },
)

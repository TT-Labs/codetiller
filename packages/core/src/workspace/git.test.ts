import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { forgeAuth, GitWorkspaces } from './git.js'

const g = (cwd: string, ...a: string[]) =>
  execFileSync('git', a, {
    cwd,
    encoding: 'utf8',
    // a command that is expected to fail does not write into the test output
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim()

it('isolated workspace has no history beyond base', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'tiller-git-'))
  const repo = join(cache, 'repos', 'o__r')
  execFileSync('mkdir', ['-p', repo])
  g(repo, 'init', '-q')
  writeFileSync(join(repo, 'a.txt'), 'base')
  g(repo, 'add', '-A')
  g(repo, 'commit', '-qm', 'base')
  const base = g(repo, 'rev-parse', 'HEAD')
  writeFileSync(join(repo, 'a.txt'), 'fix')
  g(repo, 'commit', '-qam', 'the fix')
  const fix = g(repo, 'rev-parse', 'HEAD')

  const ws = await new GitWorkspaces(cache).createIsolated('o/r', base, 'iso')
  expect(g(ws, 'log', '--all', '--oneline').split('\n')).toHaveLength(1)
  expect(() => g(ws, 'cat-file', '-t', fix)).toThrow()
  expect(g(ws, 'show', 'HEAD:a.txt')).toBe('base')
})

it("the factory's credential is a header for the forge only, and git never prompts", () => {
  const env = { ...process.env, ...forgeAuth('Authorization: Basic abc') }
  const header = (url: string) => {
    try {
      return execFileSync('git', ['config', '--get-urlmatch', 'http.extraHeader', url], {
        encoding: 'utf8',
        env,
      }).trim()
    } catch {
      return ''
    }
  }
  expect(header('https://github.com/o/r.git')).toBe('Authorization: Basic abc')
  // a redirect or a submodule elsewhere does not get it
  expect(header('https://example.com/o/r.git')).toBe('')
  expect(header('https://github.com.example.com/o/r.git')).toBe('')
  expect(env.GIT_TERMINAL_PROMPT).toBe('0')
  // without a credential: no header, still no prompt
  expect(forgeAuth()).toEqual({ GIT_TERMINAL_PROMPT: '0' })
})

it('fetch brings what the remote has now into the cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tiller-git-'))
  const origin = join(root, 'origin')
  execFileSync('mkdir', ['-p', origin])
  g(origin, 'init', '-q')
  writeFileSync(join(origin, 'a.txt'), '1')
  g(origin, 'add', '-A')
  g(origin, 'commit', '-qm', 'one')
  const ws = new GitWorkspaces(join(root, 'cache'), {
    auth: async () => 'Authorization: Basic abc',
  })
  execFileSync('mkdir', ['-p', join(root, 'cache', 'repos')])
  g(root, 'clone', '-q', origin, ws.repoCache('o/r'))
  writeFileSync(join(origin, 'a.txt'), '2')
  g(origin, 'commit', '-qam', 'two')
  await ws.fetch('o/r')
  expect(g(ws.repoCache('o/r'), 'rev-parse', 'origin/HEAD')).toBe(g(origin, 'rev-parse', 'HEAD'))
})

/** A bare remote with a commit on main and the repo cache of `o/r` cloned from it. */
function remoteAndCache() {
  const root = mkdtempSync(join(tmpdir(), 'tiller-git-'))
  const remote = join(root, 'remote.git')
  const work = join(root, 'work')
  g(root, 'init', '-q', '--bare', '--initial-branch=main', remote)
  g(root, 'clone', '-q', remote, work)
  const commit = (msg: string) => {
    writeFileSync(join(work, 'a.txt'), msg)
    g(work, 'add', '-A')
    g(work, 'commit', '-qm', msg)
    return g(work, 'rev-parse', 'HEAD')
  }
  commit('base')
  g(work, 'push', '-q', 'origin', 'HEAD:main')
  const cache = join(root, 'cache')
  const ws = new GitWorkspaces(cache)
  g(root, 'clone', '-q', remote, ws.repoCache('o/r'))
  return { ws, work, commit, dir: ws.repoCache('o/r') }
}

it('two fetches of one repository at once both succeed', async () => {
  const { ws, work, commit, dir } = remoteAndCache()
  for (let round = 0; round < 5; round++) {
    // new tips on main and on task branches, so both fetches have refs to update
    const head = commit(`round ${round}`)
    g(work, 'push', '-q', 'origin', 'HEAD:main', 'HEAD:tiller/t-24', 'HEAD:tiller/t-26')
    await Promise.all([ws.fetch('o/r'), ws.fetch('o/r'), ws.ensureRepo('o/r', [head])])
    expect(g(dir, 'rev-parse', 'origin/main')).toBe(head)
    expect(g(dir, 'rev-parse', 'origin/tiller/t-24')).toBe(head)
  }
})

it('a fetch that meets a held ref lock is retried once', async () => {
  const { ws, work, commit, dir } = remoteAndCache()
  const head = commit('next')
  g(work, 'push', '-q', 'origin', 'HEAD:main')
  // another git (outside this process) holds the ref's lock for a moment
  const lock = join(dir, '.git', 'refs', 'remotes', 'origin', 'main.lock')
  writeFileSync(lock, '')
  // past git's own wait for a ref lock (core.filesRefLockTimeout, 100 ms), before our retry
  setTimeout(() => rmSync(lock, { force: true }), 300)
  await ws.fetch('o/r')
  expect(g(dir, 'rev-parse', 'origin/main')).toBe(head)
})

it('a fetch that fails for another reason is not retried', async () => {
  const { ws, dir } = remoteAndCache()
  g(dir, 'remote', 'set-url', 'origin', join(dir, 'nowhere.git'))
  await expect(ws.fetch('o/r')).rejects.toThrow(/nowhere/)
})

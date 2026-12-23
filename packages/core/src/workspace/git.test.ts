import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { UserError } from '../util/errors.js'
import { pipeAt } from '../util/pipe.testing.js'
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

it('a credential the forge refuses is named in one line, for a clone and for a fetch', async () => {
  // GitHub answers a bad token 401, for a public repository too; git's own words are a prompt
  const forge = http.createServer((_, res) => {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' })
    res.end()
  })
  await new Promise<void>((r) => forge.listen(0, '127.0.0.1', r))
  const root = mkdtempSync(join(tmpdir(), 'tiller-git-'))
  const config = join(root, 'gitconfig')
  const url = `http://127.0.0.1:${(forge.address() as AddressInfo).port}/`
  writeFileSync(config, `[url "${url}"]\n\tinsteadOf = https://github.com/\n`)
  vi.stubEnv('GIT_CONFIG_GLOBAL', config)
  try {
    const auth = async () => 'Authorization: Basic abc'
    const ws = new GitWorkspaces(join(root, 'cache'), {
      auth,
      credential: { name: 'the token in TILLER_GITHUB_TOKEN', fix: 'replace it' },
    })
    const failure = (p: Promise<unknown>) => p.then(String, (e: Error) => e)
    const cloned = await failure(ws.ensureRepo('o/r', []))
    expect(cloned).toBeInstanceOf(UserError)
    expect((cloned as Error).message).toBe(
      'GitHub rejects the token in TILLER_GITHUB_TOKEN (401) for o/r: it is invalid, expired or revoked; replace it',
    )
    // a cache from before the token went bad
    const dir = ws.repoCache('o/r')
    execFileSync('mkdir', ['-p', dir])
    g(dir, 'init', '-q')
    g(dir, 'remote', 'add', 'origin', 'https://github.com/o/r.git')
    expect(await failure(ws.fetch('o/r'))).toBeInstanceOf(UserError)
    expect(await failure(ws.ensureRepo('o/r', ['a'.repeat(40)]))).toBeInstanceOf(UserError)
    // without a credential there is none to blame: git's error as it is
    const bare = await failure(new GitWorkspaces(join(root, 'bare')).ensureRepo('o/r', []))
    expect(bare).not.toBeInstanceOf(UserError)
  } finally {
    vi.unstubAllEnvs()
    forge.close()
  }
})

it('a checkout that containers ran on is switched past the pipes they left', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'tiller-git-'))
  onTestFinished(() => rmSync(cache, { recursive: true, force: true, maxRetries: 5 }))
  const repo = join(cache, 'repos', 'o__r')
  mkdirSync(repo, { recursive: true })
  g(repo, 'init', '-q')
  writeFileSync(join(repo, 'a.txt'), 'base')
  g(repo, 'add', '-A')
  g(repo, 'commit', '-qm', 'base')
  const base = g(repo, 'rev-parse', 'HEAD')
  writeFileSync(join(repo, 'a.txt'), 'fix')
  g(repo, 'commit', '-qam', 'the fix')
  const fix = g(repo, 'rev-parse', 'HEAD')
  const workspaces = new GitWorkspaces(cache)
  const ws = await workspaces.create('o/r', base, 'v')
  pipeAt(join(ws, '.gitattributes'))
  await workspaces.checkoutFiles(ws, fix, ['a.txt'])
  expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toBe('fix')
  pipeAt(join(ws, '.gitattributes'))
  await workspaces.switchTo(ws, base)
  expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toBe('base')
})

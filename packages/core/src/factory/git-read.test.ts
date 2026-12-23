import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { fileAt, type GitAt, hasCommit, isAncestor, repoFactoryFile } from './git-read.js'
import { TaskRepo } from './repo.js'

const GONE = 'f'.repeat(40)
const FILE = '.factory/factory.yaml'

/**
 * Three commits (`first`, `second` with a factory.yaml, `other` beside `second`) in a repo cache,
 * and a task's repository cloned from it: every helper answers the same in both.
 */
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'tiller-git-read-'))
  const cache = join(root, 'cache')
  mkdirSync(join(cache, '.factory'), { recursive: true })
  const g = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
      cwd: cache,
      encoding: 'utf8',
    }).trim()
  const commit = (message: string) => {
    g('add', '-A')
    g('commit', '-qm', message)
    return g('rev-parse', 'HEAD')
  }
  g('init', '-q', '-b', 'main')
  writeFileSync(join(cache, 'a.txt'), 'one\n')
  const first = commit('first')
  g('checkout', '-qb', 'other')
  writeFileSync(join(cache, 'b.txt'), 'b\n')
  const other = commit('other')
  g('checkout', '-q', 'main')
  mkdirSync(join(cache, '.factory'), { recursive: true })
  writeFileSync(join(cache, 'a.txt'), 'two\n')
  writeFileSync(join(cache, FILE), 'preflight: { max_files: 3 }\n')
  const second = commit('second')
  const repo = new TaskRepo(join(root, 'task.repo'), join(root, 'task'))
  await repo.init(cache, second, 'tiller/t-1')
  // what an agent writes into the workspace changes no answer
  writeFileSync(join(root, 'task', FILE), 'preflight: { max_files: 99 }\n')
  writeFileSync(join(root, 'task', 'a.txt'), 'agent\n')
  /** the object of `path` at `commit` lost: listed in the tree, and not to be read */
  const lose = (rev: string, path: string) => {
    const sha = g('rev-parse', `${rev}:${path}`)
    for (const dir of [cache, repo.holder])
      rmSync(join(dir, '.git', 'objects', sha.slice(0, 2), sha.slice(2)), { force: true })
  }
  const both: [string, GitAt][] = [
    ['repo cache', cache],
    ['task repository', repo],
  ]
  return { cache, both, first, second, other, commit, lose }
}

it('fileAt: the text at the commit, null when it is not in the tree, else an error', async () => {
  const { both, first, second, lose } = await setup()
  for (const [name, at] of both) {
    expect(await fileAt(at, first, 'a.txt'), name).toBe('one\n')
    expect(await fileAt(at, second, 'a.txt'), name).toBe('two\n')
    expect(await fileAt(at, first, FILE), name).toBeNull()
    await expect(fileAt(at, GONE, 'a.txt'), name).rejects.toThrow()
  }
  lose(second, 'a.txt')
  for (const [name, at] of both) await expect(fileAt(at, second, 'a.txt'), name).rejects.toThrow()
})

it('hasCommit: only a commit that is there', async () => {
  const { both, cache, first } = await setup()
  const tree = execFileSync('git', ['rev-parse', `${first}^{tree}`], {
    cwd: cache,
    encoding: 'utf8',
  })
  for (const [name, at] of both) {
    expect(await hasCommit(at, first), name).toBe(true)
    expect(await hasCommit(at, GONE), name).toBe(false)
    expect(await hasCommit(at, tree.trim()), name).toBe(false)
  }
})

it('isAncestor: yes, no, and an error that is not a "no"', async () => {
  const { both, first, second, other } = await setup()
  for (const [name, at] of both) {
    expect(await isAncestor(at, first, second), name).toBe(true)
    expect(await isAncestor(at, second, second), name).toBe(true)
    expect(await isAncestor(at, second, first), name).toBe(false)
    expect(await isAncestor(at, other, second), name).toBe(false)
    await expect(isAncestor(at, GONE, second), name).rejects.toThrow()
    await expect(isAncestor(at, first, GONE), name).rejects.toThrow()
  }
})

it('repoFactoryFile: the file at the commit, undefined when there is none, an error when it cannot be read', async () => {
  const { both, first, second, lose } = await setup()
  for (const [name, at] of both) {
    expect(await repoFactoryFile(at, second), name).toBe('preflight: { max_files: 3 }\n')
    expect(await repoFactoryFile(at, first), name).toBeUndefined()
    // a rebuilt cache may lack a task's base commit: as if the repository had set nothing
    expect(await repoFactoryFile(at, GONE), name).toBeUndefined()
  }
  lose(second, FILE)
  for (const [name, at] of both) await expect(repoFactoryFile(at, second), name).rejects.toThrow()
})

it('repoFactoryFile: a link in its place is not the file', async () => {
  const { cache, commit } = await setup()
  rmSync(join(cache, FILE))
  symlinkSync('../a.txt', join(cache, FILE))
  const linked = commit('link')
  expect(await repoFactoryFile(cache, linked)).toBeUndefined()
})

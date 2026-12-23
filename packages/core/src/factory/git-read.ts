import { git } from '../workspace/git.js'
import { REPO_FACTORY_FILE } from './preflight.js'
import type { TaskRepo } from './repo.js'

/**
 * What the factory asks of a commit, in a repo cache (its directory) or in a task's repository.
 * Read from git, never from a workspace: the answer is what the repository said, whatever an agent
 * has written since.
 */
export type GitAt = string | Pick<TaskRepo, 'git'>

const run = (at: GitAt, ...args: string[]) =>
  typeof at === 'string' ? git(at, ...args) : at.git(args)

/** the `ls-tree` line of `path` at `commit`; empty = not in the tree */
const entryOf = async (at: GitAt, commit: string, path: string) =>
  (await run(at, 'ls-tree', commit, '--', path)).trim()

/**
 * The text of `path` at `commit`. null = the commit does not have it. A commit that is not there,
 * or a file that is in the tree and cannot be read, is an error, not "no such file".
 */
export async function fileAt(at: GitAt, commit: string, path: string): Promise<string | null> {
  return (await entryOf(at, commit, path)) ? run(at, 'show', `${commit}:${path}`) : null
}

/** Those of `paths` that are the same at `head` as at `commit`. */
export async function unchangedSince(
  repo: Pick<TaskRepo, 'git'>,
  commit: string,
  head: string,
  paths: string[],
): Promise<string[]> {
  const args = ['diff', '--name-only', '--no-renames', '-z', commit, head, '--', ...paths]
  const changed = (await repo.git(args, { GIT_LITERAL_PATHSPECS: '1' })).split('\0')
  return paths.filter((p) => !changed.includes(p))
}

/** Is `commit` there, as a commit? */
export function hasCommit(at: GitAt, commit: string): Promise<boolean> {
  return run(at, 'cat-file', '-e', `${commit}^{commit}`).then(
    () => true,
    () => false,
  )
}

/**
 * Is commit `a` an ancestor of `b` (or `b` itself)? Exit 1 of `git merge-base --is-ancestor` is
 * "no"; any other failure (a missing object, say) is an error, not an answer.
 */
export function isAncestor(at: GitAt, a: string, b: string): Promise<boolean> {
  return run(at, 'merge-base', '--is-ancestor', a, b).then(
    () => true,
    (e: { code?: unknown }) => {
      if (e.code === 1) return false
      throw e
    },
  )
}

/**
 * The repository's own `.factory/factory.yaml` at `commit` (a task's base commit). undefined = it
 * has none: no such file, one that is not a regular file (a link is not followed), or a commit
 * that is not there. A file that is there and cannot be read is an error: what a repository set
 * for itself is not silently left out.
 */
export async function repoFactoryFile(at: GitAt, commit: string): Promise<string | undefined> {
  const entry = await entryOf(at, commit, REPO_FACTORY_FILE).catch(() => '')
  if (!/^100(644|755) blob /.test(entry)) return undefined
  return run(at, 'show', `${commit}:${REPO_FACTORY_FILE}`)
}

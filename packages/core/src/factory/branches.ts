import { UserError } from '../util/errors.js'
import { git } from '../workspace/git.js'
import type { FactoryDeps } from './deps.js'
import type { WorkItems } from './items.js'
import type { WorkItem } from './model.js'
import type { Paths } from './paths.js'
import type { TaskRepo } from './repo.js'
import type { KnownRepos } from './repos.js'

/**
 * A task whose base commit is on neither the branch its pull request would target nor the
 * default branch: its run does not start (`Branches.startedOn`).
 */
export class StartedElsewhereError extends UserError {
  override name = 'StartedElsewhereError'
}

/** The remote-tracking ref of `branch` in a repo cache; undefined = the default branch. */
export const originRef = (branch: string | undefined) =>
  branch ? `origin/${branch}` : 'origin/HEAD'

/**
 * `git merge-base --is-ancestor a b` through `run`: exit 1 is "no"; any other failure (a missing
 * object, say) is an error, not an answer.
 */
async function isAncestor(
  run: (args: string[]) => Promise<string>,
  a: string,
  b: string,
): Promise<boolean> {
  return run(['merge-base', '--is-ancestor', a, b]).then(
    () => true,
    (e: { code?: unknown }) => {
      if (e.code === 1) return false
      throw e
    },
  )
}

/** A task that started from `from` cannot have its pull request against `target`: what to do. */
const startedElsewhere = (from: string, target: string) =>
  `the task started from ${from}, not from ${target}; a pull request into ${target} would carry ` +
  `every commit of ${from} that ${target} lacks. Recreate the task from ${target} with ` +
  `\`--ref ${target}\`, or open the pull request by hand.`

/** `branch` in words, for the timeline, the agent and the pull request. */
export const branchWords = (branch: string | undefined) =>
  branch ? `the base branch ${branch}` : 'the default branch'

/** Which branch a task belongs to, and what its change is measured from. Holds no state. */
export class Branches {
  constructor(
    private readonly deps: Pick<FactoryDeps, 'items' | 'workspaces' | 'log'>,
    private readonly paths: Pick<Paths, 'repo'>,
    private readonly repos: Pick<KnownRepos, 'baseBranch'>,
  ) {}

  private get items(): WorkItems {
    return this.deps.items
  }

  /**
   * The branch a task is measured against and brings in on an update: the one its pull request
   * targets, as recorded when it was opened (a later change of `base` does not move it); before
   * there is a pull request, the repository's `base`. undefined = the default branch.
   */
  branchOf(item: Pick<WorkItem, 'id' | 'repo'>): string | undefined {
    const target = this.items.pulls.target(item.id)
    return target === undefined ? this.repos.baseBranch(item.repo) : (target ?? undefined)
  }

  /**
   * Where a task that has no pull request yet stands against the branch it would target
   * (`branchOf`), judged by where it started (its base commit, in the repo cache as last
   * fetched). A task that started elsewhere (created before `base` was set, or with
   * `--ref <other>`) would bring every commit of that branch into a pull request against `base`.
   * On the target: `branch` is the target. On the default branch only: `branch` undefined (its
   * pull request goes there). Neither: `refused`, in words for the timeline. A git error is
   * logged and the answer is `branchOf`'s.
   */
  async startedOn(item: WorkItem): Promise<{ branch: string | undefined } | { refused: string }> {
    const target = this.branchOf(item)
    if (!target) return { branch: undefined }
    const cache = this.deps.workspaces.repoCache(item.repo)
    const run = (args: string[]) => git(cache, ...args)
    try {
      // a target the cache does not know: the forge says what is wrong with it
      if (!(await this.branchHead(item.repo, target).then(Boolean, () => false)))
        return { branch: target }
      if (await isAncestor(run, item.base_commit, originRef(target))) return { branch: target }
      if (await isAncestor(run, item.base_commit, originRef(undefined)))
        return { branch: undefined }
      return { refused: startedElsewhere(await this.startedFrom(item), target) }
    } catch (e) {
      this.deps.log?.(
        `${item.id}: where the task started: ${(e as Error).message.trim().slice(0, 300)}`,
      )
      return { branch: target }
    }
  }

  /**
   * The branch a task's first pull request is opened against, judged by what the task branch
   * (`head` of `repo`) would bring into it: every commit of `<target>..head` must be one of the
   * task's own (its `Tiller-Task` trailer) or a merge of the target. Not so for `branchOf`'s
   * target, but so for the default branch: `target` undefined, and the timeline says why.
   * Neither: `refused`. A git error is logged and the answer is `branchOf`'s.
   */
  async prTarget(
    item: WorkItem,
    repo: TaskRepo,
    head: string,
  ): Promise<{ target: string | undefined } | { refused: string }> {
    const target = this.branchOf(item)
    if (!target) return { target }
    try {
      if (await this.bringsOnlyOwn(item, repo, head, target)) return { target }
      if (await this.bringsOnlyOwn(item, repo, head, undefined)) {
        this.items.event(
          item.id,
          'factory',
          'pr',
          `the task started from the default branch, not from ${target}: its pull request targets the default branch`,
        )
        return { target: undefined }
      }
      return { refused: startedElsewhere(await this.startedFrom(item), target) }
    } catch (e) {
      this.deps.log?.(
        `${item.id}: what the pull request brings: ${(e as Error).message.trim().slice(0, 300)}`,
      )
      return { target }
    }
  }

  /** Every commit of `<branch>..head` is the task's own or a merge of `branch`. */
  private async bringsOnlyOwn(
    item: WorkItem,
    repo: TaskRepo,
    head: string,
    branch: string | undefined,
  ): Promise<boolean> {
    const at = await this.branchHead(item.repo, branch)
    await repo.fetch(this.deps.workspaces.repoCache(item.repo), at)
    const run = (args: string[]) => repo.git(args)
    const log = await repo.git([
      'log',
      '--format=%H %P%x09%(trailers:key=Tiller-Task,valueonly,separator=%x2C)',
      `${at}..${head}`,
    ])
    for (const line of log.split('\n').filter(Boolean)) {
      const [shas = '', tasks = ''] = line.split('\t')
      if (tasks.split(',').some((t) => t.trim() === item.id)) continue
      const [, , ...merged] = shas.trim().split(' ')
      let ofBranch = false
      for (const p of merged) if (await isAncestor(run, p, at)) ofBranch = true
      if (!ofBranch) return false
    }
    return true
  }

  /** The remote branches a task's base commit is on, in words; its short hash when on none. */
  private async startedFrom(item: WorkItem): Promise<string> {
    const cache = this.deps.workspaces.repoCache(item.repo)
    const out = await git(
      cache,
      'branch',
      '-r',
      '--contains',
      item.base_commit,
      '--format=%(refname:short)',
    ).catch(() => '')
    const names = out
      .split('\n')
      .map((b) => b.trim())
      .filter((b) => b.startsWith('origin/') && b !== 'origin/HEAD')
      .map((b) => b.slice('origin/'.length))
    return names.length ? names.join(', ') : item.base_commit.slice(0, 8)
  }

  /**
   * The commit the task's change up to `head` is measured from, wherever the factory diffs it:
   * the readings, verification (and its baseline), the lockfile step, the merge decision's
   * `changes` and `tiller task diff`. It is where `head` left the task's base branch: the
   * merge-base of the task's base commit and `head`, in the task's repository. That is the base
   * commit itself while `head` contains it; after an update (`tiller task update`,
   * `/tiller update`) moved the base commit to a later commit of the base branch, a head from
   * before the update does not contain it, and `base_commit..head` would show the base branch's
   * later changes as undone by the change. `why` = there is none: the base commit is not in the
   * task's repository, or the two share no history. Throws when `head` cannot be read.
   */
  async diffBase(item: WorkItem, head: string): Promise<{ base: string } | { why: string }> {
    const repo = this.paths.repo(item.id)
    await repo.git(['cat-file', '-e', `${head}^{commit}`])
    const at = item.base_commit.slice(0, 8)
    const present = await repo.git(['cat-file', '-e', `${item.base_commit}^{commit}`]).then(
      () => true,
      () => false,
    )
    if (!present) return { why: `the task's base commit ${at} is not in the task's repository` }
    const base = await repo
      .git(['merge-base', item.base_commit, head])
      .then((out) => out.trim())
      .catch(() => '')
    return base
      ? { base }
      : { why: `${head.slice(0, 7)} shares no history with the task's base commit ${at}` }
  }

  /** {@link diffBase}, or a `UserError` that says why there is none (`what`: of what, in words) */
  async mustDiffBase(item: WorkItem, head: string, what: string): Promise<string> {
    const r = await this.diffBase(item, head)
    if ('why' in r)
      throw new UserError(`the base of ${what} of ${head.slice(0, 7)} cannot be told: ${r.why}`)
    return r.base
  }

  /** The commit `branch` (undefined = the default branch) is at in the repo cache, as last fetched. */
  async branchHead(repo: string, branch: string | undefined): Promise<string> {
    const cache = this.deps.workspaces.repoCache(repo)
    return (await git(cache, 'rev-parse', '--verify', `${originRef(branch)}^{commit}`)).trim()
  }
}

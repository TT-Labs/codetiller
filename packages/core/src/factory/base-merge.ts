import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { restoreContext } from '../context/overlay.js'
import { UserError } from '../util/errors.js'
import type { FactoryBase } from './base.js'
import type { WorkItem } from './model.js'
import { commitMessage } from './naming.js'
import type { TaskRepo } from './repo.js'

/**
 * The task as it stands takes no update (asking again changes nothing until the task moves on), as
 * opposed to an update that failed. `reason`: `unrun` = there is nothing of it to update, `waits` =
 * it waits for a person, `state` = it is queued, running or done, `open` = an earlier merge is
 * open, `elsewhere` = it started on another branch than the one it would target.
 */
export class UpdateRefused extends UserError {
  constructor(
    message: string,
    readonly reason: 'unrun' | 'waits' | 'state' | 'open' | 'elsewhere',
  ) {
    super(message)
  }
}

/** An earlier merge of the base branch into the task is still open: the agent's next run ends it. */
export class OpenUpdateError extends UpdateRefused {
  constructor() {
    super('an update is still open: enqueue the task to finish it', 'open')
  }
}

/**
 * Merge `head` of `branch` (the task's base branch; undefined = the default branch) into the
 * task's branch with the factory's own git: what is left uncommitted is committed first, then
 * the branch is measured against the new base (base commit, verification baseline). Conflicts
 * leave the merge open, the files with their markers, for the agent's next run. Refused while an
 * earlier merge is still open (`OpenUpdateError`): committing now would conclude it with the
 * markers in the history.
 */
export async function mergeBase(
  base: FactoryBase,
  item: WorkItem,
  repo: TaskRepo,
  head: string,
  branch: string | undefined,
): Promise<{ head: string } | { conflicts: string[] }> {
  if (await repo.merging()) throw new OpenUpdateError()
  const naming = await base.naming(item.repo, item.base_commit)
  // a run killed with the factory left its context overlay in the tree: not work to keep
  await restoreContext(repo)
  // anything left uncommitted in the workspace would make git refuse the merge
  await repo.commitAll(commitMessage(naming, item, 'Keep the work in progress before the update'))
  await repo.fetch(base.deps.workspaces.repoCache(item.repo), head)
  const merged = await repo.merge(
    head,
    commitMessage(naming, item, branch ? `Merge ${branch}` : 'Merge the default branch'),
  )
  // from here the branch is measured against the new base: diff, verification baseline, PR state
  base.items.setBase(item.id, head)
  await rm(join(repo.holder, 'baseline.json'), { force: true })
  return merged
}

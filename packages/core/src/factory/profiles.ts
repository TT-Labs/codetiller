import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'yaml'
import { type RepoProfile, RepoProfileSchema } from '../profile/profile.js'
import { currentImage } from '../sandbox/image.js'
import { UserError } from '../util/errors.js'
import { git } from '../workspace/git.js'
import type { FactoryDeps } from './deps.js'
import type { WorkItem } from './model.js'
import { type ProfileSource, repoSandbox } from './onboard.js'
import { REPO_FACTORY_FILE } from './preflight.js'

/** Which sandbox a task runs in. */
export class Profiles {
  constructor(private readonly deps: Pick<FactoryDeps, 'items' | 'root' | 'workspaces'>) {}

  /**
   * The sandbox profile of a task: the repository's own (`.factory/factory.yaml` → `sandbox`,
   * read from git at the task's base commit, so an agent cannot change the sandbox it runs in),
   * else the one proposed when the repository was onboarded, else a profile of the factory's
   * own checkout (`datasets/<name>/profile.yaml`: how repositories were set up before).
   */
  async of(
    repo: string,
    commit: string,
    dataset: string,
  ): Promise<{ profile: RepoProfile; source: ProfileSource }> {
    const cache = this.deps.workspaces.repoCache(repo)
    const file = await git(cache, 'show', `${commit}:${REPO_FACTORY_FILE}`).catch(() => undefined)
    const own = repoSandbox(file)
    if (own) return { profile: own, source: 'repository' }
    const onboarded = this.deps.items.repos.get(repo)?.profile
    if (onboarded)
      return {
        profile: { ...onboarded, image: currentImage(onboarded.image) },
        source: 'onboarding',
      }
    if (dataset) {
      const raw = await readFile(
        join(this.deps.root, 'datasets', dataset, 'profile.yaml'),
        'utf8',
      ).catch(() => undefined)
      if (raw !== undefined)
        return { profile: RepoProfileSchema.parse(parse(raw)), source: 'factory' }
    }
    throw new UserError(
      `no sandbox profile for ${repo}: add \`sandbox:\` to ${REPO_FACTORY_FILE} in the repository, or run \`tiller repo add ${repo}\``,
    )
  }

  async forTask(item: Pick<WorkItem, 'repo' | 'base_commit' | 'dataset'>) {
    return (await this.of(item.repo, item.base_commit, item.dataset)).profile
  }
}

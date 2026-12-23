import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FactoryDeps } from './deps.js'
import { type GitIdentity, TaskRepo } from './repo.js'

export const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  )

/**
 * Where the factory's files are: what an installation overrides (configs, prompts, skills: the
 * working dir first, then what ships), and a task's workspace, git dir and agent state.
 */
export class Paths {
  constructor(
    private readonly deps: Pick<FactoryDeps, 'root' | 'defaults' | 'workspaces' | 'log'>,
    /** who a task's commits are by (`FactoryBase.author`) */
    private readonly author: () => Promise<GitIdentity>,
  ) {}

  /** Where a factory skill `name@N` is looked for: the working dir, then what ships. */
  skillDirs() {
    return [
      join(this.deps.root, 'skills'),
      ...(this.deps.defaults ? [join(this.deps.defaults, 'skills')] : []),
    ]
  }

  /** A file of the working dir, or the one of that name the factory ships with. */
  async own(...rel: string[]) {
    const mine = join(this.deps.root, ...rel)
    if (!this.deps.defaults || (await exists(mine))) return mine
    return join(this.deps.defaults, ...rel)
  }

  configPath(name: string) {
    return this.own('configs', `${name}.yaml`)
  }

  async prompt(name: string) {
    return readFile(await this.own('prompts', 'factory', name), 'utf8')
  }

  /**
   * The first of `names` the working dir has, else the first that ships: for a prompt that has an
   * older name a working dir may still override (`review-weight.md`, then `review.md`).
   *
   * compat: remove in release 0.4.0: the older names; `prompt` is then enough.
   */
  async promptOf(names: [string, ...string[]]): Promise<{ name: string; text: string }> {
    for (const name of names) {
      const mine = join(this.deps.root, 'prompts', 'factory', name)
      if (await exists(mine)) return { name, text: await readFile(mine, 'utf8') }
    }
    return { name: names[0], text: await this.prompt(names[0]) }
  }

  workspaceDir(id: string) {
    return join(this.deps.workspaces.cacheDir, 'work', `task-${id}`)
  }

  /** Trusted git for the item: its git dir is never mounted into a container. */
  repo(id: string) {
    return new TaskRepo(
      join(this.deps.workspaces.cacheDir, 'work', `task-${id}.repo`),
      this.workspaceDir(id),
      this.author,
      { log: (m) => this.deps.log?.(`${id}: ${m}`) },
    )
  }

  stateDir(id: string) {
    return join(this.deps.workspaces.cacheDir, 'work', `task-${id}.state`)
  }
}

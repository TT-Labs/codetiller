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
    private readonly deps: Pick<
      FactoryDeps,
      'root' | 'defaults' | 'workspaces' | 'log' | 'sandbox'
    >,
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

  /** The working dir's own factory prompt of that name; undefined = it has none. */
  async ownPrompt(name: string): Promise<string | undefined> {
    const mine = join(this.deps.root, 'prompts', 'factory', name)
    return (await exists(mine)) ? mine : undefined
  }

  workspaceDir(id: string) {
    return join(this.deps.workspaces.cacheDir, 'work', `task-${id}`)
  }

  /** Trusted git for the item: its git dir is never mounted into a container. */
  repo(id: string) {
    const workTree = this.workspaceDir(id)
    return new TaskRepo(
      join(this.deps.workspaces.cacheDir, 'work', `task-${id}.repo`),
      workTree,
      this.author,
      {
        log: (m) => this.deps.log?.(`${id}: ${m}`),
        writer: async () => this.deps.sandbox.writer?.(workTree),
      },
    )
  }

  stateDir(id: string) {
    return join(this.deps.workspaces.cacheDir, 'work', `task-${id}.state`)
  }
}

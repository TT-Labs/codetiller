import type { FactoryDeps } from './deps.js'
import type { WorkItems } from './items.js'
import {
  describeHold,
  type FileHold,
  fileHold as findFileHold,
  type InFlight,
  inFlight,
} from './overlap.js'
import type { KnownRepos } from './repos.js'

/** Which queued tasks wait for work in flight their files overlap with (`overlap.ts`). */
export class Holds {
  /** queued tasks held back by overlapping files, and what the timeline last said holds them */
  private readonly fileHolds = new Map<string, string>()

  constructor(
    private readonly deps: Pick<FactoryDeps, 'items' | 'log'>,
    private readonly repos: Pick<KnownRepos, 'overlapMode' | 'overlapStaleDays'>,
    /** tasks with a run, an update or a verification in flight in this process */
    private readonly active: ReadonlySet<string>,
  ) {}

  private get items(): WorkItems {
    return this.deps.items
  }

  /** the work in flight queued tasks are compared with (`overlap.ts`): read once per pass */
  inFlight(): InFlight[] {
    return inFlight(this.items, this.active)
  }

  /**
   * What the task waits for by its files (`overlap.ts`); undefined = nothing. `flight`: the work
   * in flight as read for this pass of the queue (default: read now). `note` (the queue holds it
   * back): said on the timeline when the hold begins or changes, not on every pass. Nothing under
   * `queue.overlap: off` for the task's repository.
   */
  fileHold(
    id: string,
    { note = false, flight }: { note?: boolean; flight?: readonly InFlight[] } = {},
  ): FileHold | undefined {
    const repo = this.items.get(id)?.repo
    const hold =
      repo && this.repos.overlapMode(repo) === 'off'
        ? undefined
        : findFileHold(this.items, flight ?? this.inFlight(), id, {
            staleDays: this.repos.overlapStaleDays(repo ?? ''),
          })
    if (!note) return hold
    const said = hold ? `${hold.id}:${hold.why}:${hold.files.join(',')}` : undefined
    if (said === this.fileHolds.get(id)) return hold
    if (said && hold) {
      this.fileHolds.set(id, said)
      this.items.event(id, 'factory', 'state', describeHold(hold))
      this.deps.log?.(`${id}: ${describeHold(hold)}`)
    } else this.fileHolds.delete(id)
    return hold
  }
}

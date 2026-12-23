import { type ApproachDecision, decideApproach } from './approach.js'
import type { FactoryDeps } from './deps.js'
import type { WorkItems } from './items.js'
import type { WorkItem } from './model.js'

/** What a task passes before its first write run: the preflight, then the approach. */
export class Gates {
  constructor(
    private readonly deps: Pick<FactoryDeps, 'items' | 'preflight' | 'approach' | 'repos'>,
    /** the task; an error when there is none */
    private readonly mustGet: (id: string) => WorkItem,
  ) {}

  private get items(): WorkItems {
    return this.deps.items
  }

  /** A task is assessed once, before its first write run. */
  wantsPreflight(id: string) {
    // an assessment the model API's rate limit cut off runs again
    const done = this.items.preflight(id)
    return Boolean(
      this.deps.preflight?.enabled &&
        (!done || done.verdict === 'rate_limited') &&
        this.items.runs(id).length === 0,
    )
  }

  /**
   * Whether the task waits for an approved approach before its first write run (`approach.ts`):
   * `factory.approach.enabled`, no write run yet, none approved, and the task was queued asking
   * for one or the repository's `approach.paths` match its preflight estimate (or it has none).
   * Asked after the preflight: its estimate decides.
   */
  wantsApproach(id: string): boolean {
    if (!this.deps.approach?.enabled || this.items.runs(id).length > 0) return false
    if (this.items.approach(id)?.approved_text != null) return false
    return this.approachDecision(id).wanted
  }

  /** {@link wantsApproach}'s decision from the flag, the repository's paths and the estimate. */
  approachDecision(id: string): ApproachDecision {
    const item = this.mustGet(id)
    const report = this.items.preflight(id)?.report
    return decideApproach({
      requested: this.items.approach(id)?.requested ?? false,
      paths: this.deps.repos?.[item.repo]?.approach?.paths ?? [],
      estimate: report ? report.files : undefined,
      repo: item.repo,
    })
  }

  /**
   * The task stands at the approach's gate: before its first write run, the agent's approach
   * written and not approved, `factory.approach` on. Only a person's approval or correction
   * moves it on.
   */
  awaitsApproval(id: string): boolean {
    const a = this.deps.approach?.enabled ? this.items.approach(id) : undefined
    return Boolean(
      a && a.agent_text !== null && a.approved_text === null && this.items.runs(id).length === 0,
    )
  }
}

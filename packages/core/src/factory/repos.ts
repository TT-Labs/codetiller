import type { FactoryDeps } from './deps.js'
import type { WorkItems } from './items.js'
import { OVERLAP_DEFAULT, OVERLAP_STALE_DEFAULT, type OverlapMode } from './overlap.js'
import type { RepoEntry } from './registry.js'
import {
  SECURITY_OFF,
  type SECURITY_SOURCES,
  type SecuritySettings,
  securitySummary,
} from './security.js'
import type { Project } from './tracker.js'

/** A repository the factory knows, and what the operator switched on for it. */
export interface KnownRepo {
  repo: string
  /** `onboarded` = `tiller repo add`; `tiller.yaml` = listed in `factory.projects` only */
  source: 'onboarded' | 'tiller.yaml'
  /** issues with this label are imported; null = no intake */
  label: string | null
  /** tiller.yaml `factory.repos.<repo>.security`; all off without it */
  security: SecuritySettings
  /** what of `security` is on, one phrase each; empty = all off */
  on: string[]
  /** its tests known to be unstable, with their clean runs since last seen differ */
  unstable: {
    suite: string
    test_id: string
    /** what the runs saw when it was last seen differ, in order */
    outcomes: ('pass' | 'fail')[]
    seen_at: string
    clean_runs: number
  }[]
}

/** The repositories the factory knows, and what tiller.yaml `factory.repos` sets for each. */
export class KnownRepos {
  constructor(private readonly deps: Pick<FactoryDeps, 'items' | 'repos' | 'projects' | 'queue'>) {}

  private get items(): WorkItems {
    return this.deps.items
  }

  /** tiller.yaml `factory.repos.<repo>.security`; all off without an entry */
  security(repo: string): SecuritySettings {
    return this.deps.repos?.[repo]?.security ?? SECURITY_OFF
  }

  /**
   * tiller.yaml `factory.repos.<repo>.base`: the branch the repository's new tasks start from and
   * their pull requests target; undefined = the repository's default branch.
   */
  baseBranch(repo: string): string | undefined {
    return this.deps.repos?.[repo]?.base
  }

  /**
   * tiller.yaml `factory.repos.<repo>.queue.overlap`, else `factory.queue.overlap`, else `hold`:
   * whether the repository's tasks wait for work in flight their files overlap with
   */
  overlapMode(repo: string): OverlapMode {
    return this.deps.repos?.[repo]?.queue?.overlap ?? this.deps.queue?.overlap ?? OVERLAP_DEFAULT
  }

  /**
   * tiller.yaml `factory.repos.<repo>.queue.overlap_stale_days`, else
   * `factory.queue.overlap_stale_days`, else 3: after how many days without activity a task in
   * REVIEW, WAITING_FOR_HUMAN or PR_OPEN no longer holds the repository's overlapping tasks; 0 = never
   */
  overlapStaleDays(repo: string): number {
    return (
      this.deps.repos?.[repo]?.queue?.overlap_stale_days ??
      this.deps.queue?.overlap_stale_days ??
      OVERLAP_STALE_DEFAULT
    )
  }

  /**
   * The `onboarded` entries, then the tiller.yaml projects of the repositories not among them:
   * an onboarded entry wins.
   */
  private merged<T>(
    onboarded: RepoEntry[],
    ofOnboarded: (r: RepoEntry) => T,
    ofListed: (p: Project) => T,
  ): T[] {
    const listed = (this.deps.projects ?? []).filter(
      (p) => !onboarded.some((o) => o.repo === p.repo),
    )
    return [...onboarded.map(ofOnboarded), ...listed.map(ofListed)]
  }

  /** Every repository the factory knows, with what its tasks run with. */
  private runWith(): Pick<Project, 'repo' | 'profile' | 'config'>[] {
    return this.merged(
      this.items.repos.list(),
      (r) => ({ repo: r.repo, profile: '', config: r.config }),
      (p) => ({ repo: p.repo, profile: p.profile, config: p.config }),
    )
  }

  /**
   * Repositories the factory takes issues from: the ones onboarded (`tiller repo add`) and the
   * ones listed in tiller.yaml; an onboarded entry wins.
   */
  projects(): Project[] {
    return this.merged<Project>(
      // one without a label takes no issues, and does not stand in the way of a listed entry
      this.items.repos.list().filter((r) => r.label),
      (r) => ({ repo: r.repo, profile: '', config: r.config, label: r.label as string }),
      (p) => p,
    )
  }

  /**
   * What a task of repository `repo` runs with when nobody says: the profile and config of its
   * onboarded entry (`tiller repo add`), else of its tiller.yaml project; undefined = a repository
   * the factory does not know. An onboarded entry wins, as in {@link projects}.
   */
  repoDefaults(repo: string): Pick<Project, 'profile' | 'config'> | undefined {
    const known = this.runWith().find((r) => r.repo === repo)
    return known && { profile: known.profile, config: known.config }
  }

  /**
   * Repositories whose operator switched `source` on (tiller.yaml
   * `factory.repos.<repo>.security.sources`), with what their tasks run with. The issue label has
   * no say: a repository without one still gets its alerts.
   */
  sourceProjects(
    source: (typeof SECURITY_SOURCES)[number],
  ): Pick<Project, 'repo' | 'profile' | 'config'>[] {
    const settings = this.deps.repos ?? {}
    return this.runWith().filter((p) => settings[p.repo]?.security.sources.includes(source))
  }

  /** Every repository the factory knows (onboarded or a tiller.yaml project), by name. */
  repositories(): KnownRepo[] {
    const settings = this.deps.repos ?? {}
    const entry = (repo: string, source: KnownRepo['source'], label: string | null) => {
      const security = settings[repo]?.security ?? SECURITY_OFF
      const unstable = this.items.repos.unstable(repo).map(({ repo: _, ...t }) => t)
      return { repo, source, label, security, on: securitySummary(security), unstable }
    }
    return this.merged(
      this.items.repos.list(),
      (r) => entry(r.repo, 'onboarded', r.label),
      (p) => entry(p.repo, 'tiller.yaml', p.label),
    ).sort((a, b) => a.repo.localeCompare(b.repo))
  }
}

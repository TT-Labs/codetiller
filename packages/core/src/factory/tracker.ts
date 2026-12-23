import { z } from 'zod'
import { CodeScanningAlerts } from './code-scanning.js'
import { DependabotAlerts } from './dependabot.js'
import { GitHubApi, ListTooLongError, MAX_ENTRIES } from './github.js'
import type { GitHubAuth } from './github-auth.js'
import { PreflightOverrideSchema } from './preflight.js'

/** tiller.yaml `factory.projects`: which repo to watch and how to run its tasks. */
export const ProjectSchema = z.object({
  /** GitHub owner/name */
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  /** datasets/<profile>/profile.yaml: sandbox image, deps, verification suites */
  profile: z.string(),
  /** configs/<config>.yaml: harness, model, skills, limits */
  config: z.string(),
  /** issues carrying this label are imported (never queued: a human does that) */
  label: z.string().default('tiller'),
  /** preflight limits for this repo; the repo's own `.factory/factory.yaml` overrides them */
  preflight: PreflightOverrideSchema.optional(),
})

export type Project = z.infer<typeof ProjectSchema>

export interface TrackerIssue {
  number: number
  title: string
  body: string
  url: string
}

/** The tracker only feeds intake; the factory owns its credentials. */
export interface Tracker {
  /** open issues marked for the factory */
  ready(repo: string, label: string): Promise<TrackerIssue[]>
  /**
   * Opens an issue with `title`, `body` and `labels`: what an MCP client's `create_task` asks for
   * (tiller.yaml `server.mcp.create_task: issue`). Absent = this tracker cannot open issues.
   */
  open?(
    repo: string,
    issue: { title: string; body: string; labels: string[] },
  ): Promise<TrackerIssue>
  /** Dependabot alerts, for repositories with `security.sources: [dependabot]`; absent = none read */
  dependabot?: Pick<DependabotAlerts, 'open' | 'state'> & Partial<Pick<DependabotAlerts, 'alert'>>
  /** code scanning alerts, for repositories with `security.sources: [code-scanning]`; absent = none read */
  codeScanning?: Pick<CodeScanningAlerts, 'open' | 'state'>
}

interface GitHubIssue {
  number: number
  title: string
  body: string | null
  html_url: string
  pull_request?: unknown
}

export class GitHubIssues implements Tracker {
  private readonly api: GitHubApi
  readonly dependabot: DependabotAlerts
  readonly codeScanning: CodeScanningAlerts

  constructor(auth: GitHubAuth | string, fetcher: typeof fetch = fetch, base?: string) {
    this.api = new GitHubApi(auth, fetcher, base)
    this.dependabot = new DependabotAlerts(this.api)
    this.codeScanning = new CodeScanningAlerts(this.api)
  }

  async ready(repo: string, label: string): Promise<TrackerIssue[]> {
    const q = `state=open&labels=${encodeURIComponent(label)}`
    const issues = await this.api
      .list<GitHubIssue>(`/repos/${repo}/issues?${q}`)
      .catch((e: Error) => {
        if (!(e instanceof ListTooLongError)) throw e
        throw new Error(
          `more than ${MAX_ENTRIES} open issues and pull requests have the label ${label}, none imported: take the label off some of them, or use a narrower one (\`tiller repo add ${repo} --label <label>\`)`,
        )
      })
    return (
      issues
        // the issues endpoint also returns pull requests
        .filter((i) => !i.pull_request)
        .map((i) => ({ number: i.number, title: i.title, body: i.body ?? '', url: i.html_url }))
        .sort((a, b) => a.number - b.number)
    )
  }

  async open(
    repo: string,
    issue: { title: string; body: string; labels: string[] },
  ): Promise<TrackerIssue> {
    // these three keys and no other: assignees, milestones and the like stay a person's
    const i = await this.api.call<GitHubIssue>('POST', `/repos/${repo}/issues`, {
      title: issue.title,
      body: issue.body,
      labels: issue.labels,
    })
    return { number: i.number, title: i.title, body: i.body ?? '', url: i.html_url }
  }
}

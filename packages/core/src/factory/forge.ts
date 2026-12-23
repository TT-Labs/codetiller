import { COMMAND, OWNER_ASSOCIATION } from './feedback.js'
import { GitHubApi, GraphQLError } from './github.js'
import type { GitHubAuth } from './github-auth.js'
import type { GitIdentity } from './repo.js'

export interface PullRequest {
  number: number
  url: string
}

export interface NewPullRequest {
  /** owner/name */
  repo: string
  head: string
  /** the branch to merge into; absent = the repository's default branch */
  base?: string
  title: string
  body: string
}

/** A pull request that is open for a branch already, whoever opened it. */
export interface OpenPullRequest extends PullRequest {
  /** commit it is at */
  head: string
  body: string
  /** the account that opened it; absent = the forge does not say (a deleted account) */
  author?: string
}

export interface PrStatus {
  state: 'open' | 'closed'
  merged: boolean
  /** the forge cannot merge it into its base as it is; null while the forge is still working that out */
  conflict: boolean | null
  /** commit the PR branch is at */
  head?: string
  /** the branch it merges into */
  base?: string
  /** still a draft */
  draft?: boolean
  /** auto-merge is enabled on it (by anyone) */
  autoMerge?: boolean
  /** the account that opened it: the factory's at that time, unless the factory adopted a person's */
  author?: string
}

/** One check of the repository's CI on a commit. */
export interface CiCheck {
  name: string
  url: string | null
  /** set when the forge can hand out the log of this check (a GitHub Actions job) */
  job?: number
}

/** What the repository's own CI says about a commit. */
export interface CiStatus {
  /** `none` = the commit has no checks (no CI, or it has not started) */
  state: 'none' | 'pending' | 'passed' | 'failed'
  failing: CiCheck[]
  total: number
  /**
   * names of the checks that finished and passed (a check run that succeeded, was neutral or
   * skipped, as a required check counts them; a commit status `success`); absent = not said
   */
  passed?: string[]
  /**
   * Why the reading is not whole (one of the two kinds of result could not be read, more checks
   * than are read): a failure it shows is real, but `passed` or `none` proves nothing.
   * Absent = whole.
   */
  partial?: string
}

export interface PrComment {
  id: number
  /** `comment` = PR conversation, `review` = inline on the diff */
  source: 'comment' | 'review'
  author: string
  /** GitHub author_association: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, … */
  association: string
  /**
   * the author may push to the repository, asked of the forge for every author of a command but
   * the owner: no other association says so (a member or a collaborator may have a read role).
   */
  mayPush?: boolean
  body: string
  /** inline comments: file and line they sit on */
  path?: string
  line?: number
  /** the author is a bot account (a GitHub App, Dependabot), not a person */
  bot?: boolean
  /** when it was written (ISO); absent = the forge does not say */
  at?: string
}

/** A review of a pull request (approval, changes requested, a comment), with or without text. */
export interface PrReview {
  id: number
  author: string
  /** the author is a bot account, not a person */
  bot: boolean
  /** APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED, … */
  state: string
  /** when it was submitted (ISO); absent = the forge does not say */
  at?: string
}

/** Auto-merge turned on or off on a pull request, from its timeline on the forge. */
export interface AutoMergeEvent {
  kind: 'enabled' | 'disabled'
  /** ISO time */
  at: string
  /** who did it; null = the forge does not say (a deleted account, GitHub itself) */
  actor: string | null
  /** the actor is a bot account */
  bot: boolean
}

/** What a repository's settings say about enabling auto-merge on a pull request into `branch`. */
export interface AutoMergeGate {
  /** the branch asked about: the one named, else the repository's default branch */
  branch: string
  /** the repository allows auto-merge (`allow_auto_merge`); a string = why not */
  allowed: true | string
  /** the repository allows squash merges (`allow_squash_merge`), the method used; a string = why not */
  squash: true | string
  /**
   * the status checks the branch requires, from its classic branch protection and the rulesets
   * that apply to it; a string = why none are known (neither readable, or neither requires one)
   */
  required: string[] | string
}

export interface AutoMergeResult {
  /** it was a draft and is now ready for review */
  readied: boolean
  /** auto-merge is on; false = GitHub has nothing to wait for (`state`), a human merges */
  enabled: boolean
  /** GitHub's `mergeStateStatus` of the pull request, as last read */
  state: string
}

/** GitHub answered, and did not enable auto-merge; `readied` = the pull request was marked ready before */
export class AutoMergeRefused extends Error {
  constructor(
    message: string,
    readonly readied: boolean,
  ) {
    super(message)
  }
}

/**
 * GitHub could not be reached (the network, a timeout, a 5xx, a rate limit) before auto-merge was
 * asked for: nothing about auto-merge changed, the factory may try again. A failure to reach
 * GitHub while auto-merge itself is asked for is the error as it came: GitHub may have done it.
 */
export class AutoMergeUnreached extends Error {}

/**
 * GraphQL error types that are GitHub refusing what was asked. Anything else (`RATE_LIMITED`, an
 * internal error such as "Something went wrong", an error without a type) is GitHub not coping:
 * not reached.
 */
const REFUSALS = new Set(['FORBIDDEN', 'NOT_FOUND', 'UNPROCESSABLE', 'INSUFFICIENT_SCOPES'])

/**
 * an error that is GitHub's answer: GraphQL errors all of a refusal type, or an HTTP 4xx other
 * than a timeout or rate limit
 */
const answered = (e: unknown) => {
  if (e instanceof AutoMergeRefused) return true
  if (e instanceof GraphQLError)
    return e.types.length > 0 && e.types.every((t) => t !== null && REFUSALS.has(t))
  const code = /^GitHub \w+ \S+: (\d{3}) /.exec((e as Error).message)?.[1]
  return code?.startsWith('4') === true && code !== '408' && code !== '429'
}

/** before auto-merge is asked for: GitHub's answer is a refusal, anything else is not reaching it */
const beforeAsking = (readied: boolean) => (e: unknown) => {
  const message = (e as Error).message
  throw answered(e) ? new AutoMergeRefused(message, readied) : new AutoMergeUnreached(message)
}

/** merge states in which GitHub could merge at once, and so refuses auto-merge */
const NOTHING_TO_WAIT = new Set(['CLEAN', 'UNSTABLE', 'HAS_HOOKS'])

/** {@link AutoMergeGate} for `tiller doctor`, and whether the credential may enable auto-merge */
export interface AutoMergeAccess extends AutoMergeGate {
  may: true | string
}

/**
 * The factory owns forge credentials; the agent container never sees them: a personal token,
 * or short-lived installation tokens of a GitHub App minted per repository.
 */
export interface Forge {
  remoteUrl(repo: string): string
  /** HTTP header for git calls about `repo` (kept out of argv) */
  gitAuth(repo: string): Promise<string>
  /** who the factory's commits are by, when the forge has an account for the factory */
  identity?(): Promise<GitIdentity | undefined>
  openDraft(pr: NewPullRequest): Promise<PullRequest>
  /**
   * The open pull request from the repository's own branch `head` (never a fork's) into `base`
   * (absent = the default branch); undefined = none. Absent = this forge cannot say.
   */
  findOpen?(
    pr: Pick<NewPullRequest, 'repo' | 'head' | 'base'>,
  ): Promise<OpenPullRequest | undefined>
  /** the account the factory acts as; absent = this forge cannot say */
  account?(): Promise<string | undefined>
  status(repo: string, number: number): Promise<PrStatus>
  /** conversation and inline comments of a PR, oldest first within each kind */
  comments(repo: string, number: number): Promise<PrComment[]>
  /** the reviews of a PR, oldest first; absent = this forge cannot say */
  reviews?(repo: string, number: number): Promise<PrReview[]>
  /** auto-merge turned on and off on a PR, oldest first; absent = this forge cannot say */
  autoMergeEvents?(repo: string, number: number): Promise<AutoMergeEvent[]>
  comment(repo: string, number: number, body: string): Promise<void>
  /** close a pull request without merging it */
  close?(repo: string, number: number): Promise<void>
  /** show the author their comment was picked up */
  acknowledge(repo: string, comment: PrComment): Promise<void>
  /** the repository's CI on a commit; absent = this forge cannot say */
  ci?(repo: string, sha: string): Promise<CiStatus>
  /** the end of a failing check's log, where it says what failed; null = not available */
  ciLog?(repo: string, check: CiCheck): Promise<string | null>
  /** what allows auto-merge into `branch` (undefined = the default branch); reads only */
  autoMergeGate?(repo: string, branch: string | undefined): Promise<AutoMergeGate>
  /**
   * Mark the pull request ready for review when it is a draft, then enable auto-merge (squash) on
   * it, for the commit `head` only. GitHub merges it once its branch protection is satisfied;
   * the factory never merges. A pull request GitHub could merge at once (merge state CLEAN or
   * UNSTABLE) takes no auto-merge: `enabled: false`, it is only marked ready. `readied` = it was
   * a draft. A refusal is an {@link AutoMergeRefused}; GitHub not reached before auto-merge was
   * asked for an {@link AutoMergeUnreached}; any other error leaves open whether it is on.
   */
  enableAutoMerge?(repo: string, number: number, head: string): Promise<AutoMergeResult>
  /** turn auto-merge off on the pull request */
  disableAutoMerge?(repo: string, number: number): Promise<void>
}

/** at most this many pages of check runs, and of statuses, are read for one commit */
const MAX_CI_PAGES = 10

// conclusions of a finished check that mean it did not pass
const FAILED = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'])
// conclusions of a finished check that a required status check takes as passed
const PASSED = new Set(['success', 'neutral', 'skipped'])

/** the status code of a GitHub error, else the start of its message */
const errorCode = (e: Error) => /: (\d{3}) /.exec(e.message)?.[1] ?? e.message.slice(0, 80)

const PR_STATE = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { id isDraft headRefOid mergeStateStatus }
  }
}`
const READY = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft mergeStateStatus } }
}`
const ENABLE = `mutation($id: ID!, $head: GitObjectID!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head }) {
    pullRequest { autoMergeRequest { enabledAt } }
  }
}`
const DISABLE = `mutation($id: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $id }) { pullRequest { number } }
}`
const AUTO_MERGE_EVENTS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      timelineItems(last: 100, itemTypes: [AUTO_MERGE_ENABLED_EVENT, AUTO_MERGE_DISABLED_EVENT]) {
        nodes {
          __typename
          ... on AutoMergeEnabledEvent { createdAt actor { __typename login } }
          ... on AutoMergeDisabledEvent { createdAt actor { __typename login } }
        }
      }
    }
  }
}`
const MERGE_SETTINGS = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { autoMergeAllowed squashMergeAllowed }
}`

/**
 * The part of a CI job log that says what failed: the lines up to the last error marker, without
 * timestamps and colour codes. Logs are long and mostly setup; the agent needs the failure.
 */
export function logTail(log: string, lines = 120): string {
  const clean = log
    .split('\n')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI colour codes start with ESC
    .map((l) => l.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, '').replace(/\u001b\[[0-9;]*m/g, ''))
  const last = clean.findLastIndex((l) => l.includes('##[error]'))
  const end = last === -1 ? clean.length : last + 1
  return clean
    .slice(Math.max(0, end - lines), end)
    .filter((l) => !l.startsWith('##[group]') && !l.startsWith('##[endgroup]'))
    .join('\n')
    .trim()
}

/** a GitHub account is a bot: a GitHub App or another account of type Bot */
const isBot = (user: { login: string; type?: string } | null | undefined) =>
  user?.type === 'Bot' || user?.login.endsWith('[bot]') === true

interface GitHubComment {
  id: number
  user: { login: string; type?: string } | null
  author_association: string
  body: string | null
  path?: string
  line?: number | null
  original_line?: number | null
  created_at?: string
}

export class GitHubForge implements Forge {
  private readonly api: GitHubApi

  constructor(auth: GitHubAuth | string, fetcher: typeof fetch = fetch, base?: string) {
    this.api = new GitHubApi(auth, fetcher, base)
  }

  get auth(): GitHubAuth {
    return this.api.auth
  }

  remoteUrl(repo: string) {
    return `https://github.com/${repo}.git`
  }

  async identity() {
    return this.api.auth.identity?.()
  }

  /** the account a personal token belongs to, asked of GitHub: `tiller doctor` proves the token */
  async whoami(): Promise<string> {
    return (await this.api.call<{ login: string }>('GET', '/user')).login
  }

  async gitAuth(repo: string) {
    const token = await this.api.auth.token(repo)
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64')
    return `Authorization: Basic ${basic}`
  }

  private me: Promise<string | undefined> | undefined

  /** an app's bot, or the account of a personal token; asked once, again after a failure */
  account(): Promise<string | undefined> {
    this.me ??= this.identity()
      .then((app) => app?.name ?? this.whoami())
      .catch((e: Error) => {
        this.me = undefined
        throw e
      })
    return this.me
  }

  private async targetOf(pr: Pick<NewPullRequest, 'repo' | 'base'>): Promise<string> {
    return (
      pr.base ??
      (await this.api.call<{ default_branch: string }>('GET', `/repos/${pr.repo}`)).default_branch
    )
  }

  async findOpen(
    pr: Pick<NewPullRequest, 'repo' | 'head' | 'base'>,
  ): Promise<OpenPullRequest | undefined> {
    const base = await this.targetOf(pr)
    const head = `${pr.repo.split('/')[0]}:${pr.head}`
    const open = await this.api.list<{
      number: number
      html_url: string
      body: string | null
      user?: { login: string } | null
      head: { ref: string; sha: string; repo: { id: number } | null }
      base: { ref: string; repo: { id: number } }
    }>(
      `/repos/${pr.repo}/pulls?state=open&head=${encodeURIComponent(head)}&base=${encodeURIComponent(base)}`,
    )
    // checked again here: `head` names an owner, who may have a fork with the same branch, and
    // GitHub answers a filter it does not understand with every pull request
    const own = open.find(
      (p) => p.head.ref === pr.head && p.base.ref === base && p.head.repo?.id === p.base.repo.id,
    )
    if (!own) return undefined
    return {
      number: own.number,
      url: own.html_url,
      head: own.head.sha,
      body: own.body ?? '',
      ...(own.user?.login ? { author: own.user.login } : {}),
    }
  }

  /** Draft PR against `pr.base`, else the repo's default branch; merge stays a human decision. */
  async openDraft(pr: NewPullRequest): Promise<PullRequest> {
    const base = await this.targetOf(pr)
    const created = await this.api.call<{ number: number; html_url: string }>(
      'POST',
      `/repos/${pr.repo}/pulls`,
      { title: pr.title, head: pr.head, base, body: pr.body, draft: true },
    )
    return { number: created.number, url: created.html_url }
  }

  async status(repo: string, number: number): Promise<PrStatus> {
    const pr = await this.api.call<{
      state: 'open' | 'closed'
      merged: boolean
      mergeable: boolean | null
      head?: { sha: string }
      base?: { ref: string }
      draft?: boolean
      auto_merge?: object | null
      user?: { login: string } | null
    }>('GET', `/repos/${repo}/pulls/${number}`)
    return {
      state: pr.state,
      merged: pr.merged,
      conflict: pr.mergeable === null || pr.mergeable === undefined ? null : !pr.mergeable,
      head: pr.head?.sha,
      ...(pr.base ? { base: pr.base.ref } : {}),
      ...(typeof pr.draft === 'boolean' ? { draft: pr.draft } : {}),
      ...(pr.auto_merge === undefined ? {} : { autoMerge: pr.auto_merge !== null }),
      ...(pr.user?.login ? { author: pr.user.login } : {}),
    }
  }

  async autoMergeGate(repo: string, branch: string | undefined): Promise<AutoMergeGate> {
    const r = await this.api.call<{
      default_branch: string
      allow_auto_merge?: boolean
      allow_squash_merge?: boolean
    }>('GET', `/repos/${repo}`)
    const target = branch ?? r.default_branch
    // the REST answer may leave the settings out (it depends on the token); GraphQL says them to readers
    let allow = r.allow_auto_merge
    let squash = r.allow_squash_merge
    if (typeof allow !== 'boolean' || typeof squash !== 'boolean') {
      const [owner, name] = repo.split('/')
      const g = await this.api
        .graphql<{
          repository: { autoMergeAllowed?: boolean; squashMergeAllowed?: boolean } | null
        }>(repo, MERGE_SETTINGS, { owner, name })
        .then(
          (d) => d.repository,
          () => null,
        )
      allow = typeof allow === 'boolean' ? allow : g?.autoMergeAllowed
      squash = typeof squash === 'boolean' ? squash : g?.squashMergeAllowed
    }
    const allowed =
      allow === true
        ? (true as const)
        : allow === false
          ? 'the repository does not allow auto-merge (allow_auto_merge is off)'
          : 'whether the repository allows auto-merge (allow_auto_merge) could not be read'
    const squashes =
      squash === true
        ? (true as const)
        : squash === false
          ? 'the repository does not allow squash merges (allow_squash_merge is off)'
          : 'whether the repository allows squash merges (allow_squash_merge) could not be read'
    const b = encodeURIComponent(target)
    const found = new Set<string>()
    const unread: string[] = []
    // classic branch protection: the branch's own summary, readable without Administration
    await this.api
      .call<{
        protection?: {
          required_status_checks?: {
            enforcement_level?: string
            contexts?: string[]
            checks?: { context: string }[]
          }
        }
      }>('GET', `/repos/${repo}/branches/${b}`)
      .then(
        (br) => {
          const rsc = br.protection?.required_status_checks
          if (!rsc || rsc.enforcement_level === 'off') return
          for (const c of rsc.contexts ?? []) found.add(c)
          for (const c of rsc.checks ?? []) found.add(c.context)
        },
        (e: Error) => unread.push(`branch protection: ${errorCode(e)}`),
      )
    // rulesets: every active rule that applies to the branch, from the repository and above
    await this.api
      .list<{
        type: string
        parameters?: { required_status_checks?: { context: string }[] }
      }>(`/repos/${repo}/rules/branches/${b}`)
      .then(
        (rules) => {
          for (const rule of rules)
            if (rule.type === 'required_status_checks')
              for (const c of rule.parameters?.required_status_checks ?? []) found.add(c.context)
        },
        (e: Error) => unread.push(`rulesets: ${errorCode(e)}`),
      )
    const required = found.size
      ? [...found]
      : unread.length === 2
        ? `neither the branch protection nor the rulesets of ${target} could be read (${unread.join('; ')})`
        : `neither the branch protection nor the rulesets of ${target} require a status check${unread.length ? ` (${unread.join('; ')}: not read)` : ''}`
    return { branch: target, allowed, squash: squashes, required }
  }

  async enableAutoMerge(repo: string, number: number, head: string): Promise<AutoMergeResult> {
    const [owner, name] = repo.split('/')
    type Pr = { id: string; isDraft: boolean; headRefOid: string; mergeStateStatus: string }
    const read = async () => {
      const d = await this.api.graphql<{ repository: { pullRequest: Pr | null } | null }>(
        repo,
        PR_STATE,
        { owner, name, number },
      )
      const pr = d.repository?.pullRequest
      if (!pr) throw new AutoMergeRefused(`pull request #${number} not found`, false)
      return pr
    }
    // read before anything changes: the head, and for a ready pull request what GitHub waits for
    const pr = await read().catch(beforeAsking(false))
    if (pr.headRefOid !== head)
      throw new AutoMergeRefused(
        `the pull request is at ${pr.headRefOid.slice(0, 8)}, not ${head.slice(0, 8)}`,
        false,
      )
    let state = pr.mergeStateStatus
    const readied = pr.isDraft
    if (readied) {
      // a draft's state is DRAFT: GitHub works out what it waits for once the draft is ready
      const r = await this.api
        .graphql<{
          markPullRequestReadyForReview: { pullRequest: { mergeStateStatus: string } }
        }>(repo, READY, { id: pr.id })
        .catch(beforeAsking(false))
      state = r.markPullRequestReadyForReview.pullRequest.mergeStateStatus
      if (state === 'DRAFT' || state === 'UNKNOWN')
        state = await read().then(
          (p) => p.mergeStateStatus,
          () => state,
        )
    }
    if (NOTHING_TO_WAIT.has(state)) return { readied, enabled: false, state }
    try {
      await this.api.graphql(repo, ENABLE, { id: pr.id, head })
    } catch (e) {
      // the state was not known yet (UNKNOWN), and GitHub says it could merge at once
      const at = /\b(clean|unstable) status\b/i.exec((e as Error).message)?.[1]
      if (at) return { readied, enabled: false, state: at.toUpperCase() }
      // GitHub's answer is a refusal; not reached, it may have turned it on all the same
      if (answered(e)) throw new AutoMergeRefused((e as Error).message, readied)
      throw e
    }
    return { readied, enabled: true, state }
  }

  async disableAutoMerge(repo: string, number: number) {
    const pr = await this.api.call<{ node_id: string }>('GET', `/repos/${repo}/pulls/${number}`)
    await this.api.graphql(repo, DISABLE, { id: pr.node_id })
  }

  /**
   * What the token may do in a repository, for `tiller doctor`: reads only. `push` is the role
   * GitHub reports; whether a fine-grained token also carries the write permission is not
   * readable from the API and shows on the first push. `dependabot`: also whether its Dependabot
   * alerts are readable (`Dependabot alerts: read`), for a repository that takes work from them;
   * `codeScanning` the same for its code scanning alerts (`Code scanning alerts: read`).
   * `autoMerge` (a repository with `security.merge: auto`): whether it allows auto-merge, the
   * status checks `base` (else the default branch) requires, and whether the credential may
   * enable auto-merge.
   */
  async access(
    repo: string,
    opts: { dependabot?: boolean; codeScanning?: boolean; base?: string; autoMerge?: boolean } = {},
  ): Promise<{
    push: boolean
    ci: true | string
    dependabot?: true | string
    codeScanning?: true | string
    base?: true | string
    autoMerge?: AutoMergeAccess
  }> {
    const r = await this.api.call<{ default_branch: string; permissions?: { push?: boolean } }>(
      'GET',
      `/repos/${repo}`,
    )
    const head = await this.api.call<{ sha: string }>(
      'GET',
      `/repos/${repo}/commits/${encodeURIComponent(r.default_branch)}`,
    )
    const ci = await this.ci(repo, head.sha).then(
      () => true as const,
      (e: Error) => (/: (40\d) /.exec(e.message)?.[1] ?? e.message.slice(0, 80)) as string,
    )
    // an installation token says what the app may do; the repository's role answers for a person
    const perms = await this.api.auth.permissions?.(repo)
    const push = perms
      ? perms.contents === 'write' && perms.pull_requests === 'write'
      : r.permissions?.push === true
    // tiller.yaml `factory.repos.<repo>.base`: the branch tasks start from and PRs target
    const base =
      opts.base === undefined
        ? undefined
        : await this.api
            .call('GET', `/repos/${repo}/branches/${encodeURIComponent(opts.base)}`)
            .then(
              () => true as const,
              (e: Error) =>
                (/: 404 /.test(e.message)
                  ? 'missing'
                  : (/: (4\d\d) /.exec(e.message)?.[1] ?? e.message.slice(0, 80))) as string,
            )
    // an app says what it was granted; a person's token answers only by trying
    const readable = async (granted: string | undefined, label: string, path: string) =>
      perms
        ? granted === 'read' || granted === 'write'
          ? (true as const)
          : `the app has no ${label}: read`
        : await this.api.call('GET', path).then(
            () => true as const,
            (e: Error) => (/: (4\d\d) /.exec(e.message)?.[1] ?? e.message.slice(0, 80)) as string,
          )
    const dependabot = opts.dependabot
      ? await readable(
          perms?.vulnerability_alerts,
          'Dependabot alerts',
          `/repos/${repo}/dependabot/alerts?per_page=1`,
        )
      : undefined
    const codeScanning = opts.codeScanning
      ? await readable(
          perms?.security_events,
          'Code scanning alerts',
          `/repos/${repo}/code-scanning/alerts?per_page=1`,
        )
      : undefined
    const autoMerge = opts.autoMerge
      ? await this.autoMergeGate(repo, opts.base).then(
          (g): AutoMergeAccess => ({
            ...g,
            // marking ready and enabling auto-merge: the app's own grants, else the token's role
            may: perms
              ? perms.pull_requests === 'write' && perms.contents === 'write'
                ? true
                : `the app lacks ${[
                    perms.contents === 'write' ? '' : 'Contents: write',
                    perms.pull_requests === 'write' ? '' : 'Pull requests: write',
                  ]
                    .filter(Boolean)
                    .join(' and ')}`
              : push
                ? true
                : 'the token may not push to the repository',
          }),
          (e: Error) => ({
            branch: opts.base ?? r.default_branch,
            allowed: `the repository's settings were not read (${errorCode(e)})`,
            squash: `the repository's settings were not read (${errorCode(e)})`,
            required: `the branch's required checks were not read (${errorCode(e)})`,
            may: push ? (true as const) : 'the credential may not push to the repository',
          }),
        )
      : undefined
    return {
      push,
      ci,
      ...(autoMerge === undefined ? {} : { autoMerge }),
      ...(dependabot === undefined ? {} : { dependabot }),
      ...(codeScanning === undefined ? {} : { codeScanning }),
      ...(base === undefined ? {} : { base }),
    }
  }

  /** Check runs (GitHub Actions and other apps) and commit statuses (older CI services) together. */
  async ci(repo: string, sha: string): Promise<CiStatus> {
    // A token may be allowed to read one of the two and not the other (check runs need
    // "Checks", statuses "Commit statuses"): what it can read is used; none at all is an error.
    const denied: string[] = []
    const cut: string[] = []
    // both lists page (100 per page); a list longer than MAX_CI_PAGES pages is cut, and said so
    const read = async <T>(path: string, key: string): Promise<T[]> => {
      const out: T[] = []
      try {
        for (let page = 1; ; page++) {
          const r = await this.api.call<Record<string, unknown>>(
            'GET',
            `${path}?per_page=100&page=${page}`,
          )
          const batch = (Array.isArray(r[key]) ? r[key] : []) as T[]
          out.push(...batch)
          const total = typeof r.total_count === 'number' ? r.total_count : out.length
          if (batch.length < 100 || out.length >= total) break
          if (page === MAX_CI_PAGES) {
            cut.push(`${key}: ${out.length} of ${total} read`)
            break
          }
        }
      } catch (e) {
        if (!/: 40[34] /.test((e as Error).message)) throw e
        denied.push((e as Error).message.slice(0, 200))
        return []
      }
      return out
    }
    const [checkRuns, statuses] = await Promise.all([
      read<{
        id: number
        name: string
        status: string
        conclusion: string | null
        html_url: string | null
        app?: { slug?: string } | null
      }>(`/repos/${repo}/commits/${sha}/check-runs`, 'check_runs'),
      read<{ context: string; state: string; target_url: string | null }>(
        `/repos/${repo}/commits/${sha}/status`,
        'statuses',
      ),
    ])
    const runs = { check_runs: checkRuns }
    const combined = { statuses }
    if (denied.length === 2) throw new Error(`CI is not readable with this token: ${denied[0]}`)
    interface Check extends CiCheck {
      pending: boolean
      failed: boolean
      passed: boolean
    }
    const checks: Check[] = [
      ...runs.check_runs.map((r) => ({
        name: r.name,
        url: r.html_url,
        pending: r.status !== 'completed',
        failed: r.conclusion !== null && FAILED.has(r.conclusion),
        passed: r.status === 'completed' && r.conclusion !== null && PASSED.has(r.conclusion),
        // an Actions job and its check run share the id
        ...(r.app?.slug === 'github-actions' ? { job: r.id } : {}),
      })),
      ...combined.statuses.map((s) => ({
        name: s.context,
        url: s.target_url,
        pending: s.state === 'pending',
        failed: s.state === 'failure' || s.state === 'error',
        passed: s.state === 'success',
      })),
    ]
    const failing: CiCheck[] = checks
      .filter((c) => c.failed)
      .map((c) => ({ name: c.name, url: c.url, ...(c.job === undefined ? {} : { job: c.job }) }))
    return {
      // a failed check decides even while others still run
      state: !checks.length
        ? 'none'
        : failing.length
          ? 'failed'
          : checks.some((c) => c.pending)
            ? 'pending'
            : 'passed',
      failing,
      total: checks.length,
      passed: [...new Set(checks.filter((c) => c.passed).map((c) => c.name))],
      ...(denied.length || cut.length
        ? { partial: [...denied.map((d) => `not readable: ${d}`), ...cut].join('; ') }
        : {}),
    }
  }

  async ciLog(repo: string, check: CiCheck): Promise<string | null> {
    if (check.job === undefined) return null
    return this.api.text(`/repos/${repo}/actions/jobs/${check.job}/logs`).then(logTail, () => null)
  }

  async comments(repo: string, number: number): Promise<PrComment[]> {
    const map = (source: PrComment['source']) => (c: GitHubComment) => ({
      id: c.id,
      source,
      author: c.user?.login ?? '',
      association: c.author_association,
      body: c.body ?? '',
      ...(c.path ? { path: c.path, line: c.line ?? c.original_line ?? undefined } : {}),
      ...(isBot(c.user) ? { bot: true } : {}),
      ...(c.created_at ? { at: c.created_at } : {}),
    })
    const [conversation, inline] = await Promise.all([
      this.api.list<GitHubComment>(`/repos/${repo}/issues/${number}/comments`),
      this.api.list<GitHubComment>(`/repos/${repo}/pulls/${number}/comments`),
    ])
    const all = [...conversation.map(map('comment')), ...inline.map(map('review'))]
    // only commands are worth a call: who wrote any other comment does not matter
    const ask = new Set(
      all
        .filter((c) => c.association !== OWNER_ASSOCIATION && COMMAND.test(c.body))
        .map((c) => c.author)
        .filter(Boolean),
    )
    const may = new Map<string, boolean>()
    for (const user of ask) may.set(user, await this.mayPushLately(repo, user))
    return all.map((c) => (may.has(c.author) ? { ...c, mayPush: may.get(c.author) } : c))
  }

  async reviews(repo: string, number: number): Promise<PrReview[]> {
    const all = await this.api.list<{
      id: number
      user: { login: string; type?: string } | null
      state: string
      submitted_at?: string | null
    }>(`/repos/${repo}/pulls/${number}/reviews`)
    return all.map((r) => ({
      id: r.id,
      author: r.user?.login ?? '',
      bot: isBot(r.user),
      state: r.state,
      ...(r.submitted_at ? { at: r.submitted_at } : {}),
    }))
  }

  async autoMergeEvents(repo: string, number: number): Promise<AutoMergeEvent[]> {
    const [owner, name] = repo.split('/')
    type Node = {
      __typename: string
      createdAt?: string
      actor?: { __typename: string; login: string } | null
    }
    const d = await this.api.graphql<{
      repository: { pullRequest: { timelineItems: { nodes: (Node | null)[] } } | null } | null
    }>(repo, AUTO_MERGE_EVENTS, { owner, name, number })
    const pr = d.repository?.pullRequest
    if (!pr) throw new Error(`pull request #${number} not found`)
    const out: AutoMergeEvent[] = []
    for (const n of pr.timelineItems.nodes) {
      if (!n?.createdAt) continue
      const kind =
        n.__typename === 'AutoMergeEnabledEvent'
          ? 'enabled'
          : n.__typename === 'AutoMergeDisabledEvent'
            ? 'disabled'
            : undefined
      if (!kind) continue
      const actor = n.actor?.login ?? null
      out.push({
        kind,
        at: n.createdAt,
        actor,
        bot: n.actor?.__typename === 'Bot' || isBot(n.actor),
      })
    }
    return out
  }

  /** answers of `mayPush`, kept for a few minutes: every sync pass reads every comment again */
  private readonly pushers = new Map<string, { may: boolean; until: number }>()

  /**
   * `mayPush`, asked at most once in five minutes per person and repository. Only a "yes" is
   * kept: a "no" may be a call that failed, or a permission just granted.
   */
  private async mayPushLately(repo: string, user: string): Promise<boolean> {
    const key = `${repo} ${user}`
    const known = this.pushers.get(key)
    if (known && known.until > Date.now()) return known.may
    const may = await this.mayPush(repo, user)
    if (may) this.pushers.set(key, { may, until: Date.now() + 5 * 60_000 })
    else this.pushers.delete(key)
    return may
  }

  /** The person's permission on the repository allows a push (write, maintain, admin). */
  async mayPush(repo: string, user: string): Promise<boolean> {
    const r = await this.api
      .call<{ permission?: string }>(
        'GET',
        `/repos/${repo}/collaborators/${encodeURIComponent(user)}/permission`,
      )
      .catch(() => ({ permission: undefined }))
    return r.permission === 'admin' || r.permission === 'write' || r.permission === 'maintain'
  }

  async comment(repo: string, number: number, body: string) {
    await this.api.call('POST', `/repos/${repo}/issues/${number}/comments`, { body })
  }

  async close(repo: string, number: number) {
    await this.api.call('PATCH', `/repos/${repo}/pulls/${number}`, { state: 'closed' })
  }

  async acknowledge(repo: string, comment: PrComment) {
    const kind = comment.source === 'review' ? 'pulls' : 'issues'
    await this.api.call('POST', `/repos/${repo}/${kind}/comments/${comment.id}/reactions`, {
      content: 'eyes',
    })
  }
}

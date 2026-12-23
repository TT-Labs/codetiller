import { UserError } from '../util/errors.js'
import { runIdFor } from '../util/ids.js'
import { git } from '../workspace/git.js'
import {
  autoMergeStep,
  confirmedEvent,
  disabledEvent,
  enabledAt,
  enabledEvent,
  enablingEvent,
  humanEvent,
  humanOffEvent,
  humanOnPr,
  leftComment,
  leftEvent,
  MAX_UNREACHED,
  notEnabledEvent,
  refusedEvent,
  settled,
  unreachableEvent,
  unreachedAt,
  unreachedEvent,
  waitEvent,
} from './auto-merge.js'
import {
  AUTO_QUEUE_SOURCES,
  AUTO_QUEUED,
  autoQueuedEvent,
  endedBeforeEvent,
  limitSaid,
  overLimitEvent,
} from './auto-queue.js'
import type { FactoryBase } from './base.js'
import { mergeBase, OpenUpdateError } from './base-merge.js'
import { branchWords } from './branches.js'
import type { FileChange } from './bump-diff.js'
import { codeScanningTask, wanted } from './code-scanning.js'
import type { Delivery } from './delivery.js'
import { alertTask, groupAlerts, groupKey } from './dependabot.js'
import {
  type CreateWorkItem,
  type FactoryDeps,
  type Intake,
  NotCreated,
  type PrSync,
} from './deps.js'
import { feedbackMessage } from './feedback.js'
import {
  AutoMergeRefused,
  type AutoMergeResult,
  AutoMergeUnreached,
  type CiStatus,
  type PrComment,
  type PrStatus,
} from './forge.js'
import { forgeSafe } from './forge-text.js'
import type { WorkItems } from './items.js'
import {
  ciForDecision,
  type MergeDecision,
  type MergeInput,
  mergeDecision,
  mergeDecisionText,
} from './merge-decision.js'
import { brokenMergeMessage, checks, ciMessage, conflictMessage } from './messages.js'
import {
  type AutoMergeCause,
  CLOSABLE,
  isOneOf,
  NOT_STARTED,
  QUEUEABLE,
  type Said,
  saysTheSame,
  UPDATABLE,
  type Via,
  type WorkItem,
  type WorkState,
} from './model.js'
import { exists } from './paths.js'
import type { PrSyncState } from './pulls.js'
import type { TaskRepo } from './repo.js'
import type { Project } from './tracker.js'
import { acceptChecks, acceptRemoved } from './verify.js'

/** is `path` a file (a blob) of the commit `base` in the clone `cache` */
const isFile = (cache: string, base: string, path: string) =>
  git(cache, 'cat-file', '-t', `${base}:${path}`).then(
    (t) => t.trim() === 'blob',
    () => false,
  )

/** why the factory's auto-merge is turned off when a run is queued: the run may push another head */
const RUN_QUEUED = 'a run of the task is queued; the head it pushes is decided anew'

/** the last line of an issue `create_task` of an MCP client opens */
export const OPENED_THROUGH_MCP = '_Opened through MCP (`create_task`) by the codetiller factory._'

/** A task in none of these is open: one at a time per package of a repository. */
const ENDED: readonly WorkState[] = ['COMPLETED', 'CANCELLED', 'FAILED']
/** Ended and changed nothing: its alerts, still open, come in again as a new task. */
const ENDED_WITHOUT_CHANGE: readonly WorkState[] = ['CANCELLED', 'FAILED']

/** The tracker and the forge: issues in, pull request feedback and CI in, the base branch into a task's branch. */
export class Sync {
  private readonly deps: FactoryDeps
  private readonly items: WorkItems

  private importing: Promise<Intake> | undefined
  /** issues being opened for an MCP client ({@link openIssue}): an import waits for them */
  private readonly opening = new Set<Promise<unknown>>()
  private syncing: Promise<PrSync> | undefined
  /** when the tracker / forge was last polled and what went wrong (for the status view) */
  lastIntake: { at: string; errors: string[] } | undefined
  lastSync: { at: string; errors: string[] } | undefined

  constructor(
    private readonly base: FactoryBase,
    private readonly delivery: Delivery,
    private readonly create: (input: CreateWorkItem) => Promise<WorkItem>,
  ) {
    this.deps = base.deps
    this.items = base.items
  }

  /**
   * Intake: labelled tracker issues become IMPORTED items, once each, and so do the open
   * Dependabot alerts of repositories with `security.sources: [dependabot]` and the open code
   * scanning alerts of those with `security.sources: [code-scanning]`. An issue is never
   * queued by importing it: a human does that. A task from alerts is queued by the factory when
   * the repository has `security.queue: auto` and is within its daily limits
   * ({@link autoQueue}). One failing project doesn't block the others. `via`: `mcp` = an MCP
   * client asked for it; the tasks it creates say so on their timeline. A call while an import
   * is under way joins that one, and its tasks carry that one's mark.
   */
  importIssues(via?: Via): Promise<Intake> {
    this.importing ??= this.doImport(via).finally(() => {
      this.importing = undefined
    })
    return this.importing
  }

  /**
   * `create_task` of an MCP client with tiller.yaml `server.mcp.create_task: issue`: opens an
   * issue in the repository's tracker with `title`, `body` (and a last line that says it came
   * through MCP) and the repository's label, and imports it at once, as intake would. Refused,
   * with what to do, when the repository has no label or the tracker cannot open issues. Never
   * at the same time as an import, so the issue is not imported twice.
   */
  openIssue(input: {
    title: string
    body: string
    repo: string
    person?: string
    via?: Via
  }): Promise<WorkItem> {
    // the IIFE reads `importing` before its first await: an import that starts later waits here
    const run = (async () => {
      await this.importing?.catch(() => undefined)
      return this.doOpenIssue(input)
    })()
    this.opening.add(run)
    void run
      .catch(() => undefined)
      .finally(() => {
        this.opening.delete(run)
      })
    return run
  }

  private async doOpenIssue(input: {
    title: string
    body: string
    repo: string
    person?: string
    via?: Via
  }): Promise<WorkItem> {
    const { tracker } = this.deps
    const local =
      'or set tiller.yaml server.mcp.create_task: local to create tasks without an issue'
    if (!tracker?.open)
      throw new UserError(
        `no tracker that can open issues is configured (a GitHub token), ${local}`,
      )
    const p = this.base.repos.projects().find((o) => o.repo === input.repo)
    const known = this.base.repos.repoDefaults(input.repo)
    if (!p || !known)
      throw new UserError(
        `${input.repo} has no issue label, so its issues are not imported: set one with \`tiller repo add ${input.repo} --label tiller\`, ${local}`,
      )
    const title = input.title.trim()
    if (!title) throw new UserError('title is required')
    // the client's text is posted under the factory's identity: no mention notifies anyone, no
    // image is fetched, no reference closes another issue. A title is plain text to the tracker;
    // where it becomes a pull request title or a commit subject it is made inert there (naming)
    const body = (text: string) => `${text}\n\n---\n${OPENED_THROUGH_MCP}`
    const issue = await tracker.open(input.repo, {
      title,
      body: body(forgeSafe(input.body.trim())),
      labels: [p.label],
    })
    this.base.log(`opened ${input.repo}#${issue.number} for an MCP client`)
    const had = this.items.byExternalUrl(issue.url)
    if (had) return had
    try {
      const item = await this.create({
        title: issue.title,
        // the agent reads what the client wrote, not the posted text with its invisible breaks
        // (a package name such as `@scope/name` must be the name)
        body: body(input.body.trim()),
        repo: input.repo,
        dataset: known.profile,
        config: known.config,
        source: 'github',
        external_url: issue.url,
        person: input.person,
        via: input.via,
      })
      this.base.log(`${item.id}: imported ${input.repo}#${issue.number}`)
      return item
    } catch (e) {
      // the issue is there with the label: the next intake tries again
      throw new UserError(
        `opened ${issue.url}, but its task was not created: ${(e as Error).message}. The next import of issues tries again`,
      )
    }
  }

  private async doImport(via?: Via): Promise<Intake> {
    // an issue being opened for an MCP client is imported there, not twice
    await Promise.allSettled([...this.opening])
    const { tracker } = this.deps
    const projects = this.base.repos.projects()
    const dependabot = tracker?.dependabot ? this.base.repos.sourceProjects('dependabot') : []
    const scanning = tracker?.codeScanning ? this.base.repos.sourceProjects('code-scanning') : []
    // each repository once, whichever of the two it takes work from
    const alerting = [...dependabot, ...scanning].filter(
      (p, i, all) => all.findIndex((o) => o.repo === p.repo) === i,
    )
    if (!tracker || (!projects.length && !alerting.length))
      throw new UserError(
        'no tracker configured (a token, and a repository added with `tiller repo add`)',
      )
    const out: Intake = { created: [], closed: [], queued: [], errors: [] }
    for (const p of projects) {
      try {
        for (const issue of await tracker.ready(p.repo, p.label)) {
          if (this.items.byExternalUrl(issue.url)) continue
          const item = await this.create({
            title: issue.title,
            body: issue.body,
            repo: p.repo,
            dataset: p.profile,
            config: p.config,
            source: 'github',
            external_url: issue.url,
            via,
          })
          this.base.log(`${item.id}: imported ${p.repo}#${issue.number}`)
          out.created.push(item)
        }
      } catch (e) {
        out.errors.push(`${p.repo}: ${(e as Error).message}`)
        this.base.log(`intake ${p.repo}: ${(e as Error).message}`)
      }
    }
    for (const p of alerting) {
      const sources: { source: string; what: string; run: () => Promise<void> }[] = []
      if (dependabot.some((d) => d.repo === p.repo))
        sources.push({
          source: 'dependabot',
          what: 'Dependabot alerts',
          run: () => this.importAlerts(p, out, via),
        })
      if (scanning.some((d) => d.repo === p.repo))
        sources.push({
          source: 'code-scanning',
          what: 'Code scanning alerts',
          run: () => this.importCodeScanning(p, out, via),
        })
      const read = new Set<string>()
      for (const { source, what, run } of sources)
        try {
          await run()
          read.add(source)
        } catch (e) {
          out.errors.push(`${p.repo}: ${what}: ${(e as Error).message}`)
          this.base.log(`intake ${p.repo}: ${what}: ${(e as Error).message}`)
        }
      // once per repository, after every source of it. Only the tasks of a source read this
      // pass: an unread one's fixed or dismissed alerts have not cancelled their tasks yet
      if (read.size) this.autoQueue(p.repo, read, out)
    }
    this.lastIntake = { at: new Date().toISOString(), errors: out.errors }
    return out
  }

  /**
   * The open Dependabot alerts of one repository; one open task per package (and ecosystem) at a
   * time, whichever manifests and lockfiles its alerts name, so no two pull requests edit the
   * same lockfile. A task from when alerts were grouped by manifest too is matched the same way.
   * - An alert in no task, or only in tasks that were cancelled or failed, is new.
   * - New alerts join the open task of their package while it is only imported (its
   *   text is made again). While that task is queued, running or in review they wait: they come
   *   in once it has ended, as a task of their own if they are still open then.
   * - Otherwise the new alerts of a package become one task.
   * - A task that has not run yet and whose alerts are all fixed or dismissed is cancelled.
   */
  private async importAlerts(
    p: Pick<Project, 'repo' | 'profile' | 'config'>,
    out: Intake,
    via?: Via,
  ) {
    const source = 'dependabot'
    const api = this.deps.tracker?.dependabot
    if (!api) return
    const { alerts, problems } = await api.open(p.repo)
    for (const m of problems) {
      out.errors.push(`${p.repo}: ${m}`)
      this.base.log(`intake ${p.repo}: ${m}`)
    }
    const stateOf = (id: string) => this.items.get(id)?.state
    const isIn = (id: string, states: readonly WorkState[]) => {
      const state = stateOf(id)
      return state !== undefined && states.includes(state)
    }
    const known = this.items.alerts.of(p.repo, source)
    // an alert whose tasks all ended without a change (cancelled, failed) may come in again
    const seen = new Set(
      known.filter((r) => !isIn(r.item_id, ENDED_WITHOUT_CHANGE)).map((r) => r.number),
    )
    for (const g of groupAlerts(alerts.filter((a) => !seen.has(a.number)))) {
      const key = groupKey(g)
      const numbers = g.alerts.map((a) => a.number).join(', ')
      const open = known.find(
        (r) => groupKey(r) === key && stateOf(r.item_id) !== undefined && !isIn(r.item_id, ENDED),
      )
      if (open && stateOf(open.item_id) !== 'IMPORTED') continue
      if (open) {
        // still only imported: nobody has queued it with the text it has now
        const id = open.item_id
        const had = new Set(this.items.alerts.forItem(id).map((r) => r.number))
        // the task's alerts and the new ones, with every manifest and lockfile they name
        const [all = g] = groupAlerts(
          alerts.filter((a) => groupKey(a) === key && (had.has(a.number) || g.alerts.includes(a))),
        )
        this.items.store.db.transaction(() => {
          this.items.alerts.add(id, p.repo, source, g.alerts)
          this.items.setBody(id, alertTask(all).body)
          this.items.event(id, 'factory', 'state', `Dependabot alert ${numbers} added to this task`)
        })()
        this.base.log(`${id}: Dependabot alert ${numbers} of ${p.repo} added`)
        continue
      }
      const { title, body } = alertTask(g)
      const item = await this.create({
        title,
        body,
        repo: p.repo,
        dataset: p.profile,
        config: p.config,
        source,
        external_url: g.alerts[0]?.url ?? undefined,
        via,
        // with the task or not at all: a task without its alerts would be imported again
        record: (created) => this.items.alerts.add(created.id, p.repo, source, g.alerts),
      })
      this.base.log(`${item.id}: imported Dependabot alert ${numbers} of ${p.repo}`)
      out.created.push(item)
    }

    // Read after the joins above: an alert that just joined a task keeps it.
    await this.cancelGone(
      p.repo,
      source,
      'Dependabot alert',
      new Set(alerts.map((a) => a.number)),
      (n) => api.state(p.repo, n),
      out,
    )
  }

  /**
   * The open code scanning alerts of one repository from a tool of
   * `security.code_scanning_tools`, at `security.min_severity` or above: one task per alert, once.
   * An alert in no task, or only in tasks that were cancelled or failed, becomes a task. A task
   * that has not run yet and whose alert is fixed, dismissed or closed is cancelled.
   */
  private async importCodeScanning(
    p: Pick<Project, 'repo' | 'profile' | 'config'>,
    out: Intake,
    via?: Via,
  ) {
    const source = 'code-scanning'
    const api = this.deps.tracker?.codeScanning
    if (!api) return
    const security = this.base.repos.security(p.repo)
    const { alerts, problems } = await api.open(p.repo, security.code_scanning_tools)
    const problem = (m: string) => {
      out.errors.push(`${p.repo}: ${m}`)
      this.base.log(`intake ${p.repo}: ${m}`)
    }
    for (const m of problems) problem(m)
    const known = this.items.alerts.of(p.repo, source)
    // an alert whose tasks all ended without a change (cancelled, failed) may come in again
    const seen = new Set(
      known
        .filter((r) => {
          const state = this.items.get(r.item_id)?.state
          return state === undefined || !ENDED_WITHOUT_CHANGE.includes(state)
        })
        .map((r) => r.number),
    )
    const taken = alerts.filter((a) => wanted(a, security))
    for (const a of taken) {
      if (seen.has(a.number)) continue
      const { title, body } = codeScanningTask(a)
      let item: WorkItem
      try {
        item = await this.create({
          title,
          body,
          repo: p.repo,
          dataset: p.profile,
          config: p.config,
          source,
          external_url: a.url ?? undefined,
          via,
          // the path is the uploader's word: only a file of the repository at the task's base
          check: async (cache, base) =>
            (await isFile(cache, base, a.path))
              ? undefined
              : `Code scanning alert ${a.number} is not imported: its path is not a file of the repository at ${base.slice(0, 8)}`,
          // with the task or not at all: a task without its alert would be imported again
          record: (created) =>
            this.items.alerts.add(created.id, p.repo, source, [
              { number: a.number, ecosystem: a.tool, package: a.rule, manifest: a.path },
            ]),
        })
      } catch (e) {
        if (!(e instanceof NotCreated)) throw e
        problem(e.message)
        continue
      }
      this.base.log(`${item.id}: imported code scanning alert ${a.number} of ${p.repo}`)
      out.created.push(item)
    }
    // an open alert of a tool or severity no longer taken is still open: its task stays
    await this.cancelGone(
      p.repo,
      source,
      'Code scanning alert',
      new Set(alerts.map((a) => a.number)),
      (n) => api.state(p.repo, n),
      out,
    )
  }

  /**
   * A task of `source` whose alerts are all gone from the `open` ones and that has not run yet:
   * each alert asked one by one, and when none is open any more, the task is cancelled.
   */
  private async cancelGone(
    repo: string,
    source: string,
    label: string,
    open: Set<number>,
    stateOf: (n: number) => Promise<string>,
    out: Intake,
  ) {
    const byItem = new Map<string, number[]>()
    for (const r of this.items.alerts.of(repo, source))
      byItem.set(r.item_id, [...(byItem.get(r.item_id) ?? []), r.number])
    for (const [id, nums] of byItem) {
      if (nums.some((n) => open.has(n))) continue
      const state = this.items.get(id)?.state
      if (state === undefined || !isOneOf(NOT_STARTED, state) || this.items.runs(id).length)
        continue
      try {
        const states: [number, string][] = []
        for (const n of nums) states.push([n, await stateOf(n)])
        if (states.some(([, s]) => s === 'open')) continue
        const why = states.map(([n, s]) => `${n} ${s.replace('_', ' ')}`).join(', ')
        // the asking took a while: only a task that still has not run is cancelled
        const cancelled = this.items.moves.cancelUnrun(id, {
          moved: () => {
            this.items.event(id, 'factory', 'state', `${label} ${why} → CANCELLED`)
          },
          missed: () => {},
        })
        if (!cancelled) continue
        this.base.log(`${id}: ${label} ${why} → CANCELLED`)
        out.closed.push(id)
        // a part queued behind this one may start now
        this.base.kick()
      } catch (e) {
        out.errors.push(`${repo}: ${id}: ${(e as Error).message}`)
      }
    }
  }

  /**
   * `security.queue: auto`: the repository's IMPORTED tasks from a structured source (never from
   * issues) whose alerts were `read` this pass (so their fixed ones cancelled them) are queued without a human, oldest first, while the repository is within
   * `max_per_day` and `max_cost_usd_per_day` for the UTC day. The preflight runs as for any
   * other queued task. A task that is not queued stays IMPORTED and its timeline says why, once
   * per reason (and day): over a limit it is queued on a later pass, once the limit allows. A task
   * whose alerts were in a task that failed or was cancelled is left to a human, and so is a task
   * that has run before: the factory never queues work again that ended without a change.
   */
  private autoQueue(repo: string, read: ReadonlySet<string>, out: Intake) {
    const security = this.base.repos.security(repo)
    if (security.queue !== 'auto') return
    const day = this.base.securityDay.today()
    const tasks = this.items
      .list()
      .filter(
        (i) =>
          i.repo === repo &&
          i.state === 'IMPORTED' &&
          AUTO_QUEUE_SOURCES.includes(i.source) &&
          read.has(i.source),
      )
      .sort(
        (a, b) =>
          a.created_at.localeCompare(b.created_at) ||
          a.id.localeCompare(b.id, undefined, { numeric: true }),
      )
    for (const item of tasks) {
      const id = item.id
      if (this.items.runs(id).length) continue
      const before = this.items.alerts.endedBefore(id)
      if (before.length) {
        const ended = [...new Set(before.map((r) => r.item_id))].map((t) => {
          const nums = before.filter((r) => r.item_id === t).map((r) => r.number)
          return `${nums.length > 1 ? 'alerts' : 'alert'} ${nums.join(', ')} in ${t} (${before.find((r) => r.item_id === t)?.state})`
        })
        this.notQueued(id, endedBeforeEvent(ended))
        continue
      }
      const queued = this.items.store.db.transaction(() => {
        const limit = this.base.securityDay.limitReached(repo, security, day)
        if (limit) return limit
        const entry = { by: 'factory', ...autoQueuedEvent(repo) } as const
        return this.items.moves.queue(id, ['IMPORTED'], entry, { missed: () => {} })
      })()
      if (typeof queued === 'object') {
        // once per limit and day: the amount it names grows during the day
        if (!limitSaid(this.items.events(id), queued.setting, day))
          this.notQueued(id, overLimitEvent(repo, queued))
        continue
      }
      if (!queued) continue
      this.base.log(`${id}: ${AUTO_QUEUED} (${repo} security.queue: auto)`)
      out.queued.push(id)
      this.base.kick()
    }
  }

  /** why the factory did not queue a task, on its timeline once (the same reason never twice) */
  private notQueued(id: string, said: Said<'not_auto_queued'>) {
    if (this.items.events(id).some((e) => saysTheSame(e, said))) return
    this.items.say(id, 'state', said)
    this.base.log(`${id}: ${said.text}`)
  }

  /**
   * PR feedback. A `/tiller …` comment from a maintainer on a task's PR is the human
   * queuing a run with that message, each comment once. A merged PR completes the task, a closed
   * one cancels it. One failing PR doesn't block the others.
   */
  syncPrs(): Promise<PrSync> {
    this.syncing ??= this.doSync().finally(() => {
      this.syncing = undefined
    })
    return this.syncing
  }

  private async doSync(): Promise<PrSync> {
    const { forge } = this.deps
    if (!forge) throw new UserError('no forge configured (TILLER_GITHUB_TOKEN)')
    const out: PrSync = { queued: [], closed: [], errors: [] }
    const heads = new Map<string, string>()
    for (const { item: listed, pr } of this.items.pulls.open()) {
      // as it is now: the list was read before the tasks ahead of this one took their time
      const item = this.items.get(listed.id) ?? listed
      // a running item is picked up on the next pass: its comments stay unseen until then
      if (item.state === 'RUNNING') continue
      try {
        const status = await forge.status(item.repo, pr.number)
        if (status.state === 'closed') {
          const what = status.merged ? 'merged' : 'closed without merge'
          const text = `PR #${pr.number} ${what}`
          const { moves } = this.items
          const closed = status.merged
            ? moves.complete(item.id, {
                moved: () => {
                  const said = { text: `${text} → COMPLETED`, cause: 'completed' } as const
                  this.items.say(item.id, 'pr', said)
                },
                missed: () => {},
              })
            : moves.cancel(item.id, CLOSABLE, {
                moved: () => {
                  this.items.event(item.id, 'factory', 'pr', `${text} → CANCELLED`)
                },
                missed: () => {},
              })
          if (closed) {
            this.base.log(`${item.id}: PR #${pr.number} ${what}`)
            out.closed.push(item.id)
            // a part queued behind this one may start now
            this.base.kick()
          }
          continue
        }
        // behind = the branch the PR targets is no longer the commit this branch started from or
        // last merged; conflict = the forge can no longer merge it
        // a failed fetch must not keep the human's comments from being read
        const branch = this.base.branches.branchOf(item)
        const head = await this.targetHead(item.repo, branch, heads).catch(() => undefined)
        const before = this.items.pulls.state(item.id)?.sync
        const sync: PrSyncState | undefined = status.conflict
          ? 'conflict'
          : head === undefined
            ? undefined
            : head !== item.base_commit
              ? 'behind'
              : 'current'
        if (sync) this.items.pulls.setState(item.id, sync)
        if (sync === 'conflict' && before !== 'conflict')
          this.items.say(item.id, 'pr', {
            text: `PR #${pr.number} conflicts with ${branchWords(branch)}: update the task to resolve it`,
            cause: 'pr_conflict',
          })
        // what the repository's own CI says about the commit on the PR; a failure can go back
        // to the agent (on its own with `ci.fix: auto`, else when a human asks)
        const { failed, ci } = await this.syncCi(item, pr.number, status.head)
        // security.merge: auto: a decision to merge becomes GitHub's auto-merge, never a merge;
        // without a reading only what needs none (a moved head, a switch-off on GitHub)
        let read: Promise<PrComment[]> | undefined
        const comments = () => {
          read ??= forge.comments(item.repo, pr.number)
          return read
        }
        await this.autoMerge(item, pr.number, status, ci, comments)
        if (failed && (this.deps.ci?.fix ?? 'ask') === 'auto') {
          const sent = await this.fixCi(item.id, 'factory').catch((e: Error) => {
            this.base.log(`${item.id}: CI failure not sent to the agent: ${e.message}`)
            return false
          })
          if (sent) {
            if (!out.queued.includes(item.id)) out.queued.push(item.id)
            continue
          }
        }
        for (const comment of await comments()) {
          const message = feedbackMessage(comment)
          if (!message || this.items.pulls.feedbackSeen(item.id, comment.source, comment.id))
            continue
          const ciCommand = /^(fix\s+)?ci\b[.!]?\s*(—.*)?$/is.test(message)
          const updateCommand = /^update\b[.!]?\s*(—.*)?$/is.test(message)
          // A queued task (waiting for its run, or held back by the model API's rate limit) cannot
          // take these: the command stays unseen, and so do the comments after it, until a pass
          // finds the task out of the queue. Its state now, not as the pass found it: it may have
          // been queued, or its run started, while the forge was asked.
          const now = this.items.get(item.id)?.state
          if ((ciCommand || updateCommand) && (now === 'QUEUED' || now === 'RUNNING')) break
          // `/tiller ci`: hand the failing CI checks to the agent
          if (ciCommand) {
            this.items.pulls.recordFeedback(item.id, comment.source, comment.id)
            await forge.acknowledge(item.repo, comment).catch(() => {})
            const sent = await this.fixCi(item.id, 'human').catch(async (e: Error) => {
              // a refusal is the commenter's to hear, on the PR, not a sync error
              if (!(e instanceof UserError)) throw e
              // on the pull request there is no sync to run first
              const why =
                e instanceof CiNotFailedError
                  ? "CI has not failed on this pull request's latest commit"
                  : e.message
              await this.delivery.reply(
                item,
                pr.number,
                `**CI not sent to the agent:** ${why}.\n\n— codetiller · ${item.id}`,
                undefined,
              )
              this.items.event(item.id, 'factory', 'state', `/tiller ci refused: ${why}`)
              return false
            })
            this.base.log(
              `${item.id}: /tiller ci from ${comment.author}${sent ? '' : ' → refused'}`,
            )
            if (sent && !out.queued.includes(item.id)) out.queued.push(item.id)
            break
          }
          // `/tiller update`: bring the base branch in, resolve what collides
          if (updateCommand) {
            this.items.pulls.recordFeedback(item.id, comment.source, comment.id)
            await forge.acknowledge(item.repo, comment).catch(() => {})
            const updated = await this.update(item.id).catch(async (e: Error) => {
              // a refusal is the commenter's to hear, on the PR, not a sync error
              if (!(e instanceof UserError)) throw e
              const why =
                e instanceof OpenUpdateError
                  ? 'an earlier update is still open: its conflicts are not resolved yet. Comment `/tiller` to have the agent finish it, then `/tiller update` again for what the base branch got since.'
                  : `${e.message}.`
              await this.delivery.reply(
                item,
                pr.number,
                `**Update refused:** ${why}\n\n— codetiller · ${item.id}`,
                undefined,
              )
              this.items.event(item.id, 'factory', 'state', `update refused: ${e.message}`)
              return undefined
            })
            const result = updated?.result ?? 'refused'
            this.base.log(`${item.id}: /tiller update from ${comment.author} → ${result}`)
            if (updated && result !== 'current' && !out.queued.includes(item.id))
              out.queued.push(item.id)
            break
          }
          if (!this.takeFeedback(item.id, comment, message)) break
          this.base.log(`${item.id}: /tiller from ${comment.author} on PR #${pr.number}`)
          if (!out.queued.includes(item.id)) out.queued.push(item.id)
          // best effort: the run is queued whether or not the reaction lands
          await forge.acknowledge(item.repo, comment).catch(() => {})
        }
      } catch (e) {
        out.errors.push(`${item.id}: ${(e as Error).message}`)
        this.base.log(`pr sync ${item.id}: ${(e as Error).message}`)
      }
    }
    if (out.queued.length) this.base.kick()
    this.lastSync = { at: new Date().toISOString(), errors: out.errors }
    return out
  }

  /** set when the forge token turned out to lack permission to read CI: not asked again */
  private ciUnreadable: string | undefined

  /**
   * Read the repository's CI for the commit on the PR and remember it; a change goes on the
   * timeline. `failed` when CI failed on a commit whose failure has not been handed to the
   * agent (never with `ci.fix: off`); `ci` = the reading, when there is one. With `ci.fix: off`
   * CI is read only for a task whose merge `security.merge: auto` decides.
   */
  private async syncCi(
    item: WorkItem,
    number: number,
    head: string | undefined,
  ): Promise<{ failed: boolean; ci?: CiStatus }> {
    const { forge } = this.deps
    // `ci.fix: off` sends nothing to the agent; CI is still read where it decides a merge
    const off = this.deps.ci?.fix === 'off'
    if (!forge?.ci || !head || this.ciUnreadable || (off && !this.decidesMerge(item)))
      return { failed: false }
    let ci: CiStatus
    try {
      ci = await forge.ci(item.repo, head)
    } catch (e) {
      // A token without permission to read CI must not stop the rest of the sync (the PR's
      // comments are read right after this): said once, then CI is left alone in this process.
      if (/not readable with this token/.test((e as Error).message)) {
        this.ciUnreadable = (e as Error).message
        this.base.log(
          `CI is not followed: the GitHub token may not read check runs or commit statuses (it needs Checks: read and Commit statuses: read; Actions: read for job logs)`,
        )
      } else this.base.log(`${item.id}: CI not read: ${(e as Error).message}`)
      return { failed: false }
    }
    const before = this.items.pulls.ci(item.id)
    this.items.pulls.setCi(item.id, { head, state: ci.state, failing: ci.failing, total: ci.total })
    if (before?.head !== head || before.state !== ci.state) {
      const at = head.slice(0, 7)
      if (ci.state === 'failed')
        this.items.event(
          item.id,
          'factory',
          'pr',
          `CI failed on PR #${number} at ${at}: ${ci.failing.map((c) => c.name).join(', ')}`,
        )
      else if (ci.state === 'passed')
        this.items.event(item.id, 'factory', 'pr', `CI passed on PR #${number} at ${at}`)
      if (ci.state === 'failed' || ci.state === 'passed') await this.decideMerge(item, head, ci)
    }
    return {
      failed: !off && ci.state === 'failed' && this.items.pulls.ci(item.id)?.sent_head !== head,
      ci,
    }
  }

  /** `security.merge: auto` decides on this task's pull request */
  private decidesMerge(item: WorkItem): boolean {
    return (
      this.base.repos.security(item.repo).merge === 'auto' &&
      (item.source === 'dependabot' || item.source === 'code-scanning')
    )
  }

  /**
   * With `security.merge: auto`, once CI settled on the PR's head: whether a security task's PR
   * may merge without a human (`merge-decision.ts`), on the timeline; with `merge: manual`
   * nothing is written. A decision that cannot be made is a log line, never a stop of the sync.
   * Written only when CI on the head changes: the timeline is a record, not the state to act on;
   * {@link autoMerge} computes the decision again.
   */
  private async decideMerge(item: WorkItem, head: string, live: CiStatus) {
    try {
      const d = await this.decisionFor(item, head, live)
      if (d) this.items.event(item.id, 'factory', 'pr', mergeDecisionText(d))
    } catch (e) {
      this.base.log(`${item.id}: merge decision not made: ${(e as Error).message}`)
    }
  }

  /** the merge decision on `head` from what is stored now and CI as read; undefined = none to make */
  private async decisionFor(
    item: WorkItem,
    head: string,
    live: CiStatus,
  ): Promise<MergeDecision | undefined> {
    if (!this.decidesMerge(item)) return undefined
    const settings = this.base.repos.security(item.repo)
    const verdict =
      this.items.events(item.id).findLast((e) => e.kind === 'verification' && e.actor === 'factory')
        ?.verdict ?? null
    const review = this.items.pulls.review(item.id)
    return mergeDecision({
      repo: item.repo,
      settings,
      source: item.source,
      head,
      verdict,
      ci: ciForDecision(live),
      review: review?.head === head ? review.verdict : null,
      ...this.unreadFor(item, head),
      ...(await this.deepFor(item, head)),
      ...(await this.provenFor(item, head)),
      changes: await this.changesOf(item, head).catch(() => null),
      alerts: this.items.alerts.forItem(item.id),
    })
  }

  /**
   * The proven findings open at `head` (`Delivery.provenOpen`): a reader's test that failed on
   * the branch and has not passed since holds the merge back, whatever the agent said of it; with
   * `review.prove_after_fix` off, only one a reading of `head` itself proved.
   */
  private async provenFor(item: WorkItem, head: string): Promise<Pick<MergeInput, 'proven'>> {
    const proven = await this.delivery.provenOpen(item, head)
    return proven ? { proven } : {}
  }

  /**
   * Why no reader read `head`, when a setting left it unread after the pull request opened
   * (`review.after_pr_budget_usd`, `review.skip_base_update_readings`; `Delivery.unreadBy`): the
   * decision's `review` step names the setting instead of a reading that is merely missing.
   */
  private unreadFor(item: WorkItem, head: string): Pick<MergeInput, 'unread'> {
    const unread = this.delivery.unreadBy(item, head)
    return unread ? { unread } : {}
  }

  /**
   * The deep reader's part of the merge decision, worked out again from the change at `head`: a
   * head that touches a path of `review.deep` needs the deep reader's reading of that head; one
   * that does not, none. With the reader switched off (`review.enabled: false`) no deep reading
   * will come: `off`, and a human decides. When it cannot be told, a human decides (fails closed).
   */
  private async deepFor(item: WorkItem, head: string): Promise<Pick<MergeInput, 'deep'>> {
    let needed: { paths: string[]; off: boolean }
    try {
      needed = await this.delivery.deepNeeded(item, head)
    } catch {
      return { deep: 'unknown' }
    }
    if (!needed.paths.length) return {}
    if (needed.off) return { deep: 'off' }
    const read = this.items.pulls.review(item.id, 'deep')
    return { deep: read?.head === head ? read.verdict : null }
  }

  /**
   * Act on the merge decision (`auto-merge.ts`). Every pass, with or without a CI reading and
   * whatever `security.merge` says now: auto-merge the factory turned on is turned off once the
   * head moved, a run is queued, or the setting is no longer `auto`, and auto-merge someone
   * turned off on GitHub is recorded, after which the factory never turns it on again on that pull
   * request. A human on the pull request (a comment or review by a person, a head the factory did
   * not push) takes the task over: the factory's auto-merge is turned off, once, and never turned
   * on again for the task. With `security.merge: auto` and this pass's CI reading
   * (`live`), the decision is computed again: auto-merge the factory turned on is turned off when
   * it no longer says `merge`; on a PR_OPEN task where it says `merge`, once the repository allows
   * auto-merge and squash merges and the PR's base branch requires status checks that all passed
   * on the head, the draft is marked ready and GitHub's auto-merge is turned on for that head, or,
   * when GitHub could merge it at once, left to a human with one comment. The factory never
   * merges. Auto-merge a human turned on is left alone. Errors are log lines, never a stop of
   * the sync. `comments` reads the PR's comments (once per pass).
   */
  private async autoMerge(
    item: WorkItem,
    number: number,
    status: PrStatus,
    live: CiStatus | undefined,
    comments: () => Promise<PrComment[]>,
  ) {
    const { forge } = this.deps
    const head = status.head
    if (!forge?.autoMergeGate || !forge.enableAutoMerge || !forge.disableAutoMerge || !head) return
    // what the factory turned on is kept up whatever the setting says now; only turning it on needs `auto`
    const auto = this.base.repos.security(item.repo).merge === 'auto'
    try {
      let mine = enabledAt(this.items.events(item.id), number)
      if (mine) {
        if (!mine.confirmed && status.autoMerge === true) {
          // the factory stopped while asking, and GitHub turned it on: on, from here
          this.items.say(item.id, 'pr', confirmedEvent(number, mine.head))
          mine.confirmed = true
        }
        if (status.autoMerge === false && mine.confirmed) {
          const said = humanOffEvent(number, mine.head)
          this.items.say(item.id, 'pr', said)
          this.base.log(`${item.id}: ${said.text}`)
          return
        }
        if (status.autoMerge === false) {
          // never confirmed (the factory stopped, or GitHub did not answer the request), and
          // GitHub shows it off: someone turned it off, GitHub never turned it on (decided again
          // below, up to the cap), or it cannot be told (the head left to a human)
          const was = mine.head
          const verdict = await this.delivery.unconfirmedOff(item, number, mine, status)
          if (verdict === 'human') return
          if (
            verdict === 'retry' &&
            unreachedAt(this.items.events(item.id), number, was) >= MAX_UNREACHED
          ) {
            const said = unreachableEvent(
              number,
              was,
              'no answer to the request for auto-merge',
              status.draft !== false,
            )
            this.items.say(item.id, 'pr', said)
            this.base.log(`${item.id}: ${said.text}`)
          }
          mine = undefined
        }
      }
      // a human on the pull request: the task is theirs from here (asked only where it matters)
      let unread = false
      if (
        (mine || this.decidesMerge(item)) &&
        settled(this.items.events(item.id), number, head) !== 'pull request'
      ) {
        let why: string | undefined
        try {
          why = await this.humanOn(item, number, status, head, comments)
        } catch (e) {
          // not known: nothing is turned on, and the factory's own auto-merge is kept up below
          unread = true
          this.base.log(`${item.id}: who is on PR #${number} not read: ${(e as Error).message}`)
        }
        if (why) {
          const off = mine !== undefined && status.autoMerge !== false
          if (off) await forge.disableAutoMerge(item.repo, number)
          const said = humanEvent(number, head, why, off)
          this.items.say(item.id, 'pr', said)
          this.base.log(`${item.id}: ${said.text}`)
          return
        }
      }
      if (mine) return this.keepOrDisable(item, number, head, mine.head, live, auto)
      if (unread || !auto || !live || status.autoMerge) return
      if (this.items.get(item.id)?.state !== 'PR_OPEN') return
      // turned off on GitHub once (never again on this PR), or this head already left to a human
      if (settled(this.items.events(item.id), number, head)) return
      return this.enable(item, number, status, head, live)
    } catch (e) {
      this.base.log(`${item.id}: auto-merge not acted on: ${(e as Error).message}`)
    }
  }

  /**
   * Who is on the pull request besides the factory, in words (`humanOnPr`); undefined = nobody.
   * A head the factory did not record pushing was pushed by someone else ({@link factoryPushed}).
   * Throws when GitHub could not be read.
   */
  private async humanOn(
    item: WorkItem,
    number: number,
    status: PrStatus,
    head: string,
    comments: () => Promise<PrComment[]>,
  ): Promise<string | undefined> {
    const { forge } = this.deps
    const pushed = await this.factoryPushed(item, head)
    if (pushed === false)
      return humanOnPr({ head, pushed, self: status.author, comments: [], reviews: [] })
    return humanOnPr({
      head,
      pushed,
      self: status.author,
      comments: await comments(),
      reviews: (await forge?.reviews?.(item.repo, number)) ?? [],
    })
  }

  /**
   * `head` is a commit the factory pushed: one of the heads it recorded pushing to the task's
   * branch. The task's repository is no witness: a task that moves to its branch's head is made
   * again from a new base, and a run that then pushes nothing leaves the pull request at a commit
   * of the factory's that repository no longer holds. A task with no push recorded (a pull
   * request from before pushes were recorded) is told from its repository: a commit of its task
   * branch there (the branch may be ahead, with commits not pushed yet). false = not pushed by the
   * factory; undefined = cannot be told (nothing recorded, and no repository).
   */
  private async factoryPushed(item: WorkItem, head: string): Promise<boolean | undefined> {
    const recorded = this.items.pulls.pushed(item.id, head)
    if (recorded !== undefined) return recorded
    const repo = this.base.paths.repo(item.id)
    if (!(await repo.exists())) return undefined
    const known = await repo.git(['cat-file', '-e', `${head}^{commit}`]).then(
      () => true,
      () => false,
    )
    if (!known) return false
    return repo.git(['merge-base', '--is-ancestor', head, 'HEAD']).then(
      () => true,
      (e: { code?: unknown }) => (e.code === 1 ? false : undefined),
    )
  }

  /**
   * Auto-merge the factory turned on for `mine`: turned off once the head moved, once a run of the
   * task is queued, once `security.merge` is no longer `auto`, or when the decision on the head,
   * with this pass's CI reading, no longer says `merge`
   */
  private async keepOrDisable(
    item: WorkItem,
    number: number,
    head: string,
    mine: string,
    live: CiStatus | undefined,
    auto: boolean,
  ) {
    const { forge } = this.deps
    if (!forge?.disableAutoMerge) return
    const state = this.items.get(item.id)?.state
    let why: string | undefined
    if (!head.startsWith(mine))
      why = `the pull request moved to ${head.slice(0, 7)}; the new head is decided anew`
    else if (state === 'QUEUED' || state === 'PREFLIGHT') why = RUN_QUEUED
    else if (!auto)
      why = `tiller.yaml factory.repos.${item.repo}.security.merge is no longer auto; a human merges`
    else if (live) {
      const d = await this.decisionFor(item, head, live)
      if (d?.decision === 'human')
        why = `the merge decision no longer holds; a human merges\n${d.failed.map((f) => `- ${f.rule}: ${f.why}`).join('\n')}`
    }
    if (!why) return
    await forge.disableAutoMerge(item.repo, number)
    this.items.say(item.id, 'pr', disabledEvent(number, mine, why))
    this.base.log(`${item.id}: auto-merge disabled on PR #${number}`)
  }

  /**
   * The decision on `head` says merge and the repository allows auto-merge: mark the draft ready
   * and turn auto-merge on, or leave a pull request GitHub could merge at once to a human. Only
   * GitHub's refusal closes the `enabling` entry as not enabled; not reaching GitHub before
   * asking is tried again (at most {@link MAX_UNREACHED} times at a head); any other failure
   * leaves the entry open, and the next pass reads whether GitHub turned it on.
   */
  private async enable(
    item: WorkItem,
    number: number,
    status: PrStatus,
    head: string,
    live: CiStatus,
  ) {
    const { forge } = this.deps
    if (!forge?.autoMergeGate || !forge.enableAutoMerge) return
    const d = await this.decisionFor(item, head, live)
    if (d?.decision !== 'merge') return
    const gate = await forge.autoMergeGate(
      item.repo,
      status.base ?? this.base.branches.branchOf(item),
    )
    const step = autoMergeStep(gate, live)
    const draft = status.draft !== false
    if (step.action === 'refuse')
      return this.sayOnce(item.id, refusedEvent(number, head, step.why, draft))
    if (step.action === 'wait') return this.sayOnce(item.id, waitEvent(number, head, step.why))
    const settings = this.base.repos.security(item.repo)
    // before GitHub is asked: a crash after it must not leave the factory's auto-merge looking
    // like a human's
    this.items.say(item.id, 'pr', enablingEvent(number, head))
    let result: AutoMergeResult
    try {
      result = await forge.enableAutoMerge(item.repo, number, head)
    } catch (e) {
      const message = (e as Error).message.slice(0, 300)
      if (e instanceof AutoMergeRefused) {
        this.items.say(item.id, 'pr', notEnabledEvent(number, head, message, draft && !e.readied))
        this.base.log(`${item.id}: auto-merge not enabled on PR #${number}: ${message}`)
      } else if (e instanceof AutoMergeUnreached) {
        // nothing changed: tried again on the next sync, a human takes it after the cap
        const n = unreachedAt(this.items.events(item.id), number, head) + 1
        this.items.say(item.id, 'pr', unreachedEvent(number, head, message, n))
        if (n >= MAX_UNREACHED)
          this.items.say(item.id, 'pr', unreachableEvent(number, head, message, draft))
        this.base.log(`${item.id}: auto-merge: could not reach GitHub (${n}): ${message}`)
      }
      // GitHub may have turned it on: the `enabling` entry stays open, the next pass reads it
      else this.base.log(`${item.id}: auto-merge asked for, no answer: ${message}`)
      return
    }
    if (!result.enabled) {
      // GitHub could merge it at once: no auto-merge; the timeline first, so never two comments
      this.items.say(item.id, 'pr', leftEvent(number, head, result.state))
      const body = leftComment({
        repo: item.repo,
        head,
        settings,
        decision: d,
        state: result.state,
      })
      await forge
        .comment(item.repo, number, body)
        .catch((e: Error) => this.base.log(`${item.id}: comment not posted: ${e.message}`))
      this.base.log(`${item.id}: PR #${number} may merge, left to a human (${result.state})`)
      return
    }
    this.items.say(
      item.id,
      'pr',
      enabledEvent({
        repo: item.repo,
        number,
        head,
        settings,
        decision: d,
        branch: gate.branch,
        required: step.required,
        readied: result.readied,
      }),
    )
    this.base.log(`${item.id}: auto-merge enabled on PR #${number}`)
  }

  /** a factory entry on the timeline, unless one that says the same is already there */
  private sayOnce(id: string, said: Said<AutoMergeCause>) {
    if (this.items.events(id).some((e) => saysTheSame(e, said))) return
    this.items.say(id, 'pr', said)
    this.base.log(`${id}: ${said.text.split('\n')[0]}`)
  }

  /**
   * each file the task's change touches, from where `head` left the base branch
   * (`Branches.diffBase`, as the readings diff) to `head`, with its text on both sides; throws
   * when that base cannot be told
   */
  private async changesOf(item: WorkItem, head: string): Promise<FileChange[]> {
    const repo = this.base.paths.repo(item.id)
    const from = await this.base.branches.mustDiffBase(item, head, 'the change')
    const paths = (await repo.git(['diff', '--name-only', '--no-renames', '-z', from, head]))
      .split('\0')
      .filter(Boolean)
    // not in the tree = not there; there but `git show` fails = the whole reading fails
    const at = async (commit: string, path: string) => {
      const listed = await repo.git(['ls-tree', '--name-only', commit, '--', path])
      return listed.trim() ? repo.git(['show', `${commit}:${path}`]) : null
    }
    return Promise.all(
      paths.map(async (path) => ({
        path,
        base: await at(from, path),
        head: await at(head, path),
      })),
    )
  }

  /**
   * Hand the failing CI checks of the task's PR to the agent: their names and the end of their
   * logs become its next message, and a run is queued. The factory's own verification passed on
   * that commit, so CI checks something verification does not (lint, types, build). Asked for by
   * a human (button, CLI, `/tiller ci`), or by the factory itself with `ci.fix: auto`, which is
   * capped: a loop of agent and CI must end with a human. Returns false when there is nothing to send.
   */
  async fixCi(id: string, by: 'human' | 'factory', person?: string): Promise<boolean> {
    const item = this.base.mustGet(id)
    const { forge } = this.deps
    const ci = this.items.pulls.ci(id)
    if (ci?.state !== 'failed') {
      if (by === 'human') throw new CiNotFailedError()
      return false
    }
    const max = this.deps.ci?.max_attempts ?? 2
    if (by === 'factory' && ci.attempts >= max) {
      if (ci.sent_head !== ci.head) {
        // said once per commit: the cap was reached, a human decides from here
        this.items.pulls.ciSent(id, ci.head)
        this.items.event(
          id,
          'factory',
          'state',
          `CI still fails after ${ci.attempts} automatic attempt(s): not sent to the agent again`,
        )
      }
      return false
    }
    // only what the factory pushed: commits someone else added are not the agent's to guess at.
    // Told from the heads it recorded pushing (its repository may have been made again from a new
    // base since); with none recorded (a pull request from before), from the repository's head.
    const recorded = this.items.pulls.pushed(id, ci.head)
    const repo = this.base.paths.repo(id)
    const foreign =
      recorded === undefined ? (await repo.exists()) && (await repo.head()) !== ci.head : !recorded
    if (foreign) throw new UserError('the pull request is at a commit the factory did not push')
    const logs = await Promise.all(
      ci.failing.slice(0, 5).map(async (check) => ({
        check,
        log: (await forge?.ciLog?.(item.repo, check).catch(() => null)) ?? null,
      })),
    )
    this.items.moves.queue(
      id,
      ['PR_OPEN', 'REVIEW'],
      { by, text: 'CI failed on the pull request', person, cause: 'ci_failed' },
      {
        moved: () => {
          this.items.pulls.ciSent(id, ci.head)
          this.items.event(id, 'factory', 'message', ciMessage(ci.head, logs))
        },
        missed: () => {
          throw new UserError(`can't queue a ${item.state} task`)
        },
      },
    )
    this.base.kick()
    return true
  }

  /**
   * Head of the branch a task's PR targets (`Branches.branchOf`; undefined = the repo's
   * default branch), fetched once per pass. Uses the repo cache a task's first run created;
   * without one there is nothing to compare, and this is not the place to clone.
   */
  private async targetHead(
    repo: string,
    branch: string | undefined,
    seen = new Map<string, string>(),
  ): Promise<string> {
    const key = `${repo}\n${branch ?? ''}`
    const known = seen.get(key)
    if (known) return known
    const cache = this.deps.workspaces.repoCache(repo)
    if (!(await exists(cache))) throw new UserError(`no local copy of ${repo} yet`)
    // one fetch per repository and pass, whichever branches its tasks target
    if (![...seen.keys()].some((k) => k.startsWith(`${repo}\n`)))
      await this.deps.workspaces.fetch(repo)
    const head = await this.base.branches.branchHead(repo, branch)
    seen.set(key, head)
    return head
  }

  /**
   * Bring the task's branch (the one its PR targets: the repository's `base`, else the default
   * branch) into a task whose base moved (a human asks for it: button, CLI or
   * `/tiller update`). The factory merges with its own git. No collision: verify and push, no
   * agent involved. Collision: the files keep their conflict markers and the agent resolves them
   * in its next run, which then goes through verification like any other. `done` settles when
   * the factory's own part (verify and push of a clean merge) is over.
   */
  async update(
    id: string,
    /** who asked, when the authenticating proxy said */
    person?: string,
  ): Promise<{ result: 'current' | 'merged' | 'conflict'; done: Promise<void> }> {
    const item = this.base.mustGet(id)
    const repo = this.base.paths.repo(id)
    if (await this.unrun(item, repo))
      throw new UserError('the task has not run yet: there is nothing to update')
    // An earlier update's merge is still open: its agent run was cut off by the model API's rate
    // limit until the retries ran out, or a worker restart ended it. Committing the work in
    // progress below would conclude that merge with the conflict markers in the history; the
    // agent's next run finishes it instead. (A queued or running task is on its way to that run:
    // the checks below answer for it as before.)
    if (isOneOf(UPDATABLE, item.state) && (await repo.merging())) throw new OpenUpdateError()
    // before the pull request, the branch it will target: merging `base` into a task that started
    // elsewhere would bring that branch's commits along, and the update would hide where it began
    let branch = this.base.branches.branchOf(item)
    if (!this.items.pulls.pr(id)) {
      const started = await this.base.branches.startedOn(item)
      if ('refused' in started) throw new UserError(`can't update: ${started.refused}`)
      branch = started.branch
    }
    const head = await this.targetHead(item.repo, branch)
    if (head === item.base_commit) {
      this.items.pulls.setState(id, 'current')
      return { result: 'current', done: Promise.resolve() }
    }
    this.items.moves.update(id, {
      missed: () => {
        throw new UserError(`can't update a ${item.state} task`)
      },
    })
    // in flight from here, as a run is: a shutdown waits for the merge, and nothing else takes
    // the task meanwhile
    this.base.active.add(id)
    const from = `${item.base_commit.slice(0, 8)} → ${head.slice(0, 8)}`
    try {
      const merged = await mergeBase(this.base, item, repo, head, branch)
      if ('conflicts' in merged) {
        const files = merged.conflicts
        this.queueUpdate(id, branch, person, () => {
          this.items.say(id, 'state', {
            text: `update ${from}: ${files.length} file(s) conflict; queued for the agent`,
            cause: 'base_merged',
            detail: { head, conflict: true },
          })
          this.items.event(id, 'factory', 'message', conflictMessage(head, files, branch))
        })
        this.base.active.delete(id)
        this.base.kick()
        return { result: 'conflict', done: Promise.resolve() }
      }
      this.items.say(id, 'state', {
        text: `update ${from}: merged without conflicts`,
        cause: 'base_merged',
        detail: { head, conflict: false },
      })
    } catch (e) {
      this.base.active.delete(id)
      this.ended(id, `update failed: ${(e as Error).message.slice(0, 500)}`)
      throw e
    }
    // verify and push in the background of this process; the task shows as running meanwhile
    const done = this.publishUpdate(this.base.mustGet(id), head, branch, person)
      .catch((e: Error) => {
        this.ended(id, `update failed: ${e.message.slice(0, 500)}`)
        this.base.log(`${id}: update failed: ${e.message}`)
      })
      .finally(() => this.base.active.delete(id))
    return { result: 'merged', done }
  }

  /**
   * An update the factory cannot finish goes to the agent: `writes` (its message), then `enqueued`,
   * under the name of the person who asked for the update. All said even when the task has left
   * RUNNING meanwhile.
   */
  private queueUpdate(
    id: string,
    branch: string | undefined,
    person: string | undefined,
    writes: () => void,
  ) {
    const text = `update from ${branchWords(branch)}`
    this.items.moves.queue(
      id,
      ['RUNNING'],
      { by: 'human', text, person, cause: 'base_update' },
      {
        moved: writes,
        missed: (enqueued) => {
          writes()
          enqueued()
        },
      },
    )
  }

  /** An update or a verification that broke off: FAILED, and `why`, said whether or not it moved. */
  private ended(id: string, why: string) {
    const note = () => {
      this.items.event(id, 'factory', 'state', why)
    }
    this.items.moves.fail(id, ['RUNNING'], { moved: note, missed: note })
  }

  /**
   * Nothing of the task to update or verify: no workspace, or one that only its preflight or
   * approach made (no run, no commit on the branch). Such a task is still at its gate, or before it.
   */
  private async unrun(item: WorkItem, repo: TaskRepo) {
    if (!(await repo.exists())) return true
    return this.items.runs(item.id).length === 0 && (await repo.head()) === item.base_commit
  }

  /** A clean merge of the task's branch: verify the result, push it, tell the PR. No agent run. */
  private async publishUpdate(
    item: WorkItem,
    base: string,
    branch: string | undefined,
    person?: string,
  ) {
    const from = branchWords(branch)
    const dir = await this.items.store.runDir(runIdFor(`${item.id}-update`))
    const what = `update to ${base.slice(0, 8)}`
    // a clean merge and nothing else: with `review.skip_base_update_readings` it is not read
    const d = await this.delivery.deliver(item, { label: what, dir, baseUpdate: true }, '', (m) =>
      this.base.log(`${item.id}: ${m}`),
    )
    // merged cleanly as text but the tests say otherwise: that is a conflict too, and the human
    // asked for an updated task, so it goes to the agent like one
    const broken = !d.pushed && d.status === 'fail'
    if (broken) {
      this.queueUpdate(item.id, branch, person, () => {
        this.items.event(item.id, 'factory', 'message', brokenMergeMessage(base, d.note, branch))
      })
      this.base.kick()
    } else {
      const current = () => {
        if (d.pushed) this.items.pulls.setState(item.id, 'current')
      }
      const to = d.pushed ? 'PR_OPEN' : 'REVIEW'
      this.items.moves.finish(item.id, to, { moved: current, missed: current })
    }
    const pr = this.items.pulls.pr(item.id)
    const next = broken
      ? `The agent is queued to make the change work on the new ${from.slice('the '.length)}.`
      : 'Comment `/tiller <instructions>` to have the agent look at it.'
    if (pr && this.deps.forge) {
      const body = d.pushed
        ? `**Updated from ${from}** (${base.slice(0, 7)}): merged without conflicts.\n\n${checks(d)}`
        : `**Update from ${from} (${base.slice(0, 7)}) merged without conflicts but was not pushed.**\n\n${checks(d)}\n\n${next}`
      await this.deps.forge
        .comment(item.repo, pr.number, `${body}\n\n— codetiller · ${item.id}`)
        .catch((e: Error) =>
          this.items.event(
            item.id,
            'factory',
            'pr',
            `PR comment failed: ${e.message.slice(0, 300)}`,
          ),
        )
    }
    this.base.log(`${item.id}: ${what} → ${this.base.mustGet(item.id).state}`)
  }

  /**
   * A human asks for the branch to be verified again, without an agent run: after a flaky suite,
   * or to accept tests the change removed. With `acceptRemoved` the tests the last verification
   * found removed stop failing this task's verification; that is a human's call, never the
   * agent's. A verified branch is pushed as after a run. `done` settles when that is over.
   */
  async verifyAgain(
    id: string,
    /** `person`: who decided, when the authenticating proxy said */
    opts: { acceptRemoved?: boolean; acceptChecks?: boolean; person?: string } = {},
  ): Promise<{ accepted: string[]; done: Promise<void> }> {
    const item = this.base.mustGet(id)
    const repo = this.base.paths.repo(id)
    if (await this.unrun(item, repo))
      throw new UserError('the task has not run yet: nothing to verify')
    this.items.moves.verify(id, {
      missed: () => {
        throw new UserError(`can't verify a ${item.state} task`)
      },
    })
    let accepted: string[] = []
    try {
      if (opts.acceptRemoved) {
        accepted = await acceptRemoved(repo.holder)
        if (!accepted.length) throw new UserError('the last verification found no removed tests')
        const names = accepted.slice(0, 10).map((t) => `- ${t}`)
        const more = accepted.length > 10 ? [`- … ${accepted.length - 10} more`] : []
        const head = `accepted: ${accepted.length} test(s) that no longer run may go`
        this.items.event(
          id,
          'human',
          'verification',
          [head, ...names, ...more].join('\n'),
          undefined,
          opts.person,
        )
      }
      if (opts.acceptChecks) {
        // the changed test configuration is fine by a human: no second run with the old one
        const files = await acceptChecks(repo.holder)
        if (!files.length) throw new UserError('the last verification named no changed check files')
        accepted = [...accepted, ...files]
        const head = `accepted: ${files.length} changed file(s) that decide how the change is checked`
        this.items.event(
          id,
          'human',
          'verification',
          [head, ...files.slice(0, 20).map((f) => `- ${f}`)].join('\n'),
          undefined,
          opts.person,
        )
      }
    } catch (e) {
      this.items.moves.restore(id, item.state, { missed: () => {} })
      throw e
    }
    this.base.active.add(id)
    const done = (async () => {
      const dir = await this.items.store.runDir(runIdFor(`${id}-verify`))
      const d = await this.delivery.deliver(item, { label: 'verified branch', dir }, '', (m) =>
        this.base.log(`${id}: ${m}`),
      )
      this.items.moves.finish(id, d.pushed ? 'PR_OPEN' : 'REVIEW', { missed: () => {} })
      const pr = this.items.pulls.pr(id)
      if (pr)
        await this.delivery.reply(
          item,
          pr.number,
          `**Verified again${accepted.length ? `, ${accepted.length} removed test(s) accepted by a human` : ''}.**${d.pushed ? '' : ' Nothing pushed.'}\n\n${checks(d)}\n\n— codetiller · ${id}`,
          undefined,
        )
      this.base.log(`${id}: verified again → ${this.base.mustGet(id).state}`)
    })()
      .catch((e: Error) => {
        this.ended(id, `verification failed to run: ${e.message.slice(0, 500)}`)
      })
      .finally(() => this.base.active.delete(id))
    return { accepted, done }
  }

  /**
   * Record one PR comment as the human's message and queue the item, atomically. false when the
   * item can't take it now (a run started meanwhile): the comment stays unseen for the next pass.
   */
  private takeFeedback(id: string, comment: PrComment, message: string): boolean {
    return this.items.store.db.transaction(() => {
      const take = () => {
        this.items.pulls.recordFeedback(id, comment.source, comment.id)
        this.items.event(id, 'human', 'message', message)
      }
      // an already queued run simply gets one more message
      if (this.base.mustGet(id).state === 'QUEUED') {
        take()
        return true
      }
      const entry = { by: 'human', text: `PR comment by ${comment.author}` } as const
      return this.items.moves.queue(id, QUEUEABLE, entry, { moved: take, missed: () => {} })
    })()
  }
}

/** a human asked for a CI failure to go to the agent, and none is recorded */
class CiNotFailedError extends UserError {
  constructor() {
    super('CI has not failed on this task (sync first?)')
  }
}

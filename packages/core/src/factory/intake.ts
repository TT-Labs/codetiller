import { UserError } from '../util/errors.js'
import { git } from '../workspace/git.js'
import {
  AUTO_QUEUE_SOURCES,
  AUTO_QUEUED,
  autoQueuedEvent,
  endedBeforeEvent,
  limitSaid,
  overLimitEvent,
} from './auto-queue.js'
import type { FactoryBase } from './base.js'
import { codeScanningTask, wanted } from './code-scanning.js'
import { alertTask, groupAlerts, groupKey } from './dependabot.js'
import { type CreateWorkItem, type FactoryDeps, type Intake, NotCreated } from './deps.js'
import { forgeSafe } from './forge-text.js'
import type { WorkItems } from './items.js'
import {
  isOneOf,
  NOT_STARTED,
  type Said,
  saysTheSame,
  type Via,
  type WorkItem,
  type WorkState,
} from './model.js'
import type { Project } from './tracker.js'

/** is `path` a file (a blob) of the commit `base` in the clone `cache` */
const isFile = (cache: string, base: string, path: string) =>
  git(cache, 'cat-file', '-t', `${base}:${path}`).then(
    (t) => t.trim() === 'blob',
    () => false,
  )

/** the last line of an issue `create_task` of an MCP client opens */
export const OPENED_THROUGH_MCP = '_Opened through MCP (`create_task`) by the codetiller factory._'

/** A task in none of these is open: one at a time per package of a repository. */
const ENDED: readonly WorkState[] = ['COMPLETED', 'CANCELLED', 'FAILED']
/** Ended and changed nothing: its alerts, still open, come in again as a new task. */
const ENDED_WITHOUT_CHANGE: readonly WorkState[] = ['CANCELLED', 'FAILED']

/** The tracker: labelled issues and security alerts in, as tasks; alert tasks queued within the limits. */
export class IssueIntake {
  private readonly deps: FactoryDeps
  private readonly items: WorkItems

  private importing: Promise<Intake> | undefined
  /** issues being opened for an MCP client ({@link openIssue}): an import waits for them */
  private readonly opening = new Set<Promise<unknown>>()
  /** when the tracker was last polled and what went wrong (for the status view) */
  lastIntake: { at: string; errors: string[] } | undefined

  constructor(
    private readonly base: FactoryBase,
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
}

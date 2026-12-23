import { z } from 'zod'
import { type Db, fromJson, toJson } from '../store/db.js'
import { verdictOfText } from '../store/migrate-verdicts.js'
import type { Store } from '../store/store.js'
import { UserError } from '../util/errors.js'
import { Alerts } from './dependabot.js'
import { classified, noKnownCause, RATE_LIMITED_LIKE } from './event-cause.js'
import { FactoryCosts } from './factory-costs.js'
import { FindingIds } from './finding-ids.js'
import {
  type Actor,
  detailOf,
  detailSchema,
  type EventCause,
  type EventDetail,
  knownCause,
  type ParkedHow,
  type Said,
  type Via,
  type WorkEvent,
  type WorkEventKind,
  type WorkItem,
  type WorkRun,
  type WorkState,
} from './model.js'
import {
  LIMITS_SOURCES,
  PreflightLimitsSchema,
  type PreflightReport,
  PreflightReportSchema,
  type PreflightVerdict,
  type ResolvedLimits,
} from './preflight.js'
import { Pulls } from './pulls.js'
import { Repos, Settings } from './registry.js'
import { FactsRecords } from './registry-facts.js'
import { ReviewLoops } from './review-loop.js'
import { Moves } from './transitions.js'
import { type Verdict, VerdictSchema } from './verdict.js'

const SourceSchema = z.enum(LIMITS_SOURCES)
// compat: remove in release 0.4.0: `model` and `from` may be missing (records from before per-model
// limits, which also have a narrower `source`), and `from.accept_recommendations`
const LimitsSchema = PreflightLimitsSchema.extend({
  source: SourceSchema,
  model: z.string().nullable().optional(),
  from: z
    .object({
      enabled: SourceSchema,
      max_files: SourceSchema,
      max_concepts: SourceSchema,
      tolerance: SourceSchema,
      // records from before the setting have none
      accept_recommendations: SourceSchema.optional(),
    })
    .optional(),
})
/**
 * The column holds `{ report, limits }`; records from before per-repository limits hold the
 * bare report.
 *
 * compat: remove in release 0.4.0: the bare report (the first `transform`).
 */
const StoredPreflight = z
  .record(z.string(), z.unknown())
  .transform((o) => ('limits' in o || 'report' in o ? o : { report: o }))
  .pipe(
    z.object({
      // one of the two that cannot be read does not cost the other
      report: PreflightReportSchema.nullable().default(null).catch(null),
      limits: LimitsSchema.nullable().default(null).catch(null),
    }),
  )

export type NewWorkItem = Omit<
  WorkItem,
  'id' | 'branch' | 'state' | 'session_id' | 'created_at' | 'updated_at'
>

export interface Preflight {
  verdict: PreflightVerdict
  /** the agent's estimates; null when the preflight failed or was skipped */
  report: PreflightReport | null
  /** the limits this task was gated with (they differ per repository); absent on older records */
  limits?: ResolvedLimits | null
  /** artifacts dir of the assessment run */
  run_id: string | null
  cost_usd: number | null
  turns: number | null
  duration_s: number | null
}

/** The approach of a task before its first write run (`approach.ts`, `work_approaches`). */
export interface ApproachRecord {
  /** queued asking for one */
  requested: boolean
  /** what the agent wrote; null = not yet, or its run failed */
  agent_text: string | null
  /** what a person approved (the agent's text, or their own); null = not approved */
  approved_text: string | null
  /** who approved it, as the authenticating proxy named them; null = not known */
  approved_by: string | null
  approved_at: string | null
  /** the person replaced the agent's text */
  corrected: boolean
  /** artifacts dir of the agent's run; null = it has not run */
  run_id: string | null
  cost_usd: number | null
  turns: number | null
  duration_s: number | null
  /** when the agent's run ended; null = it has not */
  written_at: string | null
  created_at: string
}

/** What the agent's run of an approach left: its text (null = it failed) and what it spent. */
export type ApproachWritten = Pick<
  ApproachRecord,
  'agent_text' | 'run_id' | 'cost_usd' | 'turns' | 'duration_s'
>

/** That a person parked the task (`parking.ts`, `work_parked`). */
export interface ParkedRecord {
  /** since when */
  at: string
  /** who: as the authenticating proxy named them, or the comment's GitHub account; null = not known */
  person: string | null
  how: ParkedHow
}

export interface WorkOrder {
  /**
   * the task that must be merged before this one starts; null = none. A cancelled one holds it
   * until a person sends it out of order or that task is replaced (split: its last part).
   */
  after_id: string | null
  /** the task that was split */
  parent_id: string
  position: number
  total: number
}

/**
 * the cause and detail an entry is stored with: a cause this build knows (`knownCause`), and a
 * detail that fits it; null = none, or not readable
 */
function storedCause(e: {
  cause: string | null
  kind: string
  detail: string | null
}): Pick<WorkEvent, 'cause' | 'detail'> {
  const cause = knownCause(e.cause)
  const schema = detailSchema(cause, e.kind)
  const detail = schema
    ? fromJson(e.detail, schema, `detail of a ${cause ?? e.kind} timeline entry`)
    : null
  return { cause, detail }
}

/** What an entry of the timeline may have besides its text ({@link WorkItems.event}). */
export interface EventOptions {
  /** the run it belongs to */
  runId?: string
  /**
   * which human, as the authenticating proxy in front of the dashboard named them
   * (`server.auth.proxy`); absent = not known (token, CLI). Kept on a human's entry only
   */
  person?: string
  /** what the entry says, as data */
  cause?: EventCause
  /**
   * `mcp` = the human acted through an MCP client (an API call marked so, `server.mcp`). Kept on
   * a human's entry only
   */
  via?: Via
  /** the values the text names, per cause */
  detail?: EventDetail
}

/**
 * Persistence of the factory (shares tiller.db): tasks, their runs and the human/agent timeline
 * here; a task's pull request in `pulls`, onboarded repositories in `repos`, `settings`.
 */
export class WorkItems {
  private readonly db: Db
  /** every change of a task's state (`transitions.ts`) */
  readonly moves: Moves
  readonly pulls: Pulls
  readonly repos: Repos
  readonly settings: Settings
  /** the alerts a task from a structured source (Dependabot) was made of */
  readonly alerts: Alerts
  /** the registry facts of a dependency task, the last time they were read */
  readonly registry: FactsRecords
  /** the review loop of a task: its rounds, the findings it weighed, why it stopped */
  readonly loops: ReviewLoops
  /** one id per finding of a task's readings, followed across them (`work_findings`) */
  readonly findingIds: FindingIds
  /** model spend of the factory outside any task (`tiller task review --reread`); no budget reads it */
  readonly costs: FactoryCosts

  constructor(readonly store: Store) {
    this.db = store.sql
    this.moves = new Moves(this)
    this.alerts = new Alerts(this.db)
    this.registry = new FactsRecords(this.db)
    this.pulls = new Pulls(this.db)
    this.loops = new ReviewLoops(this.db)
    this.findingIds = new FindingIds(this.db)
    this.costs = new FactoryCosts(this.db)
    this.repos = new Repos(this.db)
    this.settings = new Settings(this.db)
  }

  /** `branch` names the task's branch from its id; default `tiller/<id>` */
  create(
    item: NewWorkItem,
    branch: (id: string) => string = (id) => `tiller/${id.toLowerCase()}`,
    /** who created it, when the proxy said (see {@link event}) */
    person?: string,
    /** how, when through an MCP client (see {@link event}) */
    via?: Via,
  ): WorkItem {
    const id = this.nextId()
    this.db.run(
      `INSERT INTO work_items (id, title, body, repo, dataset, config, base_commit, branch, state,
         session_id, source, external_url, created_at, updated_at)
       VALUES (@id, @title, @body, @repo, @dataset, @config, @base_commit, @branch, 'IMPORTED',
         NULL, @source, @external_url, @at, @at)`,
      { ...item, id, branch: branch(id), at: this.db.now() },
    )
    this.event(id, 'human', 'created', null, { person, via })
    return this.must(id)
  }

  private nextId(): string {
    const row = this.db.one<{ n: number | null }>(
      `SELECT MAX(CAST(substr(id, 3) AS INTEGER)) AS n FROM work_items WHERE id LIKE 'T-%'`,
    )
    return `T-${(row?.n ?? 0) + 1}`
  }

  get(id: string): WorkItem | undefined {
    return this.db.one<WorkItem>('SELECT * FROM work_items WHERE id = ?', id)
  }

  private must(id: string): WorkItem {
    const item = this.get(id)
    if (!item) throw new UserError(`no task ${id}`)
    return item
  }

  /** Intake dedupe: the item imported from this tracker issue, if any. */
  byExternalUrl(url: string): WorkItem | undefined {
    return this.db.one<WorkItem>('SELECT * FROM work_items WHERE external_url = ?', url)
  }

  list(): WorkItem[] {
    return this.db.all<WorkItem>('SELECT * FROM work_items ORDER BY created_at DESC')
  }

  /** A task that has not started yet moves to a newer base (its branch moved on). */
  setBase(id: string, commit: string) {
    this.db.run(
      'UPDATE work_items SET base_commit = ?, updated_at = ? WHERE id = ?',
      commit,
      this.db.now(),
      id,
    )
  }

  /** The text of a task that has not started yet, made again from its source. */
  setBody(id: string, body: string) {
    this.db.run(
      'UPDATE work_items SET body = ?, updated_at = ? WHERE id = ?',
      body,
      this.db.now(),
      id,
    )
  }

  /** the harness session the task's next run goes on with; null = none can be resumed */
  setSession(id: string, sessionId: string | null) {
    this.db.run(
      'UPDATE work_items SET session_id = ?, updated_at = ? WHERE id = ?',
      sessionId,
      this.db.now(),
      id,
    )
  }

  /** the tasks in `state`, oldest change first */
  inState(state: WorkState): WorkItem[] {
    return this.db.all<WorkItem>(
      'SELECT * FROM work_items WHERE state = ? ORDER BY updated_at',
      state,
    )
  }

  /**
   * The tasks that have had a write run and are not done: every state but COMPLETED, CANCELLED and
   * FAILED, oldest change first (`overlap.ts`: work in flight).
   */
  started(): WorkItem[] {
    return this.db.all<WorkItem>(
      `SELECT * FROM work_items i
       WHERE i.state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED')
         AND EXISTS (SELECT 1 FROM work_runs r WHERE r.item_id = i.id)
       ORDER BY i.updated_at`,
    )
  }

  queued(): WorkItem[] {
    return this.db.all<WorkItem>(
      `SELECT * FROM work_items WHERE state = 'QUEUED' ORDER BY updated_at`,
    )
  }

  /**
   * One entry of the task's timeline; `o` holds what only some entries have. The factory's entries
   * that have a cause are written with {@link say}. Returns the entry's id.
   */
  event(
    itemId: string,
    actor: Actor,
    kind: WorkEventKind,
    text: string | null,
    o: EventOptions = {},
  ): number {
    const { runId, person, cause, via, detail } = o
    this.db.run(
      'INSERT INTO work_events (item_id, at, actor, kind, text, run_id, person, cause, via, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      itemId,
      this.db.now(),
      actor,
      kind,
      text,
      runId ?? null,
      actor === 'human' ? (person ?? null) : null,
      cause ?? null,
      actor === 'human' ? (via ?? null) : null,
      toJson(detail),
    )
    return this.db.one<{ id: number }>('SELECT last_insert_rowid() AS id')?.id ?? 0
  }

  /** An entry of the factory that something reads: its text, cause and detail together. */
  say(itemId: string, kind: WorkEventKind, said: Said, runId?: string): number {
    const { text, cause, detail } = said
    return this.event(itemId, 'factory', kind, text, { runId, cause, detail })
  }

  /**
   * The factory's word on a commit: the text a human reads, and what it concluded (null when it
   * concluded nothing: no changes to verify).
   */
  verified(itemId: string, text: string, verdict: Verdict | null, runId?: string) {
    this.db.run(
      `INSERT INTO work_events (item_id, at, actor, kind, text, run_id, verdict)
       VALUES (?, ?, 'factory', 'verification', ?, ?, ?)`,
      itemId,
      this.db.now(),
      text,
      runId ?? null,
      toJson(verdict),
    )
  }

  /**
   * The task's timeline, oldest first. An entry of the factory without a cause may be from a build
   * before causes: its cause and detail are read from its text (`event-cause.ts`).
   */
  events(itemId: string): WorkEvent[] {
    return this.db
      .all<
        Omit<WorkEvent, 'verdict' | 'detail'> & { verdict: string | null; detail: string | null }
      >('SELECT * FROM work_events WHERE item_id = ? ORDER BY id', itemId)
      .map((row) => ({ ...row, ...storedCause(row) }))
      .map((e) => ({
        ...e,
        ...(e.actor === 'factory' && e.cause === null ? classified(e) : {}),
        verdict:
          fromJson(e.verdict, VerdictSchema, 'verification verdict') ??
          // compat: remove in release 0.4.0: verdictOfText.
          // no stored verdict on an entry that states one: written by a factory of the build
          // before verdicts were stored, still running after the upgrade. Read as that build did.
          (e.kind === 'verification' && e.actor === 'factory'
            ? (VerdictSchema.safeParse(verdictOfText(e.text)).data ?? null)
            : null),
      }))
  }

  /**
   * When the work of each task last moved, for the tasks `ids` in one query: the newest of a
   * person's action on its timeline (a message, an enqueue, a PR comment, a change of state, its
   * creation: actor `human`), a run of it starting or finishing, a push by the factory to its
   * branch and, for a task in PR_OPEN, a person's comment or review on the pull request
   * (`Pulls.setActivity`). The factory's own entries (verification, CI results, conflicts, base
   * moves of the PR sync), a push by anyone else, what a bot writes and updates of the task's row
   * do not count. A task with none of these is missing from the map.
   */
  lastActivity(ids: readonly string[]): Map<string, string> {
    if (!ids.length) return new Map()
    const rows = this.db.all<{ item_id: string; at: string }>(
      `WITH ids AS (SELECT value AS id FROM json_each(?))
       SELECT item_id, MAX(t) AS at FROM (
         SELECT item_id, at AS t FROM work_events
           WHERE actor = 'human' AND item_id IN (SELECT id FROM ids)
         UNION ALL SELECT item_id, started_at FROM work_runs WHERE item_id IN (SELECT id FROM ids)
         UNION ALL SELECT item_id, finished_at FROM work_runs
           WHERE finished_at IS NOT NULL AND item_id IN (SELECT id FROM ids)
         UNION ALL SELECT item_id, pushed_at FROM work_pushes WHERE item_id IN (SELECT id FROM ids)
         UNION ALL SELECT a.item_id, a.at FROM work_pr_activity a
           JOIN work_items i ON i.id = a.item_id
           WHERE i.state = 'PR_OPEN' AND a.at IS NOT NULL AND a.item_id IN (SELECT id FROM ids))
       GROUP BY item_id`,
      JSON.stringify(ids),
    )
    return new Map(rows.map((r) => [r.item_id, r.at]))
  }

  /** The factory's latest verdict on the task's branch; undefined = never verified. */
  lastVerified(itemId: string): WorkEvent | undefined {
    return this.events(itemId).findLast((e) => e.kind === 'verification' && e.actor === 'factory')
  }

  /** Messages since the last run started (a human's and the factory's): the next run's prompt. */
  pendingMessages(itemId: string): string[] {
    return this.pendingMessageEvents(itemId).map((r) => r.text)
  }

  /**
   * The same messages with their event ids (run manifest: which messages a run carried). A run
   * cut off by the model API's rate limit did not take them: they stay pending for its retry.
   */
  pendingMessageEvents(itemId: string): { id: number; text: string; actor: Actor }[] {
    return this.db.all(
      `SELECT id, text, actor FROM work_events WHERE item_id = ? AND kind = 'message' AND id > COALESCE(
         (SELECT MAX(r.id) FROM work_events r WHERE r.item_id = ? AND r.kind = 'run_started'
            AND NOT EXISTS (SELECT 1 FROM work_events m WHERE m.item_id = r.item_id
              AND m.run_id = r.run_id AND m.kind = 'state'
              AND (m.cause = 'rate_limited' OR (${noKnownCause('m.cause')} AND m.text LIKE ?)))), 0)
       ORDER BY id`,
      itemId,
      itemId,
      RATE_LIMITED_LIKE,
    )
  }

  /** Runs of the task the model API's rate limit cut off (`rate-limit.ts`). */
  cutOffRuns(itemId: string): Set<string> {
    const rows = this.db.all<{ run_id: string }>(
      `SELECT run_id FROM work_events WHERE item_id = ? AND kind = 'state' AND run_id IS NOT NULL
         AND (cause = 'rate_limited' OR (${noKnownCause('cause')} AND text LIKE ?))`,
      itemId,
      RATE_LIMITED_LIKE,
    )
    return new Set(rows.map((r) => r.run_id))
  }

  /**
   * Every rate-limit mark of every task, oldest first: what the back-off of each model is read
   * from. One that does not say its model and time is left out.
   */
  rateLimitMarks(): { item_id: string; at: string; detail: { model: string; until: string } }[] {
    return this.db
      .all<{
        item_id: string
        at: string
        actor: Actor
        kind: WorkEventKind
        text: string
        cause: EventCause | null
        detail: string | null
      }>(
        `SELECT item_id, at, actor, kind, text, cause, detail FROM work_events
         WHERE kind = 'state' AND run_id IS NOT NULL
           AND (cause = 'rate_limited' OR (${noKnownCause('cause')} AND text LIKE ?)) ORDER BY id`,
        RATE_LIMITED_LIKE,
      )
      .flatMap((row) => {
        const detail = detailOf(classified({ ...row, ...storedCause(row) }), 'rate_limited')
        return detail ? [{ item_id: row.item_id, at: row.at, detail }] : []
      })
  }

  startRun(run: Pick<WorkRun, 'id' | 'item_id' | 'config_id' | 'session_id'>): WorkRun {
    const seq =
      (this.db.one<{ n: number }>(
        'SELECT COUNT(*) AS n FROM work_runs WHERE item_id = ?',
        run.item_id,
      )?.n ?? 0) + 1
    this.db.run(
      `INSERT INTO work_runs (id, item_id, seq, config_id, session_id, started_at)
       VALUES (@id, @item_id, @seq, @config_id, @session_id, @started_at)`,
      { ...run, seq, started_at: this.db.now() },
    )
    const started = this.run(run.id)
    if (!started) throw new Error(`run ${run.id} was not stored`)
    return started
  }

  /**
   * A run whose agent did not start leaves nothing behind: no run, and no `run_started` entry, so
   * the messages it would have carried stay pending for the next one.
   */
  dropRun(id: string) {
    this.store.db.transaction(() => {
      this.db.run("DELETE FROM work_events WHERE run_id = ? AND kind = 'run_started'", id)
      this.db.run('DELETE FROM work_runs WHERE id = ? AND finished_at IS NULL', id)
    })()
  }

  finishRun(
    id: string,
    r: Pick<
      WorkRun,
      | 'session_id'
      | 'duration_s'
      | 'cost_usd'
      | 'turns'
      | 'agent_exit'
      | 'signal'
      | 'commit_sha'
      | 'diff_files'
      | 'diff_lines'
    >,
  ) {
    this.db.run(
      `UPDATE work_runs SET finished_at = @finished_at, session_id = @session_id,
         duration_s = @duration_s, cost_usd = @cost_usd, turns = @turns, agent_exit = @agent_exit,
         signal = @signal, commit_sha = @commit_sha, diff_files = @diff_files,
         diff_lines = @diff_lines
       WHERE id = @id`,
      { ...r, id, finished_at: this.db.now() },
    )
  }

  run(id: string): WorkRun | undefined {
    return this.db.one<WorkRun>('SELECT * FROM work_runs WHERE id = ?', id)
  }

  runs(itemId: string): WorkRun[] {
    return this.db.all<WorkRun>('SELECT * FROM work_runs WHERE item_id = ? ORDER BY seq', itemId)
  }

  /** Where a part of a split stands in its series, and the part it waits for (null = the first). */
  order(itemId: string): WorkOrder | undefined {
    return this.db.one<WorkOrder>(
      'SELECT after_id, parent_id, position, total FROM work_order WHERE item_id = ?',
      itemId,
    )
  }

  setOrder(itemId: string, order: WorkOrder) {
    this.db.run(
      'INSERT OR REPLACE INTO work_order (item_id, after_id, parent_id, position, total) VALUES (?, ?, ?, ?, ?)',
      itemId,
      order.after_id,
      order.parent_id,
      order.position,
      order.total,
    )
  }

  /**
   * The task `itemId` waits for (`after_id`), whatever its state; undefined = none. A cancelled
   * one that was split stands for the last part of that split (again, if that part was split
   * too): a split from before splits moved the tasks waiting for the original along.
   */
  predecessor(itemId: string): string | undefined {
    let id = this.order(itemId)?.after_id ?? undefined
    const seen = new Set<string>()
    while (id && !seen.has(id) && this.get(id)?.state === 'CANCELLED') {
      seen.add(id)
      const last = this.lastPart(id)
      if (!last) break
      id = last
    }
    return id
  }

  /** The last part of the split of `parentId`; undefined = it was not split. */
  lastPart(parentId: string): string | undefined {
    return this.db.one<{ item_id: string }>(
      'SELECT item_id FROM work_order WHERE parent_id = ? AND position = total',
      parentId,
    )?.item_id
  }

  /** the task no longer waits for the one before it; its place in the series stays */
  clearAfter(itemId: string) {
    this.db.run('UPDATE work_order SET after_id = NULL WHERE item_id = ?', itemId)
  }

  /**
   * The tasks that waited for `from` wait for `to` from now on (`from` was replaced: split, or
   * another attempt of it picked). Returns their ids.
   */
  moveWaits(from: string, to: string): string[] {
    const ids = this.db
      .all<{ item_id: string }>(
        'SELECT item_id FROM work_order WHERE after_id = ? ORDER BY item_id',
        from,
      )
      .map((r) => r.item_id)
    for (const id of ids)
      this.db.run('UPDATE work_order SET after_id = ? WHERE item_id = ?', to, id)
    return ids
  }

  /** a human sent the task out of order: its first run does not wait for overlapping work */
  outOfOrder(itemId: string): boolean {
    return Boolean(this.db.one('SELECT 1 AS x FROM work_out_of_order WHERE item_id = ?', itemId))
  }

  setOutOfOrder(itemId: string) {
    this.db.run(
      'INSERT OR IGNORE INTO work_out_of_order (item_id, at) VALUES (?, ?)',
      itemId,
      this.db.now(),
    )
  }

  /** that a person parked the task; undefined = it is not parked. A task that ends is not (`Moves`) */
  parked(itemId: string): ParkedRecord | undefined {
    return this.db.one<ParkedRecord>(
      'SELECT at, person, how FROM work_parked WHERE item_id = ?',
      itemId,
    )
  }

  /** the parked tasks, by id */
  allParked(): Set<string> {
    return new Set(
      this.db.all<{ item_id: string }>('SELECT item_id FROM work_parked').map((r) => r.item_id),
    )
  }

  /** false = it was parked already; since when and by whom stay as they were */
  setParked(itemId: string, how: ParkedHow, person?: string): boolean {
    return (
      this.db.run(
        'INSERT OR IGNORE INTO work_parked (item_id, at, person, how) VALUES (?, ?, ?, ?)',
        itemId,
        this.db.now(),
        person ?? null,
        how,
      ) === 1
    )
  }

  /** false = it was not parked */
  clearParked(itemId: string): boolean {
    return this.db.run('DELETE FROM work_parked WHERE item_id = ?', itemId) === 1
  }

  /** The attempts of the group this task belongs to, in order; empty = not an attempt. */
  attempts(itemId: string): { item_id: string; position: number }[] {
    return this.db.all<{ item_id: string; position: number }>(
      `SELECT item_id, position FROM work_attempts
       WHERE group_id = (SELECT group_id FROM work_attempts WHERE item_id = ?)
       ORDER BY position`,
      itemId,
    )
  }

  addAttempt(itemId: string, groupId: string, position: number) {
    this.db.run(
      'INSERT OR REPLACE INTO work_attempts (item_id, group_id, position) VALUES (?, ?, ?)',
      itemId,
      groupId,
      position,
    )
  }

  /** Tasks run to try the factory itself: left out of the metrics. */
  experiments(): Set<string> {
    return new Set(
      this.db
        .all<{ item_id: string }>('SELECT item_id FROM work_experiments')
        .map((r) => r.item_id),
    )
  }

  setExperiment(itemId: string, on: boolean) {
    if (on)
      this.db.run(
        'INSERT OR IGNORE INTO work_experiments (item_id, at) VALUES (?, ?)',
        itemId,
        this.db.now(),
      )
    else this.db.run('DELETE FROM work_experiments WHERE item_id = ?', itemId)
  }

  /** The model a human chose for this task; undefined = the default applies. */
  model(itemId: string): string | undefined {
    return this.db.one<{ model: string }>('SELECT model FROM work_models WHERE item_id = ?', itemId)
      ?.model
  }

  /** null = back to the default */
  setModel(itemId: string, model: string | null) {
    if (model === null) this.db.run('DELETE FROM work_models WHERE item_id = ?', itemId)
    else
      this.db.run(
        'INSERT OR REPLACE INTO work_models (item_id, model, updated_at) VALUES (?, ?, ?)',
        itemId,
        model,
        this.db.now(),
      )
  }

  preflight(itemId: string): (Preflight & { item_id: string; created_at: string }) | undefined {
    const row = this.db.one<
      Omit<Preflight, 'report'> & { item_id: string; report: string | null; created_at: string }
    >('SELECT * FROM work_preflights WHERE item_id = ?', itemId)
    if (!row) return undefined
    const stored = fromJson(row.report, StoredPreflight, 'preflight report')
    return { ...row, report: stored?.report ?? null, limits: stored?.limits ?? null }
  }

  setPreflight(itemId: string, p: Preflight) {
    this.db.run(
      `INSERT OR REPLACE INTO work_preflights
         (item_id, run_id, verdict, report, cost_usd, turns, duration_s, created_at)
       VALUES (@item_id, @run_id, @verdict, @report, @cost_usd, @turns, @duration_s, @created_at)`,
      {
        run_id: p.run_id,
        verdict: p.verdict,
        cost_usd: p.cost_usd,
        turns: p.turns,
        duration_s: p.duration_s,
        item_id: itemId,
        report:
          p.report || p.limits
            ? JSON.stringify({ report: p.report, limits: p.limits ?? null })
            : null,
        created_at: this.db.now(),
      },
    )
  }

  approach(itemId: string): ApproachRecord | undefined {
    const row = this.db.one<
      Omit<ApproachRecord, 'requested' | 'corrected'> & { requested: number; corrected: number }
    >('SELECT * FROM work_approaches WHERE item_id = ?', itemId)
    return row && { ...row, requested: row.requested === 1, corrected: row.corrected === 1 }
  }

  /** The task was queued asking for an approach before its first run. */
  requestApproach(itemId: string) {
    this.db.run(
      `INSERT INTO work_approaches (item_id, requested, created_at) VALUES (?, 1, ?)
       ON CONFLICT(item_id) DO UPDATE SET requested = 1`,
      itemId,
      this.db.now(),
    )
  }

  /**
   * The agent's run of the approach ended: its text, or null when it failed (or was cancelled,
   * or cut off). What it spent adds to what earlier runs of it spent (one the rate limit cut off).
   */
  setApproachWritten(itemId: string, w: ApproachWritten) {
    const add = (col: string) =>
      `CASE WHEN excluded.${col} IS NULL AND work_approaches.${col} IS NULL THEN NULL
         ELSE COALESCE(work_approaches.${col}, 0) + COALESCE(excluded.${col}, 0) END`
    this.db.run(
      `INSERT INTO work_approaches
         (item_id, agent_text, run_id, cost_usd, turns, duration_s, written_at, created_at)
       VALUES (@item_id, @agent_text, @run_id, @cost_usd, @turns, @duration_s, @at, @at)
       ON CONFLICT(item_id) DO UPDATE SET agent_text = excluded.agent_text,
         run_id = excluded.run_id, cost_usd = ${add('cost_usd')}, turns = ${add('turns')},
         duration_s = ${add('duration_s')}, written_at = excluded.written_at`,
      { ...w, item_id: itemId, at: this.db.now() },
    )
  }

  /**
   * A person approved the approach: `text` is the agent's (`corrected` false) or their own. True
   * = recorded; false = there was one approved already.
   */
  approveApproach(itemId: string, text: string, corrected: boolean, person?: string): boolean {
    return (
      this.db.run(
        `UPDATE work_approaches SET approved_text = ?, approved_by = ?, approved_at = ?,
           corrected = ? WHERE item_id = ? AND approved_text IS NULL`,
        text,
        person ?? null,
        this.db.now(),
        corrected ? 1 : 0,
        itemId,
      ) === 1
    )
  }

  /** Per-item totals for list views: write runs, and what they, the preflight and the approach cost. */
  totals(): Map<string, { runs: number; cost_usd: number }> {
    const rows = this.db.all<{ item_id: string; runs: number; cost_usd: number }>(
      `SELECT item_id, SUM(runs) AS runs, SUM(cost_usd) AS cost_usd FROM (
         SELECT item_id, COUNT(*) AS runs, COALESCE(SUM(cost_usd), 0) AS cost_usd
         FROM work_runs GROUP BY item_id
         UNION ALL
         SELECT item_id, 0 AS runs, COALESCE(cost_usd, 0) AS cost_usd FROM work_preflights
         UNION ALL
         SELECT item_id, 0 AS runs, COALESCE(cost_usd, 0) AS cost_usd FROM work_approaches
         UNION ALL
         SELECT item_id, 0 AS runs, COALESCE(cost_usd, 0) AS cost_usd FROM work_reviews
       ) GROUP BY item_id`,
    )
    return new Map(rows.map((r) => [r.item_id, { runs: r.runs, cost_usd: r.cost_usd }]))
  }

  /** Runs interrupted by a factory restart can't be resumed mid-flight: mark them failed. */
  recoverInterrupted(): string[] {
    const stuck = this.db.all<{ id: string }>(
      `SELECT id FROM work_items WHERE state IN ('RUNNING', 'PREFLIGHT')`,
    )
    for (const { id } of stuck) {
      const note = () => {
        this.event(id, 'factory', 'state', 'factory restarted during a run; enqueue again to retry')
      }
      this.moves.fail(id, ['RUNNING', 'PREFLIGHT'], { moved: note, missed: note })
    }
    return stuck.map((s) => s.id)
  }
}

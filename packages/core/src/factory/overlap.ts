import { UserError } from '../util/errors.js'
import type { WorkItems } from './items.js'
import type { Said, WorkItem } from './model.js'

/**
 * tiller.yaml `factory.queue.overlap` (overridable in `factory.repos.<repo>.queue.overlap`):
 * `hold` (default) = a task whose files overlap with work in flight waits before its first run;
 * `off` = it starts as soon as the queue reaches it.
 */
export const OVERLAP_MODES = ['hold', 'off'] as const
export type OverlapMode = (typeof OVERLAP_MODES)[number]
export const OVERLAP_DEFAULT: OverlapMode = 'hold'

/**
 * tiller.yaml `factory.queue.overlap_stale_days` (overridable in
 * `factory.repos.<repo>.queue.overlap_stale_days`): a task in REVIEW, WAITING_FOR_HUMAN or PR_OPEN
 * without activity for that many days no longer holds overlapping queued tasks back (`staleness`). `0` =
 * never stale: such a task holds until it is done.
 */
export const OVERLAP_STALE_DEFAULT = 3

/** the states in which a task in flight goes stale: it waits for a person, nothing moves it on */
export const STALE_STATES: readonly WorkItem['state'][] = ['REVIEW', 'WAITING_FOR_HUMAN', 'PR_OPEN']

/** tiller.yaml `factory.queue`, as `queueSetting` checks it */
export interface QueueSetting {
  overlap: OverlapMode
  overlap_stale_days: number
}

/**
 * `overlap_stale_days` checked: a whole number of days, 0 or more (0 = never stale);
 * undefined when absent. `where` = the key, as the error names it.
 */
export function staleDaysSetting(raw: unknown, where: string): number | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0)
    throw new UserError(
      `tiller.yaml ${where}: ${JSON.stringify(raw)} is not a whole number of days (0 = never stale)`,
    )
  return raw
}

/**
 * tiller.yaml `factory.queue`, checked: `overlap` is `hold` or `off` (`hold` when absent),
 * `overlap_stale_days` a whole number of days, 0 or more (`OVERLAP_STALE_DEFAULT` when absent).
 */
export function queueSetting(raw: unknown): QueueSetting {
  const defaults = { overlap: OVERLAP_DEFAULT, overlap_stale_days: OVERLAP_STALE_DEFAULT }
  if (raw === undefined || raw === null) return defaults
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new UserError('tiller.yaml factory.queue: a map, for example { overlap: hold }')
  const { overlap, overlap_stale_days, ...rest } = raw as Record<string, unknown>
  const unknown = Object.keys(rest)
  if (unknown.length)
    throw new UserError(`tiller.yaml factory.queue: unknown key ${unknown.join(', ')}`)
  if (overlap !== undefined && overlap !== null && !OVERLAP_MODES.includes(overlap as OverlapMode))
    throw new UserError(
      `tiller.yaml factory.queue.overlap: ${JSON.stringify(overlap)} is not one of ${OVERLAP_MODES.join(', ')}`,
    )
  return {
    overlap: (overlap ?? OVERLAP_DEFAULT) as OverlapMode,
    overlap_stale_days:
      staleDaysSetting(overlap_stale_days, 'factory.queue.overlap_stale_days') ??
      OVERLAP_STALE_DEFAULT,
  }
}

/**
 * A task that is about to start and whose estimated files overlap with work in flight on the same
 * repository: a running task, a task of the factory with an open pull request, or a task that
 * has run and is not done yet (between rounds, waiting for a person). Started side by
 * side, the later one meets the earlier one as a moved base (a merge into its branch, often a
 * conflict); queued behind it, it starts from the base that already has it (`runs.ts` moves a
 * held task to the current head of its branch when its turn comes).
 */
export interface FileHold {
  /** the task it waits for */
  id: string
  state: WorkItem['state']
  /**
   * `running` = its run is under way; `pr` = its pull request is open; `started` = it has run, is
   * not done and has no open pull request (queued for its next round, waiting for a person)
   */
  why: 'running' | 'pr' | 'started'
  /** the number of the open pull request (`why: pr`) */
  pr?: number
  /** the files both are expected to change, as the preflight named them */
  files: string[]
  /**
   * set when the task is stale (`staleness`): in one of {@link STALE_STATES} without activity
   * for `days` whole days, at least the `after` days of `overlap_stale_days`. It holds no one.
   */
  stale?: { days: number; after: number }
}

// what a preflight names a file by: `path — why`, `` `path` (new) ``, `./path:` … Parentheses are
// kept: a route group (`app/(marketing)/page.tsx`) is part of the path, and `(new)` after the
// path is a word of its own.
const LEADING = /^[\s"'`*-]+/
const TRAILING = /["'`*,;:.]+$/
const GLOB = /[*?{[]/
/**
 * A segment whose brackets are a name, not a glob: the dynamic routes of Next.js and SvelteKit
 * (`[id]`, `[...slug]`, `[[...slug]]`, `[id].tsx`). The brackets open the segment and close at its
 * end or before its extension.
 */
const ROUTE_SEGMENT = /^\[\[?(\.\.\.)?[A-Za-z0-9_-]+\]\]?(\.[A-Za-z0-9.]+)?$/

/**
 * `p` cut before the segment of its first wildcard: the directory the glob lies in stands for
 * it. Brackets that form a route segment are not a wildcard.
 */
function cutAtGlob(p: string): string {
  let at = 0
  for (const seg of p.split('/')) {
    if (!ROUTE_SEGMENT.test(seg) && GLOB.test(seg)) return p.slice(0, at)
    at += seg.length + 1
  }
  return p
}

const count = (s: string, c: string) => s.split(c).length - 1

/**
 * The repo-relative path in one preflight `files` entry, or undefined when the entry names none
 * (a sentence, a bare word). A directory keeps its trailing `/`, a glob is cut to the directory
 * it lies in: both stand for every file below. Brackets that form a whole segment
 * (`app/[id]/page.tsx`) are a route's name and taken literally; so are parentheses.
 */
export function entryPath(entry: string): string | undefined {
  const first = entry.replace(LEADING, '').split(/\s+/)[0] ?? ''
  let p = first
    .replace(TRAILING, '')
    .replace(/^\/workspace\//, '')
    .replace(/^\.\//, '')
  // a bracket or parenthesis around the path (`[src/a.ts]`) belongs to the entry: one that opens
  // the path but does not close in its first segment, or closes what the path did not open
  for (const [open, close] of [
    ['[', ']'],
    ['(', ')'],
  ] as const) {
    if (p.startsWith(open) && !(p.split('/')[0] ?? '').includes(close)) p = p.slice(1)
    while (p.endsWith(close) && count(p, close) > count(p, open)) p = p.slice(0, -1)
  }
  p = cutAtGlob(p.replace(TRAILING, ''))
  if (!p || p.startsWith('/') || p.split('/').includes('..')) return undefined
  // `README.md`, `src/a.ts`, `docs/`: a path has a slash or an extension; `persistence` has neither
  if (!p.includes('/') && !/\.[A-Za-z0-9]+$/.test(p)) return undefined
  return p
}

/** The distinct paths a preflight's `files` list names. */
export function estimatedPaths(files: readonly string[]): string[] {
  const out = new Set<string>()
  for (const f of files) {
    const p = entryPath(f)
    if (p) out.add(p)
  }
  return [...out]
}

/** a path covers another: the same file, or a directory (or glob prefix) the other lies under */
const covers = (a: string, b: string) => a === b || (a.endsWith('/') && b.startsWith(a))

/** The paths of `mine` that `theirs` touches too, in the order of `mine`. */
export function sharedPaths(mine: readonly string[], theirs: readonly string[]): string[] {
  return mine.filter((m) => theirs.some((t) => covers(m, t) || covers(t, m)))
}

/** The paths a task's preflight estimated; empty = no estimate (none ran, skipped, failed). */
export function estimateOf(items: WorkItems, id: string): string[] {
  return estimatedPaths(items.preflight(id)?.report?.files ?? [])
}

/** One task of work in flight, with what its preflight estimated. */
export interface InFlight {
  item: WorkItem
  why: FileHold['why']
  pr?: number
  paths: string[]
  /**
   * when its work last moved (`WorkItems.lastActivity`: a person's action, a run, a push of
   * the factory, on an open pull request a person's comment or review; else its creation), ms since the epoch
   */
  activity: number
  /** in PR_OPEN, and no sync has read its pull request yet: whether people write on it is not known */
  unread?: true
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Whether the work in flight `f` is stale under `overlap_stale_days` = `after` at `now`: in one of
 * {@link STALE_STATES} (with or without an open pull request) and without activity for at least
 * `after` whole days. A running task (or one taken off the queue) never is, whatever its state
 * says, nor is one QUEUED for its next round, nor one in PR_OPEN whose pull request no sync has
 * read yet (after an upgrade, say); `after` 0 = never.
 */
export function staleness(f: InFlight, after: number, now: number): FileHold['stale'] | undefined {
  if (after <= 0 || f.unread || f.why === 'running' || !STALE_STATES.includes(f.item.state))
    return undefined
  const days = Math.floor((now - f.activity) / DAY_MS)
  return days >= after ? { days, after } : undefined
}

/** what the queue weighs a hold with: `overlap_stale_days` of the task's repository, and the time */
export interface HoldOptions {
  /** `overlap_stale_days`; default `OVERLAP_STALE_DEFAULT` */
  staleDays?: number
  /** ms since the epoch; default now */
  now?: number
}

/**
 * The work in flight that queued tasks are compared with, read once per pass of the queue:
 * running tasks first (or taken off the queue, `active`, and not RUNNING yet: they move the base
 * next), then tasks with an open pull request, then every other task that has run and is not
 * COMPLETED, CANCELLED or FAILED: one between rounds of the review loop (QUEUED for its next
 * run), in REVIEW or WAITING_FOR_HUMAN, with no pull request yet. Its next run moves the base the
 * same way. Only those with an estimate: one without cannot hold anyone back. A task a person parked
 * (`parking.ts`) is left out, whatever it is doing: it holds no one and is not named.
 */
export function inFlight(items: WorkItems, active: ReadonlySet<string>): InFlight[] {
  const out: Omit<InFlight, 'activity'>[] = []
  // the parked ones count as seen
  const seen = items.allParked()
  const add = (item: WorkItem, why: FileHold['why'], pr?: number) => {
    if (seen.has(item.id)) return
    seen.add(item.id)
    const paths = estimateOf(items, item.id)
    if (paths.length) out.push({ item, why, ...(pr ? { pr } : {}), paths })
  }
  for (const item of items.inState('RUNNING')) add(item, 'running')
  for (const id of active) {
    const item = items.get(id)
    if (item && !['COMPLETED', 'CANCELLED'].includes(item.state)) add(item, 'running')
  }
  for (const { item, pr } of items.pulls.open()) add(item, 'pr', pr.number)
  for (const item of items.started()) add(item, 'started')
  // when the work last moved, for all of them in one query
  const last = items.lastActivity(out.map((f) => f.item.id))
  const read = items.pulls.activityRead()
  return out.map((f) => {
    const at = Date.parse(last.get(f.item.id) ?? f.item.created_at)
    const unread = f.item.state === 'PR_OPEN' && f.pr !== undefined && !read.has(f.item.id)
    return { ...f, activity: Number.isNaN(at) ? 0 : at, ...(unread ? { unread } : {}) }
  })
}

/**
 * Work in flight the task `id` overlaps with before its first run, in the order of `flight`.
 * Only the start waits, as for the parts of a split: once a task has run, its later runs are its
 * own. A task without an estimate overlaps with nothing: the queue cannot tell what it touches.
 * Attempts of the same group do the same work on purpose and do not count.
 */
function overlaps(
  items: WorkItems,
  flight: readonly InFlight[],
  id: string,
  { staleDays = OVERLAP_STALE_DEFAULT, now = Date.now() }: HoldOptions,
): FileHold[] {
  if (!flight.length || items.outOfOrder(id) || items.runs(id).length > 0) return []
  const item = items.get(id)
  if (!item) return []
  const mine = estimateOf(items, id)
  if (!mine.length) return []
  const group = new Set(items.attempts(id).map((a) => a.item_id))
  const out: FileHold[] = []
  for (const f of flight) {
    if (f.item.id === id || f.item.repo !== item.repo || group.has(f.item.id)) continue
    // a task that builds on this one (waits for it, directly or further down its series) holding
    // it back would leave each waiting for the other
    if (buildsOn(items, f.item.id, id)) continue
    const files = sharedPaths(mine, f.paths)
    if (!files.length) continue
    const stale = staleness(f, staleDays, now)
    out.push({
      id: f.item.id,
      state: f.item.state,
      why: f.why,
      ...(f.pr ? { pr: f.pr } : {}),
      files,
      ...(stale ? { stale } : {}),
    })
  }
  return out
}

/**
 * Whether `id` waits for `before`, by the part before it (`WorkItems.predecessor`, through
 * splits) or further down that series: the part before the part before it, and so on.
 */
function buildsOn(items: WorkItems, id: string, before: string): boolean {
  const seen = new Set<string>([id])
  for (let at = items.predecessor(id); at && !seen.has(at); at = items.predecessor(at)) {
    if (at === before) return true
    seen.add(at)
  }
  return false
}

/**
 * A failed task is not in flight: nothing moves it on until a human does, and its open pull
 * request would hold others back for as long as nobody looks. It holds no one. Nor does a stale
 * one (`staleness`): a task that waits for a person and that nobody touched for
 * `overlap_stale_days`.
 */
const holds = (h: FileHold) => h.state !== 'FAILED' && !h.stale

/** What the task `id` waits for before its first run, by its files; undefined = nothing. */
export function fileHold(
  items: WorkItems,
  flight: readonly InFlight[],
  id: string,
  opts: HoldOptions = {},
): FileHold | undefined {
  return overlaps(items, flight, id, opts).find(holds)
}

/**
 * A task the task `id` overlaps with but does not wait for (failed, or stale): named on the task
 * page all the same, because the conflict may still come.
 */
export function idleOverlap(
  items: WorkItems,
  flight: readonly InFlight[],
  id: string,
  opts: HoldOptions = {},
): FileHold | undefined {
  return overlaps(items, flight, id, opts).find((h) => !holds(h))
}

/** The queue held the task back at some point: its timeline says so ({@link heldEvent}). */
export function wasHeld(items: WorkItems, id: string): boolean {
  return items.events(id).some((e) => e.actor === 'factory' && e.cause === 'held')
}

const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`

/** what a person can do about a wait for the task `id`: how every "waits for" text ends */
const waysOut = (id: string) => `Three ways out: wait, park ${id}, or send this one out of order`

/** How the task page and the timeline say it: what it waits for, why, and what to do about it. */
export function describeHold(h: FileHold): string {
  const more = h.files.length > 5 ? ` and ${h.files.length - 5} more` : ''
  const both = `both are expected to change ${h.files.slice(0, 5).join(', ')}${more}`
  const pr = h.pr ? `, PR #${h.pr} open` : ''
  if (h.stale)
    return `overlaps with ${h.id} (${h.state}${pr}, no activity for ${days(h.stale.days)}): ${both}. Does not wait for a task without activity for ${days(h.stale.after)}`
  if (!holds(h))
    return `overlaps with ${h.id} (FAILED${pr}): ${both}. Does not wait for a failed task`
  // how each begins is what `event-cause.ts` reads an old entry by
  if (h.why === 'running')
    return `waits for ${h.id}, which is running: ${both}. Starts once ${h.id} is done (its pull request merged or closed, or the task completed, cancelled or failed). ${waysOut(h.id)}`
  if (h.why === 'started')
    return `waits for ${h.id} (${h.state}, no open pull request): ${both}. Starts once ${h.id} is done (its pull request merged or closed, or the task completed, cancelled or failed). ${waysOut(h.id)}`
  return `waits for ${h.id} (PR #${h.pr} open): ${both}. Starts when that pull request is merged or closed. ${waysOut(h.id)}`
}

/** the timeline entry of a task the queue holds back behind `h` (one `fileHold` returned) */
export const heldEvent = (h: FileHold): Said<'held'> => ({
  text: describeHold(h),
  cause: 'held',
  detail: { task: h.id },
})

import type { WorkItems } from './items.js'
import type { WorkItem } from './model.js'

/**
 * A task that is about to start and whose estimated files overlap with work in flight on the same
 * repository: a running task, or a task of the factory with an open pull request. Started side by
 * side, the later one meets the earlier one as a moved base (a merge into its branch, often a
 * conflict); queued behind it, it starts from the base that already has it.
 */
export interface FileHold {
  /** the task it waits for */
  id: string
  state: WorkItem['state']
  /** `running` = its run is under way; `pr` = its pull request is open */
  why: 'running' | 'pr'
  /** the number of the open pull request (`why: pr`) */
  pr?: number
  /** the files both are expected to change, as the preflight named them */
  files: string[]
}

// what a preflight names a file by: `path — why`, `` `path` (new) ``, `./path:` …
const LEADING = /^[\s"'`*([-]+/
const TRAILING = /["'`*),;:.\]]+$/

/**
 * The repo-relative path in one preflight `files` entry, or undefined when the entry names none
 * (a sentence, a bare word). A directory keeps its trailing `/`, a glob is cut at its first
 * wildcard: both stand for every file below.
 */
export function entryPath(entry: string): string | undefined {
  const first = entry.replace(LEADING, '').split(/\s+/)[0] ?? ''
  let p = first
    .replace(TRAILING, '')
    .replace(/^\/workspace\//, '')
    .replace(/^\.\//, '')
  const glob = p.search(/[*?{[]/)
  if (glob >= 0) p = p.slice(0, glob)
  if (!p || p.startsWith('/') || p.includes('..')) return undefined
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

/**
 * What the task `id` waits for before its first run, by its files; undefined = nothing. Only the
 * start waits, as for the parts of a split: once a task has run, its later runs are its own. A
 * task without an estimate is never held, and holds no one: the queue cannot tell what it touches.
 * `active` = tasks the worker has taken off the queue and that may not show RUNNING yet.
 * Attempts of the same group are not held by each other: they do the same work on purpose.
 */
export function fileHold(
  items: WorkItems,
  active: ReadonlySet<string>,
  id: string,
): FileHold | undefined {
  if (items.outOfOrder(id) || items.runs(id).length > 0) return undefined
  const item = items.get(id)
  if (!item) return undefined
  const mine = estimateOf(items, id)
  if (!mine.length) return undefined
  const group = new Set(items.attempts(id).map((a) => a.item_id))
  const others = (x: WorkItem) => x.id !== id && x.repo === item.repo && !group.has(x.id)
  const check = (other: WorkItem, why: FileHold['why'], pr?: number): FileHold | undefined => {
    const files = sharedPaths(mine, estimateOf(items, other.id))
    if (!files.length) return undefined
    return { id: other.id, state: other.state, why, ...(pr ? { pr } : {}), files }
  }
  // running first (or taken off the queue in this pass, not RUNNING yet): it moves the base next
  for (const other of items.list()) {
    if (!others(other) || !(other.state === 'RUNNING' || active.has(other.id))) continue
    const hold = check(other, 'running')
    if (hold) return hold
  }
  for (const { item: other, pr } of items.pulls.open()) {
    if (!others(other)) continue
    const hold = check(other, 'pr', pr.number)
    if (hold) return hold
  }
  return undefined
}

/** How the task page and the timeline say it: what it waits for, and why. */
export function describeHold(h: FileHold): string {
  const more = h.files.length > 5 ? ` and ${h.files.length - 5} more` : ''
  const both = `both are expected to change ${h.files.slice(0, 5).join(', ')}${more}`
  return h.why === 'running'
    ? `waits for ${h.id}, which is running: ${both}. Starts once ${h.id} is done (its pull request merged or closed, or its run ended without one)`
    : `waits for ${h.id} (PR #${h.pr} open): ${both}. Starts when that pull request is merged or closed`
}

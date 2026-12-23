import type { Preflight } from './items.js'
import type { WorkEvent, WorkItem, WorkRun } from './model.js'
import { HELD } from './overlap.js'

/** Everything the factory recorded about one task. */
export interface TaskFacts {
  item: WorkItem
  runs: WorkRun[]
  /** model of the task's last run; undefined = it has not run */
  model?: string
  events: WorkEvent[]
  preflight?: Preflight
  /** what writing the task's approach cost */
  approachCost?: number
  /** what the second reader's readings of this task cost */
  reviewCost?: number
  pr?: { number: number; url: string }
}

/**
 * Counts over a set of tasks and the ratios the product is steered by: human
 * interventions per task, first-pass delivery, cost per delivered task. Ratios are null while
 * their denominator is zero.
 */
export interface GroupMetrics {
  tasks: number
  /** an agent ran at least once */
  ran: number
  /** verified work reached the human: a PR exists (only verified branches are pushed), or the last verification passed */
  delivered: number
  /** the human took it: PR merged or task accepted */
  accepted: number
  /** delivered by a single run without any intervention */
  firstPass: number
  /** human messages after work started: answers to questions and review feedback */
  interventions: number
  runs: number
  /** runs, preflights, approaches and readings of every task in the group, wasted ones included */
  cost_usd: number
  agent_s: number
  interventionsPerTask: number | null
  firstPassRate: number | null
  costPerDelivered: number | null
  costPerAccepted: number | null
}

/**
 * Does verification predict acceptance: what the human decided about work that reached them
 * verified on a pull request. Only decided PRs say anything; open ones are pending.
 */
export interface ReviewOutcomes {
  /** PRs the factory opened (every one passed verification first) */
  prs: number
  /** merged without the human asking for anything after the PR opened */
  acceptedAsIs: number
  /** merged after at least one message from the human */
  acceptedAfterChanges: number
  /** closed without merge */
  rejected: number
  pending: number
  /** accepted as is / decided; null until a PR has been decided */
  asIsRate: number | null
}

/**
 * How often a task met a moved base, for the tasks that ran, by the week they were created (its
 * Monday, UTC): `merges` = the factory merged the base branch into the task's branch (an update),
 * `conflicts` = that merge left conflicts, or the pull request was found conflicting with its
 * base; the finding and the update count as one, in either order. `held` = tasks the queue held back
 * behind work their files overlap with. Week over week, it shows what holding tasks back does to
 * merges and conflicts.
 */
export interface BaseMoves {
  key: string
  tasks: number
  held: number
  merges: number
  conflicts: number
  mergesPerTask: number | null
  conflictsPerTask: number | null
}

export interface FactoryMetrics {
  total: GroupMetrics
  review: ReviewOutcomes
  /** how far tasks got; each stage counts the tasks that reached it */
  funnel: { stage: string; tasks: number }[]
  preflight: Record<string, number>
  /** verdicts of every verification the factory ran */
  verification: { pass: number; fail: number; error: number }
  byRepo: ({ key: string } & GroupMetrics)[]
  byConfig: ({ key: string } & GroupMetrics)[]
  /** tasks that ran, under the model of their last run */
  byModel: ({ key: string } & GroupMetrics)[]
  /** base merges and conflicts per task, week by week */
  baseMoves: BaseMoves[]
  /** tasks marked as experiments: in none of the figures above */
  experiments: number
}

const ratio = (n: number, d: number) => (d ? n / d : null)

const lastVerdict = (t: Pick<TaskFacts, 'events'>) =>
  t.events.findLast((e) => e.kind === 'verification' && e.actor === 'factory')?.verdict?.status ??
  'none'

/** verified work reached the human: a PR exists, or the last verification passed */
export const delivered = (t: Pick<TaskFacts, 'pr' | 'events'>) =>
  Boolean(t.pr) || lastVerdict(t) === 'pass'

/** messages after the first assessment or run started; earlier ones are the task's instructions */
function interventions(t: Pick<TaskFacts, 'events'>): number {
  const start = t.events.find((e) => e.kind === 'run_started' || e.kind === 'preflight')
  if (!start) return 0
  // the factory's own messages to the agent (a conflict to resolve) are not a human stepping in
  return t.events.filter((e) => e.kind === 'message' && e.actor === 'human' && e.id > start.id)
    .length
}

/**
 * First pass: delivered by a single run without a human message after work started. The rate is
 * over delivered tasks (`firstPassRate`); `tiller analyze` uses the same.
 */
export const firstPass = (t: Pick<TaskFacts, 'pr' | 'events'> & { runs: unknown[] }) =>
  delivered(t) && t.runs.length === 1 && interventions(t) === 0

function group(tasks: TaskFacts[]): GroupMetrics {
  const ran = tasks.filter((t) => t.runs.length > 0)
  const done = tasks.filter(delivered)
  const accepted = tasks.filter((t) => t.item.state === 'COMPLETED').length
  const sum = (f: (t: TaskFacts) => number) => tasks.reduce((s, t) => s + f(t), 0)
  const cost = sum(
    (t) =>
      t.runs.reduce((s, r) => s + (r.cost_usd ?? 0), 0) +
      (t.preflight?.cost_usd ?? 0) +
      (t.approachCost ?? 0) +
      (t.reviewCost ?? 0),
  )
  const asked = sum(interventions)
  const firstPassed = tasks.filter(firstPass).length
  return {
    tasks: tasks.length,
    ran: ran.length,
    delivered: done.length,
    accepted,
    firstPass: firstPassed,
    interventions: asked,
    runs: sum((t) => t.runs.length),
    cost_usd: cost,
    agent_s: sum((t) => t.runs.reduce((s, r) => s + (r.duration_s ?? 0), 0)),
    interventionsPerTask: ratio(asked, ran.length),
    firstPassRate: ratio(firstPassed, done.length),
    costPerDelivered: ratio(cost, done.length),
    costPerAccepted: ratio(cost, accepted),
  }
}

function reviewOutcomes(tasks: TaskFacts[]): ReviewOutcomes {
  const out = { prs: 0, acceptedAsIs: 0, acceptedAfterChanges: 0, rejected: 0, pending: 0 }
  for (const t of tasks) {
    if (!t.pr) continue
    out.prs++
    // a delivery that opened none (`no pull request: …`) is not the pull request opening
    const opened = t.events.find((e) => e.kind === 'pr' && !e.text?.startsWith('no pull request'))
    const asked = t.events.some(
      (e) => e.kind === 'message' && e.actor === 'human' && opened && e.id > opened.id,
    )
    if (t.item.state === 'COMPLETED') asked ? out.acceptedAfterChanges++ : out.acceptedAsIs++
    else if (t.item.state === 'CANCELLED') out.rejected++
    else out.pending++
  }
  const decided = out.acceptedAsIs + out.acceptedAfterChanges + out.rejected
  return { ...out, asIsRate: ratio(out.acceptedAsIs, decided) }
}

// the timeline entries of `sync.ts`: an update from the base branch, a pull request in conflict
// (the queue's own entries are matched by `HELD` of `overlap.ts`)
const PR_CONFLICT = /^PR #\d+ conflicts with /
const UPDATE = /^update [0-9a-f]+ → ([0-9a-f]+): (merged without conflicts|\d+ file\(s\) conflict)/

/** an update on the timeline: the base head it merged and whether that left conflicts */
function update(e: WorkEvent): { head: string; conflict: boolean } | undefined {
  if (e.actor !== 'factory' || e.kind !== 'state') return undefined
  const m = UPDATE.exec(e.text ?? '')
  return m ? { head: m[1] as string, conflict: m[2] !== 'merged without conflicts' } : undefined
}

/**
 * The conflicts of one task, each counted once: keyed on the base head it is resolved onto. An
 * update that merged a head with conflicts is the conflict with that head. The forge finding the
 * pull request conflicting is the same conflict either way round:
 * - logged after such an update, with no update since (the agent has not resolved it yet): the
 *   conflict with the head that update merged;
 * - else: the conflict with the head the next update merges (with conflicts, or cleanly after
 *   all); none yet = a conflict of its own, with what the task is based on now.
 */
function conflicts(t: TaskFacts): number {
  const keys = new Set<string>()
  const events = t.events.filter((e) => e.actor === 'factory')
  let last: { head: string; conflict: boolean } | undefined
  for (const [i, e] of events.entries()) {
    const u = update(e)
    if (u) {
      last = u
      if (u.conflict) keys.add(u.head)
      continue
    }
    if (e.kind !== 'pr' || !PR_CONFLICT.test(e.text ?? '')) continue
    if (last?.conflict) keys.add(last.head)
    else {
      const next = events
        .slice(i + 1)
        .map(update)
        .find(Boolean)
      keys.add(next ? next.head : `unresolved after ${last?.head ?? 'the first base'}`)
    }
  }
  return keys.size
}

const factoryText = (t: TaskFacts, kinds: WorkEvent['kind'][], re: RegExp) =>
  t.events.filter((e) => e.actor === 'factory' && kinds.includes(e.kind) && re.test(e.text ?? ''))
    .length

/** the Monday (UTC) of the week `at` falls in, as YYYY-MM-DD */
export function weekOf(at: string): string {
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return 'unknown'
  d.setUTCHours(0, 0, 0, 0)
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  return d.toISOString().slice(0, 10)
}

function baseMoves(tasks: TaskFacts[]): BaseMoves[] {
  const ran = tasks.filter((t) => t.runs.length > 0)
  return [...new Set(ran.map((t) => weekOf(t.item.created_at)))].sort().map((key) => {
    const week = ran.filter((t) => weekOf(t.item.created_at) === key)
    const sum = (f: (t: TaskFacts) => number) => week.reduce((s, t) => s + f(t), 0)
    const merges = sum((t) => factoryText(t, ['state'], UPDATE))
    const conflicted = sum(conflicts)
    return {
      key,
      tasks: week.length,
      held: week.filter((t) => factoryText(t, ['state'], HELD) > 0).length,
      merges,
      conflicts: conflicted,
      mergesPerTask: ratio(merges, week.length),
      conflictsPerTask: ratio(conflicted, week.length),
    }
  })
}

const by = (tasks: TaskFacts[], key: (t: TaskFacts) => string) =>
  [...new Set(tasks.map(key))]
    .sort()
    .map((k) => ({ key: k, ...group(tasks.filter((t) => key(t) === k)) }))

export function factoryMetrics(tasks: TaskFacts[], experiments = 0): FactoryMetrics {
  const count = (f: (t: TaskFacts) => boolean) => tasks.filter(f).length
  const preflight: Record<string, number> = {}
  for (const t of tasks)
    if (t.preflight) preflight[t.preflight.verdict] = (preflight[t.preflight.verdict] ?? 0) + 1
  const verification = { pass: 0, fail: 0, error: 0 }
  for (const e of tasks.flatMap((t) => t.events)) {
    if (e.kind === 'verification' && e.verdict) verification[e.verdict.status]++
  }
  const stopped = (t: TaskFacts) =>
    t.runs.length === 0 && ['too_large', 'unclear', 'error'].includes(t.preflight?.verdict ?? '')
  return {
    total: group(tasks),
    review: reviewOutcomes(tasks),
    funnel: [
      { stage: 'Created', tasks: tasks.length },
      {
        stage: 'Started (assessed or run)',
        tasks: count((t) => Boolean(t.preflight) || t.runs.length > 0),
      },
      { stage: 'Stopped by preflight', tasks: count(stopped) },
      { stage: 'Agent ran', tasks: count((t) => t.runs.length > 0) },
      { stage: 'Delivered (verified)', tasks: count(delivered) },
      { stage: 'Pull request opened', tasks: count((t) => Boolean(t.pr)) },
      { stage: 'Accepted', tasks: count((t) => t.item.state === 'COMPLETED') },
    ],
    preflight,
    verification,
    byRepo: by(tasks, (t) => t.item.repo),
    byConfig: by(tasks, (t) => t.item.config),
    byModel: by(
      tasks.filter((t) => t.runs.length > 0),
      (t) => t.model ?? 'unknown',
    ),
    baseMoves: baseMoves(tasks),
    experiments,
  }
}

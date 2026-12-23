import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Config } from '../config/config.js'
import type { Store } from '../store/store.js'
import { TEST_RUN } from '../transcript/metrics.js'
import { parseTranscript, type TranscriptEvent } from '../transcript/transcript.js'
import { AUTO_QUEUED } from './auto-queue.js'
import type { FactoryCost } from './factory-costs.js'
import { WorkItems } from './items.js'
import { delivered, firstPass } from './metrics.js'
import type { WorkEvent, WorkItem, WorkRun } from './model.js'

/**
 * `tiller analyze`: the factory's own runs as a report. What used to be hand-written queries over
 * `work_*` and a script over the transcripts, in one place, so the next change of the factory is
 * judged the same way as the last. Read-only: it works on a `Store` opened read-only.
 */

/** One reading of the second reader, or of the deep reader (`reader: 'deep'`). */
export interface Reading {
  run_id: string
  /** absent = the second reader's (a row from before readers were named) */
  reader?: 'second' | 'deep'
  verdict: string
  cost_usd: number | null
  duration_s: number | null
  created_at: string
  /** `full` or `round` (only a round's change against the findings it answered); omitted = full */
  scope?: string
}

/** A write run, with its transcript when one is there and its harness has a parser. */
export interface AnalyzedRun {
  run: WorkRun
  transcript?: TranscriptEvent[]
}

export interface AnalyzedTask {
  item: WorkItem
  /** the task's pull request; undefined = none */
  pr?: { number: number; url: string }
  runs: AnalyzedRun[]
  events: WorkEvent[]
  preflight?: { cost_usd: number | null; duration_s: number | null }
  /** the approach written before the first run; undefined = none */
  approach?: { cost_usd: number | null }
  readings: Reading[]
  /** the review loop (`review-loop.ts`) as stored; undefined = it never ran on the task */
  loop?: TaskLoop
}

/** A task's review loop as the store has it: rounds, the outcome of each finding, the stop. */
export interface TaskLoop {
  rounds: number
  /** what the write runs of each round cost: every run since it was sent, up to the one that answered it */
  roundRunsCost_usd: number
  findings: { outcome: string; counts: boolean }[]
  /** why it last stopped, and when; null = it has not stopped (a round is open) */
  stop: { stop: string; at: string } | null
}

export interface AnalyzeFilter {
  /** tasks created on or after this instant (ISO) */
  since?: string
  /** tasks of this repository (owner/name) */
  repo?: string
}

/** What started a write run. */
export const TRIGGERS = [
  'first', // the task's first queueing
  'person', // a person queued it again (a message, a PR comment, the button)
  'review_round', // the factory: the second reader's concerns went back to the agent
  'moved_base', // the factory: the base branch moved on and the update conflicts
  'ci', // the repository's CI failed on the pull request
  'auto_queue', // the factory queued it by itself (security.queue: auto)
  'retry', // no new queueing: the retry of a run the model API's rate limit cut off
] as const
export type Trigger = (typeof TRIGGERS)[number]

/** Kinds of shell commands in a transcript, in the order they are told apart: the first counts. */
export const COMMAND_KINDS = [
  'edit',
  'test',
  'install',
  'lint',
  'build',
  'git',
  'search',
  'read',
  'other',
] as const
export type CommandKind = (typeof COMMAND_KINDS)[number]

export interface Distribution {
  n: number
  median: number | null
  p90: number | null
  total: number
}

export interface Spend {
  count: number
  cost_usd: number
}

export interface Analysis {
  filter: { since: string | null; repo: string | null }
  tasks: number
  /** tasks marked as experiments: in no figure */
  experiments: number
  spend: {
    runs: Spend
    /** the second reader's */
    readings: Spend
    /** the deep reader's, of changes to a path of `review.deep` */
    deepReadings: Spend
    preflights: Spend
    approaches: Spend
    /** what the tasks cost: runs, readings, deep readings, preflights, approaches */
    total_usd: number
    /**
     * `tiller task review --reread` batches started in the period (`--since`; of all
     * repositories): readings read again, apart from the tasks' spend: in no task's cost, not in
     * `total_usd`, counted by no budget. `count` = readings; `interrupted` = batches that never
     * finished (what they spent up to then is counted).
     */
    reread: Spend & { batches: number; interrupted: number }
    /**
     * `tiller task followups --replay` batches started in the period, likewise apart from the
     * tasks' spend; `count` = rounds replayed (each in two arms, with their readings)
     */
    followups: Spend & { batches: number; interrupted: number }
    /** tasks the human took (merged or accepted) */
    completed: number
    costPerCompleted: number | null
    /** verified work reached the human: a pull request, or the last verification passed */
    delivered: number
    /** as `tiller task metrics`: delivered by one run without a human message after work started, of the delivered */
    firstPassRate: number | null
    /** write runs per task that ran */
    runsPerTask: number | null
  }
  /** seconds per phase of a round (one write run), and from created to completed */
  time: {
    phases: ({ phase: string } & Distribution)[]
    createdToCompleted: Distribution
  }
  triggers: Record<Trigger, number>
  /** per verdict of the second reader: readings, and how many a human message followed */
  reader: { verdict: string; readings: number; followedByHuman: number; rate: number | null }[]
  /**
   * What readings cost, full ones and round ones apart, and per task with a reading: what a
   * period before round readings (`--since`, or a database copy) is compared with.
   */
  readingCost: {
    full: Spend & { perReading: number | null }
    round: Spend & { perReading: number | null }
    /** tasks with at least one reading */
    tasks: number
    perTask: number | null
  }
  /**
   * The review loop: rounds, what became of the findings it weighed, why it stopped, and the
   * human messages after it stopped per task (the findings a person still adds at the final
   * review: the figure the loop is meant to bring down).
   */
  loop: {
    tasks: number
    rounds: number
    roundsPerTask: number | null
    /** readings and round runs of the tasks with a loop, per task */
    costPerTask: number | null
    outcomes: Record<string, number>
    stops: Record<string, number>
    humanAfter: number
    humanAfterPerTask: number | null
  }
  transcripts: {
    /** write runs */
    runs: number
    /** of them, with a transcript that could be read */
    read: number
    commands: Record<CommandKind, number>
    commandsPerRun: Distribution
    toolCallsPerRun: Distribution
    toolErrors: number
    toolErrorsPerRun: Distribution
    /** tool calls before the first edit; runs without an edit are counted apart */
    callsBeforeFirstEdit: Distribution
    runsWithoutEdit: number
    tokens: { input: number; output: number; cache_read: number; cache_creation: number }
  }
}

const ratio = (n: number, d: number) => (d ? n / d : null)

export function distribution(values: number[]): Distribution {
  const v = [...values].sort((a, b) => a - b)
  const at = (q: number) =>
    v.length ? (v[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)] as number) : null
  return {
    n: v.length,
    median: v.length
      ? v.length % 2
        ? (v[(v.length - 1) / 2] as number)
        : ((v[v.length / 2 - 1] as number) + (v[v.length / 2] as number)) / 2
      : null,
    p90: at(0.9),
    total: v.reduce((s, x) => s + x, 0),
  }
}

const seconds = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 1000

/** What started the write run whose `run_started` entry is `started`. */
export function triggerOf(events: WorkEvent[], started: WorkEvent): Trigger {
  const before = events.filter((e) => e.id < started.id)
  const previousRun = before.findLast((e) => e.kind === 'run_started')
  const queued = before.findLast(
    (e) => e.kind === 'enqueued' && (!previousRun || e.id > previousRun.id),
  )
  if (!queued) return previousRun ? 'retry' : 'first'
  const text = queued.text ?? ''
  if (queued.actor === 'factory' && queued.cause === 'review_round') return 'review_round'
  if (queued.cause === 'ci_failed') return 'ci'
  if (queued.cause === 'base_update') return 'moved_base'
  // an entry from before these causes were kept: its text
  if (queued.cause === null && text.startsWith('CI failed')) return 'ci'
  if (queued.cause === null && text.startsWith('update from')) return 'moved_base'
  if (queued.actor === 'factory' && text.startsWith(AUTO_QUEUED)) return 'auto_queue'
  return previousRun ? 'person' : 'first'
}

/** The entry that made the task COMPLETED: a human's acceptance or the merge of its PR. */
const completedAt = (t: AnalyzedTask) =>
  t.events.find(
    (e) =>
      (e.kind === 'state' && e.text === 'COMPLETED') ||
      (e.kind === 'pr' && Boolean(e.text?.endsWith('→ COMPLETED'))),
  )?.at ?? (t.item.state === 'COMPLETED' ? t.item.updated_at : undefined)

const SHELL_PREFIX = /^\s*(?:cd\s+\S+\s*(?:&&|;)\s*|[A-Z_]+=\S*\s+)*/

/** The shell lines of a command and the bodies of its heredocs, apart. */
function splitHeredocs(command: string): { shell: string; bodies: string } {
  const shell: string[] = []
  const bodies: string[] = []
  const lines = command.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    shell.push(line)
    for (const m of line.matchAll(/<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/g)) {
      const end = m[2]
      while (++i < lines.length && (lines[i] as string).trim() !== end)
        bodies.push(lines[i] as string)
    }
  }
  return { shell: shell.join('\n'), bodies: bodies.join('\n') }
}

/** a target of a redirect or of `tee` that is not a file of the work: a device, a scratch file */
const scratch = (target: string) => /^\/(?:dev|tmp)\//.test(target)

/** an interpreter writing files: Python, Node, Ruby, Perl code */
const WRITES_FILES =
  /\bopen\([^)]*,\s*(?:mode\s*=\s*)?['"][wax]b?\+?['"]|\.write_(?:text|bytes)\(|\bwriteFile(?:Sync)?\(|\bFile\.write\(|\bos\.(?:replace|rename)\(|\bshutil\.(?:copy\w*|move)\(/
const INTERPRETER = /(?:^|[\s;&|(])(?:python3?|node|ruby|perl|deno|bun)\b/

/**
 * Whether a shell command changes files of the work: `sed -i`, `perl -i`, a redirect or `tee`
 * into a file, an interpreter that writes files (a heredoc or `-c`/`-e`), `git apply`, `patch`.
 * Agents edit through the shell as often as through an edit tool.
 */
export function isEditCommand(command: string): boolean {
  const { shell, bodies } = splitHeredocs(command)
  // quoted strings are arguments (a sed script, code), not the shell's redirects
  const bare = shell.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''")
  if (/\b(?:g?sed|perl)\b[^|;&\n]*?\s(?:-[a-zA-Z]*i|--in-place)/.test(bare)) return true
  for (const m of bare.matchAll(/(?:^|[^0-9&<>])>>?\s*([^\s&|;<>()]+)/g))
    if (!scratch(m[1] as string)) return true
  for (const m of bare.matchAll(/(?:^|[|;&]\s*)tee\s+(?:-a\s+)?([^\s|;&]+)/g))
    if (!scratch(m[1] as string)) return true
  if (/(?:^|[\s;&|])(?:git\s+apply|patch)\s/.test(bare)) return true
  return INTERPRETER.test(bare) && WRITES_FILES.test(`${shell}\n${bodies}`)
}

/** The kind of one shell command an agent ran. */
export function commandKind(command: string): CommandKind {
  if (isEditCommand(command)) return 'edit'
  if (TEST_RUN.test(command)) return 'test'
  if (
    /\b(?:(?:pnpm|npm|yarn|bun)\s+(?:install|i|add|ci)\b|pip3?\s+install|uv\s+(?:add|sync|pip)|go\s+(?:mod|get)\b|cargo\s+(?:add|fetch))/.test(
      command,
    )
  )
    return 'install'
  if (
    /\b(?:biome|eslint|prettier|ruff|black|gofmt|golangci-lint|go vet|clippy|lint)\b/.test(command)
  )
    return 'lint'
  if (
    /\b(?:tsc|typecheck|go build|cargo (?:build|check)|make|mypy|(?:pnpm|npm|yarn|bun)(?: run)? build)\b/.test(
      command,
    )
  )
    return 'build'
  const first = command.replace(SHELL_PREFIX, '').split(/\s+/)[0] ?? ''
  if (first === 'git') return 'git'
  if (['grep', 'rg', 'find', 'fd', 'ls', 'tree', 'ag'].includes(first)) return 'search'
  if (['cat', 'head', 'tail', 'sed', 'less', 'wc', 'awk', 'nl'].includes(first)) return 'read'
  return 'other'
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'edit', 'write', 'patch'])

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** What one transcript shows: shell commands by kind, tool calls and errors, tokens. */
export function transcriptFacts(events: TranscriptEvent[]) {
  const commands = Object.fromEntries(COMMAND_KINDS.map((k) => [k, 0])) as Record<
    CommandKind,
    number
  >
  let calls = 0
  let errors = 0
  let beforeEdit: number | null = null
  const tokens = { input: 0, output: 0, cache_read: 0, cache_creation: 0 }
  for (const e of events) {
    if (e.kind === 'tool_result' && e.is_error) errors++
    if (e.kind === 'result' && e.usage) {
      tokens.input += num(e.usage.input_tokens)
      tokens.output += num(e.usage.output_tokens)
      tokens.cache_read += num(e.usage.cache_read_input_tokens)
      tokens.cache_creation += num(e.usage.cache_creation_input_tokens)
    }
    if (e.kind !== 'tool_call') continue
    const command = (e.input as { command?: unknown } | null)?.command
    const kind = typeof command === 'string' ? commandKind(command) : undefined
    if (kind) commands[kind]++
    if (beforeEdit === null && (EDIT_TOOLS.has(e.name) || kind === 'edit')) beforeEdit = calls
    calls++
  }
  return { commands, calls, errors, beforeEdit, tokens }
}

/** The report over the tasks of the filter; tasks marked as experiments are left out before. */
export function analyze(
  tasks: AnalyzedTask[],
  filter: AnalyzeFilter = {},
  experiments = 0,
  /** the factory's spend outside any task (`factory_costs`) in the period */
  factoryCosts: FactoryCost[] = [],
): Analysis {
  const sumOf = <T>(xs: T[], f: (x: T) => number | null | undefined) =>
    xs.reduce((s, x) => s + (f(x) ?? 0), 0)

  // spend
  const runs = tasks.flatMap((t) => t.runs.map((r) => r.run))
  const readings = tasks.flatMap((t) => t.readings.filter(isSecond))
  const deepReadings = tasks.flatMap((t) => t.readings.filter((r) => !isSecond(r)))
  const preflights = tasks.flatMap((t) => (t.preflight ? [t.preflight] : []))
  const approaches = tasks.flatMap((t) => (t.approach ? [t.approach] : []))
  const spend = {
    runs: { count: runs.length, cost_usd: sumOf(runs, (r) => r.cost_usd) },
    readings: { count: readings.length, cost_usd: sumOf(readings, (r) => r.cost_usd) },
    deepReadings: { count: deepReadings.length, cost_usd: sumOf(deepReadings, (r) => r.cost_usd) },
    preflights: { count: preflights.length, cost_usd: sumOf(preflights, (p) => p.cost_usd) },
    approaches: { count: approaches.length, cost_usd: sumOf(approaches, (p) => p.cost_usd) },
  }
  const total =
    spend.runs.cost_usd +
    spend.readings.cost_usd +
    spend.deepReadings.cost_usd +
    spend.preflights.cost_usd +
    spend.approaches.cost_usd
  // the second reader's readings (deep readings are always full): full and round ones apart
  const scoped = (scope: string) => {
    const of = readings.filter((r) => (r.scope ?? 'full') === scope)
    const cost_usd = sumOf(of, (r) => r.cost_usd)
    return { count: of.length, cost_usd, perReading: ratio(cost_usd, of.length) }
  }
  const readTasks = tasks.filter((t) => t.readings.some(isSecond)).length
  const readingCost = {
    full: scoped('full'),
    round: scoped('round'),
    tasks: readTasks,
    perTask: ratio(spend.readings.cost_usd, readTasks),
  }
  // spend of no task: in no task's cost and not in the total
  const batches = (kind: FactoryCost['kind']) => {
    const of = factoryCosts.filter((c) => c.kind === kind)
    return {
      count: sumOf(of, (c) => c.readings),
      cost_usd: sumOf(of, (c) => c.cost_usd),
      batches: of.length,
      interrupted: of.filter((c) => c.finished_at === null).length,
    }
  }
  const reread = batches('reread')
  const followups = batches('followups')
  const completed = tasks.filter((t) => t.item.state === 'COMPLETED')
  const done = tasks.filter(delivered)
  const ran = tasks.filter((t) => t.runs.length > 0)

  // time per phase of a round, and triggers
  const phases: Record<string, number[]> = {
    waiting: [],
    agent: [],
    verification: [],
    'second reader': [],
    delivery: [],
  }
  const triggers = Object.fromEntries(TRIGGERS.map((k) => [k, 0])) as Record<Trigger, number>
  for (const t of tasks) {
    for (const { run } of t.runs) {
      const started = t.events.find((e) => e.kind === 'run_started' && e.run_id === run.id)
      if (!started) continue
      triggers[triggerOf(t.events, started)]++
      const next = t.events.find((e) => e.kind === 'run_started' && e.id > started.id)
      const inRound = (e: WorkEvent) => e.id > started.id && (!next || e.id < next.id)
      // a retry has no queueing of its own: its wait is not a queue's
      const previous = t.events.findLast((e) => e.kind === 'run_started' && e.id < started.id)
      const queued = t.events.findLast(
        (e) => e.kind === 'enqueued' && e.id < started.id && (!previous || e.id > previous.id),
      )
      if (queued) phases.waiting?.push(seconds(queued.at, started.at))
      const finished = t.events.find(
        (e) => e.kind === 'run_finished' && e.run_id === run.id && inRound(e),
      )
      if (!finished) continue
      phases.agent?.push(seconds(started.at, finished.at))
      const verified = t.events.find(
        (e) =>
          e.kind === 'verification' && e.actor === 'factory' && e.id > finished.id && inRound(e),
      )
      if (!verified) continue
      phases.verification?.push(seconds(finished.at, verified.at))
      // the second reader's word: the proven findings are checked again before it, the deep
      // reader's and the review loop's follow it
      const read = t.events.find(
        (e) =>
          e.kind === 'review' &&
          e.actor === 'factory' &&
          e.id > verified.id &&
          inRound(e) &&
          e.text?.startsWith('second reader'),
      )
      if (read) phases['second reader']?.push(seconds(verified.at, read.at))
      const pushed = t.events.find(
        (e) =>
          e.kind === 'pr' &&
          e.run_id === run.id &&
          e.id > (read ?? verified).id &&
          inRound(e) &&
          !e.text?.startsWith('no pull request'),
      )
      if (pushed) phases.delivery?.push(seconds((read ?? verified).at, pushed.at))
    }
  }
  const createdToCompleted = completed.flatMap((t) => {
    const at = completedAt(t)
    return at ? [seconds(t.item.created_at, at)] : []
  })

  // second reader: was it followed by a human message before the task's next write run
  const reader = new Map<string, { readings: number; followed: number }>()
  for (const t of tasks) {
    for (const r of t.readings.filter(isSecond)) {
      const followed = followedByHuman(t.events, r.created_at)
      const v = reader.get(r.verdict) ?? { readings: 0, followed: 0 }
      v.readings++
      if (followed) v.followed++
      reader.set(r.verdict, v)
    }
  }

  // the review loop: per task that has one
  const looped = tasks.filter((t) => t.loop)
  const outcomes: Record<string, number> = {}
  const stops: Record<string, number> = {}
  let loopRounds = 0
  let loopCost = 0
  let humanAfter = 0
  for (const t of looped) {
    const l = t.loop as TaskLoop
    loopRounds += l.rounds
    loopCost += sumOf(t.readings, (r) => r.cost_usd) + l.roundRunsCost_usd
    for (const f of l.findings) outcomes[f.outcome] = (outcomes[f.outcome] ?? 0) + 1
    if (!l.stop) continue
    stops[l.stop.stop] = (stops[l.stop.stop] ?? 0) + 1
    const at = l.stop.at
    humanAfter += t.events.filter(
      (e) => e.kind === 'message' && e.actor === 'human' && e.at > at,
    ).length
  }
  const stopped = looped.filter((t) => t.loop?.stop).length

  // transcripts
  const facts = tasks.flatMap((t) =>
    t.runs.flatMap((r) => (r.transcript ? [transcriptFacts(r.transcript)] : [])),
  )
  const commands = Object.fromEntries(COMMAND_KINDS.map((k) => [k, 0])) as Record<
    CommandKind,
    number
  >
  const tokens = { input: 0, output: 0, cache_read: 0, cache_creation: 0 }
  for (const f of facts) {
    for (const k of COMMAND_KINDS) commands[k] += f.commands[k]
    for (const k of Object.keys(tokens) as (keyof typeof tokens)[]) tokens[k] += f.tokens[k]
  }
  const edited = facts.flatMap((f) => (f.beforeEdit === null ? [] : [f.beforeEdit]))

  return {
    filter: { since: filter.since ?? null, repo: filter.repo ?? null },
    tasks: tasks.length,
    experiments,
    spend: {
      ...spend,
      total_usd: total,
      reread,
      followups,
      completed: completed.length,
      costPerCompleted: ratio(total, completed.length),
      delivered: done.length,
      firstPassRate: ratio(tasks.filter(firstPass).length, done.length),
      runsPerTask: ratio(runs.length, ran.length),
    },
    time: {
      phases: Object.entries(phases).map(([phase, v]) => ({ phase, ...distribution(v) })),
      createdToCompleted: distribution(createdToCompleted),
    },
    triggers,
    reader: [...reader.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([verdict, v]) => ({
        verdict,
        readings: v.readings,
        followedByHuman: v.followed,
        rate: ratio(v.followed, v.readings),
      })),
    readingCost,
    loop: {
      tasks: looped.length,
      rounds: loopRounds,
      roundsPerTask: ratio(loopRounds, looped.length),
      costPerTask: ratio(loopCost, looped.length),
      outcomes,
      stops,
      humanAfter,
      humanAfterPerTask: ratio(humanAfter, stopped),
    },
    transcripts: {
      runs: runs.length,
      read: facts.length,
      commands,
      commandsPerRun: distribution(
        facts.map((f) => COMMAND_KINDS.reduce((s, k) => s + f.commands[k], 0)),
      ),
      toolCallsPerRun: distribution(facts.map((f) => f.calls)),
      toolErrors: facts.reduce((s, f) => s + f.errors, 0),
      toolErrorsPerRun: distribution(facts.map((f) => f.errors)),
      callsBeforeFirstEdit: distribution(edited),
      runsWithoutEdit: facts.length - edited.length,
      tokens,
    },
  }
}

/**
 * Was a reading made at `at` followed by a human message before the task's next write run: the
 * human acted on it (or on what it missed). How `tiller analyze` and `tiller task review
 * --reread` count it.
 */
export function followedByHuman(events: WorkEvent[], at: string): boolean {
  const nextRun = events.find((e) => e.kind === 'run_started' && e.at > at)
  return events.some(
    (e) =>
      e.kind === 'message' && e.actor === 'human' && e.at > at && (!nextRun || e.id < nextRun.id),
  )
}

/**
 * The tasks of the filter as the store and the run artifacts have them, and the factory's spend
 * outside any task started since `filter.since` (of all repositories: a batch is not one
 * repository's); nothing is written.
 */
export async function loadAnalyzedTasks(
  store: Store,
  filter: AnalyzeFilter = {},
): Promise<{ tasks: AnalyzedTask[]; experiments: number; factoryCosts: FactoryCost[] }> {
  const items = new WorkItems(store)
  const marked = items.experiments()
  const since = filter.since ? Date.parse(filter.since) : undefined
  const inFilter = items
    .list()
    .filter((i) => !filter.repo || i.repo === filter.repo)
    .filter((i) => since === undefined || Date.parse(i.created_at) >= since)
  const harness = new Map<string, Config['harness'] | undefined>()
  const harnessOf = (configId: string) => {
    if (!harness.has(configId))
      harness.set(configId, store.getConfig(configId)?.harness as Config['harness'] | undefined)
    return harness.get(configId)
  }
  const tasks = await Promise.all(
    inFilter
      .filter((i) => !marked.has(i.id))
      .map(async (item): Promise<AnalyzedTask> => {
        const runs = await Promise.all(
          items.runs(item.id).map(async (run) => ({
            run,
            transcript: await readTranscript(store.artifactsDir, run.id, harnessOf(run.config_id)),
          })),
        )
        const preflight = items.preflight(item.id)
        // an approach asked for but never run is none
        const approach = items.approach(item.id)
        return {
          item,
          runs,
          events: items.events(item.id),
          pr: items.pulls.pr(item.id),
          preflight: preflight && {
            cost_usd: preflight.cost_usd,
            duration_s: preflight.duration_s,
          },
          approach:
            approach && approach.run_id !== null ? { cost_usd: approach.cost_usd } : undefined,
          readings: store.sql.all<Reading>(
            'SELECT run_id, reader, verdict, cost_usd, duration_s, created_at, scope FROM work_reviews WHERE item_id = ? ORDER BY created_at',
            item.id,
          ),
          ...loopOf(items, item.id),
        }
      }),
  )
  return {
    tasks,
    experiments: inFilter.length - tasks.length,
    factoryCosts: items.costs.list({ since: filter.since }),
  }
}

/** a task's review loop from its tables; nothing when it never ran */
function loopOf(items: WorkItems, id: string): { loop?: TaskLoop } {
  const l = items.loops.summary(id)
  if (!l) return {}
  return {
    loop: {
      rounds: l.rounds.length,
      roundRunsCost_usd: l.rounds.reduce((s, r) => s + r.run_cost_usd, 0),
      findings: l.findings.map((f) => ({ outcome: f.outcome, counts: f.counts })),
      stop: l.stop ? { stop: l.stop.stop, at: l.stop.at } : null,
    },
  }
}

async function readTranscript(
  artifactsDir: string,
  runId: string,
  harness: Config['harness'] | undefined,
): Promise<TranscriptEvent[] | undefined> {
  if (!harness) return undefined
  const raw = await readFile(join(artifactsDir, runId, 'transcript.jsonl'), 'utf8').catch(
    () => null,
  )
  if (raw === null) return undefined
  try {
    // an odd line (not JSON, `null`, a message without its blocks) is skipped by the parser
    return parseTranscript(harness, raw)
  } catch {
    return undefined // only a harness without a transcript parser throws
  }
}

/** a reading of the second reader (a row from before readers were named is one) */
const isSecond = (r: Reading) => (r.reader ?? 'second') === 'second'

const usd = (n: number | null) => (n === null ? '—' : `$${n.toFixed(2)}`)
const pct = (n: number | null) => (n === null ? '—' : `${Math.round(n * 100)}%`)
const dec = (n: number | null) => (n === null ? '—' : n.toFixed(1))

/** a duration in seconds as people read it: 42s, 3.5m, 2.1h, 1.4d */
export function duration(s: number | null): string {
  if (s === null) return '—'
  if (s < 90) return `${Math.round(s)}s`
  if (s < 90 * 60) return `${(s / 60).toFixed(1)}m`
  if (s < 36 * 3600) return `${(s / 3600).toFixed(1)}h`
  return `${(s / 86400).toFixed(1)}d`
}

const counted = (o: Record<string, number>) =>
  Object.entries(o)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, n]) => `${k} ${n}`)
    .join(' · ') || '—'

const tokens = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}k` : String(n)

const batchWords = (b: { batches: number; interrupted: number }) =>
  `${b.batches} batch${b.batches === 1 ? '' : 'es'}${b.interrupted ? ` (${b.interrupted} interrupted)` : ''}`

/** The report as text for the terminal. */
export function renderAnalysis(a: Analysis): string {
  const scope = [
    a.filter.repo ? `repo ${a.filter.repo}` : 'all repositories',
    a.filter.since ? `tasks created since ${a.filter.since}` : 'all time',
  ].join(' · ')
  const s = a.spend
  const t = a.transcripts
  const lines = [
    `${a.tasks} tasks (${scope})${a.experiments ? ` · ${a.experiments} experiments left out` : ''}`,
    '',
    '## Spend',
    `runs        ${String(s.runs.count).padStart(5)}  ${usd(s.runs.cost_usd)}`,
    `readings    ${String(s.readings.count).padStart(5)}  ${usd(s.readings.cost_usd)}`,
    `deep reads  ${String(s.deepReadings.count).padStart(5)}  ${usd(s.deepReadings.cost_usd)}`,
    `preflights  ${String(s.preflights.count).padStart(5)}  ${usd(s.preflights.cost_usd)}`,
    `approaches  ${String(s.approaches.count).padStart(5)}  ${usd(s.approaches.cost_usd)}`,
    `total              ${usd(s.total_usd)}`,
    `reread      ${String(s.reread.count).padStart(5)}  ${usd(s.reread.cost_usd)}  tiller task review --reread: ${batchWords(s.reread)}${a.filter.repo ? ', all repositories' : ''}; not in the total, no task's cost, no budget`,
    ...(s.followups.batches
      ? [
          `followups   ${String(s.followups.count).padStart(5)}  ${usd(s.followups.cost_usd)}  tiller task followups --replay (rounds): ${batchWords(s.followups)}${a.filter.repo ? ', all repositories' : ''}; not in the total, no task's cost, no budget`,
        ]
      : []),
    `delivered ${s.delivered} · first pass ${pct(s.firstPassRate)} of delivered · completed ${s.completed} · cost per completed task ${usd(s.costPerCompleted)} · runs per task ${dec(s.runsPerTask)}`,
    '',
    '## Time (median / p90 / rounds)',
    ...a.time.phases.map(
      (p) =>
        `${p.phase.padEnd(20)}${duration(p.median).padStart(7)} ${duration(p.p90).padStart(7)} ${String(p.n).padStart(5)}`,
    ),
    `${'created → completed'.padEnd(20)}${duration(a.time.createdToCompleted.median).padStart(7)} ${duration(a.time.createdToCompleted.p90).padStart(7)} ${String(a.time.createdToCompleted.n).padStart(5)}`,
    '',
    '## What started each run',
    ...TRIGGERS.map((k) => `${k.padEnd(14)}${a.triggers[k]}`),
    '',
    '## Second reader',
    ...(a.reader.length
      ? a.reader.map(
          (r) =>
            `${r.verdict.padEnd(10)}${String(r.readings).padStart(5)} readings · a human message followed ${r.followedByHuman} (${pct(r.rate)})`,
        )
      : ['no readings']),
    ...(a.readingCost.full.count + a.readingCost.round.count
      ? [
          ...(['full', 'round'] as const).map((k) => {
            const c = a.readingCost[k]
            return `${k.padEnd(10)}${String(c.count).padStart(5)} readings · ${usd(c.cost_usd)} · ${usd(c.perReading)} per reading`
          }),
          `per task  ${usd(a.readingCost.perTask)} over ${a.readingCost.tasks} tasks with a reading`,
        ]
      : []),
    '',
    '## Review loop',
    ...(a.loop.tasks
      ? [
          `tasks ${a.loop.tasks} · rounds ${a.loop.rounds} (${dec(a.loop.roundsPerTask)} per task) · readings and round runs ${usd(a.loop.costPerTask)} per task`,
          `findings  ${counted(a.loop.outcomes)}`,
          `stopped   ${counted(a.loop.stops)}`,
          `human messages after the loop stopped: ${a.loop.humanAfter} (${dec(a.loop.humanAfterPerTask)} per task)`,
        ]
      : ['no review loop ran']),
    '',
    `## Transcripts (${t.read} of ${t.runs} runs)`,
    `commands     ${COMMAND_KINDS.map((k) => `${k} ${t.commands[k]}`).join(' · ')}`,
    `per run      commands ${dec(t.commandsPerRun.median)} · tool calls ${dec(t.toolCallsPerRun.median)} · tool errors ${dec(t.toolErrorsPerRun.median)} (median; ${t.toolErrors} errors in all)`,
    `first edit   after ${dec(t.callsBeforeFirstEdit.median)} calls (median, p90 ${dec(t.callsBeforeFirstEdit.p90)}) · ${t.runsWithoutEdit} runs without an edit`,
    `tokens       input ${tokens(t.tokens.input)} · output ${tokens(t.tokens.output)} · cache read ${tokens(t.tokens.cache_read)} · cache write ${tokens(t.tokens.cache_creation)}`,
  ]
  return lines.join('\n')
}

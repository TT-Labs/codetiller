import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  approachNext,
  CLASSIFY_MODES,
  describeSizeLimits,
  type Factory,
  HARNESSES,
  manifestLimitsLine,
  NO_MODEL,
  type ProofStatus,
  proofLines,
  proofStatusLines,
  REVIEW_LEVELS,
  type ReviewLevel,
  type Store,
  type TaskRun,
  UserError,
} from '@codetiller/core'
import type { Command } from 'commander'

import { logToStderr, withFactory } from '../env.js'
import { type FollowupsOpts, followupsCommand } from './followup-replay.js'
import { DEFAULT_MAX_WAIT_MIN, type RereadOpts, rereadCommand } from './reread.js'

/** `tiller task`: factory tasks, the agent runs a human queues on them. */
export function registerTask(program: Command) {
  const task = program.command('task').description('factory tasks: human-queued agent runs')
  registerTaskBasics(task)
  registerTaskChecks(task)
  registerTaskAttempts(task)
  registerTaskFactoryCommands(task)
}

/** create, list, show, diff, enqueue, experiment, model */
function registerTaskBasics(task: Command) {
  task
    .command('create')
    .description('new task (IMPORTED); nothing runs until you enqueue it')
    .requiredOption('--repo <owner/name>')
    .requiredOption('--title <title>')
    .option('--body <text>', '', '')
    .option('--body-file <file>')
    .option(
      '--dataset <name>',
      "a sandbox profile of this checkout (datasets/<name>/profile.yaml); default: the repository's own .factory/factory.yaml, or what `tiller repo add` proposed",
      '',
    )
    .option('--config <name>', 'configs/<name>.yaml', 'default')
    .option(
      '--ref <ref>',
      "branch to start from (default: the repository's base in tiller.yaml factory.repos, else its default branch)",
    )
    .option(
      '--model <id>',
      "run on this model instead of the default (one of factory.models for the config's harness)",
    )
    .option('--enqueue', 'queue the first run right away')
    .action(taskCreate)
  task.command('list').action(taskList)
  task
    .command('show <id>')
    .description('timeline: human messages, agent questions/summaries, runs')
    .action(taskShow)
  task
    .command('diff <id>')
    .description('the patch of the task branch against its base (git apply)')
    .action(taskDiff)
  task
    .command('enqueue <id> [message...]')
    .description('queue a run; the message (answer / feedback) goes to the agent')
    .option('--no-preflight', 'start the first run without the read-only assessment')
    .option('--model <id>', 'run on this model from now on (`default` = back to the default)')
    .option(
      '--out-of-order',
      'start without waiting: for the part before it in a split, or for running work and open pull requests its files overlap with (also for a queued task)',
    )
    .option('--as-one', 'preflight found it too large: run it as one task, without the split')
    .option(
      '--accept-recommendations',
      "answer each of the preflight's questions with the option it recommends",
    )
    .option(
      '--approach',
      'before the first run, an agent writes how it will do the task; the run waits until a person approves it (`task approach`); needs factory.approach.enabled',
    )
    .action(taskEnqueue)
  task
    .command('approach <id>')
    .description(
      'the approach written before the first run: without an option, print it; --approve or --correct queue the task',
    )
    .option('--approve', "approve the agent's approach: the first run follows it")
    .option(
      '--correct <file|->',
      'replace the approach with the text of this file (- = standard input) and approve that',
    )
    .action(taskApproach)
  task
    .command('experiment <ids...>')
    .description(
      'mark tasks as experiments (run to try the factory itself): left out of the metrics; --off unmarks',
    )
    .option('--off', 'count them in the metrics again')
    .action(taskExperiment)
  task
    .command('model [id] [model]')
    .description(
      "the model tasks run on, per harness. No arguments: the defaults and the models on offer. `<model>`: set the default of the harness that offers it (`none` = each config decides). `<task> <model>`: for one task, one of its config's harness (`default` = no own choice)",
    )
    .option(
      '--harness <name>',
      `whose default to set: ${HARNESSES.join(', ')}; default: the harness that offers the model (claude-code for none)`,
    )
    .action(taskModel)
}

/** review, ci, verify, update, park, unpark */
function registerTaskChecks(task: Command) {
  task
    .command('review [id]')
    .description(
      "second reader on its own: an agent reads the task's change (or --base..--head of its repo) and reports what tests cannot say; read-only, or with --prove on a throwaway writable export with a shell, its tests run by the factory; nothing is recorded on the task, also with --prove. --reread: the recorded notes and ok readings of a period, read again",
    )
    .option(
      '--base <commit>',
      "read the change from this commit (default: where the head left the task's base branch)",
    )
    .option('--head <commit>', 'up to this commit (default: the head of the task branch)')
    .option('--json', 'print the report as JSON')
    .option(
      '--task-only',
      'give the reader the task text without the human messages that came later',
    )
    .option(
      '--deep',
      "the deep reader in place of the second: an adversarial reading of the paths the repository's review.deep lists (all changed paths when none match), on review.deep_model; with --send, send the deep reader's last reading's findings (review.deep_send)",
    )
    .option(
      '--prove',
      'the reader may back its findings with tests: it reads on a throwaway writable export with a shell, and the factory runs the tests its findings name on the head in a fresh container without network (review.prove_timeout_s); prints each finding proven or claimed',
    )
    .option(
      '--findings',
      "print the findings of the task's last reading (and the deep reader's), numbered (concerns first), each with its proof when the reading proved: proven (still open or fixed) or claimed, the test, its result on the branch and after the fix; reads nothing",
    )
    .option(
      '--send <which>',
      "send findings of the task's last reading (the second reader's; with --deep the deep reader's) to the agent and queue a run: all, concerns, notes, or numbers from --findings (1,3); needs --reading; not counted as a review round",
    )
    .option(
      '--reading <run>',
      'with --send: the reading --findings printed; refused when the change was read again since',
    )
    .option(
      '--reread',
      "read the second reader's recorded notes and ok readings again with today's prompt, at the head and against the base each read (of all tasks, or of <id>); prints old against new verdicts; records nothing on the tasks, its spend is kept as the factory's (tiller analyze)",
    )
    .option('--since <date>', 'with --reread: readings made on or after this date (required)')
    .option('--until <date>', 'with --reread: and before this date')
    .option('--repo <name>', 'with --reread: readings of tasks of this repository (owner/name)')
    .option(
      '--classify <mode>',
      `with --reread: ${CLASSIFY_MODES.join(' or ')} in place of each task's review.classify`,
    )
    .option('--yes', 'with --reread: start without asking about the expected cost')
    .option(
      '--max-usd <n>',
      'with --reread: stop once the readings have spent this much (default: the expected cost and a margin)',
    )
    .option(
      '--max-wait <minutes>',
      `with --reread: wait at most this long in all for the model API's rate limit before stopping (default ${DEFAULT_MAX_WAIT_MIN})`,
    )
    .action(taskReview)
  task
    .command('ci <id>')
    .description(
      "what the repository's CI says about the task's pull request; --fix sends the failing checks and the end of their logs to the agent",
    )
    .option('--fix', 'queue a run with the failing checks as its message')
    .action(taskCi)
  task
    .command('verify <id>')
    .description(
      'verify the task branch again without an agent run (push when it passes); --accept-removed: tests the change removed stop failing it',
    )
    .option('--accept-removed', 'the tests the last verification found removed may go')
    .option(
      '--accept-checks',
      'the changed files that decide the checks (test config, scripts) are fine: no second run with the old ones',
    )
    .action(taskVerify)
  task
    .command('update <id>')
    .description(
      'bring the base branch (the one its pull request targets) into the task: clean merge → verify and push; conflicts → queued for the agent',
    )
    .action(taskUpdate)
  task
    .command('park <id>')
    .description(
      'the task holds no other task back while its pull request waits (for a release, say), and the factory keeps its auto-merge off; a merge on GitHub still completes it',
    )
    .action(taskPark)
  task
    .command('unpark <id>')
    .description(
      'take a parked task up again: brings the base branch in as `task update` does, or says when and how to',
    )
    .action(taskUnpark)
}

/** split, attempts, pick */
function registerTaskAttempts(task: Command) {
  task
    .command('split <id>')
    .description(
      'approve the split the preflight proposed: its parts become tasks, the original is cancelled',
    )
    .action(taskSplit)
  task
    .command('attempts <id>')
    .description(
      'try a task that has not run more than once, side by side: each attempt is a task with its own branch and pull request; a human picks one (`task pick`). Needs factory.attempts.max above 1',
    )
    .option(
      '--models <list>',
      'one attempt per model, comma-separated; the task itself takes the first',
    )
    .option('--count <n>', "that many attempts on the task's model", (v) => Number(v))
    .action(taskAttempts)
  task
    .command('pick <id>')
    .description(
      'this attempt is the one: the other attempts of its group are cancelled and their pull requests closed',
    )
    .action(taskPick)
}

/** import, manifest, metrics, sync, run, complete, cancel: over all tasks or the factory's runs */
function registerTaskFactoryCommands(task: Command) {
  task
    .command('import')
    .description(
      'import labelled issues, Dependabot and code scanning alerts (security.sources) now (IMPORTED, not queued)',
    )
    .action(taskImport)
  task
    .command('followups [id]')
    .description(
      "follow-up rounds of a period (runs after a task's first, started by a human's message): how soon the answer came and the run started after the run before (factory.followup.cache_ttl); --replay: each round run again twice from where it started, resumed session against fresh session (factory.followup.continue), verified and read, with paired deltas; records nothing on the tasks, its spend is kept as the factory's (tiller analyze)",
    )
    .option('--since <date>', 'rounds whose run started on or after this date (required)')
    .option('--until <date>', 'and before this date')
    .option('--repo <name>', 'rounds of tasks of this repository (owner/name)')
    .option(
      '--replay',
      "replay each round in a throwaway workspace, resume and fresh, through the model gateway with its run's config; costs money",
    )
    .option('--yes', 'with --replay: start without asking about the expected cost')
    .option(
      '--max-usd <n>',
      'with --replay: no round starts once the batch has spent this much (default: the expected cost and a margin)',
    )
    .option('--json', 'print the rounds (or the batch) as JSON')
    .action(taskFollowups)
  task
    .command('manifest <runId>')
    .description(
      'what a run was made of (repo commit, skills, model, image, prompt); --check: can it still be rebuilt',
    )
    .option('--check', 'verify every input is still there and unchanged; exit 1 on drift')
    .action(taskManifest)
  task
    .command('metrics')
    .description('delivery, first pass, human interventions and cost over all tasks')
    .action(taskMetrics)
  task
    .command('sync')
    .description(
      'PR feedback now: queue tasks with a new `/tiller …` PR comment, close merged / closed ones',
    )
    .action(taskSync)
  task
    .command('run')
    .description('execute queued runs in the foreground until the queue is empty')
    .action(taskRun)
  for (const [name, fn] of [
    ['complete', (f: Factory, id: string) => f.complete(id)],
    ['cancel', (f: Factory, id: string) => f.cancel(id)],
  ] as const) {
    task.command(`${name} <id>`).action((id: string) => {
      return withFactory((factory) => console.log(fn(factory, id).state))
    })
  }
}

async function taskFollowups(id: string | undefined, opts: FollowupsOpts) {
  await withFactory(
    (factory, store) => followupsCommand(factory, id, opts, { artifacts: store.artifactsDir }),
    // with --json stdout carries the JSON alone: installs and verification report on stderr
    opts.json ? logToStderr : undefined,
  )
}

async function taskCreate(opts: {
  repo: string
  title: string
  body: string
  bodyFile?: string
  dataset: string
  config: string
  ref?: string
  model?: string
  enqueue?: boolean
}) {
  await withFactory(async (factory) => {
    const body = opts.bodyFile ? await readText(opts.bodyFile, '--body-file') : opts.body
    let item = await factory.create({ ...opts, body })
    if (opts.enqueue) item = await factory.enqueue(item.id)
    console.log(
      `${item.id}  ${item.state}  ${item.repo}@${item.base_commit.slice(0, 8)}  ${item.branch}`,
    )
  })
}

function taskList() {
  return withFactory(async (factory) => {
    for (const i of factory.taskList()) {
      const mark = i.experiment ? '[experiment] ' : ''
      console.log(
        `${i.id.padEnd(6)} ${i.state.padEnd(18)} ${String(i.runs).padStart(2)} runs  $${i.cost_usd.toFixed(2).padStart(6)}  ${mark}${i.title}`,
      )
    }
  })
}

function taskShow(id: string) {
  return withFactory(async (factory, store) => {
    const view = await factory.taskView(id)
    if (!view) throw new UserError(`no task ${id}`)
    const { item, preflight, hold, parked } = view
    console.log(
      `${item.id} ${item.state} · ${item.repo} · ${item.branch} · ${item.config}\n${item.title}\n`,
    )
    if (preflight?.limits)
      console.log(
        `preflight  ${preflight.verdict}  limits: ${describeSizeLimits(preflight.limits)}`,
      )
    if (parked)
      console.log(
        `parked     since ${parked.at} ${parked.by}: overlapping tasks do not wait for it`,
      )
    // the part before it in a split, as it stands now (a split of that part moves the wait)
    const before = view.order?.waitsFor
    if (before) console.log(`waits      ${before.text}`)
    if (hold) console.log(`waits      ${hold.text}`)
    await printRuns(view.runs, store)
    if (parked || before || hold || preflight?.limits || view.runs.length) console.log('')
    for (const e of view.events) {
      const head = `${e.at.slice(11, 19)} ${e.actor.padEnd(7)} ${e.kind}${e.person ? ` (${e.person})` : ''}${e.via === 'mcp' ? ' via MCP' : ''}`
      console.log(e.text ? `${head}\n${e.text.replace(/^/gm, '    ')}` : head)
    }
  })
}

/** The runs of a task in `task show`. */
async function printRuns(runs: TaskRun[], store: Store) {
  for (const r of runs) {
    const cost = r.cost_usd === null ? '?' : `$${r.cost_usd.toFixed(2)}`
    console.log(
      `run ${r.seq}  ${r.model ?? '?'}  ${r.agent_exit ?? 'running'}  ${cost}  ${r.turns ?? '?'} turns`,
    )
    // the limits it ran with and where each came from; older runs have no manifest
    const limits = await manifestLimitsLine(join(store.artifactsDir, r.id))
    if (limits) console.log(`       ${limits}`)
  }
}

function taskDiff(id: string) {
  return withFactory(async (factory) => {
    process.stdout.write(await factory.diff(id))
  })
}

function taskEnqueue(
  id: string,
  message: string[],
  opts: {
    preflight: boolean
    model?: string
    outOfOrder?: boolean
    asOne?: boolean
    acceptRecommendations?: boolean
    approach?: boolean
  },
) {
  return withFactory(async (factory) => {
    const model = opts.model === 'default' ? null : opts.model
    const item = await factory.enqueue(id, message.join(' '), {
      skipPreflight: !opts.preflight,
      model,
      outOfOrder: opts.outOfOrder,
      asOne: opts.asOne,
      acceptRecommendations: opts.acceptRecommendations,
      approach: opts.approach,
    })
    const waits = factory.orderOf(id)?.waitsFor
    const hold = factory.heldBy(id)
    console.log(
      waits ? `${item.state}: ${waits.text}` : hold ? `${item.state}: ${hold.text}` : item.state,
    )
    if (opts.approach)
      console.log(
        `an approach is written first; the run waits for a person: tiller task approach ${id}`,
      )
  })
}

/**
 * `tiller task approach <id>`: `--approve` takes the agent's text, `--correct` a person's own
 * (from a file, or standard input for `-`); either queues the task. Without either, it prints the
 * approach and where it stands.
 */
function taskApproach(id: string, opts: { approve?: boolean; correct?: string }) {
  if (opts.approve && opts.correct !== undefined)
    throw new UserError("--approve takes the agent's text, --correct your own: one of them")
  return withFactory(async (factory) => {
    if (opts.approve) {
      const item = factory.approveApproach(id)
      return console.log(`${item.state}: approach approved; the first run follows it`)
    }
    if (opts.correct !== undefined) {
      const text = await readCorrection(opts.correct)
      const item = factory.correctApproach(id, text)
      return console.log(`${item.state}: approach corrected; the first run follows your text`)
    }
    console.log(await approachStatus(factory, id))
  })
}

/** A file an option names; one that cannot be read is the user's to put right. */
async function readText(file: string, option: string): Promise<string> {
  try {
    return await readFile(resolve(file), 'utf8')
  } catch (e) {
    throw new UserError(`${option} ${file}: ${(e as Error).message}`)
  }
}

/** The text of `--correct`: a file, or standard input for `-`. */
async function readCorrection(src: string): Promise<string> {
  if (src !== '-') return readText(src, '--correct')
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
  return Buffer.concat(chunks).toString('utf8')
}

/** What `tiller task approach <id>` prints without an option. */
async function approachStatus(factory: Factory, id: string): Promise<string> {
  const view = await factory.taskView(id)
  if (!view) throw new UserError(`no task ${id}`)
  const { item, approach: a } = view
  if (!a) return `${id} has no approach`
  if (a.approved_text !== null) {
    const how = a.corrected ? 'corrected' : 'approved'
    return `approach ${how} by ${a.approved_by ?? 'a person'} (${a.approved_at}):\n\n${a.approved_text}`
  }
  if (a.text !== null) {
    const next = item.state === 'WAITING_FOR_HUMAN' ? `\n\nNext: ${approachNext(id)}.` : ''
    return `approach waiting for a person:\n\n${a.text}${next}`
  }
  if (a.run_id !== null)
    return `the agent's approach failed (see tiller task show ${id}): enqueue again to have it written again, or write it yourself (\`tiller task approach ${id} --correct <file|->\`)`
  return `asked for an approach; not written yet (${item.state})`
}

function taskExperiment(ids: string[], opts: { off?: boolean }) {
  return withFactory(async (factory) => {
    for (const id of ids) factory.setExperiment(id, !opts.off)
    console.log(
      `${ids.length} task(s) ${opts.off ? 'count in the metrics again' : 'marked as experiments'}`,
    )
  })
}

async function taskModel(
  first: string | undefined,
  second: string | undefined,
  opts: { harness?: string },
) {
  await withFactory(async (factory) => {
    if (first && second) {
      await factory.setModel(first, second === 'default' ? null : second)
      const m = await factory.modelOf(first)
      console.log(`${first}: next run on ${m.model} (${m.source}, ${m.harness})`)
      return
    }
    const harness = HARNESSES.find((h) => h === opts.harness)
    if (opts.harness !== undefined && !harness)
      throw new UserError(`--harness must be one of ${HARNESSES.join(', ')}`)
    if (first) factory.setDefaultModel(first === 'none' ? null : first, harness)
    printModelSettings(factory)
  })
}

/** The default model and the models on offer, per harness. */
function printModelSettings(factory: Factory) {
  const s = factory.modelSettings()
  for (const h of HARNESSES) {
    const note = h === 'codex' ? ' (not runnable yet)' : ''
    console.log(`${h}${note}`)
    console.log(`  default model: ${s.default_model[h] ?? "none (each task's config decides)"}`)
    console.log(`  on offer (tiller.yaml factory.models.${h}): ${s.models[h].join(', ') || 'none'}`)
  }
}

/** `--send`'s value: a level, `all`, or finding numbers separated by commas */
export function parseWhich(v: string): 'all' | ReviewLevel | number[] {
  const t = v.trim()
  if (t === 'all' || (REVIEW_LEVELS as readonly string[]).includes(t))
    return t as 'all' | ReviewLevel
  const parts = t.split(',').map((p) => p.trim())
  if (!parts.every((p) => /^[1-9]\d*$/.test(p)))
    throw new UserError(`--send takes all, concerns, notes or finding numbers like 1,3 (not ${v})`)
  return parts.map(Number)
}

async function taskReview(
  id: string | undefined,
  opts: RereadOpts & {
    reread?: boolean
    base?: string
    head?: string
    json?: boolean
    taskOnly?: boolean
    deep?: boolean
    prove?: boolean
    findings?: boolean
    send?: string
    reading?: string
  },
) {
  const rereadOnly = (
    ['since', 'until', 'repo', 'classify', 'yes', 'maxUsd', 'maxWait'] as const
  ).filter((k) => opts[k] !== undefined)
  if (opts.reread) {
    const other = (
      ['base', 'head', 'taskOnly', 'deep', 'prove', 'findings', 'send', 'reading'] as const
    )
      .filter((k) => opts[k] !== undefined)
      .map(flag)
    if (other.length)
      throw new UserError(
        `--reread reads recorded readings at their own head; not with ${other.join(', ')}`,
      )
  } else if (rereadOnly.length)
    throw new UserError(`${rereadOnly.map(flag).join(', ')}: only with --reread`)
  await withFactory(
    async (factory, store) => {
      if (opts.reread) return rereadCommand(factory, id, opts, { artifacts: store.artifactsDir })
      if (!id) throw new UserError('which task: tiller task review <id>')
      const item = factory.task(id)
      if (!item) throw new UserError(`no task ${id}`)
      if (opts.prove && (opts.findings || opts.send !== undefined))
        throw new UserError(
          "--prove reads the change; --findings and --send are of the readers' last readings",
        )
      if (opts.deep && opts.findings)
        throw new UserError("--findings prints the deep reader's last reading too; not with --deep")
      if (opts.findings) {
        const view = await factory.taskView(id)
        const last = view?.review
        const deep = view?.deepReview
        if (!last?.report) console.log('no reading with a report on this task')
        else {
          console.log(findingsText(last, last.proofs))
          if (last.report.findings.length)
            console.log(`\nsend: tiller task review ${id} --reading ${last.run_id} --send all|1,3`)
        }
        if (deep?.report) {
          console.log(`\ndeep reader: ${findingsText(deep, deep.proofs)}`)
          if (deep.report.findings.length && view?.deepSend)
            console.log(
              `\nsend: tiller task review ${id} --deep --reading ${deep.run_id} --send all|1,3`,
            )
        }
        return
      }
      if (opts.send !== undefined) {
        if (!opts.reading)
          throw new UserError(
            '--send needs --reading <run>: the reading `--findings` printed, so no newer one is sent unseen',
          )
        const t = await factory.sendReview(id, parseWhich(opts.send), {
          reading: opts.reading,
          ...(opts.deep ? { reader: 'deep' as const } : {}),
        })
        console.log(`sent to the agent (${t.state}); run the worker`)
        return
      }
      const head = opts.head ?? (await factory.head(id))
      // where the head left the base branch: an update moves the task's base commit to a later
      // commit of the base branch that a head from before it does not contain
      const base = opts.base ?? (await factory.readingBase(item, head))
      const scope = opts.deep ? await factory.deepScope(item, base, head) : undefined
      const r = await factory.readChange(item, base, head, {
        messages: !opts.taskOnly,
        ...(opts.prove ? { prove: true } : {}),
        ...(scope
          ? {
              reader: 'deep' as const,
              paths: scope.paths,
              model: scope.model,
              maxDiff: scope.maxDiff,
            }
          : {}),
      })
      const cost = r.stored.cost_usd === null ? '?' : `$${r.stored.cost_usd.toFixed(3)}`
      const deep = scope && { globs: scope.globs, paths: scope.paths, model: scope.model ?? null }
      if (opts.json)
        console.log(
          JSON.stringify(
            {
              ...r.stored,
              text: r.text,
              retried: r.retried,
              ...(deep ? { deep } : {}),
              ...(opts.prove ? { proofs: r.proofs?.results ?? [] } : {}),
            },
            null,
            2,
          ),
        )
      else
        console.log(
          `${scope ? `${deepScopeLine(scope)}\n\n` : ''}${r.retried ? `${r.retried.text}\n\n` : ''}${r.text}${opts.prove ? `\n\n${proveText(r.report, r.proofs?.results, head)}` : ''}\n\n(${cost} · ${r.stored.turns ?? '?'} turns · ${Math.round(r.stored.duration_s ?? 0)} s · ${r.stored.run_id})`,
        )
    },
    // with --json stdout carries the JSON alone
    opts.json ? logToStderr : undefined,
  )
}

/**
 * What `--findings` prints of a reading: its findings, numbered, each with its proof when the
 * reading proved (proven, still open or fixed, or claimed; the test; on the branch; after the fix).
 */
export function findingsText(
  reading: {
    run_id: string
    head: string
    verdict: string
    created_at: string
    report: Parameters<typeof proofStatusLines>[0] | null
  },
  proofs: ProofStatus[],
): string {
  const lines = reading.report ? proofStatusLines(reading.report, proofs) : []
  return `reading ${reading.run_id} of ${reading.head.slice(0, 7)} (${reading.verdict}, ${reading.created_at})\n\n${lines.join('\n') || 'no findings'}`
}

/** what `--prove` showed: each finding proven or claimed, with what its test did */
function proveText(
  report: Parameters<typeof proofLines>[0] | null,
  results: Parameters<typeof proofLines>[1] | undefined,
  head: string,
) {
  if (!report || !results) return 'no proof: the reading has no report'
  if (!report.findings.length) return 'no proof: no findings'
  return [
    `proofs (the reader's tests, run on ${head.slice(0, 7)} in a fresh container without network):`,
    ...proofLines(report, results),
  ].join('\n')
}

/** an option's flag: `taskOnly` → `--task-only` */
const flag = (k: string) => `--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`

/** what `--deep` read: the guarded paths of the change, or why it read all of them */
function deepScopeLine(s: { globs: string[]; paths: string[]; changed: string[] }) {
  if (!s.globs.length)
    return `deep reading of all ${s.changed.length} changed paths (the repository lists no review.deep)`
  if (!s.paths.length)
    return `deep reading of all ${s.changed.length} changed paths (none matches review.deep: ${s.globs.join(', ')})`
  return `deep reading of ${s.paths.length} of ${s.changed.length} changed paths (review.deep: ${s.globs.join(', ')}): ${s.paths.join(', ')}`
}

async function taskCi(id: string, opts: { fix?: boolean }) {
  await withFactory(async (factory) => {
    // before the sync: a mistyped id is said at once, not after every pull request was read
    if (!factory.task(id)) throw new UserError(`no task ${id}`)
    await factory.syncPrs()
    const ci = (await factory.taskView(id))?.ci
    if (!ci) return console.log('no CI seen for this task (no pull request, or no token)')
    const failing = ci.failing.map((c) => c.name).join(', ')
    console.log(
      `CI ${ci.state} at ${ci.head.slice(0, 7)} (${ci.total} checks${failing ? `; failing: ${failing}` : ''}; sent to the agent ${ci.attempts}×)`,
    )
    if (opts.fix) {
      await factory.fixCi(id, 'human')
      console.log('queued for the agent; run the worker')
    }
  })
}

async function taskVerify(id: string, opts: { acceptRemoved?: boolean; acceptChecks?: boolean }) {
  await withFactory(async (factory) => {
    const { accepted, done } = await factory.verifyAgain(id, opts)
    if (accepted.length) console.log(`accepted: ${accepted.join(', ').slice(0, 400)}`)
    await done
    console.log(factory.task(id)?.state)
  })
}

async function taskUpdate(id: string) {
  await withFactory(async (factory) => {
    const { result, done } = await factory.update(id)
    await done
    const state = factory.task(id)?.state
    console.log(
      result === 'current'
        ? 'already on the current base branch'
        : result === 'merged'
          ? `merged without conflicts → ${state}`
          : `conflicts: queued for the agent (${state}); run the worker`,
    )
  })
}

function taskPark(id: string) {
  return withFactory(async (factory) => {
    const { text, warning } = await factory.park(id, { how: 'cli' })
    console.log(text)
    if (warning) console.error(warning)
  })
}

function taskUnpark(id: string) {
  return withFactory(async (factory) => {
    const { update, text, done } = await factory.unpark(id, { how: 'cli' })
    console.log(text)
    if (update === 'conflict') console.log('queued for the agent; run the worker')
    if (update !== 'merged') return
    await done
    console.log(factory.task(id)?.state)
  })
}

function taskSplit(id: string) {
  return withFactory(async (factory) => {
    for (const t of await factory.split(id)) console.log(`${t.id}  ${t.state}  ${t.title}`)
  })
}

function taskAttempts(id: string, opts: { models?: string; count?: number }) {
  return withFactory(async (factory) => {
    const models = opts.models
      ?.split(',')
      .map((m) => m.trim())
      .filter(Boolean)
    const group = await factory.attempts(id, { models, count: opts.count })
    const chosen = new Map(factory.attemptsOf(id)?.map((a) => [a.id, a.model]))
    for (const t of group)
      console.log(`${t.id}  ${t.branch}  ${chosen.get(t.id) ?? 'default model'}`)
    console.log(`${group.length} attempts; queue them with \`tiller task enqueue <id>\``)
  })
}

function taskPick(id: string) {
  return withFactory(async (factory) => {
    const t = await factory.pick(id)
    console.log(`${t.id} picked (${t.state}); the other attempts are cancelled`)
  })
}

/**
 * The factory's lines of one command, printed as they come and kept: an error the factory already
 * said (`intake o/r: …` for the error `o/r: …`) is not printed again, one it did not say is.
 * Either way stderr gets a line.
 */
function saidOnce() {
  const said: string[] = []
  return {
    log: (m: string) => {
      said.push(m)
      console.log(m)
    },
    /** stderr always says that the command failed: the errors not yet said, then how many there were */
    report: (errors: string[]) => {
      if (!errors.length) return
      const rest = errors.filter((e) => !said.some((m) => m.endsWith(e)))
      for (const e of rest) console.error(e)
      const above = errors.length - rest.length
      console.error(
        `${errors.length} error(s)${above === errors.length ? ': see the lines above' : above ? `, ${above} of them in the lines above` : ''}`,
      )
    },
  }
}

async function taskImport() {
  const { log, report } = saidOnce()
  await withFactory(async (factory) => {
    const { created, closed, queued, errors } = await factory.importIssues()
    if (errors.length) process.exitCode = 1
    report(errors)
    for (const i of created) console.log(`${i.id}  ${i.repo}  ${i.title}  ${i.external_url}`)
    for (const id of closed) console.log(`${id}  cancelled: its alerts are fixed or dismissed`)
    for (const id of queued) console.log(`${id}  queued automatically (security.queue: auto)`)
    console.log(
      `${created.length} imported${closed.length ? `, ${closed.length} cancelled` : ''}${queued.length ? `, ${queued.length} queued` : ''}`,
    )
  }, log)
}

async function taskManifest(runId: string, opts: { check?: boolean }) {
  await withFactory(async (factory) => {
    const { manifest, checks } = await factory.checkRun(runId)
    if (!opts.check) return console.log(JSON.stringify(manifest, null, 2))
    for (const c of checks)
      console.log(`${c.ok ? 'ok   ' : 'DRIFT'}  ${c.what.padEnd(28)}${c.detail}`)
    const drift = checks.filter((c) => !c.ok).length
    console.log(
      drift
        ? `\n${drift} input(s) differ: a rerun would not be the same run`
        : '\nall inputs can be rebuilt unchanged',
    )
    if (drift) process.exitCode = 1
  })
}

type Metrics = ReturnType<Factory['metrics']>

const pct = (x: number | null) => (x === null ? '—' : `${(x * 100).toFixed(0)}%`)
const usd = (x: number | null) => (x === null ? '—' : `$${x.toFixed(2)}`)
const num = (x: number | null) => (x === null ? '—' : x.toFixed(2))

/** One row of the `task metrics` table. */
function metricsRow(key: string, g: Metrics['total']) {
  return `${key.padEnd(28)}${String(g.tasks).padEnd(7)}${String(g.delivered).padEnd(11)}${pct(g.firstPassRate).padEnd(12)}${num(g.interventionsPerTask).padEnd(15)}${usd(g.costPerDelivered).padEnd(16)}${usd(g.cost_usd)}`
}

function taskMetrics() {
  return withFactory(async (factory) => {
    const m = factory.metrics()
    if (m.experiments) console.log(`(${m.experiments} tasks marked as experiments are left out)\n`)
    for (const f of m.funnel) console.log(`${f.stage.padEnd(28)}${f.tasks}`)
    console.log(
      `\n${''.padEnd(28)}${'tasks'.padEnd(7)}${'delivered'.padEnd(11)}${'first pass'.padEnd(12)}${'interv./task'.padEnd(15)}${'cost/delivered'.padEnd(16)}cost`,
    )
    console.log(metricsRow('all', m.total))
    for (const g of m.byRepo) console.log(metricsRow(g.key, g))
    for (const g of m.byConfig) console.log(metricsRow(`config ${g.key}`, g))
    for (const g of m.byModel) console.log(metricsRow(`model ${g.key}`, g))
    console.log(`\nreview        ${JSON.stringify(m.review)}`)
    console.log(`preflight     ${JSON.stringify(m.preflight)}`)
    console.log(`verification  ${JSON.stringify(m.verification)}`)
    if (m.baseMoves.length) {
      console.log(
        `\n${'week of'.padEnd(12)}${'tasks'.padEnd(7)}${'held'.padEnd(6)}${'merges/task'.padEnd(13)}conflicts/task`,
      )
      for (const w of m.baseMoves)
        console.log(
          `${w.key.padEnd(12)}${String(w.tasks).padEnd(7)}${String(w.held).padEnd(6)}${num(w.mergesPerTask).padEnd(13)}${num(w.conflictsPerTask)}`,
        )
    }
  })
}

async function taskSync() {
  const { log, report } = saidOnce()
  await withFactory(async (factory) => {
    const { queued, closed, errors } = await factory.syncPrs()
    if (errors.length) process.exitCode = 1
    report(errors)
    console.log(`${queued.length} queued${queued.length ? ` (${queued.join(', ')})` : ''}`)
    console.log(`${closed.length} closed${closed.length ? ` (${closed.join(', ')})` : ''}`)
  }, log)
}

async function taskRun() {
  await withFactory(async (factory) => {
    if (!factory.canRun) throw new UserError(`no model to run on: ${NO_MODEL}`)
    // what the worker could not start: it waits for other work, which a later run picks up
    const left = await factory.drain()
    if (left.length) {
      console.log(`${left.length} task(s) stay queued:`)
      for (const t of left) console.log(`  ${t.id}: ${t.waits}`)
    }
  })
}

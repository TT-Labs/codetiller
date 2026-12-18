import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  describeRunLimits,
  describeSizeLimits,
  type Factory,
  HARNESSES,
  type Onboarding,
  onboardingOk,
  pendingRepoWarning,
  readManifest,
  sandboxYaml,
  UserError,
} from '@codetiller/core'
import type { Command } from 'commander'

import { withFactory } from '../env.js'

/** `tiller repo | task`: repositories and the tasks agents work on. */
export function register(program: Command) {
  const repoCmd = program
    .command('repo')
    .description(
      'repositories the factory works on: onboarding, their sandbox profile, the baseline check',
    )

  /** What onboarding found, for a terminal. */
  function printOnboarding(o: Onboarding) {
    console.log(`${o.repo} at ${o.head.slice(0, 8)}`)
    for (const n of o.notes) console.log(`  · ${n}`)
    if (!o.profile)
      return console.log('\nno profile: write `sandbox:` in .factory/factory.yaml by hand')
    if (o.check) {
      console.log(`\nbaseline check${o.check.installed ? '' : ': dependency install FAILED'}`)
      if (o.check.error) console.log(o.check.error.replace(/^/gm, '    '))
      for (const c of o.check.suites) {
        const result =
          c.tests === null ? 'NO REPORT' : `${c.tests} tests, ${c.failing} failing at the base`
        console.log(`  ${c.name.padEnd(16)} ${result}  (${c.seconds} s)`)
        if (c.log) console.log(c.log.replace(/^/gm, '    '))
      }
      for (const c of o.check.checks ?? [])
        console.log(
          `  ${`check ${c.name}`.padEnd(28)} ${c.ok ? 'passes' : 'FAILS at the base (not held against a change)'}  (${c.seconds} s)`,
        )
    }
    if (o.source === 'repository') return
    console.log(
      `\nproposed .factory/factory.yaml (commit it to the repository; until then the factory uses this copy):\n`,
    )
    console.log(sandboxYaml(o.profile))
  }

  repoCmd
    .command('add <owner/name>')
    .description(
      'onboard a repository: take its .factory/factory.yaml or propose a sandbox profile from what is in it, install its dependencies and run its tests once; exit 2 when the profile does not run',
    )
    .option('--config <name>', 'agent config of its tasks (configs/<name>.yaml)', 'default')
    .option('--label <label>', 'issues with this label are imported (`none`: no intake)', 'tiller')
    .option('--no-check', 'do not install and run the tests')
    .action(async (repo: string, opts: { config: string; label: string; check: boolean }) => {
      await withFactory(async (factory) => {
        const o = await factory.onboard(repo, {
          config: opts.config,
          label: opts.label === 'none' ? null : opts.label,
          check: opts.check,
          log: (m) => console.error(`  ${m}`),
        })
        printOnboarding(o)
        if (o.check && !onboardingOk(o)) process.exitCode = 2
      })
    })
  repoCmd
    .command('list')
    .description(
      'repositories the factory knows (onboarded or a tiller.yaml project): their sandbox profile, the last baseline check and what security work is switched on (tiller.yaml factory.repos)',
    )
    .action(() => {
      return withFactory(async (factory) => {
        for (const k of factory.repositories()) {
          const r = factory.items.repos.get(k.repo)
          const check = !r
            ? ''
            : r.checked
              ? `  ${r.checked.ok ? 'ok' : 'FAILS'} at ${r.checked.head.slice(0, 8)}: ${r.checked.summary}`
              : '  not checked'
          const source = !r
            ? 'tiller.yaml project'
            : r.profile
              ? 'onboarding profile'
              : 'own .factory/factory.yaml'
          console.log(`${k.repo.padEnd(32)} ${source.padEnd(26)} label ${k.label ?? '—'}${check}`)
          console.log(`${''.padEnd(32)} security: ${k.on.length ? k.on.join(' · ') : 'off'}`)
        }
        for (const repo of factory.pendingRepoSettings())
          console.log(`warn ${pendingRepoWarning(repo)}`)
      })
    })
  repoCmd
    .command('remove <owner/name>')
    .description('forget an onboarded repository (its tasks stay)')
    .action((repo: string) => {
      return withFactory(async (factory) => {
        factory.items.repos.remove(repo)
      })
    })

  const task = program.command('task').description('factory tasks: human-queued agent runs')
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
    .option('--ref <ref>', 'branch to start from (default: remote default branch)')
    .option(
      '--model <id>',
      "run on this model instead of the default (one of factory.models for the config's harness)",
    )
    .option('--enqueue', 'queue the first run right away')
    .action(
      async (opts: {
        repo: string
        title: string
        body: string
        bodyFile?: string
        dataset: string
        config: string
        ref?: string
        model?: string
        enqueue?: boolean
      }) => {
        await withFactory(async (factory) => {
          const body = opts.bodyFile ? await readFile(resolve(opts.bodyFile), 'utf8') : opts.body
          let item = await factory.create({ ...opts, body })
          if (opts.enqueue) item = await factory.enqueue(item.id)
          console.log(
            `${item.id}  ${item.state}  ${item.repo}@${item.base_commit.slice(0, 8)}  ${item.branch}`,
          )
        })
      },
    )
  task.command('list').action(() => {
    return withFactory(async (factory) => {
      const totals = factory.items.totals()
      const experiments = factory.items.experiments()
      for (const i of factory.items.list()) {
        const t = totals.get(i.id)
        const mark = experiments.has(i.id) ? '[experiment] ' : ''
        console.log(
          `${i.id.padEnd(6)} ${i.state.padEnd(18)} ${String(t?.runs ?? 0).padStart(2)} runs  $${(t?.cost_usd ?? 0).toFixed(2).padStart(6)}  ${mark}${i.title}`,
        )
      }
    })
  })
  task
    .command('show <id>')
    .description('timeline: human messages, agent questions/summaries, runs')
    .action((id: string) => {
      return withFactory(async (factory, store) => {
        const item = factory.items.get(id)
        if (!item) throw new Error(`no task ${id}`)
        console.log(
          `${item.id} ${item.state} · ${item.repo} · ${item.branch} · ${item.config}\n${item.title}\n`,
        )
        const preflight = factory.items.preflight(id)
        if (preflight?.limits)
          console.log(
            `preflight  ${preflight.verdict}  limits: ${describeSizeLimits(preflight.limits)}`,
          )
        for (const r of factory.items.runs(id)) {
          const cost = r.cost_usd === null ? '?' : `$${r.cost_usd.toFixed(2)}`
          const model = store.getConfig(r.config_id)?.model ?? '?'
          console.log(
            `run ${r.seq}  ${model}  ${r.agent_exit ?? 'running'}  ${cost}  ${r.turns ?? '?'} turns`,
          )
          // the limits it ran with and where each came from; older runs have no manifest
          const m = await readManifest(join(store.artifactsDir, r.id)).catch(() => null)
          if (m)
            console.log(`       limits: ${describeRunLimits(m.agent.limits, m.agent.limits_from)}`)
        }
        if (preflight?.limits || factory.items.runs(id).length) console.log('')
        for (const e of factory.items.events(id)) {
          const head = `${e.at.slice(11, 19)} ${e.actor.padEnd(7)} ${e.kind}`
          console.log(e.text ? `${head}\n${e.text.replace(/^/gm, '    ')}` : head)
        }
      })
    })
  task
    .command('diff <id>')
    .description('the patch of the task branch against its base (git apply)')
    .action((id: string) => {
      return withFactory(async (factory) => {
        process.stdout.write(await factory.diff(id))
      })
    })
  task
    .command('enqueue <id> [message...]')
    .description('queue a run; the message (answer / feedback) goes to the agent')
    .option('--no-preflight', 'start the first run without the read-only assessment')
    .option('--model <id>', 'run on this model from now on (`default` = back to the default)')
    .option('--out-of-order', 'a part of a split: start without waiting for the part before it')
    .action(
      (
        id: string,
        message: string[],
        opts: { preflight: boolean; model?: string; outOfOrder?: boolean },
      ) => {
        return withFactory(async (factory) => {
          const model = opts.model === 'default' ? null : opts.model
          const item = await factory.enqueue(id, message.join(' '), {
            skipPreflight: !opts.preflight,
            model,
            outOfOrder: opts.outOfOrder,
          })
          const waits = factory.waitsFor(id)
          console.log(waits ? `${item.state}: starts when ${waits.id} is merged` : item.state)
        })
      },
    )
  task
    .command('experiment <ids...>')
    .description(
      'mark tasks as experiments (run to try the factory itself): left out of the metrics; --off unmarks',
    )
    .option('--off', 'count them in the metrics again')
    .action((ids: string[], opts: { off?: boolean }) => {
      return withFactory(async (factory) => {
        for (const id of ids) factory.setExperiment(id, !opts.off)
        console.log(
          `${ids.length} task(s) ${opts.off ? 'count in the metrics again' : 'marked as experiments'}`,
        )
      })
    })
  task
    .command('model [id] [model]')
    .description(
      "the model tasks run on, per harness. No arguments: the defaults and the models on offer. `<model>`: set the default of the harness that offers it (`none` = each config decides). `<task> <model>`: for one task, one of its config's harness (`default` = no own choice)",
    )
    .option(
      '--harness <name>',
      `whose default to set: ${HARNESSES.join(', ')}; default: the harness that offers the model (claude-code for none)`,
    )
    .action(
      async (first: string | undefined, second: string | undefined, opts: { harness?: string }) => {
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
          const s = factory.modelSettings()
          for (const h of HARNESSES) {
            const note = h === 'codex' ? ' (not runnable yet)' : ''
            console.log(`${h}${note}`)
            console.log(
              `  default model: ${s.default_model[h] ?? "none (each task's config decides)"}`,
            )
            console.log(
              `  on offer (tiller.yaml factory.models.${h}): ${s.models[h].join(', ') || 'none'}`,
            )
          }
        })
      },
    )
  task
    .command('review <id>')
    .description(
      "second reader on its own: a read-only agent reads the task's change (or --base..--head of its repo) and reports what tests cannot say; nothing is recorded on the task",
    )
    .option('--base <commit>', "read the change from this commit (default: the task's base)")
    .option('--head <commit>', 'up to this commit (default: the head of the task branch)')
    .option('--json', 'print the report as JSON')
    .option(
      '--task-only',
      'give the reader the task text without the human messages that came later',
    )
    .action(
      async (
        id: string,
        opts: { base?: string; head?: string; json?: boolean; taskOnly?: boolean },
      ) => {
        await withFactory(async (factory) => {
          const item = factory.items.get(id)
          if (!item) throw new Error(`no task ${id}`)
          const head = opts.head ?? (await factory.head(id))
          const r = await factory.readChange(item, opts.base ?? item.base_commit, head, {
            messages: !opts.taskOnly,
          })
          const cost = r.stored.cost_usd === null ? '?' : `$${r.stored.cost_usd.toFixed(3)}`
          if (opts.json) console.log(JSON.stringify({ ...r.stored, text: r.text }, null, 2))
          else
            console.log(
              `${r.text}\n\n(${cost} · ${r.stored.turns ?? '?'} turns · ${Math.round(r.stored.duration_s ?? 0)} s · ${r.stored.run_id})`,
            )
        })
      },
    )
  task
    .command('ci <id>')
    .description(
      "what the repository's CI says about the task's pull request; --fix sends the failing checks and the end of their logs to the agent",
    )
    .option('--fix', 'queue a run with the failing checks as its message')
    .action(async (id: string, opts: { fix?: boolean }) => {
      await withFactory(async (factory) => {
        await factory.syncPrs()
        const ci = factory.items.pulls.ci(id)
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
    })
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
    .action(async (id: string, opts: { acceptRemoved?: boolean; acceptChecks?: boolean }) => {
      await withFactory(async (factory) => {
        const { accepted, done } = await factory.verifyAgain(id, opts)
        if (accepted.length) console.log(`accepted: ${accepted.join(', ').slice(0, 400)}`)
        await done
        console.log(factory.items.get(id)?.state)
      })
    })
  task
    .command('update <id>')
    .description(
      'bring the default branch into the task: clean merge → verify and push; conflicts → queued for the agent',
    )
    .action(async (id: string) => {
      await withFactory(async (factory) => {
        const { result, done } = await factory.update(id)
        await done
        const state = factory.items.get(id)?.state
        console.log(
          result === 'current'
            ? 'already on the current default branch'
            : result === 'merged'
              ? `merged without conflicts → ${state}`
              : `conflicts: queued for the agent (${state}); run the worker`,
        )
      })
    })
  task
    .command('split <id>')
    .description(
      'approve the split the preflight proposed: its parts become tasks, the original is cancelled',
    )
    .action((id: string) => {
      return withFactory(async (factory) => {
        for (const t of await factory.split(id)) console.log(`${t.id}  ${t.state}  ${t.title}`)
      })
    })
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
    .action((id: string, opts: { models?: string; count?: number }) => {
      return withFactory(async (factory) => {
        const models = opts.models
          ?.split(',')
          .map((m) => m.trim())
          .filter(Boolean)
        const group = await factory.attempts(id, { models, count: opts.count })
        for (const t of group)
          console.log(`${t.id}  ${t.branch}  ${factory.items.model(t.id) ?? 'default model'}`)
        console.log(`${group.length} attempts; queue them with \`tiller task enqueue <id>\``)
      })
    })
  task
    .command('pick <id>')
    .description(
      'this attempt is the one: the other attempts of its group are cancelled and their pull requests closed',
    )
    .action((id: string) => {
      return withFactory(async (factory) => {
        const t = await factory.pick(id)
        console.log(`${t.id} picked (${t.state}); the other attempts are cancelled`)
      })
    })
  task
    .command('import')
    .description(
      'import labelled issues and Dependabot alerts (security.sources) now (IMPORTED, not queued)',
    )
    .action(async () => {
      await withFactory(async (factory) => {
        const { created, closed, errors } = await factory.importIssues()
        if (errors.length) process.exitCode = 1
        for (const i of created) console.log(`${i.id}  ${i.repo}  ${i.title}  ${i.external_url}`)
        for (const id of closed) console.log(`${id}  cancelled: its alerts are fixed or dismissed`)
        console.log(
          `${created.length} imported${closed.length ? `, ${closed.length} cancelled` : ''}`,
        )
      })
    })
  task
    .command('manifest <runId>')
    .description(
      'what a run was made of (repo commit, skills, model, image, prompt); --check: can it still be rebuilt',
    )
    .option('--check', 'verify every input is still there and unchanged; exit 1 on drift')
    .action(async (runId: string, opts: { check?: boolean }) => {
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
    })
  task
    .command('metrics')
    .description('delivery, first pass, human interventions and cost over all tasks')
    .action(() => {
      return withFactory(async (factory) => {
        const m = factory.metrics()
        const pct = (x: number | null) => (x === null ? '—' : `${(x * 100).toFixed(0)}%`)
        const usd = (x: number | null) => (x === null ? '—' : `$${x.toFixed(2)}`)
        const num = (x: number | null) => (x === null ? '—' : x.toFixed(2))
        if (m.experiments)
          console.log(`(${m.experiments} tasks marked as experiments are left out)\n`)
        for (const f of m.funnel) console.log(`${f.stage.padEnd(28)}${f.tasks}`)
        const row = (key: string, g: (typeof m)['total']) =>
          `${key.padEnd(28)}${String(g.tasks).padEnd(7)}${String(g.delivered).padEnd(11)}${pct(g.firstPassRate).padEnd(12)}${num(g.interventionsPerTask).padEnd(15)}${usd(g.costPerDelivered).padEnd(16)}${usd(g.cost_usd)}`
        console.log(
          `\n${''.padEnd(28)}${'tasks'.padEnd(7)}${'delivered'.padEnd(11)}${'first pass'.padEnd(12)}${'interv./task'.padEnd(15)}${'cost/delivered'.padEnd(16)}cost`,
        )
        console.log(row('all', m.total))
        for (const g of m.byRepo) console.log(row(g.key, g))
        for (const g of m.byConfig) console.log(row(`config ${g.key}`, g))
        for (const g of m.byModel) console.log(row(`model ${g.key}`, g))
        console.log(`\nreview        ${JSON.stringify(m.review)}`)
        console.log(`preflight     ${JSON.stringify(m.preflight)}`)
        console.log(`verification  ${JSON.stringify(m.verification)}`)
      })
    })
  task
    .command('sync')
    .description(
      'PR feedback now: queue tasks with a new `/tiller …` PR comment, close merged / closed ones',
    )
    .action(async () => {
      await withFactory(async (factory) => {
        const { queued, closed, errors } = await factory.syncPrs()
        if (errors.length) process.exitCode = 1
        for (const e of errors) console.error(e)
        console.log(`${queued.length} queued${queued.length ? ` (${queued.join(', ')})` : ''}`)
        console.log(`${closed.length} closed${closed.length ? ` (${closed.join(', ')})` : ''}`)
      })
    })
  task
    .command('run')
    .description('execute queued runs in the foreground until the queue is empty')
    .action(async () => {
      await withFactory(async (factory) => {
        if (!factory.canRun) throw new Error('ANTHROPIC_API_KEY not set (.env)')
        await factory.drain()
      })
    })
  for (const [name, fn] of [
    ['complete', (f: Factory, id: string) => f.complete(id)],
    ['cancel', (f: Factory, id: string) => f.cancel(id)],
  ] as const) {
    task.command(`${name} <id>`).action((id: string) => {
      return withFactory((factory) => console.log(fn(factory, id).state))
    })
  }
}

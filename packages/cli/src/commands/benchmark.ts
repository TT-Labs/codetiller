import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  GitWorkspaces,
  loadConfig,
  loadSkill,
  loadTask,
  RepoProfileSchema,
  runBenchmark,
  runTask,
} from '@codetiller/core'
import type { Command } from 'commander'
import { parse } from 'yaml'

import {
  datasetTasks,
  dockerSandbox,
  loadLocalModels,
  loadPrices,
  loadProfile,
  modelGateway,
  modelKey,
  own,
  SKILL_DIRS,
  withStore,
} from '../env.js'
import { amountOption, countOption } from './number-option.js'

/** `tiller run | benchmark`: agent runs on a dataset. */
export function register(program: Command) {
  program
    .command('run')
    .description('one task, one config: agent in sandbox → verify → store')
    .requiredOption('--task <id>')
    .requiredOption('--config <name>')
    .requiredOption('--dataset <name>', 'dataset dir under datasets/')
    .option('--keep-workspace')
    .action(
      async (opts: { task: string; config: string; dataset: string; keepWorkspace?: boolean }) => {
        const key = modelKey()
        const dir = resolve('datasets', opts.dataset)
        const profile = RepoProfileSchema.parse(
          parse(await readFile(resolve(dir, 'profile.yaml'), 'utf8')),
        )
        const task = await loadTask(resolve(dir, 'tasks', `${opts.task}.yaml`))
        const config = await loadConfig(own('configs', `${opts.config}.yaml`))
        const skills = await Promise.all(config.skills.map((s) => loadSkill(SKILL_DIRS, s)))
        const promptTemplate = await readFile(own(config.prompt_template), 'utf8')
        await withStore(async (store) => {
          const {
            run,
            checks,
            dir: artifacts,
          } = await runTask(
            {
              task,
              dataset: opts.dataset,
              profile,
              config,
              promptTemplate,
              skills,
              keepWorkspace: opts.keepWorkspace,
            },
            {
              sandbox: dockerSandbox(),
              workspaces: new GitWorkspaces(resolve('.cache')),
              store,
              env: { ANTHROPIC_API_KEY: key },
              gateway: modelGateway(key),
              prices: loadPrices(),
              localModels: loadLocalModels(),
              log: console.log,
            },
          )
          console.log(`\n${run.outcome.toUpperCase()}  ${run.id}`)
          for (const c of checks) {
            console.log(
              `  ${c.passed ? '✓' : '✗'} ${c.name} ${(c.total ?? 0) - (c.failed ?? 0)}/${c.total}`,
            )
          }
          console.log(
            `  cost $${run.cost_usd?.toFixed(2) ?? '?'} · ${run.turns ?? '?'} turns · ${run.duration_s.toFixed(0)}s · diff ${run.diff_files} files/${run.diff_lines} lines`,
          )
          console.log(`  artifacts ${artifacts}`)
        })
      },
    )

  program
    .command('benchmark')
    .description('dataset × config × repeats, parallel, hard budget cap')
    .requiredOption('--dataset <name>')
    .requiredOption('--config <name>')
    .option('--split <split>', 'train | holdout | all (needs datasets/<ds>/split.yaml)', 'all')
    .option('--repeats <n>', '', '1')
    .option('--concurrency <n>', 'parallel runs (each 2 CPU / 4 GB)', '3')
    .option('--budget <usd>', 'stop starting runs once spent', '10')
    .option('--name <name>')
    .option('--only <ids>', 'comma-separated task ids')
    .action(
      async (opts: {
        dataset: string
        config: string
        split: string
        repeats: string
        concurrency: string
        budget: string
        name?: string
        only?: string
      }) => {
        const repeats = countOption('--repeats', opts.repeats)
        const concurrency = countOption('--concurrency', opts.concurrency)
        const budgetUsd = amountOption('--budget', opts.budget)
        const key = modelKey()
        const dir = resolve('datasets', opts.dataset)
        const profile = await loadProfile(dir)
        let tasks = await datasetTasks(dir)
        if (opts.split !== 'all') {
          const split = parse(await readFile(resolve(dir, 'split.yaml'), 'utf8')) as Record<
            string,
            string[]
          >
          const ids = new Set(split[opts.split] ?? [])
          tasks = tasks.filter((t) => ids.has(t.id))
        }
        if (opts.only) {
          const ids = new Set(opts.only.split(','))
          tasks = tasks.filter((t) => ids.has(t.id))
        }
        const config = await loadConfig(own('configs', `${opts.config}.yaml`))
        const promptTemplate = await readFile(own(config.prompt_template), 'utf8')
        const skills = await Promise.all(config.skills.map((s) => loadSkill(SKILL_DIRS, s)))
        const name = opts.name ?? config.name
        console.log(`TILLER BENCHMARK  ${name}`)
        console.log(
          `config     ${config.name} (${config.harness}, ${config.model}, skills: ${config.skills.join(', ') || '—'})`,
        )
        console.log(
          `dataset    ${opts.dataset} / ${opts.split} · ${tasks.length} tasks × ${repeats} repeats = ${tasks.length * repeats} runs · budget $${budgetUsd}\n`,
        )
        await withStore(async (store) => {
          const s = await runBenchmark(
            {
              name,
              dataset: opts.dataset,
              split: opts.split,
              tasks,
              profile,
              config,
              promptTemplate,
              repeats,
              concurrency,
              budgetUsd,
              skills,
            },
            {
              sandbox: dockerSandbox(),
              workspaces: new GitWorkspaces(resolve('.cache')),
              store,
              env: { ANTHROPIC_API_KEY: key },
              gateway: modelGateway(key),
              prices: loadPrices(),
              localModels: loadLocalModels(),
              log: console.log,
            },
          )
          const pct = (x: number) => `${(x * 100).toFixed(1)}%`
          const dur = (x: number) => `${Math.floor(x / 60)}m ${Math.round(x % 60)}s`
          console.log(`\nbenchmark        ${s.id}`)
          console.log(`success          ${s.successes}/${s.runs}   ${pct(s.successRate)}`)
          console.log(`cost total       $${s.totalCost.toFixed(2)}`)
          console.log(`cost/run         $${s.costPerRun.toFixed(2)}`)
          console.log(
            `cost/success     ${s.costPerSuccess === null ? '—' : `$${s.costPerSuccess.toFixed(2)}`}`,
          )
          console.log(`median duration  ${dur(s.medianDuration)}`)
          console.log(`timeouts/errors  ${s.timeouts} / ${s.errors}`)
          if (s.skippedForBudget) console.log(`skipped (budget) ${s.skippedForBudget}`)
        })
      },
    )
}

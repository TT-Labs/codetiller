import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { configHash, GitWorkspaces, generateSkill, git, loadConfig } from '@codetiller/core'
import type { Command } from 'commander'

import {
  datasetTasks,
  dockerSandbox,
  loadLocalModels,
  loadPrices,
  loadProfile,
  modelGateway,
  modelKey,
  own,
} from '../env.js'

/** `tiller skill generate | config add`: what a benchmark is run with. */
export function register(program: Command) {
  program
    .command('skill')
    .command('generate')
    .description('agent writes a one-off onboarding skill from the repo at <commit>')
    .requiredOption('--dataset <name>')
    .requiredOption('--at <commit>', 'older than every base_commit in the dataset')
    .requiredOption('--name <name>', 'skill name, e.g. hono-onboarding')
    .option('--config <name>', 'harness/model used to generate', 'default')
    .option('--prompt <file>', '', 'prompts/onboarding.md')
    .action(
      async (opts: {
        dataset: string
        at: string
        name: string
        config: string
        prompt: string
      }) => {
        const key = modelKey()
        const dir = resolve('datasets', opts.dataset)
        const profile = await loadProfile(dir)
        const tasks = await datasetTasks(dir)
        const repo = tasks[0]?.repo
        if (!repo) throw new Error('dataset has no tasks')
        const ws = new GitWorkspaces(resolve('.cache'))
        const cache = await ws.ensureRepo(repo, [opts.at])
        // leakage guard: generation commit must be an ancestor of every task's base
        for (const t of tasks) {
          const ok = await git(cache, 'merge-base', '--is-ancestor', opts.at, t.base_commit).then(
            () => true,
            () => false,
          )
          if (!ok) throw new Error(`${opts.at} is not older than base of ${t.id}`)
        }
        const r = await generateSkill(
          {
            repo,
            commit: (await git(cache, 'rev-parse', opts.at)).trim(),
            name: opts.name,
            description: `${repo} conventions, structure, testing (generated, no hand edits)`,
            prompt: await readFile(own(opts.prompt), 'utf8'),
            profile,
            config: await loadConfig(own('configs', `${opts.config}.yaml`)),
            skillsDir: resolve('skills'),
            artifactsDir: resolve('artifacts'),
          },
          {
            sandbox: dockerSandbox(),
            workspaces: ws,
            env: { ANTHROPIC_API_KEY: key },
            gateway: modelGateway(key),
            prices: loadPrices(),
            localModels: loadLocalModels(),
            log: console.log,
          },
        )
        console.log(
          `${r.path}  v${r.version} · ~${r.tokens} tokens · $${r.cost?.toFixed(2) ?? '?'}`,
        )
      },
    )

  program
    .command('config')
    .command('add <file>')
    .description('resolve config, print content hash')
    .action(async (file: string) => {
      const path = resolve(file)
      const config = await loadConfig(path)
      const prompt = await readFile(own(config.prompt_template), 'utf8')
      console.log(`${configHash(config, prompt)}  ${config.name}`)
    })
}

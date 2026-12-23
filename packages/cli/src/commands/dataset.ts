import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import {
  type AuditRun,
  auditTask,
  type Draft,
  GitWorkspaces,
  git,
  inferFailToPass,
  loadLabels,
  loadTask,
  mineCandidates,
  patchFiles,
  RepoProfileSchema,
  sourceFiles,
  splitTasks,
  validateTask,
} from '@codetiller/core'
import type { Command } from 'commander'
import { parse, stringify } from 'yaml'

import { datasetTasks, dockerSandbox, loadProfile, withStore } from '../env.js'
import { countOption, numberOption } from './number-option.js'

/** `tiller dataset`: building and curating a benchmark dataset. */
export function register(program: Command) {
  const dataset = program.command('dataset').description('benchmark datasets')
  dataset
    .command('mine <dir>')
    .description('propose task drafts from merged PRs that close an issue and change tests')
    .requiredOption('--repo <repo>')
    .option('--since <date>', 'merged on/after', '2026-07-01')
    .option('--limit <n>', 'max PRs to scan', '300')
    .action(async (dir: string, opts: { repo: string; since: string; limit: string }) => {
      const limit = countOption('--limit', opts.limit)
      const profile = await loadProfile(dir)
      const inc = profile.test_include ? new RegExp(profile.test_include) : undefined
      const exc = profile.test_exclude ? new RegExp(profile.test_exclude) : undefined
      const existing = new Set(
        (await readdir(resolve(dir, 'tasks')).catch(() => [])).map((f) => f.replace(/\.yaml$/, '')),
      )
      const drafts = await mineCandidates({
        repo: opts.repo,
        since: opts.since,
        limit,
        testFilter: (p) => (!inc || inc.test(p)) && !exc?.test(p),
        log: console.log,
      })
      await mkdir(resolve(dir, 'drafts'), { recursive: true })
      let n = 0
      for (const d of drafts) {
        if (existing.has(d.id)) continue
        await writeFile(resolve(dir, 'drafts', `${d.id}.yaml`), stringify(d, { lineWidth: 0 }))
        n++
      }
      console.log(`${n} new drafts in ${resolve(dir, 'drafts')}`)
    })
  dataset
    .command('infer <dir>')
    .description(
      'drafts → tasks: run hidden tests at base/fix, derive fail_to_pass, keep valid ones',
    )
    .option('--repeats <n>', 'determinism repeats', '2')
    .option('--only <id>')
    .action(async (dir: string, opts: { repeats: string; only?: string }) => {
      const repeats = countOption('--repeats', opts.repeats)
      const profile = await loadProfile(dir)
      const deps = { sandbox: dockerSandbox(), workspaces: new GitWorkspaces(resolve('.cache')) }
      const files = (await readdir(resolve(dir, 'drafts'))).filter((f) => f.endsWith('.yaml'))
      const rejected: Record<string, string> = {}
      // a dataset fresh from `mine` has drafts only: as `mine` makes drafts/, this makes tasks/
      await mkdir(resolve(dir, 'tasks'), { recursive: true })
      const done = new Set(
        (await readdir(resolve(dir, 'tasks'))).map((f) => f.replace(/\.yaml$/, '')),
      )
      for (const f of files) {
        const draft = parse(await readFile(resolve(dir, 'drafts', f), 'utf8')) as Draft
        if (opts.only && draft.id !== opts.only) continue
        if (!opts.only && done.has(draft.id)) continue
        console.log(`infer ${draft.id}`)
        const r = await inferFailToPass(draft, profile, deps, repeats, console.log).catch(
          (e: Error) => ({
            ok: false,
            reason: `error: ${e.message.split('\n')[0]}`,
            fail_to_pass: [],
          }),
        )
        if (!r.ok) {
          console.log(`  REJECT ${r.reason}`)
          rejected[draft.id] = r.reason ?? ''
          continue
        }
        const { flags, source_files: _s, pr, ...rest } = draft
        const task = {
          ...rest,
          fail_to_pass: r.fail_to_pass,
          pass_to_pass: 'suite',
          tags: ['bugfix'],
        }
        const header = [`# mined from PR #${pr}`, ...flags.map((x) => `# REVIEW: ${x}`)].join('\n')
        await writeFile(
          resolve(dir, 'tasks', `${draft.id}.yaml`),
          `${header}\n${stringify(task, { lineWidth: 0 })}`,
        )
        console.log(
          `  TASK ${r.fail_to_pass.length} fail_to_pass${flags.length ? ' (needs review)' : ''}`,
        )
      }
      await writeFile(
        resolve(dir, 'drafts', 'rejected.json'),
        `${JSON.stringify(rejected, null, 2)}\n`,
      )
    })
  dataset
    .command('validate <dir>')
    .description('oracle check per task: hidden tests fail at base, pass at fix')
    .option('--task <id>', 'only this task')
    .option('--repeats <n>', 'determinism repeats', '2')
    .action(async (dir: string, opts: { task?: string; repeats: string }) => {
      const repeats = countOption('--repeats', opts.repeats)
      const profile = RepoProfileSchema.parse(
        parse(await readFile(resolve(dir, 'profile.yaml'), 'utf8')),
      )
      const files = (await readdir(resolve(dir, 'tasks'))).filter((f) => f.endsWith('.yaml'))
      const deps = {
        sandbox: dockerSandbox(),
        workspaces: new GitWorkspaces(resolve('.cache')),
      }
      const results = []
      for (const f of files) {
        const task = await loadTask(resolve(dir, 'tasks', f))
        if (opts.task && task.id !== opts.task) continue
        console.log(`validating ${task.id}`)
        const r = await validateTask(task, profile, deps, repeats, console.log)
        console.log(`${r.valid ? 'VALID  ' : 'INVALID'} ${task.id}`)
        for (const reason of r.reasons) console.log(`  - ${reason}`)
        results.push(r)
      }
      await writeFile(resolve(dir, 'validation.json'), `${JSON.stringify(results, null, 2)}\n`)
      if (results.some((r) => !r.valid)) process.exitCode = 1
    })
  dataset
    .command('split <dir>')
    .description('seeded train/holdout split → <dir>/split.yaml')
    .option('--holdout <ratio>', '', '0.4')
    .option('--seed <n>', '', '1')
    .action(async (dir: string, opts: { holdout: string; seed: string }) => {
      const ratio = (n: number) => n >= 0 && n <= 1
      const holdout = numberOption('--holdout', opts.holdout, 'a ratio from 0 to 1', ratio)
      const seed = numberOption('--seed', opts.seed, 'a whole number', Number.isInteger)
      const ids = (await readdir(resolve(dir, 'tasks')))
        .filter((f) => f.endsWith('.yaml'))
        .map((f) => f.replace(/\.yaml$/, ''))
      const s = splitTasks(ids, holdout, seed)
      const header = `# tiller dataset split --holdout ${opts.holdout} --seed ${opts.seed}\n`
      await writeFile(resolve(dir, 'split.yaml'), header + stringify(s))
      console.log(
        `train ${s.train.length} · holdout ${s.holdout.length} → ${resolve(dir, 'split.yaml')}`,
      )
    })
  dataset
    .command('audit <dir>')
    .description(
      'curation evidence per task from stored runs (no agent runs): what each task can tell',
    )
    .action(async (dir: string) => {
      const name = basename(resolve(dir))
      const tasks = await datasetTasks(dir)
      const labels = await loadLabels(resolve(dir))
      const cache = new GitWorkspaces(resolve('.cache'))
      await withStore(async (store) => {
        const stored = store.datasetRuns(name)
        const pct = (x: number | null) => (x === null ? '—' : `${Math.round(x * 100)}%`)
        console.log(
          `${'task'.padEnd(12)}${'resolution'.padEnd(16)}${'solved'.padEnd(8)}${'by model'.padEnd(34)}${'f2p'.padEnd(6)}${'located'.padEnd(9)}fix files (untouched by any run)`,
        )
        const counts: Record<string, number> = {}
        for (const task of tasks) {
          const mine = stored.filter((r) => r.task_id === task.id)
          const runs: AuditRun[] = await Promise.all(
            mine.map(async (r) => ({
              outcome: r.outcome,
              f2p:
                r.f2p_total === null
                  ? undefined
                  : { total: r.f2p_total, failed: r.f2p_failed ?? 0 },
              files: patchFiles(
                await readFile(resolve('artifacts', r.id, 'diff.patch'), 'utf8').catch(() => ''),
              ),
            })),
          )
          const changed = await git(
            cache.repoCache(task.repo),
            'diff',
            '--name-only',
            task.base_commit,
            task.fix_commit,
          ).catch(() => '')
          const fix = sourceFiles(changed.split('\n').filter(Boolean)).filter(
            (f) => !task.hidden_tests.includes(f),
          )
          const a = auditTask(task.id, runs, fix)
          counts[a.resolution] = (counts[a.resolution] ?? 0) + 1
          const models = [...new Set(mine.map((r) => r.model))]
            .map((m) => {
              const rs = mine.filter((r) => r.model === m)
              return `${m.replace(/^claude-/, '')} ${rs.filter((r) => r.outcome === 'success').length}/${rs.length}`
            })
            .join(' · ')
          console.log(
            `${a.id.padEnd(12)}${a.resolution.padEnd(16)}${`${a.successes}/${a.runs}`.padEnd(8)}${models.padEnd(34)}${pct(a.partial).padEnd(6)}${pct(a.located).padEnd(9)}${a.fixFiles.length} (${a.untouched.length})${labels.underspecified[a.id] ? '  [underspecified]' : ''}`,
          )
        }
        console.log(
          `\n${tasks.length} tasks · ${Object.entries(counts)
            .map(([k, v]) => `${k} ${v}`)
            .join(' · ')} · labelled underspecified ${Object.keys(labels.underspecified).length}`,
        )
        console.log(
          'f2p = median share of fail_to_pass cases passing in unsuccessful runs · located = runs touching every fix file',
        )
      })
    })
}

import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  compareRuns,
  detectableDelta,
  gateVerdict,
  loadLabels,
  loadRunRows,
  noiseSummary,
  renderEvidence,
  repeatsFor,
  type Store,
  taskNoise,
} from '@codetiller/core'
import type { Command } from 'commander'
import { parse } from 'yaml'

import { withStore } from '../env.js'
import { renderComparison } from './compare-text.js'

async function loadComparison(store: Store, a: string, b: string, split: string) {
  const find = (name: string) => {
    const bm = store.findBenchmark(name)
    const rec = bm && store.getBenchmark(bm.id)
    if (!rec) throw new Error(`benchmark not found: ${name}`)
    return rec
  }
  const A = find(a)
  const B = find(b)
  if (A.dataset !== B.dataset) throw new Error('benchmarks use different datasets')
  const dir = resolve('datasets', A.dataset)
  let ids: Set<string> | undefined
  if (split !== 'all') {
    const parts = parse(await readFile(resolve(dir, 'split.yaml'), 'utf8')) as Record<
      string,
      string[]
    >
    ids = new Set(parts[split] ?? [])
  }
  const rows = async (id: string) =>
    (await loadRunRows(store, store.runsOf(id))).filter((r) => !ids || ids.has(r.task_id))
  const ra = await rows(A.id)
  const rb = await rows(B.id)
  const { underspecified } = await loadLabels(dir)
  const all = compareRuns(ra, rb)
  const solvable = (r: { task_id: string }) => !(r.task_id in underspecified)
  const rest = compareRuns(ra.filter(solvable), rb.filter(solvable))
  return { A, B, all, sub: rest.tasks < all.tasks ? rest : null }
}

/** `tiller compare | gate | noise`: what two benchmarks say, and how sure that is. */
export function register(program: Command) {
  program
    .command('compare <a> <b>')
    .description(
      'paired per-task comparison of two benchmarks (name = latest with that name, or id)',
    )
    .option('--split <split>', 'train | holdout | all', 'all')
    .action(async (a: string, b: string, opts: { split: string }) => {
      await withStore(async (store) => {
        const { A, B, all, sub } = await loadComparison(store, a, b, opts.split)

        console.log(
          renderComparison({ a, b, split: opts.split, ids: { a: A.id, b: B.id }, all, sub }),
        )
      })
    })

  program
    .command('gate <baseline> <candidate>')
    .description(
      'eval gate for a skill / config change: evidence for the PR as markdown; exit 2 when the rule says KEEP',
    )
    .option('--split <split>', 'train | holdout | all', 'all')
    .option('--out <file>', 'write the evidence here instead of stdout')
    .option(
      '--reference <benchmark>',
      'the config from before any promotion: the candidate must not be below it by more than rerun noise either',
    )
    .action(
      async (a: string, b: string, opts: { split: string; out?: string; reference?: string }) => {
        await withStore(async (store) => {
          const { A, B, all, sub } = await loadComparison(store, a, b, opts.split)
          const side = (bm: typeof A) => ({
            id: bm.id,
            config: bm.config_name,
            model: bm.model,
            skills: bm.skills,
          })
          // promotions add up: against a fixed reference a chain of them cannot lose what none saw
          const ref = opts.reference
            ? await loadComparison(store, opts.reference, b, opts.split)
            : undefined
          const input = {
            dataset: A.dataset,
            split: opts.split,
            a: side(A),
            b: side(B),
            comparison: all,
            solvable: sub,
            reference: ref ? { side: side(ref.A), comparison: ref.all } : undefined,
          }
          const evidence = renderEvidence(input)
          const verdict = gateVerdict(input)
          if (opts.out) {
            await writeFile(resolve(opts.out), `${evidence}\n`)
            console.log(`${verdict.verdict}: ${verdict.reason}\nevidence → ${resolve(opts.out)}`)
          } else console.log(evidence)
          if (verdict.verdict !== 'PROMOTE') process.exitCode = 2
        })
      },
    )

  program
    .command('noise')
    .description(
      'rerun noise of a dataset from stored benchmarks: what delta a comparison can detect',
    )
    .requiredOption('--dataset <name>')
    .option('--metric <name>', 'success, or a per-run metric of `tiller compare`', 'success')
    .option('--delta <x>', 'effect to plan for, in metric units (0.05 = 5 pp)', '0.05')
    .action(async (opts: { dataset: string; metric: string; delta: string }) => {
      await withStore(async (store) => {
        const benchmarks = store.datasetBenchmarks(opts.dataset)
        const unit = (x: number) =>
          opts.metric === 'success' || opts.metric === 'f2p_share'
            ? `${(x * 100).toFixed(1)} pp`
            : x.toPrecision(3)
        const perTask = new Map<string, number[]>()
        const costs: number[] = []
        console.log(
          `${'benchmark'.padEnd(32)}${'tasks'.padEnd(7)}${'runs'.padEnd(6)}${'mean'.padEnd(11)}${'unstable'.padEnd(10)}${'±95% noise'.padEnd(12)}repeat-to-repeat deltas (same config)`,
        )
        for (const bm of benchmarks) {
          const records = store.runsOf(bm.id)
          const rows = await loadRunRows(store, records)
          const values = rows.flatMap((r, i) => {
            const value =
              opts.metric === 'success'
                ? r.outcome === 'success'
                  ? 1
                  : 0
                : r.metrics?.[opts.metric]
            return value == null
              ? []
              : [{ task_id: r.task_id, value, repeat: records[i]?.repeat ?? 0 }]
          })
          costs.push(...records.flatMap((r) => (r.cost_usd === null ? [] : [r.cost_usd])))
          const n = noiseSummary(values)
          if (n.tasks === 0) continue
          for (const [task, t] of taskNoise(values))
            if (t.variance !== null) perTask.set(task, [...(perTask.get(task) ?? []), t.variance])
          // A/A: the same config against itself, one repeat per side
          const repeats = [...new Set(values.map((v) => v.repeat))].sort()
          const mean = (rep: number) => {
            const xs = values.filter((v) => v.repeat === rep)
            return xs.reduce((s, v) => s + v.value, 0) / (xs.length || 1)
          }
          const aa = repeats
            .flatMap((x, i) => repeats.slice(i + 1).map((y) => mean(y) - mean(x)))
            .map((d) => `${d >= 0 ? '+' : ''}${unit(d)}`)
          console.log(
            `${bm.id.padEnd(32)}${String(n.tasks).padEnd(7)}${String(n.runs).padEnd(6)}${unit(n.mean).replace(' pp', '%').padEnd(11)}${String(n.unstable).padEnd(10)}${`±${unit(1.96 * n.se)}`.padEnd(12)}${aa.join(', ')}`,
          )
        }
        const tasks = perTask.size
        if (tasks === 0) {
          console.log('\nno benchmark with repeats: run one with --repeats 2 or more')
          return
        }
        const variance =
          [...perTask.values()].reduce((s, v) => s + v.reduce((x, y) => x + y, 0) / v.length, 0) /
          tasks
        // median: one benchmark on a pricier model must not set the planning price
        const perRun = costs.sort((x, y) => x - y)[Math.floor(costs.length / 2)] ?? 0
        console.log(
          `\n${opts.dataset}: ${tasks} tasks with repeats · mean per-task variance of one run ${variance.toPrecision(3)} · median $${perRun.toFixed(3)}/run`,
        )
        console.log(
          `\nsmallest delta a paired comparison of two configs detects (5 % two-sided, 80 % power)`,
        )
        console.log(`${'repeats'.padEnd(9)}${'detectable'.padEnd(13)}${'runs'.padEnd(7)}cost`)
        for (const r of [1, 2, 3, 5, 10, 20]) {
          console.log(
            `${String(r).padEnd(9)}${unit(detectableDelta(variance, tasks, r)).padEnd(13)}${String(2 * r * tasks).padEnd(7)}$${(2 * r * tasks * perRun).toFixed(0)}`,
          )
        }
        const need = repeatsFor(variance, tasks, Number(opts.delta))
        console.log(
          `\nto detect ${unit(Number(opts.delta))}: ${need} repeats per config = ${2 * need * tasks} runs ≈ $${(2 * need * tasks * perRun).toFixed(0)}`,
        )
        console.log(
          '(rerun noise only, task set held fixed; generalising to other tasks is the CI over tasks)',
        )
      })
    })
}

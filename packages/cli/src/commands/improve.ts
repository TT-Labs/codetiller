import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  collectEvidence,
  estimateTokens,
  GitWorkspaces,
  IMPROVE_MODEL,
  Improver,
  leakWarnings,
  loadSkill,
  loadTask,
  sanitizeSkill,
} from '@codetiller/core'
import type { Command } from 'commander'
import { parse, stringify } from 'yaml'

import { dockerSandbox, loadProfile, SKILL_DIRS, withStore } from '../env.js'
import { countOption } from './number-option.js'

/** `tiller improve`: a learned skill proposed from failed runs. */
export function register(program: Command) {
  program
    .command('improve')
    .description(
      'failed train runs → labelled clusters → proposed learned skill (human/agent review before use)',
    )
    .requiredOption('--benchmark <name>')
    .requiredOption('--dataset <name>')
    .requiredOption('--skill <name>', 'learned skill to write, e.g. hono-learned')
    .option('--split <split>', 'learn only from this split', 'train')
    .option('--max-words <n>', '', '500')
    .action(
      async (opts: {
        benchmark: string
        dataset: string
        skill: string
        split: string
        maxWords: string
      }) => {
        const maxWords = countOption('--max-words', opts.maxWords)
        if (opts.split === 'holdout') throw new Error('never learn from holdout')
        const dir = resolve('datasets', opts.dataset)
        const profile = await loadProfile(dir)
        const split = parse(await readFile(resolve(dir, 'split.yaml'), 'utf8')) as Record<
          string,
          string[]
        >
        const trainIds = new Set(split[opts.split] ?? [])
        // reads tiller.yaml: refused before the database is opened
        const sandbox = dockerSandbox()
        await withStore(async (store) => {
          const bm = store.findBenchmark(opts.benchmark)
          if (!bm) throw new Error(`benchmark not found: ${opts.benchmark}`)
          const skillRefs = store.benchmarkSkills(bm.id)
          const skills = await Promise.all(skillRefs.map((s) => loadSkill(SKILL_DIRS, s)))
          const current = skills.map((s) => `## Skill: ${s.name}\n${s.body}`).join('\n\n')
          const failed = store.failedRuns(bm.id).filter((r) => trainIds.has(r.task_id))
          console.log(
            `${failed.length} failed ${opts.split} runs in ${bm.id} (skills: ${skillRefs.join(', ') || '—'})`,
          )
          if (failed.length === 0) return
          const deps = {
            sandbox,
            workspaces: new GitWorkspaces(resolve('.cache')),
            profile,
            artifactsDir: resolve('artifacts'),
          }
          const tasks = new Map<string, Awaited<ReturnType<typeof loadTask>>>()
          for (const r of failed) {
            if (!tasks.has(r.task_id))
              tasks.set(r.task_id, await loadTask(resolve(dir, 'tasks', `${r.task_id}.yaml`)))
          }
          const improver = new Improver()
          const evidence = []
          const labels = []
          for (const r of failed) {
            const task = tasks.get(r.task_id)
            if (!task) continue
            const e = await collectEvidence({ id: r.id, task }, deps)
            evidence.push(e)
            const l = await improver.label(e, current)
            labels.push(l)
            console.log(
              `  ${r.task_id}  ${l.cluster}  (context helps: ${l.would_context_have_helped})`,
            )
          }
          const proposal = await improver.propose(labels, current, {
            repo: tasks.values().next().value?.repo ?? opts.dataset,
            maxWords,
          })
          // semantic leak guard over every train task that failed (one entry per task)
          const byTask = new Map(evidence.map((e) => [e.task_id, e]))
          const sanitized = await sanitizeSkill(improver, proposal.skill_markdown, [
            ...byTask.values(),
          ])
          console.log(`  sanitize: removed ${sanitized.removed.length} task-specific passages`)
          const warnings = leakWarnings(sanitized.skill_markdown, evidence)
          const skillDir = resolve('skills', opts.skill)
          await mkdir(skillDir, { recursive: true })
          const versions = (await readdir(skillDir)).map((f) =>
            Number(/^v(\d+)\.md$/.exec(f)?.[1] ?? 0),
          )
          const version = Math.max(0, ...versions) + 1
          const outDir = resolve('artifacts', `improve-${opts.skill}-v${version}`)
          await mkdir(outDir, { recursive: true })
          const meta = {
            name: opts.skill,
            version,
            description: `learned from failures of ${bm.id} (${opts.split} split)`,
            learned_from: {
              benchmark: bm.id,
              split: opts.split,
              runs: failed.length,
              model: IMPROVE_MODEL,
              base_skills: skillRefs,
            },
          }
          await writeFile(
            resolve(skillDir, `v${version}.md`),
            `---\n${stringify(meta)}---\n\n${sanitized.skill_markdown.trim()}\n`,
          )
          await writeFile(resolve(outDir, 'unsanitized.md'), `${proposal.skill_markdown.trim()}\n`)
          await writeFile(resolve(outDir, 'labels.json'), `${JSON.stringify(labels, null, 2)}\n`)
          const report = [
            `# improve ${opts.skill} v${version}`,
            '',
            `benchmark ${bm.id} · ${opts.split} · ${failed.length} failed runs · model ${IMPROVE_MODEL}`,
            '',
            '## Clusters',
            ...proposal.clusters.map(
              (c) =>
                `- **${c.slug}** ×${c.count}${c.addressed ? '' : ' (not addressed)'} — ${c.summary}`,
            ),
            '',
            '## Removed by semantic leak guard',
            ...(sanitized.removed.length
              ? sanitized.removed.map(
                  (r) => `- ${r.task_id}: "${r.passage.slice(0, 200)}" — ${r.why}`,
                )
              : ['- none']),
            '',
            '## Lexical leak warnings',
            ...(warnings.length ? warnings.map((w) => `- ${w}`) : ['- none']),
            '',
            '## Evidence',
            ...labels.map((l) => `- ${l.task_id} \`${l.run_id}\`: ${l.cluster} — ${l.root_cause}`),
          ].join('\n')
          await writeFile(resolve(outDir, 'improve-report.md'), `${report}\n`)
          console.log(
            `\nskills/${opts.skill}/v${version}.md · ~${estimateTokens(sanitized.skill_markdown)} tokens · ${warnings.length} leak warnings`,
          )
          console.log(`report ${resolve(outDir, 'improve-report.md')}`)
        })
      },
    )
}

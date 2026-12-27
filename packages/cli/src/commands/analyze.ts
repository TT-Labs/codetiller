import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  analyze,
  humanMessages,
  loadAnalyzedTasks,
  MessageAnalyst,
  renderAnalysis,
  renderMessageAnalysis,
  Store,
  sanitizeProposals,
  UserError,
} from '@codetiller/core'
import type { Command } from 'commander'
import { anthropicKey } from '../env.js'

interface AnalyzeOpts {
  since?: string
  repo?: string
  db: string
  artifacts: string
  json?: boolean
  messages?: boolean
  out?: string
}

/** `tiller analyze`: the factory's own runs as a report; the database is only read. */
export function register(program: Command) {
  program
    .command('analyze')
    .description(
      "the factory's own runs as a report: spend (and the spend of --reread and followups --replay apart from it), time per phase, what started runs, second reader, transcripts (read-only)",
    )
    .option('--since <date>', 'tasks created on or after this date (e.g. 2026-11-01)')
    .option('--repo <name>', 'tasks of this repository (owner/name)')
    .option('--db <file>', 'the database to read, e.g. a copy; opened read-only', 'tiller.db')
    .option('--artifacts <dir>', 'where the run transcripts are', 'artifacts')
    .option('--json', 'print the report as JSON')
    .option(
      '--messages',
      'an agent groups the human messages and proposes prompt, skill or repository setting changes',
    )
    .option(
      '--out <dir>',
      'where --messages writes its proposals (default <artifacts>/analyze-<time>)',
    )
    .action((opts: AnalyzeOpts) => analyzeCommand(opts))
}

export async function analyzeCommand(
  opts: AnalyzeOpts,
  log: (s: string) => void = console.log,
  deps: { analyst?: () => MessageAnalyst } = {},
) {
  let since: string | undefined
  if (opts.since !== undefined) {
    const t = Date.parse(opts.since)
    if (Number.isNaN(t)) throw new UserError(`--since: not a date: ${opts.since}`)
    since = new Date(t).toISOString()
  }
  // before reading anything: the step needs the model
  if (opts.messages && !deps.analyst) anthropicKey()
  const store = new Store(resolve(opts.db), resolve(opts.artifacts), { readOnly: true })
  try {
    const filter = { since, repo: opts.repo }
    const { tasks, experiments, factoryCosts } = await loadAnalyzedTasks(store, filter)
    const report = analyze(tasks, filter, experiments, factoryCosts)
    let messages:
      | { count: number; dir: string; groups: number; proposals: unknown[]; removed: number }
      | undefined
    if (opts.messages) {
      const found = humanMessages(tasks)
      // next to the run artifacts that were read, unless told otherwise
      const dir = resolve(
        opts.out ??
          resolve(opts.artifacts, `analyze-${new Date().toISOString().replace(/[:.]/g, '-')}`),
      )
      if (found.length === 0) {
        messages = { count: 0, dir, groups: 0, proposals: [], removed: 0 }
      } else {
        const analyst = deps.analyst?.() ?? new MessageAnalyst()
        const proposed = await analyst.analyze(found)
        // the leak guard of `tiller improve`: no task's answer in a proposal
        const { analysis, removed, unsanitized } = await sanitizeProposals(
          analyst,
          proposed,
          found,
          tasks,
        )
        await mkdir(dir, { recursive: true })
        await writeFile(
          resolve(dir, 'messages.json'),
          `${JSON.stringify({ model: analyst.model, filter, messages: found, ...analysis, removed, unsanitized }, null, 2)}\n`,
        )
        await writeFile(
          resolve(dir, 'messages.md'),
          `${renderMessageAnalysis(analysis, found, removed)}\n`,
        )
        messages = {
          count: found.length,
          dir,
          groups: analysis.groups.length,
          proposals: analysis.proposals,
          removed: removed.length,
        }
      }
    }
    if (opts.json) {
      log(JSON.stringify(messages ? { ...report, messages } : report, null, 2))
      return
    }
    log(renderAnalysis(report))
    if (messages) {
      log('')
      log(
        messages.count
          ? `## Human messages\n${messages.count} messages → ${messages.groups} groups, ${messages.proposals.length} proposals, ${messages.removed} passages removed by the leak guard (each proposal goes through \`tiller gate\` before it is adopted)\n${resolve(messages.dir, 'messages.md')}`
          : '## Human messages\nnone after work started',
      )
    }
  } finally {
    store.close()
  }
}

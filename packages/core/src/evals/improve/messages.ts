import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { z } from 'zod'
import type { AnalyzedTask } from '../../factory/analyze.js'
import { IMPROVE_MODEL, type SanitizeInput, sanitizeSkill } from './improve.js'

/**
 * `tiller analyze --messages`: what humans had to tell the agent after work started, grouped by
 * what it asks for, and where that would belong so nobody has to say it again: the factory's
 * prompt, a skill, or a repository's setting. Proposals only: each goes through the eval gate
 * (`tiller gate`) before anything is changed, like a skill from `tiller improve`, and passes the
 * same semantic leak guard (`sanitizeSkill`) on the way.
 */

export interface HumanMessage {
  /** the timeline entry */
  id: number
  task: string
  repo: string
  title: string
  at: string
  text: string
}

export const MessageAnalysisSchema = z.object({
  groups: z.array(
    z.object({
      slug: z.string().describe('short kebab-case name of what the messages ask for'),
      summary: z.string().describe('one or two sentences: what the humans keep asking for'),
      message_ids: z.array(z.number()).describe('ids of the messages in this group'),
    }),
  ),
  proposals: z.array(
    z.object({
      target: z.enum(['prompt', 'skill', 'repo_setting']),
      repo: z
        .string()
        .nullable()
        .describe('owner/name when it applies to one repository only; null = every repository'),
      title: z.string(),
      text: z
        .string()
        .describe(
          'the proposed text: a passage for the prompt, a skill body (markdown) or the setting and its value',
        ),
      rationale: z.string().describe('which groups it answers and why there'),
      groups: z.array(z.string()).describe('slugs of the groups it addresses'),
    }),
  ),
})
export type MessageAnalysis = z.infer<typeof MessageAnalysisSchema>

/** Messages people wrote after work on a task started: answers and review feedback. */
export function humanMessages(tasks: AnalyzedTask[]): HumanMessage[] {
  return tasks.flatMap((t) => {
    const start = t.events.find((e) => e.kind === 'run_started' || e.kind === 'preflight')
    if (!start) return []
    return t.events
      .filter((e) => e.kind === 'message' && e.actor === 'human' && e.id > start.id && e.text)
      .map((e) => ({
        id: e.id,
        task: t.item.id,
        repo: t.item.repo,
        title: t.item.title,
        at: e.at,
        text: e.text as string,
      }))
  })
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…[truncated]` : s)

export class MessageAnalyst {
  constructor(
    readonly client = new Anthropic(),
    readonly model = IMPROVE_MODEL,
  ) {}

  async analyze(messages: HumanMessage[]): Promise<MessageAnalysis> {
    const response = await this.client.messages.parse({
      model: this.model,
      max_tokens: 16000,
      output_config: { effort: 'high', format: zodOutputFormat(MessageAnalysisSchema) },
      system:
        'You review the messages humans sent to a coding agent after it had started a task: ' +
        'answers to its questions and review feedback on its change. Each one is work the human ' +
        'had to do. Group the messages by what they ask for (merge near-duplicates; a message may ' +
        'stay alone). Then propose where each recurring ask belongs so the agent gets it right ' +
        'without being told:\n' +
        '- prompt: behaviour every task of every repository should have (the factory prompt);\n' +
        '- skill: knowledge about a repository or a kind of work, given as context;\n' +
        "- repo_setting: something the repository's configuration should decide (test command, " +
        'base branch, sandbox, limits).\n' +
        'Rules: propose only what at least two messages ask for or what is clearly general. ' +
        'Never carry a task-specific answer into a proposal. Be terse.',
      messages: [
        {
          role: 'user',
          content: `<messages>\n${JSON.stringify(
            messages.map((m) => ({ ...m, text: clip(m.text, 3000) })),
            null,
            2,
          )}\n</messages>`,
        },
      ],
    })
    if (response.stop_reason === 'refusal' || !response.parsed_output)
      throw new Error(`message analysis failed: stop_reason ${response.stop_reason}`)
    return response.parsed_output
  }
}

/** What the leak guard took out of a proposal. */
export interface Removed {
  proposal: string
  task_id: string
  passage: string
  why: string
}

/**
 * The leak guard of `tiller improve` over each proposal: a passage that carries the answer of
 * one task (what its human said, for its issue) is removed or generalised. The tasks checked are
 * those whose messages are in the groups the proposal addresses.
 */
export async function sanitizeProposals(
  analyst: { client: Anthropic; model: string },
  analysis: MessageAnalysis,
  messages: HumanMessage[],
  tasks: Pick<AnalyzedTask, 'item'>[],
): Promise<{ analysis: MessageAnalysis; removed: Removed[]; unsanitized: string[] }> {
  const byTask = new Map(tasks.map((t) => [t.item.id, t.item]))
  const byId = new Map(messages.map((m) => [m.id, m]))
  const removed: Removed[] = []
  const proposals = []
  for (const p of analysis.proposals) {
    const ids = analysis.groups
      .filter((g) => p.groups.includes(g.slug))
      .flatMap((g) => g.message_ids)
    const said = new Map<string, string[]>()
    for (const id of ids) {
      const m = byId.get(id)
      if (m) said.set(m.task, [...(said.get(m.task) ?? []), m.text])
    }
    const inputs: SanitizeInput[] = [...said].map(([task_id, texts]) => {
      const item = byTask.get(task_id)
      return {
        task_id,
        issue: item ? `${item.title}\n\n${item.body}` : '',
        // what the human told the agent on this task: the task-specific answer to keep out
        reference_diff: texts.join('\n\n'),
      }
    })
    const clean = await sanitizeSkill(analyst, p.text, inputs)
    removed.push(...clean.removed.map((r) => ({ proposal: p.title, ...r })))
    proposals.push({ ...p, text: clean.skill_markdown })
  }
  return {
    analysis: { ...analysis, proposals },
    removed,
    unsanitized: analysis.proposals.map((p) => p.text),
  }
}

/** The groups and proposals as markdown, for review. */
export function renderMessageAnalysis(
  a: MessageAnalysis,
  messages: HumanMessage[],
  removed: Removed[] = [],
): string {
  const byId = new Map(messages.map((m) => [m.id, m]))
  return [
    '# Human messages: groups and proposals',
    '',
    `${messages.length} messages. Proposals are drafts: each goes through the eval gate (\`tiller gate\`) before it is adopted.`,
    '',
    '## Groups',
    ...a.groups.flatMap((g) => [
      `- **${g.slug}** ×${g.message_ids.length} — ${g.summary}`,
      ...g.message_ids.map((id) => {
        const m = byId.get(id)
        return m
          ? `  - ${m.task} (${m.repo}): "${clip(m.text.replace(/\s+/g, ' '), 160)}"`
          : `  - #${id}`
      }),
    ]),
    '',
    '## Proposals',
    ...a.proposals.flatMap((p) => [
      '',
      `### ${p.target}${p.repo ? ` (${p.repo})` : ''}: ${p.title}`,
      '',
      p.rationale,
      '',
      '```',
      p.text.trim(),
      '```',
    ]),
    '',
    '## Removed by semantic leak guard',
    ...(removed.length
      ? removed.map((r) => `- ${r.proposal} / ${r.task_id}: "${clip(r.passage, 200)}" — ${r.why}`)
      : ['- none']),
  ].join('\n')
}

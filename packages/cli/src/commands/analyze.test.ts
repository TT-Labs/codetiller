import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessageAnalyst, Store } from '@codetiller/core'
import { WorkItems } from '@codetiller/core/testing'
import { afterEach, expect, it, vi } from 'vitest'
import { analyzeCommand } from './analyze.js'

function seed() {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-analyze-cli-'))
  const db = join(dir, 'copy.db')
  const store = new Store(db, join(dir, 'artifacts'))
  const items = new WorkItems(store)
  const item = items.create({
    title: 't',
    body: '',
    repo: 'o/r',
    dataset: '',
    config: 'default',
    base_commit: 'abc',
    source: 'manual',
    external_url: null,
  })
  items.event(item.id, 'human', 'enqueued', null)
  items.event(item.id, 'factory', 'run_started', 'run 1', { runId: 'run-1' })
  items.event(item.id, 'human', 'message', 'run pnpm lint before you finish; rename fooBar')
  // a `tiller task review --reread` batch
  items.costs.update(items.costs.start('reread', null), {
    cost_usd: 0.75,
    readings: 3,
    finished: true,
  })
  store.close()
  return { db, artifacts: join(dir, 'artifacts') }
}

afterEach(() => vi.unstubAllEnvs())

it('--json prints the report of the database named by --db', async () => {
  const { db, artifacts } = seed()
  const out: string[] = []
  await analyzeCommand({ db, artifacts, json: true, repo: 'o/r' }, (s) => out.push(s))
  const report = JSON.parse(out.join('\n'))
  expect(report).toMatchObject({ tasks: 1, filter: { repo: 'o/r', since: null } })
  expect(report.spend.runs).toEqual({ count: 0, cost_usd: 0 })
})

it('prints the report as text', async () => {
  const { db, artifacts } = seed()
  const out: string[] = []
  await analyzeCommand({ db, artifacts, since: '2020-01-01' }, (s) => out.push(s))
  expect(out.join('\n')).toMatch(/^1 tasks \(all repositories · tasks created since 2020-01-01T/)
})

it('refuses a --since that is no date, and --messages without a model key', async () => {
  const { db, artifacts } = seed()
  await expect(analyzeCommand({ db, artifacts, since: 'last week' })).rejects.toThrow(
    '--since: not a date',
  )
  vi.stubEnv('ANTHROPIC_API_KEY', '')
  await expect(analyzeCommand({ db, artifacts, messages: true })).rejects.toThrow(
    'ANTHROPIC_API_KEY',
  )
})

it('--messages: groups and proposals next to --artifacts, through the leak guard', async () => {
  const { db, artifacts } = seed()
  const systems: string[] = []
  const client = {
    messages: {
      parse: async (req: { system: string }) => {
        systems.push(req.system)
        const leakGuard = req.system.includes('leakage')
        return {
          stop_reason: 'end_turn',
          parsed_output: leakGuard
            ? {
                removed: [{ task_id: 'x', passage: 'rename fooBar', why: 'one task' }],
                skill_markdown: 'Run the linter before finishing.',
              }
            : {
                groups: [{ slug: 'lint', summary: 'run the linter', message_ids: [3] }],
                proposals: [
                  {
                    target: 'prompt',
                    repo: null,
                    title: 'lint first',
                    text: 'Run the linter before finishing; rename fooBar.',
                    rationale: 'asked for',
                    groups: ['lint'],
                  },
                ],
              },
        }
      },
    },
  }
  const out: string[] = []
  await analyzeCommand({ db, artifacts, json: true, messages: true }, (s) => out.push(s), {
    analyst: () => new MessageAnalyst(client as never, 'test-model'),
  })
  expect(systems).toHaveLength(2)
  const report = JSON.parse(out.join('\n'))
  expect(report.messages).toMatchObject({ count: 1, groups: 1, removed: 1 })
  expect(report.messages.proposals[0].text).toBe('Run the linter before finishing.')
  const [dir] = readdirSync(artifacts).filter((d) => d.startsWith('analyze-'))
  expect(report.messages.dir).toBe(join(artifacts, dir as string))
  const written = JSON.parse(readFileSync(join(artifacts, dir as string, 'messages.json'), 'utf8'))
  expect(written).toMatchObject({
    model: 'test-model',
    unsanitized: ['Run the linter before finishing; rename fooBar.'],
    removed: [{ proposal: 'lint first', passage: 'rename fooBar' }],
  })
  expect(readFileSync(join(artifacts, dir as string, 'messages.md'), 'utf8')).toContain(
    'Removed by semantic leak guard',
  )
})

it('reports --reread spend apart from what the tasks cost', async () => {
  const { db, artifacts } = seed()
  const out: string[] = []
  await analyzeCommand({ db, artifacts, json: true }, (s) => out.push(s))
  const report = JSON.parse(out.join('\n'))
  expect(report.spend).toMatchObject({
    runs: { count: 0, cost_usd: 0 },
    reread: { count: 3, cost_usd: 0.75, batches: 1, interrupted: 0 },
    total_usd: 0,
  })
  const text: string[] = []
  await analyzeCommand({ db, artifacts }, (s) => text.push(s))
  expect(text.join('\n')).toContain('total              $0.00')
  expect(text.join('\n')).toContain(
    "reread          3  $0.75  tiller task review --reread: 1 batch; not in the total, no task's cost, no budget",
  )
})

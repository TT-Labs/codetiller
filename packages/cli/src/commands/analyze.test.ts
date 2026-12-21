import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, WorkItems } from '@codetiller/core'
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

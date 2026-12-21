import { expect, it } from 'vitest'
import { Store } from './store.js'

it('creates schema in memory', () => {
  const s = new Store(':memory:', '/tmp/unused')
  const tables = s.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((r) => (r as { name: string }).name)
  expect(tables).toEqual([
    'benchmarks',
    'checks',
    'configs',
    'failure_labels',
    'repo_unstable_clean',
    'repo_unstable_tests',
    'repos',
    'reviews',
    'runs',
    'setting_changes',
    'settings',
    'tasks',
    'work_alerts',
    'work_attempts',
    'work_ci',
    'work_events',
    'work_experiments',
    'work_feedback',
    'work_items',
    'work_models',
    'work_order',
    'work_out_of_order',
    'work_pr_state',
    'work_preflights',
    'work_proof_checks',
    'work_proofs',
    'work_prs',
    'work_pushes',
    'work_registry_facts',
    'work_review_findings',
    'work_review_loops',
    'work_review_rounds',
    'work_reviews',
    'work_runs',
  ])
  s.close()
})

it('schema.ts matches schema.sql', async () => {
  const { readFile } = await import('node:fs/promises')
  const { SCHEMA } = await import('./schema.js')
  expect(SCHEMA).toBe(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
})

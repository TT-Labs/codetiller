import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { sha256 } from '../util/hash.js'
import {
  checkManifest,
  MANIFEST_FILE,
  type ManifestSources,
  manifestLimitsLine,
  type RunManifest,
  writeManifest,
} from './manifest.js'

const manifest = (over: Partial<RunManifest> = {}): RunManifest => ({
  schema: 1,
  run: { id: 'T-1-x', kind: 'run', seq: 1, started_at: '2026-11-15T00:00:00Z' },
  task: { id: 'T-1', title: 't', source: 'github', external_url: null },
  repo: { name: 'o/r', branch: 'tiller/t-1', base_commit: 'aaa', head_before: 'aaa' },
  factory: { version: '0.0.0', commit: 'fff', dirty: false },
  agent: {
    harness: 'claude-code',
    model: 'm',
    config: 'c0',
    config_id: 'h',
    limits: { max_turns: 60, timeout_s: 1200, budget_usd: 5 },
    resumed_session: null,
  },
  sandbox: {
    image: 'img',
    image_id: 'sha256:1',
    workspace: 'read-write',
    network: 'tiller-agents',
    model_access: 'gateway',
    disallowed_tools: ['WebFetch', 'WebSearch'],
  },
  prompt: { template: 'implement.md', sha256: sha256('the prompt') },
  skills: [
    { name: 'ops', source: 'config', ref: 'ops@1', sha256: sha256('ops body'), tokens: 2 },
    {
      name: 'layout',
      source: 'repo',
      ref: '.factory/skills/layout.md',
      sha256: sha256('layout'),
      tokens: 2,
    },
  ],
  context_sha256: null,
  human_messages: [],
  ...over,
})

const sources = (over: Partial<ManifestSources> = {}): ManifestSources => ({
  hasCommit: async () => true,
  factorySkill: async () => 'ops body',
  repoSkill: async () => 'layout',
  imageId: async () => 'sha256:1',
  prompt: async () => 'the prompt',
  ...over,
})

it('a run whose inputs are all still there and unchanged checks clean', async () => {
  const checks = await checkManifest(manifest(), sources())
  expect(checks.every((c) => c.ok)).toBe(true)
  expect(checks.map((c) => c.what)).toEqual([
    'base commit',
    'head before the run',
    'skill ops (config)',
    'skill layout (repo)',
    'image',
    'prompt',
    'factory',
  ])
})

it('reports each input that drifted or is gone', async () => {
  const checks = await checkManifest(
    manifest({ factory: { version: '0.0.0', commit: 'fff', dirty: true } }),
    sources({
      hasCommit: async (_repo, commit) => commit !== 'aaa',
      factorySkill: async () => 'ops body, edited',
      repoSkill: async () => null,
      imageId: async () => 'sha256:2',
    }),
  )
  expect(Object.fromEntries(checks.filter((c) => !c.ok).map((c) => [c.what, c.detail]))).toEqual({
    'base commit': 'aaa is missing from the repo cache',
    'head before the run': 'aaa is missing from the repo cache',
    'skill ops (config)': 'ops@1 changed since the run',
    'skill layout (repo)': '.factory/skills/layout.md not found',
    image: 'img was rebuilt since the run',
    factory: 'ran from fff with uncommitted changes',
  })
  expect(checks.find((c) => c.what === 'prompt')?.ok).toBe(true)
})

it('the limits line of a run: with sources, without for older manifests, a warning when unreadable', async () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'tiller-manifest-'))
  // no manifest (a run from before manifests): nothing to say
  expect(await manifestLimitsLine(dir())).toBeNull()

  const now = dir()
  const m = manifest()
  await writeManifest(now, {
    ...m,
    agent: {
      ...m.agent,
      limits_from: { max_turns: 'model', timeout_s: 'config', budget_usd: 'model' },
    },
  })
  expect(await manifestLimitsLine(now)).toBe(
    'limits: 60 turns (model) · 1200 s (config) · $5.00 (model)',
  )
  const older = dir()
  await writeManifest(older, manifest())
  expect(await manifestLimitsLine(older)).toBe('limits: 60 turns · 1200 s · $5.00')

  // there but broken: said, not dropped
  const broken = dir()
  writeFileSync(join(broken, MANIFEST_FILE), '{"schema": 1, "agent": ')
  expect(await manifestLimitsLine(broken)).toMatch(
    /^warning: manifest\.json cannot be read \(.+\); its limits are not shown$/,
  )
  const shapeless = dir()
  writeFileSync(join(shapeless, MANIFEST_FILE), '{"schema": 1, "agent": {"limits": "many"}}')
  expect(await manifestLimitsLine(shapeless)).toBe(
    'warning: manifest.json has no readable agent.limits; its limits are not shown',
  )
})

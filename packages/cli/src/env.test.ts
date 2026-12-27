import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { UserError } from '@codetiller/core'
import { tempDir } from '@codetiller/core/testing'
import { Command } from 'commander'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { register as benchmark } from './commands/benchmark.js'
import { register as improve } from './commands/improve.js'
import {
  FACTORY_KEYS,
  loadContainerGb,
  loadFactoryConfig,
  loadLocalModels,
  loadPrices,
  loadRunVolumeDays,
  loadServerConfig,
  loadWorkspaceGb,
  modelEnv,
  modelKey,
  openFactory,
  serviceName,
} from './env.js'

let dir: string
beforeEach(async () => {
  dir = tempDir('tiller-env-')
  vi.spyOn(process, 'cwd').mockReturnValue(dir)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

/** what reading tiller.yaml with this content throws */
const refused = async (yaml: string, load: () => unknown = loadFactoryConfig) => {
  await writeFile(join(dir, 'tiller.yaml'), yaml)
  try {
    load()
  } catch (e) {
    return e
  }
  throw new Error('tiller.yaml was taken')
}

it('a tiller.yaml that is wrong is a one-line error naming the key, not a stack', async () => {
  for (const [yaml, message, load] of [
    ['factory:\n  projects:\n    - repo: 7\n', /^tiller\.yaml factory\.projects: 0\.repo: /],
    ['factory:\n  preflight:\n    enabled: maybe\n', /^tiller\.yaml factory\.preflight: enabled: /],
    ['factory:\n  skills: review@1\n', /^tiller\.yaml factory\.skills must be a list of strings$/],
    ['factory:\n  projects: [\n', /^tiller\.yaml: /],
    ['prices:\n  some-model: cheap\n', /^tiller\.yaml prices: some-model: /, loadPrices],
  ] as const) {
    const e = await refused(yaml, load)
    expect(e).toBeInstanceOf(UserError)
    expect((e as Error).message).toMatch(message)
  }
})

it('factory.ci takes fix and max_attempts; anything else is an error, not the default', async () => {
  for (const [ci, message] of [
    ['{ fix: atuo }', 'tiller.yaml factory.ci.fix: "atuo" is not one of ask, auto, off'],
    ['{ max_attempts: lots }', 'tiller.yaml factory.ci.max_attempts: a whole number, at least 1'],
    ['{ max_attempts: 0 }', 'tiller.yaml factory.ci.max_attempts: a whole number, at least 1'],
    ['{ max_attempts: 1.5 }', 'tiller.yaml factory.ci.max_attempts: a whole number, at least 1'],
    ['{ fixes: auto }', 'tiller.yaml factory.ci: unknown key fixes (fix, max_attempts)'],
    ['auto', 'tiller.yaml factory.ci: a mapping with fix and max_attempts'],
  ] as const) {
    const e = await refused(`factory:\n  ci: ${ci}\n`)
    expect(e).toBeInstanceOf(UserError)
    expect((e as Error).message).toBe(message)
  }
  await writeFile(join(dir, 'tiller.yaml'), 'factory:\n  ci: { fix: auto, max_attempts: 3 }\n')
  expect(loadFactoryConfig().ci).toEqual({ fix: 'auto', max_attempts: 3 })
  await writeFile(join(dir, 'tiller.yaml'), 'factory:\n  ci: { fix: off }\n')
  expect(loadFactoryConfig().ci).toEqual({ fix: 'off', max_attempts: 2 })
})

it('without a tiller.yaml the defaults apply', () => {
  expect(loadFactoryConfig()).toMatchObject({ projects: [], ci: { fix: 'ask', max_attempts: 2 } })
})

it('a key nobody reads is an error that names it and the one it is close to', async () => {
  const known =
    'approach, attempts, ci, container_gb, followup, git, local_models, max_concurrent, model_limits, models, preflight, projects, queue, repo_map, repos, review, run_volume_days, skills, workspace_gb'
  for (const [yaml, message] of [
    ['factory: { reviw: { enabled: true } }', 'factory.reviw (did you mean factory.review?)'],
    ['factroy: { review: { enabled: true } }', 'factroy (did you mean factory?)'],
    [
      'factory: { max_concurent: 1 }',
      'factory.max_concurent (did you mean factory.max_concurrent?)',
    ],
    [
      'factory: { maxConcurrent: 1 }',
      'factory.maxConcurrent (did you mean factory.max_concurrent?)',
    ],
    // the right key, one level off
    ['review: { enabled: true }', 'review (did you mean factory.review?)'],
    ['factory: { prices: {} }', 'factory.prices (did you mean prices?)'],
    ['telemetry: on', 'telemetry (known: prices, factory, server)'],
    ['factory: { colour: red }', `factory.colour (known under factory: ${known})`],
    [
      'sever: {}\nfactory: { skill: [] }',
      'sever (did you mean server?); unknown key factory.skill (did you mean factory.skills?)',
    ],
  ] as const) {
    const e = await refused(yaml)
    expect(e).toBeInstanceOf(UserError)
    expect((e as Error).message).toBe(`tiller.yaml: unknown key ${message}`)
  }
  for (const [yaml, message] of [
    ['- factory', 'tiller.yaml: a mapping of settings, not a list'],
    ['factory: on', 'tiller.yaml factory: a mapping of settings, not a string'],
  ] as const)
    expect(((await refused(yaml)) as Error).message).toBe(message)
})

const LOADERS = {
  loadFactoryConfig,
  loadPrices,
  loadServerConfig,
  loadLocalModels,
  loadWorkspaceGb,
  loadContainerGb,
  loadRunVolumeDays,
}

it('whatever reads tiller.yaml says in one line that it is broken, or has a key that is none', async () => {
  for (const [name, load] of Object.entries(LOADERS))
    for (const [yaml, message] of [
      ['factory:\n  projects: [\n', /^tiller\.yaml: .* at line \d+, column \d+$/],
      ['factory: { reviw: {} }', /^tiller\.yaml: unknown key factory\.reviw /],
    ] as const) {
      const e = await refused(yaml, load)
      expect(e, name).toBeInstanceOf(UserError)
      expect((e as Error).message, name).toMatch(message)
    }
})

it('the keys of the first example file, which nothing reads, are a warning said once', async () => {
  const said = vi.spyOn(console, 'error').mockImplementation(() => {})
  // tiller.yaml as the first release shipped it
  await writeFile(
    join(dir, 'tiller.yaml'),
    `paths: { datasets: datasets, db: tiller.db }
env: { anthropic_api_key: ANTHROPIC_API_KEY }
concurrency: 4
defaults:
  limits: { max_turns: 60, timeout_s: 1200, budget_usd: 5 }
prices: {}
factory: { max_concurrent: 1 }
`,
  )
  for (const load of Object.values(LOADERS)) load()
  expect(loadFactoryConfig().maxConcurrent).toBe(1)
  expect(said.mock.calls.map(([line]) => String(line).split(':').slice(0, 2).join(':'))).toEqual(
    ['paths', 'env', 'concurrency', 'defaults'].map(
      (k) => `tiller.yaml: ${k} is not a setting and is ignored`,
    ),
  )
  expect(said.mock.calls[2]?.[0]).toContain('factory.max_concurrent')
})

it('every tiller.yaml the repository ships or documents is taken, and every key it names is known', async () => {
  const repo = new URL('../../../', import.meta.url)
  const docs = new URL('docs/', repo)
  const texts = new Map<string, string>()
  for (const f of (await readdir(docs)).filter((f) => f.endsWith('.md')))
    texts.set(f, await readFile(new URL(f, docs), 'utf8'))
  const example = await readFile(new URL('defaults/tiller.example.yaml', repo), 'utf8')
  // what the example only shows commented out: its last block, `server`
  const files = [example, example.replace(/^# (server:)$/m, '$1').replace(/^# {3}(mcp:)/m, '  $1')]
  for (const text of texts.values())
    for (const [, indent = '', body = ''] of text.matchAll(
      /^([ >]*)```yaml\n([\s\S]*?)^\1```$/gm,
    )) {
      const yaml = body
        .split('\n')
        .map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l.trimStart()))
        .join('\n')
      // the other yaml in the docs: profiles, agent configs, manifests
      if (/^(factory|prices|server):/m.test(yaml)) files.push(yaml)
    }
  expect(files.length).toBeGreaterThan(20)
  for (const yaml of files) {
    await writeFile(join(dir, 'tiller.yaml'), yaml)
    for (const load of Object.values(LOADERS)) expect(load, yaml).not.toThrow()
  }
  expect(parse(files[1] as string)).toHaveProperty('server.mcp')
  const named = [...texts.values(), example].flatMap((t) =>
    [...t.matchAll(/`factory\.([a-z_]+)/g)].map((m) => m[1] as string),
  )
  // `factory.yaml` is a file of a repository
  expect([...new Set(named)].filter((k) => k !== 'yaml').sort()).toEqual([...FACTORY_KEYS].sort())
})

it('names the gateway and the registry proxy after the working dir: two installations have two', async () => {
  const [gateway, registry] = [serviceName('gateway'), serviceName('registry')]
  expect(gateway).toMatch(/^tiller-gateway-[0-9a-f]{12}$/)
  expect(registry).toMatch(/^tiller-registry-[0-9a-f]{12}$/)
  // every command of one installation finds the same
  expect(serviceName('gateway')).toBe(gateway)
  vi.spyOn(process, 'cwd').mockReturnValue(join(dir, 'other'))
  expect(serviceName('gateway')).not.toBe(gateway)
  expect(serviceName('registry')).not.toBe(registry)
})

it('top-level keys that start with x- hold YAML anchors, and are taken', async () => {
  await writeFile(
    join(dir, 'tiller.yaml'),
    'x-limits: &l { max_files: 5 }\nfactory: { preflight: *l }\n',
  )
  expect(loadFactoryConfig().preflight.max_files).toBe(5)
  expect(((await refused('factory: { x-limits: {} }')) as Error).message).toContain(
    'unknown key factory.x-limits',
  )
})

it('a tiller.yaml that is refused stops a command before the database is opened, and so migrated', async () => {
  vi.stubEnv('ANTHROPIC_API_KEY', 'k')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const db = join(dir, 'tiller.db')
  const typo = 'factory: { reviw: {} }'
  for (const [yaml, worker] of [
    [typo, false],
    [typo, true],
    ['prices: { some-model: cheap }', false],
    ['factory: { ci: { fix: atuo } }', false],
    ['factory: { run_volume_days: never }', true],
  ] as const) {
    const e = await refused(yaml, () => openFactory(() => {}, { worker }))
    expect(e, yaml).toBeInstanceOf(UserError)
    expect(existsSync(db), yaml).toBe(false)
  }
  // the commands that open the database without a factory
  await mkdir(join(dir, 'datasets/d/tasks'), { recursive: true })
  await writeFile(
    join(dir, 'datasets/d/profile.yaml'),
    'image: i\nparser: vitest-json\ntoolchains: [{ lockfile: l, setup: s, test: t }]\n',
  )
  await writeFile(join(dir, 'datasets/d/split.yaml'), 'train: []\n')
  await writeFile(join(dir, 'tiller.yaml'), typo)
  for (const args of [
    ['benchmark', '--dataset', 'd', '--config', 'default'],
    ['improve', '--benchmark', 'b', '--dataset', 'd', '--skill', 's'],
  ]) {
    const program = new Command()
    benchmark(program)
    improve(program)
    await expect(program.parseAsync(args, { from: 'user' }), args[0]).rejects.toThrow(
      'unknown key factory.reviw',
    )
    expect(existsSync(db), args[0]).toBe(false)
  }
})

it('there is something to run on with an Anthropic key, or with local models, and not with neither', async () => {
  vi.stubEnv('ANTHROPIC_API_KEY', '')
  const canRun = () => {
    const { store, factory } = openFactory(() => {})
    store.close()
    return factory.canRun
  }
  expect(canRun()).toBe(false)
  expect(() => modelKey()).toThrow(/ANTHROPIC_API_KEY.*factory\.local_models/)
  const local = (models: string) =>
    writeFile(
      join(dir, 'tiller.yaml'),
      `factory: { local_models: { url: 'http://h:11434/v1', models: ${models} } }\n`,
    )
  await local('[]')
  expect(canRun()).toBe(false)
  await local('[m]')
  expect(canRun()).toBe(true)
  // without the gateway there is no way to a local model
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubEnv('TILLER_EGRESS', 'direct')
  expect(canRun()).toBe(false)
  expect(() => modelKey()).toThrow(/TILLER_EGRESS=direct/)
  vi.stubEnv('TILLER_EGRESS', undefined)
  expect(modelKey()).toBe('')
  expect(modelEnv(modelKey())).toEqual({})
  vi.stubEnv('ANTHROPIC_API_KEY', 'k')
  expect(modelEnv(modelKey())).toEqual({ ANTHROPIC_API_KEY: 'k' })
})

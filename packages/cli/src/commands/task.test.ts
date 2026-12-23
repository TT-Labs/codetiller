import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  DockerSandbox,
  Factory,
  GitWorkspaces,
  Store,
  UserError,
  WorkItems,
} from '@codetiller/core'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findingsText, parseWhich, registerTask } from './task.js'

/** the factory the commands open: set per test */
const env = vi.hoisted(() => ({
  factory: undefined as unknown,
  store: undefined as unknown,
  /** where the command sent the factory's own lines; undefined = stdout */
  log: undefined as ((m: string) => void) | undefined,
}))
vi.mock('../env.js', async (original) => ({
  ...(await original<typeof import('../env.js')>()),
  withFactory: async (fn: (f: unknown, s: unknown) => unknown, log?: (m: string) => void) => {
    env.log = log
    return fn(env.factory, env.store)
  },
}))

it('`task review --send` takes all, a level, or finding numbers', () => {
  expect(parseWhich('all')).toBe('all')
  expect(parseWhich('concerns')).toBe('concerns')
  expect(parseWhich('notes')).toBe('notes')
  expect(parseWhich('1, 3')).toEqual([1, 3])
  for (const bad of ['0', '1,x', '', 'some', '-1'])
    expect(() => parseWhich(bad)).toThrow(/--send takes all, concerns, notes or finding numbers/)
})

it('`task review --findings` prints each finding with its proof when the reading proved', () => {
  const at = { run_id: 'rv-1', head: 'abcdef123', verdict: 'concerns', created_at: 't' }
  const report = {
    summary: '',
    findings: [
      {
        id: 7,
        kind: 'quality' as const,
        weight: 'change' as const,
        file: 'a.ts',
        title: 'open',
        detail: '',
      },
      {
        id: 8,
        kind: 'quality' as const,
        weight: 'change' as const,
        file: '',
        title: 'words',
        detail: '',
      },
    ],
  }
  const proof = {
    finding_id: 7,
    run_id: 'rv-1',
    head: 'abcdef123',
    state: 'proven' as const,
    test_path: 'a.proof.test.ts',
    test_name: null,
    reason: null,
    detail: 'expected 1',
    result_on_branch: 'failed' as const,
    result_after_fix: null,
    after_fix_head: null,
    refusal: null,
    open: true,
  }
  expect(findingsText({ ...at, report }, [proof])).toBe(
    [
      'reading rv-1 of abcdef1 (concerns, t)',
      '',
      '1. [quality] `a.ts` open',
      '   proven, still open: test `a.proof.test.ts`',
      '   on the branch at abcdef1: failed: expected 1',
      '   after the fix: not run yet',
      '2. [quality] words',
      '   claimed: no test, a claim in words',
    ].join('\n'),
  )
  expect(findingsText({ ...at, report }, [])).toBe(
    'reading rv-1 of abcdef1 (concerns, t)\n\n1. [quality] `a.ts` open\n2. [quality] words',
  )
  expect(findingsText({ ...at, report: { summary: '', findings: [] } }, [])).toMatch(/no findings$/)
})

describe('the approach step', () => {
  let root: string
  let store: Store
  let items: WorkItems
  let factory: Factory
  let id: string
  let out: string[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'tiller-approach-'))
    store = new Store(':memory:', join(root, 'artifacts'))
    items = new WorkItems(store)
    factory = new Factory({
      items,
      sandbox: new DockerSandbox(),
      workspaces: new GitWorkspaces(join(root, '.cache')),
      root,
      approach: { enabled: true },
    })
    env.factory = factory
    env.store = store
    id = items.create({
      title: 'Sort the list',
      body: 'b',
      repo: 'o/r',
      dataset: 'ds',
      config: 'c0',
      base_commit: 'abc',
      source: 'github',
      external_url: null,
    }).id
    out = []
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')))
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    store.close()
    await rm(root, { recursive: true, force: true })
  })

  /** `tiller task …` as the CLI parses it */
  const tiller = (...args: string[]) => {
    const p = new Command('tiller').exitOverride()
    registerTask(p)
    return p.parseAsync(['task', ...args], { from: 'user' })
  }
  const AGENT = '## Rule\n\nSort by date.\n\n## Leaves out\n\nNothing.\n\n## Tests\n\na.test.ts.'
  /** what the worker does with the queued task: the approach agent writes its text, then stops */
  const written = () => {
    items.setApproachWritten(id, {
      agent_text: AGENT,
      run_id: 'ap-1',
      cost_usd: 0.04,
      turns: 5,
      duration_s: 9,
    })
    expect(items.get(id)?.state).toBe('QUEUED')
    items.store.sql.run('UPDATE work_items SET state = ? WHERE id = ?', 'WAITING_FOR_HUMAN', id)
  }

  it('enqueue --approach stops the task at the gate; a plain enqueue there is refused', async () => {
    await tiller('enqueue', id, '--approach')
    expect(out).toEqual([
      'QUEUED',
      `an approach is written first; the run waits for a person: tiller task approach ${id}`,
    ])
    expect(items.approach(id)?.requested).toBe(true)
    await tiller('approach', id)
    expect(out.at(-1)).toBe('asked for an approach; not written yet (QUEUED)')

    written()
    await tiller('approach', id)
    expect(out.at(-1)).toBe(
      `approach waiting for a person:\n\n${AGENT}\n\nNext: approve it (\`tiller task approach ${id} --approve\`) or replace it (\`tiller task approach ${id} --correct <file|->\`).`,
    )
    for (const args of [[], ['--no-preflight'], ['just run it']])
      await expect(tiller('enqueue', id, ...args)).rejects.toThrow(
        `the approach of ${id} waits for a person: approve it (\`tiller task approach ${id} --approve\`) or replace it (\`tiller task approach ${id} --correct <file|->\`)`,
      )
    expect(items.get(id)?.state).toBe('WAITING_FOR_HUMAN')
  })

  it("--approve queues the task with the agent's text", async () => {
    await tiller('enqueue', id, '--approach')
    written()
    await tiller('approach', id, '--approve')
    expect(out.at(-1)).toBe('QUEUED: approach approved; the first run follows it')
    expect(items.approach(id)).toMatchObject({ approved_text: AGENT, corrected: false })
    expect(
      items
        .events(id)
        .filter((e) => e.kind === 'approach')
        .at(-1),
    ).toMatchObject({
      actor: 'human',
      text: 'approach approved: the first run follows it',
    })
    // taken once: nothing waits any more
    await expect(tiller('approach', id, '--approve')).rejects.toThrow(
      `${id} has no approach waiting for a person`,
    )
    await tiller('approach', id)
    expect(out.at(-1)).toMatch(/^approach approved by a person \(.+\):\n\n## Rule/)
  })

  it('--correct queues the task with the text of a file', async () => {
    await tiller('enqueue', id, '--approach')
    written()
    const file = join(root, 'mine.md')
    await writeFile(file, '## Rule\n\nSort by name.\n')
    await tiller('approach', id, '--correct', file)
    expect(out.at(-1)).toBe('QUEUED: approach corrected; the first run follows your text')
    expect(items.approach(id)).toMatchObject({
      approved_text: '## Rule\n\nSort by name.',
      corrected: true,
    })
  })

  it('`--correct -` reads standard input', async () => {
    await tiller('enqueue', id, '--approach')
    written()
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(
      Readable.from([Buffer.from('From stdin: '), Buffer.from('sort by size.\n')]) as never,
    )
    await tiller('approach', id, '--correct', '-')
    expect(items.get(id)?.state).toBe('QUEUED')
    expect(items.approach(id)?.approved_text).toBe('From stdin: sort by size.')
  })

  it('with --json the factory reports on stderr: stdout is the JSON alone', async () => {
    const err: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.join(' ')))
    await tiller('followups', '--since', '2026-01-01', '--json')
    env.log?.('installing dependencies')
    expect(err).toEqual(['installing dependencies'])
    // without it the factory's lines go where the command's own do
    await tiller('followups', '--since', '2026-01-01')
    expect(env.log).toBeUndefined()
  })

  it('errors of core and of the options are user errors', async () => {
    await expect(tiller('approach', id, '--approve')).rejects.toThrow(
      `${id} has no approach waiting for a person`,
    )
    await tiller('enqueue', id, '--approach')
    written()
    await expect(tiller('approach', id, '--approve', '--correct', '-')).rejects.toThrow(
      "--approve takes the agent's text, --correct your own: one of them",
    )
    const empty = join(root, 'empty.md')
    await writeFile(empty, '  \n')
    await expect(tiller('approach', id, '--correct', empty)).rejects.toThrow(
      'the corrected approach is empty',
    )
    expect(items.get(id)?.state).toBe('WAITING_FOR_HUMAN')
  })

  it('a task or a file that is not there is a user error, not a stack', async () => {
    const thrown = (...args: string[]) =>
      tiller(...args).then(
        () => undefined,
        (e) => e,
      )
    for (const [args, message] of [
      [['show', 'T-404'], 'no task T-404'],
      [['review', 'T-404'], 'no task T-404'],
      [['approach', id, '--correct', join(root, 'none.md')], /^--correct .*none\.md: ENOENT/],
      [
        ['create', '--repo', 'o/r', '--title', 't', '--body-file', join(root, 'none.md')],
        /^--body-file .*none\.md: ENOENT/,
      ],
    ] as const) {
      const e = await thrown(...args)
      expect(e).toBeInstanceOf(UserError)
      expect((e as Error).message).toMatch(message)
    }
  })
})

describe('a part of a split waiting for the part before it', () => {
  let root: string
  let store: Store
  let items: WorkItems
  let out: string[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'tiller-order-'))
    store = new Store(':memory:', join(root, 'artifacts'))
    items = new WorkItems(store)
    env.factory = new Factory({
      items,
      sandbox: new DockerSandbox(),
      workspaces: new GitWorkspaces(join(root, '.cache')),
      root,
    })
    env.store = store
    out = []
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')))
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    store.close()
    await rm(root, { recursive: true, force: true })
  })

  const task = (title: string) =>
    items.create({
      title,
      body: 'b',
      repo: 'o/r',
      dataset: 'ds',
      config: 'c0',
      base_commit: 'abc',
      source: 'split',
      external_url: null,
    }).id
  const show = async (id: string) => {
    const p = new Command('tiller').exitOverride()
    registerTask(p)
    await p.parseAsync(['task', 'show', id], { from: 'user' })
    return out.filter((l) => l.startsWith('waits'))
  }

  it('`task show` names the part it waits for, and why a cancelled one holds it', async () => {
    const parent = task('Whole')
    const before = task('Core')
    const id = task('Dashboard')
    items.setOrder(before, { after_id: null, parent_id: parent, position: 1, total: 2 })
    items.setOrder(id, { after_id: before, parent_id: parent, position: 2, total: 2 })
    expect(await show(id)).toEqual([
      `waits      starts when ${before} (the part before it) is merged`,
    ])

    out = []
    items.store.sql.run('UPDATE work_items SET state = ? WHERE id = ?', 'CANCELLED', before)
    expect(await show(id)).toEqual([
      `waits      held: ${before}, the part before it, was cancelled and not replaced. It starts when a person queues it with --out-of-order, or when ${before} is replaced (split, or another attempt of it picked)`,
    ])
  })
})

describe('errors of an import and of a sync', () => {
  const out: string[] = []
  const err: string[] = []
  beforeEach(() => {
    out.length = 0
    err.length = 0
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')))
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.join(' ')))
  })
  afterEach(() => {
    vi.restoreAllMocks()
    process.exitCode = undefined
  })
  const tiller = (...args: string[]) => {
    const p = new Command('tiller').exitOverride()
    registerTask(p)
    return p.parseAsync(['task', ...args], { from: 'user' })
  }

  it('each is printed once: what the factory already said is not repeated, what it did not say is printed', async () => {
    env.factory = {
      importIssues: async () => {
        // the factory says the first itself while it works, the second it only returns
        env.log?.('intake o/r: issues: HTTP 502')
        return {
          created: [],
          closed: [],
          queued: [],
          errors: ['o/r: issues: HTTP 502', 'o/r: T-3: alert 4 could not be read'],
        }
      },
      syncPrs: async () => {
        env.log?.('pr sync T-1: HTTP 502')
        return { queued: [], closed: [], errors: ['T-1: HTTP 502'] }
      },
    }
    await tiller('import')
    expect(out).toEqual(['intake o/r: issues: HTTP 502', '0 imported'])
    expect(err).toEqual([
      'o/r: T-3: alert 4 could not be read',
      '2 error(s), 1 of them in the lines above',
    ])
    expect(process.exitCode).toBe(1)

    out.length = 0
    err.length = 0
    await tiller('sync')
    expect(out).toEqual(['pr sync T-1: HTTP 502', '0 queued', '0 closed'])
    // already said on stdout: stderr still says the command failed
    expect(err).toEqual(['1 error(s): see the lines above'])
    expect(process.exitCode).toBe(1)
  })

  it('`task ci` on a task that is not there says so before it reads any pull request', async () => {
    const syncPrs = vi.fn(async () => ({ queued: [], closed: [], errors: [] }))
    env.factory = { items: { get: () => undefined }, syncPrs }
    const e = await tiller('ci', 'T-404').then(
      () => undefined,
      (x) => x,
    )
    expect(e).toBeInstanceOf(UserError)
    expect((e as Error).message).toBe('no task T-404')
    expect(syncPrs).not.toHaveBeenCalled()
  })
})

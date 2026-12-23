import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { DockerSandbox, GitWorkspaces, Store, UserError } from '@codetiller/core'
import { Factory, seedTasks, WorkItems } from '@codetiller/core/testing'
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

describe('what the reading commands print', () => {
  let root: string
  let store: Store
  let items: WorkItems
  let factory: Factory
  let ids: ReturnType<typeof seedTasks>

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T10:00:00.000Z') })
    root = await mkdtemp(join(tmpdir(), 'tiller-print-'))
    store = new Store(':memory:', join(root, 'artifacts'))
    items = new WorkItems(store)
    ids = seedTasks(items)
    factory = new Factory({
      items,
      sandbox: new DockerSandbox(),
      workspaces: new GitWorkspaces(join(root, '.cache')),
      root,
    })
    env.factory = factory
    env.store = store
  })
  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    store.close()
    await rm(root, { recursive: true, force: true })
  })

  /** what `tiller task …` prints */
  const printed = async (...args: string[]) => {
    const out: string[] = []
    const log = vi
      .spyOn(console, 'log')
      .mockImplementation((...a: unknown[]) => void out.push(a.join(' ')))
    const p = new Command('tiller').exitOverride()
    registerTask(p)
    await p.parseAsync(['task', ...args], { from: 'user' })
    log.mockRestore()
    return out.join('\n')
  }

  it('`task list`', async () => {
    expect(await printed('list')).toMatchInlineSnapshot(`
      "T-1    PR_OPEN             2 runs  $  0.52  [experiment] Sort the list
      T-2    WAITING_FOR_HUMAN   1 runs  $  0.00  Name the list
      T-3    IMPORTED            0 runs  $  0.00  Count the list
      T-4    IMPORTED            0 runs  $  0.00  Sort it by date"
    `)
  })

  it('`task show`: with everything a task has, with little, and waiting', async () => {
    expect(await printed('show', ids.full)).toMatchInlineSnapshot(`
      "T-1 PR_OPEN · o/r · tiller/t-1 · c0
      Sort the list

      preflight  too_large  limits: 10 files (project) · 3 concepts (default) · tolerance 0.2 (default) · judged for claude-sonnet-5-5
      run 1  claude-sonnet-5-5  ok  $0.25  3 turns
      run 2  claude-sonnet-5-5  running  ?  ? turns

      10:00:00 human   created
      10:00:00 human   message (alice) via MCP
          go on
      10:00:00 agent   summary
          Sorted it.
      10:00:00 factory verification
          verification passed: 3 tests
      10:00:00 factory verification
          verification failed: 1 of 3 tests newly failing
          - a > b
      10:00:00 factory state
          model API rate limit
      10:00:00 factory enqueued
          review round 1 of 2"
    `)
    expect(await printed('show', ids.sparse)).toMatchInlineSnapshot(`
      "T-2 WAITING_FOR_HUMAN · o/r · tiller/t-2 · c0
      Name the list

      run 1  claude-sonnet-5-5  running  ?  ? turns

      10:00:00 human   created
      10:00:00 factory verification
          skipped: no changes on the branch"
    `)
    expect(await printed('show', ids.bare)).toMatchInlineSnapshot(`
      "T-3 IMPORTED · o/r · tiller/t-3 · c0
      Count the list

      10:00:00 human   created"
    `)
    expect(await printed('show', ids.part)).toMatchInlineSnapshot(`
      "T-4 IMPORTED · o/r · tiller/t-4 · c0
      Sort it by date

      waits      starts when T-1 (the part before it) is merged
      waits      waits for T-1 (PR #7 open): both are expected to change src/a.ts. Starts when that pull request is merged or closed. Three ways out: wait, park T-1, or send this one out of order

      10:00:00 human   created"
    `)
  })

  it('`task park`, `task show` of a parked task and `task unpark`', async () => {
    expect(await printed('park', ids.full)).toBe(
      'T-1 is parked: overlapping tasks do not wait for it',
    )
    expect(await printed('show', ids.full)).toContain(
      '\nparked     since 2026-12-01T10:00:00.000Z from the command line: overlapping tasks do not wait for it\n',
    )
    // the task it held says nothing about it, only what it waits for in its split
    expect(
      (await printed('show', ids.part)).split('\n').filter((l) => l.startsWith('waits')),
    ).toEqual(['waits      starts when T-1 (the part before it) is merged'])
    expect(await printed('park', ids.full)).toBe(
      'T-1 is parked already: since 2026-12-01T10:00:00.000Z from the command line',
    )
    await expect(printed('park', ids.bare)).rejects.toThrow(
      'T-3 has not run yet: it holds no other task back, there is nothing to park',
    )
    // no workspace here: no update ran
    expect(await printed('unpark', ids.full)).toMatch(
      /^T-1 is unparked: no update ran: the factory has no workspace of it on this host\./,
    )
    await expect(printed('unpark', ids.full)).rejects.toThrow('T-1 is not parked')
    expect(await printed('show', ids.full)).not.toContain('\nparked  ')
  })

  it('`task park` says on stderr that auto-merge is still on; `task unpark` waits for its update', async () => {
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((m: string) => void errors.push(m))
    vi.spyOn(factory, 'park').mockResolvedValue({ text: 'T-1 is parked', warning: 'still on' })
    expect(await printed('park', ids.full)).toBe('T-1 is parked')
    expect(errors).toEqual(['still on'])
    let over = false
    const done = Promise.resolve().then(() => {
      over = true
    })
    vi.spyOn(factory, 'unpark').mockResolvedValue({ update: 'merged', text: 'unparked', done })
    expect(await printed('unpark', ids.full)).toBe('unparked\nPR_OPEN')
    expect(over).toBe(true)
  })

  it('`task approach`: approved, asked for, failed, none', async () => {
    expect(await printed('approach', ids.full)).toMatchInlineSnapshot(`
      "approach corrected by alice (2026-12-01T10:00:00.000Z):

      Sort by name."
    `)
    expect(await printed('approach', ids.sparse)).toMatchInlineSnapshot(
      `"asked for an approach; not written yet (WAITING_FOR_HUMAN)"`,
    )
    items.setApproachWritten(ids.sparse, {
      agent_text: null,
      run_id: 'ap-2',
      cost_usd: null,
      turns: null,
      duration_s: null,
    })
    expect(await printed('approach', ids.sparse)).toMatchInlineSnapshot(
      `"the agent's approach failed (see tiller task show T-2): enqueue again to have it written again, or write it yourself (\`tiller task approach T-2 --correct <file|->\`)"`,
    )
    expect(await printed('approach', ids.bare)).toMatchInlineSnapshot(`"T-3 has no approach"`)
  })

  it('`task review --findings`: both readers with their proofs, and no reading', async () => {
    expect(await printed('review', ids.full, '--findings')).toMatchInlineSnapshot(`
      "reading rv-1 of h123456 (concerns, 2026-12-01T10:00:00.000Z)

      1. [quality] \`src/a.ts:3\` off by one: sorts twice (failing case: [] → 1)
         proven, still open: test \`src/a.proof.test.ts\` › \`case 1\`
         on the branch at h123456: failed: expected 1 to be 2
         after the fix: failed at h2
         refused by the agent: wrong test
      2. [note] \`src/a.ts:3\` naming: sorts twice
         claimed: test \`src/a.proof.test.ts\`
         on the branch at h123456: passed (passed): the test passed
         after the fix: not run yet

      send: tiller task review T-1 --reading rv-1 --send all|1,3

      deep reader: reading rv-2 of h123456 (concerns, 2026-12-01T10:00:00.000Z)

      1. [quality] \`src/a.ts:3\` injection: sorts twice (failing case: [] → 1)
         proven, still open: test \`src/a.proof.test.ts\` › \`case 1\`
         on the branch at h123456: failed: expected 1 to be 2
         after the fix: failed at h2
         refused by the agent: wrong test

      send: tiller task review T-1 --deep --reading rv-2 --send all|1,3"
    `)
    expect(await printed('review', ids.sparse, '--findings')).toMatchInlineSnapshot(
      `"no reading with a report on this task"`,
    )
  })

  it('`task ci`: failing, none, and never seen', async () => {
    vi.spyOn(factory, 'syncPrs').mockResolvedValue({ queued: [], closed: [], errors: [] })
    expect(await printed('ci', ids.full)).toMatchInlineSnapshot(
      `"CI failed at h123456 (3 checks; failing: build, lint; sent to the agent 1×)"`,
    )
    expect(await printed('ci', ids.sparse)).toMatchInlineSnapshot(
      `"CI none at h3 (0 checks; sent to the agent 0×)"`,
    )
    expect(await printed('ci', ids.bare)).toMatchInlineSnapshot(
      `"no CI seen for this task (no pull request, or no token)"`,
    )
  })

  it('`task attempts`: each with its branch and its model', async () => {
    const models = { 'claude-code': ['claude-sonnet-5-5', 'claude-opus-5-5'], codex: [] }
    env.factory = new Factory({
      items,
      sandbox: new DockerSandbox(),
      workspaces: new GitWorkspaces(join(root, '.cache')),
      root,
      models,
      attempts: { max: 2 },
    })
    await mkdir(join(root, 'configs'))
    await writeFile(
      join(root, 'configs', 'c0.yaml'),
      'name: c0\nharness: claude-code\nmodel: claude-sonnet-5-5\nskills: []\nprompt_template: p.md\nlimits: { max_turns: 10, timeout_s: 60, budget_usd: 1 }\n',
    )
    const task = () =>
      items.create({
        title: 'Try',
        body: 'b',
        repo: 'o/r',
        dataset: 'ds',
        config: 'c0',
        base_commit: 'abc',
        source: 'manual',
        external_url: null,
      }).id
    expect(await printed('attempts', task(), '--count', '2')).toMatchInlineSnapshot(`
      "T-5  tiller/t-5  default model
      T-6  tiller/t-6-try  default model
      2 attempts; queue them with \`tiller task enqueue <id>\`"
    `)
    expect(
      await printed('attempts', task(), '--models', 'claude-sonnet-5-5,claude-opus-5-5'),
    ).toMatchInlineSnapshot(`
      "T-7  tiller/t-7  claude-sonnet-5-5
      T-8  tiller/t-8-try  claude-opus-5-5
      2 attempts; queue them with \`tiller task enqueue <id>\`"
    `)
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
    env.factory = { task: () => undefined, syncPrs }
    const e = await tiller('ci', 'T-404').then(
      () => undefined,
      (x) => x,
    )
    expect(e).toBeInstanceOf(UserError)
    expect((e as Error).message).toBe('no task T-404')
    expect(syncPrs).not.toHaveBeenCalled()
  })
})

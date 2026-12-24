import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  type FollowupRound,
  GitWorkspaces,
  type ModelGateway,
  type RoundResult,
  type Sandbox,
  Store,
} from '@codetiller/core'
import { Factory, sharedTempDirs, tempDir, WorkItems } from '@codetiller/core/testing'
import { beforeAll, expect, it, onTestFinished } from 'vitest'
import { type FollowupReplayer, followupsCommand } from './followup-replay.js'

const DONE = 'Changed it.\n\nTILLER-COMMIT: Change it\nTILLER: DONE'
const SESSION = 'projects/-workspace/sess-1.jsonl'

/** what a write run's agent container does: the stub's own script, per phase */
interface Seen {
  prompt: string
  cmd: string
  /** the session file the container was given, as it was when the agent started */
  session: string | null
}

/**
 * A task of a real factory over a git fixture, run twice (the second run started by a human's
 * message). Recording it takes some 75 git calls, so it is made once, before the tests: each test
 * gets the files as they were then, at the path they were made at, and a factory of its own.
 */
function recording(configName: string) {
  const shared = sharedTempDirs()
  let root = ''
  let recorded = ''
  let id = ''
  beforeAll(async () => {
    root = shared('followups-e2e-')
    recorded = shared('followups-recorded-')
    writeFixture(root, configName)
    const { items, factory } = factoryAt(root)
    const item = await factory.create({
      title: 'Shelves',
      body: 'Add shelves.',
      repo: 'o/r',
      dataset: 'p',
      config: 'c',
    })
    id = item.id
    await factory.enqueue(id, undefined, { skipPreflight: true })
    await factory.execute(id)
    await factory.enqueue(id, 'please also cover the empty shelf')
    await factory.execute(id)
    items.store.close()
    cpSync(root, recorded, COPY)
  })
  return () => {
    rmSync(root, { recursive: true, force: true })
    cpSync(recorded, root, COPY)
    const { items, factory, phase } = factoryAt(root)
    onTestFinished(() => items.store.close())
    phase.replay = true
    const item = items.get(id)
    const ws = factory.workspaceDir(id)
    return { root, items, factory, item, phase, ws, state: `${ws}.state` }
  }
}
/** links as they are, times kept: git's index still fits the files */
const COPY = { recursive: true, verbatimSymlinks: true, preserveTimestamps: true }

/** the repository, its cache, the profile, the config and the real prompts */
function writeFixture(root: string, configName: string) {
  const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' })
  const remote = join(root, 'remote')
  mkdirSync(remote)
  g(remote, 'init', '-q', '-b', 'main')
  writeFileSync(join(remote, 'a.txt'), 'a\n')
  writeFileSync(join(remote, 'b.txt'), 'b\n')
  g(remote, 'add', '-A')
  g(remote, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base')
  mkdirSync(join(root, 'cache', 'repos'), { recursive: true })
  g(root, 'clone', '-q', remote, join(root, 'cache', 'repos', 'o__r'))
  mkdirSync(join(root, 'datasets', 'p'), { recursive: true })
  writeFileSync(
    join(root, 'datasets', 'p', 'profile.yaml'),
    'image: img\ntoolchains:\n  - { lockfile: a.txt, setup: s, test: t, cache: { volume: v, path: /p } }\nparser: vitest-json\n',
  )
  mkdirSync(join(root, 'configs'))
  writeFileSync(
    join(root, 'configs', 'c.yaml'),
    `name: ${configName}\nharness: claude-code\nmodel: m\nskills: []\nprompt_template: prompts/default.md\nlimits: { max_turns: 60, timeout_s: 1200, budget_usd: 1 }\n`,
  )
  // the real prompts: what the replay sends is what is tested
  cpSync(
    new URL('../../../../defaults/prompts/factory', import.meta.url),
    join(root, 'prompts', 'factory'),
    { recursive: true },
  )
}

/**
 * A factory over the files at `root` with a stubbed sandbox and model gateway: write runs append
 * to `b.txt` and to the Claude Code session file of `sess-1` in the state dir; every test run
 * passes; the second reader answers `ok`. With `phase.replay` the stub records what the replay's
 * containers get.
 */
function factoryAt(root: string) {
  const phase = {
    replay: false,
    n: 0,
    seen: [] as Seen[],
    readings: 0,
    /** the first replayed agent container does not stop: the workspace it can write */
    sticks: false,
    held: undefined as string | undefined,
    /** what the last agent container was: the gateway counts its run by it */
    last: '' as 'reader' | 'resumed' | 'write',
  }
  const mount = (req: Parameters<Sandbox['exec']>[0], at: string) =>
    req.mounts?.find((m) => m.container === at)
  const sandbox: Sandbox = {
    writer: async (dir) => (`${phase.held}/`.startsWith(`${dir}/`) ? 'the pod p-1' : undefined),
    exec: async (req) => {
      const ok = { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 1 }
      const promptFile = mount(req, '/tiller/prompt.md')?.host
      if (promptFile) {
        const prompt = readFileSync(promptFile, 'utf8')
        const answer = (result: string, cost: number, turns: number) => ({
          ...ok,
          duration_s: 120,
          stdout: JSON.stringify({
            type: 'result',
            subtype: 'success',
            result,
            session_id: 'sess-1',
            total_cost_usd: cost,
            num_turns: turns,
          }),
        })
        if (prompt.startsWith('You are the second reader')) {
          phase.readings++
          phase.last = 'reader'
          return answer(
            `Read.\n\n\`\`\`json\n${JSON.stringify({ summary: 's', findings: [] })}\n\`\`\``,
            0.01,
            2,
          )
        }
        phase.last = req.cmd.join(' ').includes('--resume') ? 'resumed' : 'write'
        const ws = mount(req, '/workspace')?.host as string
        const state = mount(req, '/tiller/claude')?.host as string
        if (!phase.replay) {
          phase.n++
          appendFileSync(join(ws, 'b.txt'), `round ${phase.n}\n`)
          mkdirSync(join(state, 'projects', '-workspace'), { recursive: true })
          const entry = {
            type: 'user',
            timestamp: new Date().toISOString(),
            message: `round ${phase.n}`,
          }
          appendFileSync(join(state, SESSION), `${JSON.stringify(entry)}\n`)
          return answer(DONE, 0.5, 10)
        }
        phase.seen.push({
          prompt,
          cmd: req.cmd.join(' '),
          session: existsSync(join(state, SESSION))
            ? readFileSync(join(state, SESSION), 'utf8')
            : null,
        })
        appendFileSync(join(ws, 'b.txt'), `replayed ${phase.seen.length}\n`)
        if (phase.sticks && !phase.held) {
          phase.held = ws
          throw new Error('the pod p-1 did not stop within 60 s')
        }
        return answer(DONE, 0.3, 6)
      }
      // every suite passes: a report in the output mount
      const out = mount(req, '/tiller-out')?.host
      if (out && req.cmd.join(' ') === 'sh -c t')
        writeFileSync(
          join(out, 'report.json'),
          JSON.stringify({
            testResults: [
              {
                name: '/workspace/a.test.ts',
                assertionResults: [{ ancestorTitles: [], title: 'works', status: 'passed' }],
              },
            ],
          }),
        )
      // `test -f <marker>`: the dependency volume is empty, an install follows
      return { ...ok, exitCode: req.cmd[0] === 'test' ? 1 : 0 }
    },
  }
  // the gateway's count of each run: the resumed session reads much from the cache, a fresh one
  // writes it
  let opened = 0
  const gateway: ModelGateway = {
    open: async () => {
      const nth = ++opened
      return {
        network: 'tiller-agents',
        env: { ANTHROPIC_BASE_URL: 'http://tiller-gateway:8080', ANTHROPIC_API_KEY: 'run-key' },
        close: async () => {
          const resumed = phase.last === 'resumed'
          const reader = phase.last === 'reader'
          return {
            label: `run ${nth}`,
            budget_usd: 1,
            spent_usd: reader ? 0.01 : resumed ? 0.4 : 0.25,
            requests: 3,
            refused: 0,
            reasons: {},
            budget_hit: false,
            rate_limited: 0,
            rate_limited_last: false,
            tokens: {
              input: 100,
              output: 200,
              cache_read: resumed ? 90_000 : 10_000,
              cache_write: resumed ? 5_000 : 40_000,
            },
            models: {},
          }
        },
      }
    },
    stop: async () => {},
  }
  const items = new WorkItems(new Store(join(root, 'tiller.db'), join(root, 'artifacts')))
  const factory = new Factory({
    items,
    sandbox,
    gateway,
    prices: {
      m: { input: 2, output: 10, cache_read: 0.2, cache_write_5m: 2.5, cache_write_1h: 4 },
    },
    workspaces: new GitWorkspaces(join(root, 'cache')),
    root,
    env: { ANTHROPIC_API_KEY: 'k' },
  })
  return { items, factory, phase }
}

const recordedRounds = recording('c')
// configs/c.yaml says `name: fast-sonnet`: there is no configs/fast-sonnet.yaml
const roundsOfRenamedConfig = recording('fast-sonnet')

/** stdout, stderr and the batch's artifacts directory of one call */
function io() {
  const out: string[] = []
  const err: string[] = []
  const artifacts = tempDir('followups-batch-')
  return {
    out,
    err,
    artifacts,
    io: {
      artifacts,
      out: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
      confirm: async () => true,
      now: () => new Date('2026-12-22T10:00:00.000Z'),
    },
  }
}

const batchFile = (artifacts: string) =>
  join(artifacts, 'followups-2026-12-22T10-00-00-000Z', 'followups.json')

it('followups --replay end to end: the recorded round runs again, resumed from the session before it and fresh, verified and read; nothing is recorded on the task', async () => {
  const fx = recordedRounds()
  const { items, factory, item, phase, ws, state } = fx
  const runs = items.runs(item.id)
  expect(runs).toHaveLength(2)
  const before = {
    events: items.events(item.id).length,
    task: items.get(item.id),
    b: readFileSync(join(ws, 'b.txt'), 'utf8'),
    session: readFileSync(join(state, SESSION), 'utf8'),
  }
  expect(before.session.split('\n').filter(Boolean)).toHaveLength(2)

  const t = io()
  await followupsCommand(factory, undefined, { replay: true, since: '2000-01-01', yes: true }, t.io)

  // the question, said on stderr with --yes: twice what the round cost when recorded
  expect(t.err[0]).toMatch(
    /^1 follow-up rounds of 1 tasks, each replayed twice \(resume and fresh\): expected cost about \$0\.80 /,
  )
  // two write runs, then each head passed and was read
  const [resume, fresh] = phase.seen as [Seen, Seen]
  expect(phase.seen).toHaveLength(2)
  expect(phase.readings).toBe(2)
  // resume: the session of the run before, cut to before the round, told the round's message
  expect(resume.cmd).toContain('--resume sess-1')
  expect(
    resume.session
      ?.split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l).message),
  ).toEqual(['round 1'])
  const continueMd = readFileSync(join(fx.root, 'prompts', 'factory', 'continue.md'), 'utf8')
  expect(resume.prompt).toBe(continueMd.replace('{{message}}', 'please also cover the empty shelf'))
  // fresh: a new session with the task, the diff from where the round started and the message
  expect(fresh.cmd).not.toContain('--resume')
  expect(fresh.session).toBeNull()
  expect(fresh.prompt).toContain('# Shelves\n\nAdd shelves.')
  expect(fresh.prompt).toContain('+round 1')
  expect(fresh.prompt).not.toContain('+round 2')
  expect(fresh.prompt.slice(fresh.prompt.indexOf('## Since the last run'))).toContain(
    'please also cover the empty shelf',
  )

  const batch = JSON.parse(readFileSync(batchFile(t.artifacts), 'utf8'))
  const [round] = batch.rounds
  expect(round).toMatchObject({
    task: item.id,
    run: runs[1]?.id,
    previous: runs[0]?.id,
    skipped: null,
  })
  expect(round.arms.resume).toMatchObject({
    exit: 'ok',
    cost_usd: 0.4,
    tokens: { cache_read: 90_000, cache_write: 5_000 },
    turns: 6,
    verification: 'pass',
    reader: 'ok',
    delivered: true,
  })
  expect(round.arms.fresh).toMatchObject({
    cost_usd: 0.25,
    tokens: { cache_read: 10_000, cache_write: 40_000 },
    verification: 'pass',
    delivered: true,
  })
  expect(batch.summary).toMatchObject({ rounds: 1, skipped: 0 })
  expect(batch.summary.deltas.cost_usd.mean).toBeCloseTo(-0.15)
  // the recorded round's own timing and what an hour-long cache would have changed on it
  expect(batch.summary.timing.rounds).toBe(1)
  expect(batch.summary.cache_ttl).toMatchObject({ rounds: 1 })
  expect(batch.summary.cache_ttl.extra_usd).toBeCloseTo(0.005 * 1.5)

  const text = t.out.join('\n')
  expect(text).toContain(
    `${item.id} ${runs[1]?.id} (run 2, 1 message): resume $0.40 · 6 turns · 2 min · delivered | fresh $0.25 · 6 turns · 2 min · delivered`,
  )
  expect(text).toContain('1 rounds replayed in pairs')
  expect(text).toContain('cache_ttl, from the recorded rounds (1):')
  expect(t.out.at(-1)).toMatch(/^spent \$0\.67 on 1 round; written to /)

  // nothing on the task: no run, no entry, its workspace, session and state as they were
  expect(items.runs(item.id)).toEqual(runs)
  expect(items.events(item.id)).toHaveLength(before.events)
  expect(items.get(item.id)).toEqual(before.task)
  expect(readFileSync(join(ws, 'b.txt'), 'utf8')).toBe(before.b)
  expect(readFileSync(join(state, SESSION), 'utf8')).toBe(before.session)
  // the spend is the factory's, kind followups, closed
  expect(items.costs.list()).toEqual([
    expect.objectContaining({
      kind: 'followups',
      readings: 1,
      artifact: batchFile(t.artifacts),
      finished_at: expect.any(String),
    }),
  ])
  expect(items.costs.list()[0]?.cost_usd).toBeCloseTo(0.67)
})

it('followups --replay: without the copy taken before the round the task state is cut back; without its session the round is skipped and said so', async () => {
  const fx = recordedRounds()
  const { factory, item, items, phase, state } = fx
  const [, second] = items.runs(item.id)
  // the copy before the follow-up run is gone (taken by an older factory, or cleaned up)
  rmSync(`${state}.before-${second?.id}`, { recursive: true, force: true })
  const t = io()
  await followupsCommand(factory, undefined, { replay: true, since: '2000-01-01', yes: true }, t.io)
  expect(
    phase.seen[0]?.session
      ?.split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l).message),
  ).toEqual(['round 1'])

  // no file of the session either: the round cannot be resumed
  rmSync(join(state, 'projects'), { recursive: true, force: true })
  phase.seen = []
  const u = io()
  u.io.now = () => new Date('2026-12-22T11:00:00.000Z')
  await followupsCommand(factory, item.id, { replay: true, since: '2000-01-01', yes: true }, u.io)
  expect(phase.seen).toEqual([])
  expect(u.out[0]).toBe(
    `${item.id} ${second?.id} (run 2, 1 message): skipped: the session cannot be cut back: the agent state has no file of session sess-1`,
  )
  expect(u.out.join('\n')).toContain('0 rounds replayed in pairs, $0.00 in all; 1 skipped')
})

it('followups --replay: a workspace a container may still write is left as it is; the other arm runs', async () => {
  const { root, factory, phase } = recordedRounds()
  phase.sticks = true
  const t = io()
  await followupsCommand(factory, undefined, { replay: true, since: '2000-01-01', yes: true }, t.io)
  const batch = JSON.parse(readFileSync(batchFile(t.artifacts), 'utf8'))
  expect(batch.rounds[0].arms.resume.text).toMatch(/^failed: the pod p-1 /)
  expect(batch.rounds[0].arms.fresh).toMatchObject({ verification: 'pass' })
  const held = phase.held as string
  expect(held.startsWith(join(root, 'cache', 'work', 'replay-'))).toBe(true)
  expect(readFileSync(join(held, 'b.txt'), 'utf8')).toContain('replayed 1')
})

it('followups without --replay lists the rounds and the cache timing, runs nothing', async () => {
  const fx = recordedRounds()
  const t = io()
  await followupsCommand(fx.factory, undefined, { since: '2000-01-01' }, t.io)
  expect(fx.phase.seen).toEqual([])
  expect(t.out[0]).toMatch(
    new RegExp(
      `^${fx.item.id} \\S+ \\(run 2, 1 message\\): answer 0 min and run 0 min after the run before · recorded \\$0\\.40$`,
    ),
  )
  expect(t.out).toContain('1 rounds')
  expect(t.out.join('\n')).toContain(
    '  run started after it       within 5 min 1 (100%) · within 1 h 1 (100%) · later 0',
  )
  expect(fx.items.costs.list()).toEqual([])
})

/** a factory whose rounds are `rounds` and whose replay answers by `result` */
function fake(rounds: FollowupRound[], result: (r: FollowupRound) => RoundResult) {
  const replayed: string[] = []
  const spends: number[] = []
  const factory: FollowupReplayer = {
    followupRounds: () => ({ rounds, left: { factory: 2, cut_off: 0, unfinished: 0 } }),
    followupCacheTtl: async () => ({ rounds: 0, between_5m_1h: 0, extra_usd: 0, saved_max_usd: 0 }),
    replayFollowup: async (r) => {
      replayed.push(r.run.id)
      return result(r)
    },
    recordFollowups: (s) => {
      spends.push(s.cost_usd)
      return 1
    },
  }
  return { factory, replayed, spends }
}

const round = (n: number, cost: number | null) =>
  ({
    item: { id: `T-${n}` },
    run: { id: `R-${n}`, seq: 2, started_at: '2026-12-01T00:00:00.000Z', cost_usd: cost },
    previous: { id: `P-${n}` },
    messages: [],
    answer_after_s: 60,
    start_after_s: 120,
  }) as unknown as FollowupRound

const spent =
  (usd: number) =>
  (r: FollowupRound): RoundResult => ({
    round: r,
    arms: {
      resume: {
        arm: 'resume',
        run_id: 'x',
        exit: 'ok',
        cost_usd: usd,
        tokens: null,
        turns: 1,
        duration_s: 1,
        head: null,
        verification: 'none',
        reader: null,
        reader_cost_usd: null,
        delivered: false,
        text: '',
      },
    },
  })

it('asks before spending, with the expected cost and the cap; no answer, nothing runs', async () => {
  const { factory, replayed } = fake([round(1, 1), round(2, null)], spent(1))
  const t = io()
  const asked: string[] = []
  t.io.confirm = async (q: string) => {
    asked.push(q)
    return false
  }
  await followupsCommand(factory, undefined, { replay: true, since: '2026-12-01' }, t.io)
  expect(asked).toEqual([
    '2 follow-up rounds of 2 tasks (follow-up runs left out: 2 started by the factory alone), each replayed twice (resume and fresh): expected cost about $4.00 (twice what the rounds cost when recorded, 1 of them without a recorded cost; the second reader on each head that passes verification comes on top); no round starts once $5.00 is spent (--max-usd, default: the expected cost and a margin); counts toward no budget. Continue?',
  ])
  expect(replayed).toEqual([])
  expect(t.err).toEqual(['nothing replayed'])
})

it('stops at --max-usd: no round starts once the batch spent it; the rest is said not run', async () => {
  const { factory, replayed, spends } = fake([round(1, 1), round(2, 1), round(3, 1)], spent(1.5))
  const t = io()
  await followupsCommand(
    factory,
    undefined,
    { replay: true, since: '2026-12-01', yes: true, maxUsd: '2' },
    t.io,
  )
  expect(replayed).toEqual(['R-1', 'R-2'])
  // made, after each round, closed
  expect(spends).toEqual([0, 1.5, 3, 3])
  expect(t.out).toContain('stopped at --max-usd $2.00: 1 of 3 rounds not run')
  const batch = JSON.parse(readFileSync(batchFile(t.artifacts), 'utf8'))
  expect(batch).toMatchObject({ max_usd: 2, spent_usd: 3, not_run: ['R-3'] })
})

it('refuses what it cannot do: no --since, --yes or --max-usd without --replay, a bad amount', async () => {
  const { factory } = fake([], spent(0))
  const t = io()
  await expect(followupsCommand(factory, undefined, {}, t.io)).rejects.toThrow(/needs --since/)
  await expect(
    followupsCommand(factory, undefined, { since: '2026-12-01', yes: true }, t.io),
  ).rejects.toThrow('--yes: only with --replay')
  await expect(
    followupsCommand(factory, undefined, { since: '2026-12-01', replay: true, maxUsd: '0' }, t.io),
  ).rejects.toThrow('--max-usd: not an amount above 0: 0')
  await followupsCommand(factory, undefined, { since: '2026-12-01', replay: true }, t.io)
  expect(t.err).toEqual([
    "no follow-up rounds started by a human's message in the period (follow-up runs left out: 2 started by the factory alone)",
  ])
})

it("followups --replay runs with the task's config file, whatever name the config gives itself", async () => {
  const fx = roundsOfRenamedConfig()
  const t = io()
  await followupsCommand(
    fx.factory,
    undefined,
    { replay: true, since: '2000-01-01', yes: true },
    t.io,
  )
  expect(fx.phase.seen).toHaveLength(2)
  const batch = JSON.parse(readFileSync(batchFile(t.artifacts), 'utf8'))
  expect(batch.rounds[0].skipped).toBeNull()
  expect(batch.rounds[0].arms.resume).toMatchObject({ verification: 'pass', delivered: true })
})

it('followups --replay: a round that cannot be set up is skipped and said; the batch is written and its record closed', async () => {
  const fx = recordedRounds()
  // the config file the run used is gone since
  rmSync(join(fx.root, 'configs', 'c.yaml'))
  const t = io()
  await followupsCommand(
    fx.factory,
    undefined,
    { replay: true, since: '2000-01-01', yes: true },
    t.io,
  )
  expect(fx.phase.seen).toEqual([])
  // the reason is cut to 200 characters: how much of the path is in it depends on the temp directory
  const gone = `ENOENT: no such file or directory, open '${join(fx.root, 'configs', 'c.yaml')}'`
  expect(t.out[0]).toContain(`: skipped: the round cannot be set up: ${gone.slice(0, 200)}`)
  const batch = JSON.parse(readFileSync(batchFile(t.artifacts), 'utf8'))
  expect(batch.summary).toMatchObject({ rounds: 0, skipped: 1 })
  expect(fx.items.costs.list()).toEqual([
    expect.objectContaining({ kind: 'followups', finished_at: expect.any(String) }),
  ])
})

it('followups --replay: a round whose replay fails unforeseen is skipped and said; the rounds after it run', async () => {
  const round = (n: number) =>
    ({
      item: { id: `T-${n}` },
      run: { id: `R-${n}`, seq: 2, started_at: '2026-12-01T00:00:00.000Z', cost_usd: 1 },
      previous: { id: `P-${n}` },
      messages: [],
      answer_after_s: 60,
      start_after_s: 120,
    }) as unknown as FollowupRound
  const finished: boolean[] = []
  const factory: FollowupReplayer = {
    followupRounds: () => ({
      rounds: [round(1), round(2)],
      left: { factory: 0, cut_off: 0, unfinished: 0 },
    }),
    followupCacheTtl: async () => ({ rounds: 0, between_5m_1h: 0, extra_usd: 0, saved_max_usd: 0 }),
    replayFollowup: async (r) => {
      if (r.run.id === 'R-1') throw new Error('disk full')
      return { round: r, skipped: 'x', arms: {} }
    },
    recordFollowups: (s) => {
      finished.push(Boolean(s.finished))
      return 1
    },
  }
  const t = io()
  await followupsCommand(factory, undefined, { replay: true, since: '2026-12-01', yes: true }, t.io)
  expect(t.out[0]).toBe('T-1 R-1 (run 2, 0 messages): skipped: could not be replayed: disk full')
  expect(t.out[1]).toBe('T-2 R-2 (run 2, 0 messages): skipped: x')
  expect(finished.at(-1)).toBe(true)
  expect(existsSync(batchFile(t.artifacts))).toBe(true)
})

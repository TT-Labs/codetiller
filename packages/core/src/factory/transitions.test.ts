import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { DockerSandbox } from '../sandbox/sandbox.js'
import { Store } from '../store/store.js'
import { GitWorkspaces } from '../workspace/git.js'
import { checkEventRows } from './event-rows.testing.js'
import { Factory } from './factory.js'
import { WorkItems } from './items.js'
import {
  CANCELLABLE,
  CLOSABLE,
  NOT_STARTED,
  QUEUEABLE,
  UPDATABLE,
  VERIFIABLE,
  WORK_STATES,
  type WorkState,
} from './model.js'
import { cutOffStreak, preflightCutOffStreak, retryEvent } from './rate-limit.js'
import { seedState } from './state.testing.js'
import { MOVES, type Move, type Moves, type Outcome } from './transitions.js'

checkEventRows()

function setup(state: WorkState = 'IMPORTED') {
  const store = new Store(':memory:', '/tmp/unused')
  const items = new WorkItems(store)
  const { id } = items.create({
    title: 't',
    body: '',
    repo: 'o/r',
    dataset: '',
    config: 'default',
    base_commit: 'abc',
    source: 'manual',
    external_url: null,
  })
  seedState(items, id, ['IMPORTED'], state)
  store.sql.run(
    `INSERT INTO configs (id, name, harness, model, skills, prompt_template_hash, limits, created_at)
     VALUES ('c', 'c', 'claude-code', 'm', '[]', '', '{}', '')`,
  )
  const startRun = (run = 'run-1') => {
    items.startRun({ id: run, item_id: id, config_id: 'c', session_id: null })
    items.event(id, 'factory', 'run_started', run, { runId: run })
  }
  return {
    store,
    items,
    moves: items.moves,
    id,
    startRun,
    state: () => items.get(id)?.state,
    kinds: () => items.events(id).map((e) => e.kind),
  }
}

/** the whole table once more, by hand: a changed edge is a decision, not a side effect */
const TABLE: Record<Move, { from: WorkState[]; to: WorkState[]; unrun?: true }> = {
  queue: {
    from: ['IMPORTED', 'WAITING_FOR_HUMAN', 'REVIEW', 'PR_OPEN', 'FAILED', 'RUNNING'],
    to: ['QUEUED'],
  },
  requeue: { from: ['PREFLIGHT', 'RUNNING'], to: ['QUEUED'] },
  startRound: { from: ['RUNNING'], to: ['QUEUED'] },
  assess: { from: ['QUEUED'], to: ['PREFLIGHT'] },
  startRun: { from: ['QUEUED', 'PREFLIGHT'], to: ['RUNNING'] },
  update: { from: ['REVIEW', 'PR_OPEN', 'FAILED'], to: ['RUNNING'] },
  verify: { from: ['REVIEW', 'PR_OPEN', 'FAILED'], to: ['RUNNING'] },
  restore: { from: ['RUNNING'], to: ['REVIEW', 'PR_OPEN', 'FAILED'] },
  gate: { from: ['QUEUED', 'PREFLIGHT', 'RUNNING'], to: ['WAITING_FOR_HUMAN'] },
  unstart: { from: ['QUEUED', 'PREFLIGHT', 'RUNNING'], to: ['IMPORTED'], unrun: true },
  finish: { from: ['RUNNING'], to: ['PR_OPEN', 'REVIEW'] },
  fail: { from: ['PREFLIGHT', 'RUNNING'], to: ['FAILED'] },
  complete: {
    from: ['IMPORTED', 'QUEUED', 'WAITING_FOR_HUMAN', 'REVIEW', 'PR_OPEN', 'FAILED'],
    to: ['COMPLETED'],
  },
  cancel: {
    from: ['IMPORTED', 'QUEUED', 'WAITING_FOR_HUMAN', 'REVIEW', 'PR_OPEN', 'FAILED', 'PREFLIGHT'],
    to: ['CANCELLED'],
  },
  cancelUnrun: { from: ['IMPORTED', 'QUEUED'], to: ['CANCELLED'], unrun: true },
}

const NAMES = Object.keys(TABLE) as Move[]
const ENTRY = { by: 'human', text: null } as const

/** each move with all the table lets it leave */
const CALL: Record<Move, (m: Moves, id: string, to: WorkState, o: Outcome) => boolean> = {
  queue: (m, id, _, o) => m.queue(id, MOVES.queue.from, ENTRY, o),
  requeue: (m, id, _, o) => m.requeue(id, MOVES.requeue.from, o),
  startRound: (m, id, _, o) => m.startRound(id, o),
  assess: (m, id, _, o) => m.assess(id, o),
  startRun: (m, id, _, o) => m.startRun(id, MOVES.startRun.from, o),
  update: (m, id, _, o) => m.update(id, o),
  verify: (m, id, _, o) => m.verify(id, o),
  restore: (m, id, to, o) => m.restore(id, to as 'REVIEW', o),
  gate: (m, id, _, o) => m.gate(id, MOVES.gate.from, o),
  unstart: (m, id, _, o) => m.unstart(id, MOVES.unstart.from, o),
  finish: (m, id, to, o) => m.finish(id, to as 'REVIEW', o),
  fail: (m, id, _, o) => m.fail(id, MOVES.fail.from, o),
  complete: (m, id, _, o) => m.complete(id, o),
  cancel: (m, id, _, o) => m.cancel(id, MOVES.cancel.from, o),
  cancelUnrun: (m, id, _, o) => m.cancelUnrun(id, o),
}

describe('the table', () => {
  it('is the one written out here', () => {
    expect(MOVES).toEqual(TABLE)
  })

  it.each(NAMES)('%s moves a task along its edges and leaves it alone anywhere else', (move) => {
    for (const from of WORK_STATES)
      for (const to of TABLE[move].to) {
        const { items, moves, id, state, kinds } = setup(from)
        const before = items.get(id)
        const missed = vi.fn()
        const allowed = TABLE[move].from.includes(from)
        expect(CALL[move](moves, id, to, { missed }), `${from} → ${to}`).toBe(allowed)
        expect(missed).toHaveBeenCalledTimes(allowed ? 0 : 1)
        if (allowed) expect(state()).toBe(to)
        else expect(items.get(id)).toEqual(before)
        expect(kinds()).toEqual(allowed && move === 'queue' ? ['created', 'enqueued'] : ['created'])
      }
  })

  it('a narrower `from` holds: the rest of the table is not tried', () => {
    const { moves, id, state } = setup('RUNNING')
    expect(moves.queue(id, ['PR_OPEN', 'REVIEW'], ENTRY, { missed: () => {} })).toBe(false)
    expect(state()).toBe('RUNNING')
  })

  it('a state no build knows, or one `verify` does not leave, is no target: refused before any write', () => {
    const { moves, id, state } = setup('RUNNING')
    const missed = vi.fn()
    for (const to of ['PAUSED', 'RUNNING', 'QUEUED'])
      expect(() => moves.restore(id, to as 'REVIEW', { missed })).toThrow(
        `${id}: no move restore to ${to}`,
      )
    expect(missed).not.toHaveBeenCalled()
    expect(state()).toBe('RUNNING')
  })

  it('unstart and cancelUnrun miss once the task has a run', () => {
    for (const move of NAMES) {
      const { moves, id, startRun, state } = setup('QUEUED')
      if (!TABLE[move].from.includes('QUEUED')) continue
      startRun()
      const to = TABLE[move].to[0] as WorkState
      const moved = CALL[move](moves, id, to, { missed: () => {} })
      expect([move, moved]).toEqual([move, !TABLE[move].unrun])
      expect(state()).toBe(moved ? to : 'QUEUED')
    }
  })

  it('an update of a task that waits for an answer is no move: it went to RUNNING, dropping the question', () => {
    const { items, moves, id, state } = setup('WAITING_FOR_HUMAN')
    items.event(id, 'agent', 'question', 'By date or title?')
    expect(moves.update(id, { missed: () => {} })).toBe(false)
    expect(state()).toBe('WAITING_FOR_HUMAN')
  })

  it('RUNNING is one state for an agent run, an update and a verification: a restart fails each alike', () => {
    for (const [move, from] of [
      ['startRun', 'QUEUED'],
      ['update', 'PR_OPEN'],
      ['verify', 'PR_OPEN'],
    ] as const) {
      const { items, moves, id, state } = setup(from)
      expect(CALL[move](moves, id, 'RUNNING', { missed: () => {} })).toBe(true)
      expect([move, state()]).toEqual([move, 'RUNNING'])
      expect(items.recoverInterrupted()).toEqual([id])
      expect([move, state()]).toEqual([move, 'FAILED'])
      expect(items.events(id).at(-1)?.text).toBe(
        'factory restarted during a run; enqueue again to retry',
      )
    }
  })
})

describe('one transaction', () => {
  it('a throw of what is written with the move takes the state and the timeline back', () => {
    for (const move of NAMES) {
      const from = TABLE[move].from[0] as WorkState
      const { items, moves, id, state, kinds } = setup(from)
      const moved = () => {
        items.event(id, 'factory', 'state', 'half of it')
        throw new Error('disk full')
      }
      const to = TABLE[move].to[0] as WorkState
      expect(() => CALL[move](moves, id, to, { moved, missed: () => {} })).toThrow('disk full')
      expect([move, state()]).toEqual([move, from])
      expect(kinds()).toEqual(['created'])
    }
  })

  it('a miss keeps what `missed` wrote; a throw in it does not', () => {
    const { items, moves, id, state, kinds } = setup('CANCELLED')
    const note = () => {
      items.event(id, 'factory', 'state', 'run error')
    }
    expect(moves.fail(id, ['RUNNING'], { moved: note, missed: note })).toBe(false)
    expect(kinds()).toEqual(['created', 'state'])
    const missed = () => {
      note()
      throw new Error('task changed, retry')
    }
    expect(() => moves.fail(id, ['RUNNING'], { missed })).toThrow('task changed, retry')
    expect(kinds()).toEqual(['created', 'state'])
    expect(state()).toBe('CANCELLED')
  })

  it('Factory.enqueue: no `enqueued` entry, nothing of the enqueue', async () => {
    const { store, items, id, state, kinds } = setup()
    const factory = new Factory({
      items,
      sandbox: new DockerSandbox(),
      workspaces: new GitWorkspaces('/tmp/unused'),
      root: '/tmp/unused',
      approach: { enabled: true },
      preflight: {
        enabled: true,
        max_files: 1,
        max_concepts: 1,
        tolerance: 0,
        accept_recommendations: false,
      },
    })
    const enqueue = () => factory.enqueue(id, 'by date', { approach: true, skipPreflight: true })
    store.db.exec(`CREATE TRIGGER full BEFORE INSERT ON work_events WHEN NEW.kind = 'enqueued'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
    await expect(enqueue()).rejects.toThrow('disk full')
    expect(state()).toBe('IMPORTED')
    expect(kinds()).toEqual(['created'])
    expect(items.approach(id)).toBeUndefined()
    expect(items.preflight(id)).toBeUndefined()

    store.db.exec('DROP TRIGGER full')
    await enqueue()
    expect(state()).toBe('QUEUED')
    expect(kinds()).toEqual(['created', 'message', 'approach', 'preflight', 'enqueued'])
  })
})

describe('the ways into the queue', () => {
  it('queue writes one `enqueued`, last, as it was told', () => {
    const { items, moves, id } = setup('REVIEW')
    moves.queue(
      id,
      ['REVIEW'],
      { by: 'human', text: 'CI failed', person: 'ada', via: 'mcp', cause: 'ci_failed' },
      {
        moved: () => {
          items.event(id, 'factory', 'message', 'the log')
        },
        missed: () => {},
      },
    )
    const [, message, enqueued, ...rest] = items.events(id)
    expect(message?.kind).toBe('message')
    expect(enqueued).toMatchObject({
      actor: 'human',
      kind: 'enqueued',
      text: 'CI failed',
      person: 'ada',
      via: 'mcp',
      cause: 'ci_failed',
      run_id: null,
    })
    expect(rest).toEqual([])
  })

  it('a lost queue never says `enqueued`: `missed` is given no way to', () => {
    const { items, moves, id, state, kinds } = setup('CANCELLED')
    const missed = vi.fn(() => {
      items.event(id, 'factory', 'message', 'the merge')
    })
    expect(moves.queue(id, ['RUNNING'], ENTRY, { missed })).toBe(false)
    expect(missed.mock.calls).toEqual([[]])
    expect(kinds()).toEqual(['created', 'message'])
    expect(state()).toBe('CANCELLED')
  })

  it('requeue writes none: the count of runs cut off in a row goes on', () => {
    const { items, moves, id, startRun, kinds } = setup()
    const queue = () => moves.queue(id, ['IMPORTED', 'FAILED'], ENTRY, { missed: () => {} })
    const cutOffRun = (run: string, n: number) => {
      moves.startRun(id, ['QUEUED'], { missed: () => {} })
      startRun(run)
      const note = () => {
        items.say(id, 'state', retryEvent('m', new Date(0), n), run)
      }
      moves.requeue(id, ['RUNNING'], { moved: note, missed: note })
    }
    const streak = () => cutOffStreak(items.events(id), items.cutOffRuns(id))
    queue()
    cutOffRun('run-1', 1)
    cutOffRun('run-2', 2)
    expect(kinds().filter((k) => k === 'enqueued')).toHaveLength(1)
    expect(streak()).toBe(2)
    // a human asking again starts it anew
    moves.startRun(id, ['QUEUED'], { missed: () => {} })
    moves.fail(id, ['RUNNING'], { missed: () => {} })
    queue()
    expect(streak()).toBe(0)
  })

  it('requeue from the preflight: its count goes on as well', () => {
    const { items, moves, id } = setup('QUEUED')
    for (const n of [1, 2]) {
      expect(preflightCutOffStreak(items.events(id))).toBe(n)
      moves.assess(id, { missed: () => {} })
      const note = () => {
        items.say(id, 'state', retryEvent('m', new Date(0), n), `pf-${n}`)
      }
      moves.requeue(id, ['PREFLIGHT'], { moved: note, missed: note })
    }
    expect(preflightCutOffStreak(items.events(id))).toBe(3)
  })

  it('a review round is announced while RUNNING and queued later, with one `enqueued` in all', () => {
    const { items, moves, id, startRun, state, kinds } = setup('RUNNING')
    startRun()
    const event = moves.announceRound(id, 'second reader: 1 concern', 'run-1')
    expect(state()).toBe('RUNNING')
    expect(items.events(id).at(-1)).toMatchObject({
      id: event,
      actor: 'factory',
      kind: 'enqueued',
      text: 'second reader: 1 concern',
      run_id: 'run-1',
      cause: 'review_round',
    })
    expect(moves.startRound(id, { missed: () => {} })).toBe(true)
    expect(state()).toBe('QUEUED')
    expect(kinds()).toEqual(['created', 'run_started', 'enqueued'])
  })
})

const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url))
const read = (path: string) => readFileSync(join(PACKAGES, path), 'utf8')

describe('the lists of states', () => {
  it('are these', () => {
    expect(QUEUEABLE).toEqual(['IMPORTED', 'WAITING_FOR_HUMAN', 'REVIEW', 'PR_OPEN', 'FAILED'])
    expect(CLOSABLE).toEqual([
      'IMPORTED',
      'QUEUED',
      'WAITING_FOR_HUMAN',
      'REVIEW',
      'PR_OPEN',
      'FAILED',
    ])
    expect(CANCELLABLE).toEqual([...CLOSABLE, 'PREFLIGHT'])
    expect(UPDATABLE).toEqual(['REVIEW', 'PR_OPEN', 'FAILED'])
    expect(VERIFIABLE).toEqual(['REVIEW', 'PR_OPEN', 'FAILED'])
    expect(NOT_STARTED).toEqual(['IMPORTED', 'QUEUED'])
  })

  it('the dashboard has the same (its copies in Status.tsx)', () => {
    const status = read('web/src/routes/task/Status.tsx')
    for (const [name, list] of Object.entries({ QUEUEABLE, UPDATABLE, VERIFIABLE })) {
      const copy = new RegExp(`^const ${name} = \\[([^\\]]*)\\]`, 'm').exec(status)?.[1]
      expect([name, copy?.match(/\w+/g)]).toEqual([name, list])
    }
  })
})

it('no other production code sets the state of a task, or says `enqueued`', () => {
  const sources = readdirSync(PACKAGES, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .flatMap((e) => {
      const src = join(PACKAGES, e.name, 'src')
      return readdirSync(src, { recursive: true, encoding: 'utf8' }).map((f) => join(src, f))
    })
    .filter((f) => /\.tsx?$/.test(f) && !/\.(test|testing)\.tsx?$/.test(f))
  const having = (re: RegExp) =>
    sources
      .filter((f) => re.test(readFileSync(f, 'utf8')))
      .map((f) => relative(PACKAGES, f))
      .sort()
  const only = ['core/src/factory/transitions.ts']
  expect(having(/UPDATE\s+work_items\s+SET\s(?:(?!\sWHERE\s)[^`])*?\bstate\s*=/i)).toEqual(only)
  expect(having(/\b(?:event|say)\([^()]*'enqueued'/)).toEqual(only)
})

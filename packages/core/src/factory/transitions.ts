import type { WorkItems } from './items.js'
import {
  type Actor,
  CANCELLABLE,
  CLOSABLE,
  type EventCause,
  NOT_STARTED,
  QUEUEABLE,
  UPDATABLE,
  VERIFIABLE,
  type Via,
  type WorkState,
} from './model.js'

/**
 * How a task changes state: only through the named moves of {@link Moves} (`WorkItems.moves`), each
 * along the edges {@link MOVES} gives it. A new task is IMPORTED (`WorkItems.create`).
 */

interface Edges {
  from: readonly WorkState[]
  to: readonly WorkState[]
  /** only while the task has no write run, checked in the same statement as its state */
  unrun?: true
}

/**
 * The table: what each move may leave and enter. QUEUED is entered by three moves, told apart by who
 * writes `enqueued`. RUNNING means three things, told apart by the move that enters it (`startRun`,
 * `update`, `verify`). It stays one state: cancel, the pull request sync, the overlap of files and
 * the recovery after a restart treat all three alike, so a split would decide nothing differently.
 */
export const MOVES = {
  /** a run is asked for: always with its `enqueued` entry. From RUNNING: an update that needs the agent */
  queue: { from: [...QUEUEABLE, 'RUNNING'], to: ['QUEUED'] },
  /**
   * the factory puts back what it took from the queue (work its files overlap with, the day's
   * budget, the rate limit). Never an `enqueued` entry: that would start the count of runs cut off
   * in a row anew (`cutOffStreak`, `preflightCutOffStreak`).
   */
  requeue: { from: ['PREFLIGHT', 'RUNNING'], to: ['QUEUED'] },
  /** the run of a review round: its `enqueued` entry is there already ({@link Moves.announceRound}) */
  startRound: { from: ['RUNNING'], to: ['QUEUED'] },
  /** the preflight, or the approach, starts */
  assess: { from: ['QUEUED'], to: ['PREFLIGHT'] },
  /** RUNNING, an agent run */
  startRun: { from: ['QUEUED', 'PREFLIGHT'], to: ['RUNNING'] },
  /**
   * RUNNING, an update from the base branch. Not from WAITING_FOR_HUMAN: it would publish the
   * half-done work of an agent that asked, and nobody would wait for the answer any more.
   */
  update: { from: UPDATABLE, to: ['RUNNING'] },
  /** RUNNING, a repeated verification */
  verify: { from: VERIFIABLE, to: ['RUNNING'] },
  /** a verification that was refused goes back to the state its `verify` left */
  restore: { from: ['RUNNING'], to: VERIFIABLE },
  /** a person decides what happens next */
  gate: { from: ['QUEUED', 'PREFLIGHT', 'RUNNING'], to: ['WAITING_FOR_HUMAN'] },
  /**
   * the day's cost limit is spent, so a run the factory queued on its own does not start: from
   * IMPORTED intake queues the task another day. From RUNNING too: the budget is read once more
   * after `startRun`, before the agent starts, and other runs may have spent it meanwhile.
   */
  unstart: { from: ['QUEUED', 'PREFLIGHT', 'RUNNING'], to: ['IMPORTED'], unrun: true },
  /** delivered: on its pull request, or for a person to look at locally */
  finish: { from: ['RUNNING'], to: ['PR_OPEN', 'REVIEW'] },
  fail: { from: ['PREFLIGHT', 'RUNNING'], to: ['FAILED'] },
  /**
   * From IMPORTED and QUEUED too: a person closes work that was done elsewhere (which releases the
   * next part of a split), or the pull request is merged while a follow-up run is queued.
   */
  complete: { from: CLOSABLE, to: ['COMPLETED'] },
  cancel: { from: CANCELLABLE, to: ['CANCELLED'] },
  /** intake cancels a task whose alerts are gone */
  cancelUnrun: { from: NOT_STARTED, to: ['CANCELLED'], unrun: true },
} as const satisfies Record<string, Edges>

export type Move = keyof typeof MOVES
/** the states a move may leave, as the table has them: any other is a compile error */
export type From<M extends Move> = (typeof MOVES)[M]['from'][number]
/** the states a move may enter */
export type To<M extends Move> = (typeof MOVES)[M]['to'][number]

/**
 * What the call site does either way. Both run in the move's transaction: a throw rolls back the
 * state and everything written, a miss alone rolls back nothing. Only writes to the database belong
 * here; what is kept in memory, `kick` and log lines come after the move returned.
 */
export interface Outcome {
  /** the task moved: the writes that belong to the move, its timeline entry among them */
  moved?: () => void
  /** it did not, being in none of `from` any more: throw, write the entry all the same, or nothing */
  missed: () => void
}

/** the `enqueued` entry of {@link Moves.queue} */
export interface Enqueued {
  by: Exclude<Actor, 'agent'>
  text: string | null
  person?: string
  via?: Via
  cause?: EventCause
}

/** Every move returns whether the task moved. */
export class Moves {
  constructor(private readonly items: WorkItems) {}

  /**
   * `entry` is written last, after `moved`, and never when the move was lost: an `enqueued` without
   * a queued run would start the count of runs cut off in a row anew, and make the chain of runs
   * the person's it names (`SecurityDay.startedByFactory`).
   */
  queue(id: string, from: readonly From<'queue'>[], entry: Enqueued, o: Outcome): boolean {
    const { by, text, person, cause, via } = entry
    return this.move('queue', id, from, 'QUEUED', {
      moved: () => {
        o.moved?.()
        this.items.event(id, by, 'enqueued', text, { person, cause, via })
      },
      missed: o.missed,
    })
  }

  requeue(id: string, from: readonly From<'requeue'>[], o: Outcome): boolean {
    return this.move('requeue', id, from, 'QUEUED', o)
  }

  /**
   * The exception to {@link queue}, in two steps: a review round is announced while the task is
   * still RUNNING, its `enqueued` entry written with the round's findings (`Delivery.deliver`); the
   * task moves once the run is over ({@link startRound}, `Runs.settle`). Returns the entry's id,
   * which the round is tied to (`work_review_rounds.event_id`).
   */
  announceRound(id: string, text: string, runId: string | undefined): number {
    return this.items.event(id, 'factory', 'enqueued', text, { runId, cause: 'review_round' })
  }

  /** The second step of {@link announceRound}: no entry, there is one. */
  startRound(id: string, o: Outcome): boolean {
    return this.move('startRound', id, MOVES.startRound.from, 'QUEUED', o)
  }

  assess(id: string, o: Outcome): boolean {
    return this.move('assess', id, MOVES.assess.from, 'PREFLIGHT', o)
  }

  startRun(id: string, from: readonly From<'startRun'>[], o: Outcome): boolean {
    return this.move('startRun', id, from, 'RUNNING', o)
  }

  update(id: string, o: Outcome): boolean {
    return this.move('update', id, MOVES.update.from, 'RUNNING', o)
  }

  verify(id: string, o: Outcome): boolean {
    return this.move('verify', id, MOVES.verify.from, 'RUNNING', o)
  }

  restore(id: string, to: To<'restore'>, o: Outcome): boolean {
    // the one target read from the database
    if (!MOVES.restore.to.includes(to)) throw new Error(`${id}: no move restore to ${to}`)
    return this.move('restore', id, MOVES.restore.from, to, o)
  }

  gate(id: string, from: readonly From<'gate'>[], o: Outcome): boolean {
    return this.move('gate', id, from, 'WAITING_FOR_HUMAN', o)
  }

  unstart(id: string, from: readonly From<'unstart'>[], o: Outcome): boolean {
    return this.move('unstart', id, from, 'IMPORTED', o)
  }

  finish(id: string, to: To<'finish'>, o: Outcome): boolean {
    return this.move('finish', id, MOVES.finish.from, to, o)
  }

  fail(id: string, from: readonly From<'fail'>[], o: Outcome): boolean {
    return this.move('fail', id, from, 'FAILED', o)
  }

  complete(id: string, o: Outcome): boolean {
    return this.move('complete', id, MOVES.complete.from, 'COMPLETED', o)
  }

  cancel(id: string, from: readonly From<'cancel'>[], o: Outcome): boolean {
    return this.move('cancel', id, from, 'CANCELLED', o)
  }

  cancelUnrun(id: string, o: Outcome): boolean {
    return this.move('cancelUnrun', id, MOVES.cancelUnrun.from, 'CANCELLED', o)
  }

  /** The compare-and-set and what the site writes with it, in one transaction. */
  private move<M extends Move>(
    move: M,
    id: string,
    from: readonly From<M>[],
    to: To<M>,
    o: Outcome,
  ): boolean {
    const { unrun }: Edges = MOVES[move]
    const { db, sql } = this.items.store
    return db.transaction(() => {
      const changed = sql.run(
        `UPDATE work_items SET state = ?, updated_at = ?
         WHERE id = ? AND state IN (${from.map(() => '?').join(', ')})${
           unrun ? ' AND NOT EXISTS (SELECT 1 FROM work_runs WHERE item_id = work_items.id)' : ''
         }`,
        to,
        sql.now(),
        id,
        ...from,
      )
      const moved = changed === 1
      // done: it holds no one, so it is not parked either
      if (moved && (to === 'COMPLETED' || to === 'CANCELLED')) this.items.clearParked(id)
      if (moved) o.moved?.()
      else o.missed()
      return moved
    })()
  }
}

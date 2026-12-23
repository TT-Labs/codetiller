import {
  type AutoMergeCause,
  EVENT_CAUSES,
  type EventCause,
  type EventDetail,
  knownCause,
  type WorkEvent,
} from './model.js'

/*
 * Timeline entries without a cause: what they say, read from their text. Frozen: the patterns are
 * those of the build before causes were written for these entries, whatever the messages become,
 * and nothing here is shared with the code that writes messages today. Read as they are met, not
 * filled in by a migration: a factory of that build, still running after the upgrade, goes on
 * writing rows without a cause, between rows of this build that have one. A row that has a cause
 * this build knows is never read by its text; one whose cause it does not know is read as a row
 * without one (`knownCause`).
 *
 * The patterns can go once no task from before the upgrade (schema version 20) is open. The older
 * history then loses its held, merge and conflict counts (`tiller task metrics`) and its triggers
 * and times (`tiller analyze`), unless its causes are filled in first. The auto-merge patterns are
 * the exception: they stay for good. Without them a human's takeover from before the upgrade would
 * be forgotten, and auto-merge turned on again. The lockfile pattern is of a later build than the
 * rest: it can go once no task from before `lockfile_written` is open. Without it the second reader
 * of such a task is no longer told which lockfiles the factory wrote.
 */

/** the prefix of a rate-limit mark (`rate_limited`), for `LIKE` on rows without a cause */
export const RATE_LIMITED_LIKE = 'model API rate limit%'
/** the prefix of an `enqueued` entry of the factory's own queueing (`auto_queued`), likewise */
export const AUTO_QUEUED_LIKE = 'queued automatically%'

/** SQL for "`column` holds no cause this build knows", as `knownCause` tells it */
export const noKnownCause = (column: string) =>
  `(${column} IS NULL OR (${column} NOT IN (${EVENT_CAUSES.map((c) => `'${c}'`).join(', ')})
     AND ${column} NOT GLOB 'auto_merge_*'))`

export interface Classified {
  cause: EventCause | null
  detail: EventDetail | null
}

type Pattern = [RegExp, (m: RegExpExecArray) => Classified]

/** of an entry whichever actor wrote it */
const ANYONE: Partial<Record<string, Pattern[]>> = {
  enqueued: [
    [/^CI failed/, () => ({ cause: 'ci_failed', detail: null })],
    [/^update from/, () => ({ cause: 'base_update', detail: null })],
  ],
  state: [[/^COMPLETED$/, () => ({ cause: 'completed', detail: null })]],
}

const RATE_LIMIT = /^model API rate limit on (\S+); (?:retrying at|held until) ([^\s;]+)/

/** of an entry of the factory */
const FACTORY: Partial<Record<string, Pattern[]>> = {
  enqueued: [[/^queued automatically/, () => ({ cause: 'auto_queued', detail: null })]],
  state: [
    [
      /^model API rate limit/,
      ({ input }) => {
        const [, model, until] = RATE_LIMIT.exec(input) ?? []
        return { cause: 'rate_limited', detail: model && until ? { model, until } : null }
      },
    ],
    [
      /^waits for (\S+)(?:, which is running| \(PR #\d+ open\)| \([A-Z_]+, no open pull request\)):/,
      (m) => ({ cause: 'held', detail: { task: m[1] as string } }),
    ],
    [
      /^waits in the queue: what is left today \(UTC\) of tiller\.yaml factory\.repos\.\S+\.security\.max_cost_usd_per_day is held by runs in flight$/,
      () => ({ cause: 'waits_for_budget', detail: { setting: 'max_cost_usd_per_day' } }),
    ],
    [
      /^not queued automatically: tiller\.yaml factory\.repos\.\S+\.security\.max_cost_usd_per_day is spent for today \(UTC\); not started, stays IMPORTED$/,
      () => notStarted('IMPORTED'),
    ],
    [
      /^tiller\.yaml factory\.repos\.\S+\.security\.max_cost_usd_per_day is spent for today \(UTC\): not started; enqueue it to run anyway$/,
      () => notStarted('WAITING_FOR_HUMAN'),
    ],
    [
      /^not queued automatically: tiller\.yaml factory\.repos\.\S+\.security\.(max_per_day|max_cost_usd_per_day) /,
      (m) => ({
        cause: 'not_auto_queued',
        detail: {
          reason: 'daily_limit',
          setting: m[1] as 'max_per_day' | 'max_cost_usd_per_day',
        },
      }),
    ],
    [
      /^not queued automatically: an earlier task of its alerts ended without a change \(([\s\S]*)\); a human queues it$/,
      (m) => ({
        cause: 'not_auto_queued',
        detail: { reason: 'ended_before', ended: m[1] as string },
      }),
    ],
    [
      /^update [0-9a-f]+ → ([0-9a-f]+): (?:(merged without conflicts)|\d+ file\(s\) conflict)/,
      (m) => ({ cause: 'base_merged', detail: { head: m[1] as string, conflict: !m[2] } }),
    ],
    [
      /^lockfile written by the factory through the registry proxy: (.+) \(`(.*)`\) → ([0-9a-f]+)$/s,
      (m) => ({
        cause: 'lockfile_written',
        detail: {
          files: (m[1] as string).split(', '),
          commands: (m[2] as string).split('`, `'),
          commit: m[3] as string,
        },
      }),
    ],
    // anywhere in the text: several messages end with it, or go on after it
    [
      / \(it waited for ([^\s()]+)\)/,
      (m) => ({ cause: 'waited', detail: { task: m[1] as string } }),
    ],
  ],
  pr: [
    [/^PR #\d+ conflicts with /, () => ({ cause: 'pr_conflict', detail: null })],
    [/^no pull request/, () => ({ cause: 'no_pull_request', detail: null })],
    [/→ COMPLETED$/, () => ({ cause: 'completed', detail: null })],
  ],
  registry: [
    [
      /^(\S+) is (not|now) imported:/,
      (m) => ({
        cause: m[2] === 'not' ? 'not_imported' : 'now_imported',
        detail: { package: m[1] as string },
      }),
    ],
  ],
}

const notStarted = (to: 'IMPORTED' | 'WAITING_FOR_HUMAN'): Classified => ({
  cause: 'run_not_started',
  detail: { reason: 'daily_limit', setting: 'max_cost_usd_per_day', to },
})

const AUTO_MERGE: ReadonlyMap<string, AutoMergeCause> = new Map([
  ['enabling auto-merge', 'auto_merge_enabling'],
  ['auto-merge enabled', 'auto_merge_enabled'],
  ['auto-merge disabled', 'auto_merge_disabled'],
  ['auto-merge not enabled', 'auto_merge_not_enabled'],
  ['auto-merge not confirmed', 'auto_merge_interrupted'],
  ['auto-merge could not reach GitHub', 'auto_merge_unreached'],
  ['auto-merge turned off on GitHub', 'auto_merge_human_off'],
  ['auto-merge stays off', 'auto_merge_human'],
  ['auto-merge refused', 'auto_merge_refused'],
  ['auto-merge waits', 'auto_merge_waits'],
])
const AUTO_MERGE_TEXT = new RegExp(`^(${[...AUTO_MERGE.keys()].join('|')}) on PR #(\\d+) at (\\w+)`)
const LEFT_TEXT =
  /^merge decision: merge; GitHub has nothing to wait for, left to a human \(PR #(\d+) at (\w+)/
const REFUSED_WHY =
  /^[^:]*: ([\s\S]*); (?:(the pull request stays a draft, a human merges)|a human merges)$/
const WAITS_WHY = /^[^:]*: ([\s\S]*)$/

/**
 * What the text of a factory's entry without a cause says about auto-merge; undefined = nothing.
 * These patterns are never removed (see the top of the file).
 */
export function autoMergeOfText(text: string | null | undefined): Classified | undefined {
  if (!text) return undefined
  const left = LEFT_TEXT.exec(text)
  if (left)
    return {
      cause: 'auto_merge_left',
      detail: { pr: Number(left[1]), head: left[2] as string },
    }
  const m = AUTO_MERGE_TEXT.exec(text)
  const cause = m && AUTO_MERGE.get(m[1] as string)
  if (!cause) return undefined
  const at = { pr: Number(m[2]), head: m[3] as string }
  // said once: what these two compare besides the head
  if (cause === 'auto_merge_refused') {
    const why = REFUSED_WHY.exec(text)
    return {
      cause,
      detail: why ? { ...at, reason: why[1] as string, draft: why[2] !== undefined } : at,
    }
  }
  if (cause === 'auto_merge_waits') {
    const why = WAITS_WHY.exec(text)
    return { cause, detail: why ? { ...at, reason: why[1] as string } : at }
  }
  return { cause, detail: at }
}

/**
 * The cause and detail of a timeline entry: as stored where it has a cause this build knows, else what
 * its text says by the patterns above. A reader's `review` entry from before details were kept names its reader
 * only in its text, also where it has the cause `reading_skipped`.
 */
export function classified(
  e: Pick<WorkEvent, 'actor' | 'kind' | 'text'> & Partial<Classified>,
): Classified {
  const stored = { cause: knownCause(e.cause), detail: e.detail ?? null }
  const { text } = e
  if (!text) return stored
  if (e.kind === 'review')
    return !stored.detail && e.actor === 'factory' && text.startsWith('second reader')
      ? { ...stored, detail: { reader: 'second' } }
      : stored
  if (stored.cause !== null) return stored
  if (e.actor === 'factory') {
    if (e.kind === 'pr') {
      const said = autoMergeOfText(text)
      if (said) return said
    }
    const said = match(FACTORY[e.kind], text)
    if (said) return said
  }
  return match(ANYONE[e.kind], text) ?? stored
}

function match(patterns: Pattern[] | undefined, text: string): Classified | undefined {
  for (const [re, said] of patterns ?? []) {
    const m = re.exec(text)
    if (m) return said(m)
  }
  return undefined
}

/** whose word a `review` entry is; undefined = neither reader's (the review loop's, say) */
export function readerOf(e: Parameters<typeof classified>[0]): 'second' | 'deep' | undefined {
  if (e.kind !== 'review') return undefined
  const { detail } = classified(e)
  return detail && 'reader' in detail ? detail.reader : undefined
}

import { z } from 'zod'
import { UserError } from '../util/errors.js'
import { globProblem, matchGlobs } from '../util/glob.js'

/**
 * tiller.yaml `factory.approach`: before the first write run of a task that wants one, a read-only
 * agent writes how it will do the task (the rule it applies, what it leaves out, how it is tested)
 * and the task waits for a person to approve that text or replace it. `enabled` is the master
 * switch: default off, recommended on. Which tasks want an approach is per repository
 * (`factory.repos.<repo>.approach.paths`) and per task (asked for when it is queued).
 */
export const ApproachSettingsSchema = z.object({ enabled: z.boolean().default(false) }).strict()

export type ApproachSettings = z.infer<typeof ApproachSettingsSchema>

/** what `factory.approach` is without the key */
export const APPROACH_DEFAULT: ApproachSettings = { enabled: false }

/** tiller.yaml `factory.approach`, checked; absent = off. */
export function approachSetting(raw: unknown): ApproachSettings {
  if (raw === undefined || raw === null) return APPROACH_DEFAULT
  const r = ApproachSettingsSchema.safeParse(raw)
  if (!r.success)
    throw new UserError(
      `tiller.yaml factory.approach: ${r.error.issues
        .map((i) =>
          i.code === 'unrecognized_keys'
            ? `unknown key ${i.keys.join(', ')}`
            : `${i.path.join('.') || 'value'}: ${i.message}`,
        )
        .join('; ')}`,
    )
  return r.data
}

/**
 * tiller.yaml `factory.repos.<repo>.approach`: `paths` (globs, `util/glob.ts`) whose change wants
 * an approach first. The operator's: a repository's own file cannot set it.
 */
export const RepoApproachSchema = z
  .object({
    paths: z.array(
      z.string().superRefine((glob, ctx) => {
        const why = globProblem(glob)
        if (why) ctx.addIssue({ code: 'custom', message: `${JSON.stringify(glob)} ${why}` })
      }),
    ),
  })
  .strict()

export type RepoApproach = z.infer<typeof RepoApproachSchema>

/** Whether a task wants an approach before its first write run, and why, in words. */
export interface ApproachDecision {
  wanted: boolean
  why: string
}

/**
 * The decision, from what is known before the first write run: the task was queued asking for
 * one (`requested`); the repository lists `paths` and a file of the preflight's `estimate` matches
 * one. A repository that lists paths and a task without an estimate (preflight off, skipped or
 * failed) wants one: what it changes is not known, so it may change those paths (fail safe).
 */
export function decideApproach(input: {
  requested: boolean
  /** `factory.repos.<repo>.approach.paths`; empty = none */
  paths: readonly string[]
  /** the files of the preflight's estimate; undefined = there is none */
  estimate: readonly string[] | undefined
  /** the repository, for the words */
  repo: string
}): ApproachDecision {
  const setting = `factory.repos.${input.repo}.approach.paths`
  if (input.requested) return { wanted: true, why: 'asked for when the task was queued' }
  if (!input.paths.length) return { wanted: false, why: `no ${setting}` }
  if (input.estimate === undefined)
    return {
      wanted: true,
      why: `no preflight estimate, and ${setting} is set: what the task changes is not known`,
    }
  const hit = matchGlobs([...input.estimate], [...input.paths])
  if (!hit.length) return { wanted: false, why: `no file of the estimate matches ${setting}` }
  const shown = hit.slice(0, 5).join(', ') + (hit.length > 5 ? `, +${hit.length - 5} more` : '')
  return { wanted: true, why: `the estimate changes ${shown} (${setting})` }
}

/** The approach as the agent wrote it, one part per heading of `approach.md`. */
export interface Approach {
  /** the rule the change applies */
  rule: string
  /** what it deliberately leaves out */
  leaves_out: string
  /** how it will be tested */
  tests: string
}

const HEADINGS: [keyof Approach, string][] = [
  ['rule', 'Rule'],
  ['leaves_out', 'Leaves out'],
  ['tests', 'Tests'],
]

/**
 * The agent's answer: the three `## ` headings of the template, each with text under it. Anything
 * before the first heading is the agent talking, not the approach. Throws, in words, when a part
 * is missing or empty.
 */
export function parseApproach(finalText: string | undefined): Approach {
  const text = (finalText ?? '').replace(/\r\n/g, '\n')
  const heading = /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/gm
  const marks: { name: string; start: number; body: number }[] = []
  for (const m of text.matchAll(heading)) {
    const name = (m[1] ?? '').trim().toLowerCase()
    marks.push({ name, start: m.index, body: m.index + m[0].length })
  }
  const out = {} as Approach
  for (const [key, title] of HEADINGS) {
    const i = marks.findLastIndex((m) => m.name === title.toLowerCase())
    if (i < 0) throw new Error(`no "## ${title}" section in the approach`)
    const mark = marks[i] as (typeof marks)[number]
    const end = marks[i + 1]?.start ?? text.length
    const body = text.slice(mark.body, end).trim()
    if (!body) throw new Error(`the "## ${title}" section of the approach is empty`)
    out[key] = body
  }
  return out
}

/** The approach as a person reads and approves it, and as the first run is told it. */
export function renderApproach(a: Approach): string {
  return HEADINGS.map(([key, title]) => `## ${title}\n\n${a[key]}`).join('\n\n')
}

/** What a person does at the gate, in words: the commands of `tiller task approach`. */
export const approachNext = (id: string) =>
  `approve it (\`tiller task approach ${id} --approve\`) or replace it (\`tiller task approach ${id} --correct <file|->\`)`

/** The refusal of a plain enqueue (or a skip of the preflight) while the approach waits. */
export const awaitingApprovalError = (id: string) =>
  new UserError(
    `the approach of ${id} waits for a person: ${approachNext(id)}; enqueue does not start the run without an approved approach`,
  )

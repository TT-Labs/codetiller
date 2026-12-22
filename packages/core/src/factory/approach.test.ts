import { expect, it } from 'vitest'
import {
  APPROACH_DEFAULT,
  approachSetting,
  awaitingApprovalError,
  decideApproach,
  parseApproach,
  renderApproach,
} from './approach.js'

it('factory.approach is off by default; enabled is the only key', () => {
  expect(APPROACH_DEFAULT).toEqual({ enabled: false })
  expect(approachSetting(undefined)).toEqual({ enabled: false })
  expect(approachSetting(null)).toEqual({ enabled: false })
  expect(approachSetting({})).toEqual({ enabled: false })
  expect(approachSetting({ enabled: true })).toEqual({ enabled: true })
  expect(() => approachSetting({ enabled: 'yes' })).toThrow(
    /^tiller.yaml factory.approach: enabled/,
  )
  expect(() => approachSetting({ enabled: true, paths: [] })).toThrow(
    'tiller.yaml factory.approach: unknown key paths',
  )
  expect(() => approachSetting(true)).toThrow(/tiller.yaml factory.approach/)
})

const decide = (over: Partial<Parameters<typeof decideApproach>[0]>) =>
  decideApproach({ requested: false, paths: [], estimate: [], repo: 'o/r', ...over })

it('a task wants an approach when queued asking for one, or when its estimate touches the paths', () => {
  // neither: none
  expect(decide({ estimate: ['src/a.ts'] })).toEqual({
    wanted: false,
    why: 'no factory.repos.o/r.approach.paths',
  })
  expect(decide({ paths: ['src/auth/**'], estimate: ['src/a.ts', 'docs/x.md'] })).toEqual({
    wanted: false,
    why: 'no file of the estimate matches factory.repos.o/r.approach.paths',
  })
  // the per-task flag, whatever the paths
  expect(decide({ requested: true })).toEqual({
    wanted: true,
    why: 'asked for when the task was queued',
  })
  // a file of the estimate matches
  expect(
    decide({
      paths: ['src/auth/**', 'db/schema.sql'],
      estimate: ['src/a.ts', 'src/auth/token.ts'],
    }),
  ).toEqual({
    wanted: true,
    why: 'the estimate changes src/auth/token.ts (factory.repos.o/r.approach.paths)',
  })
  // a directory without wildcards is the directory and all below it
  expect(decide({ paths: ['db'], estimate: ['db/migrations/1.sql'] }).wanted).toBe(true)
})

it('paths listed but no estimate (preflight off, skipped or failed): the approach is required', () => {
  expect(decide({ paths: ['src/auth/**'], estimate: undefined })).toEqual({
    wanted: true,
    why: 'no preflight estimate, and factory.repos.o/r.approach.paths is set: what the task changes is not known',
  })
  // no paths and no estimate: nothing to fail safe about
  expect(decide({ estimate: undefined }).wanted).toBe(false)
  // an estimate of no files is an estimate: it touches nothing
  expect(decide({ paths: ['src/**'], estimate: [] }).wanted).toBe(false)
})

const ANSWER = `I read the code.

## Rule

Sort the list by date, in \`src/list.ts\`.

### Detail

Ties keep their order.

## Leaves out

The API's own ordering.

## Tests ##

\`src/list.test.ts\`: a list out of order.
`

it('reads the three sections of the answer and renders them as one text', () => {
  const a = parseApproach(ANSWER)
  expect(a).toEqual({
    rule: 'Sort the list by date, in `src/list.ts`.\n\n### Detail\n\nTies keep their order.',
    leaves_out: "The API's own ordering.",
    tests: '`src/list.test.ts`: a list out of order.',
  })
  expect(renderApproach(a)).toBe(
    "## Rule\n\nSort the list by date, in `src/list.ts`.\n\n### Detail\n\nTies keep their order.\n\n## Leaves out\n\nThe API's own ordering.\n\n## Tests\n\n`src/list.test.ts`: a list out of order.",
  )
  // headings in any case and order; the last of a name wins
  expect(
    parseApproach('## tests\n\nt\n\n## LEAVES OUT\n\nl\n\n## rule\n\nold\n\n## Rule\n\nr').rule,
  ).toBe('r')
})

it('an answer without a section, or with an empty one, is not an approach', () => {
  expect(() => parseApproach(undefined)).toThrow('no "## Rule" section in the approach')
  expect(() => parseApproach('## Rule\n\nr\n\n## Tests\n\nt')).toThrow(
    'no "## Leaves out" section in the approach',
  )
  expect(() => parseApproach('## Rule\n\nr\n\n## Leaves out\n\n\n## Tests\n\nt')).toThrow(
    'the "## Leaves out" section of the approach is empty',
  )
})

it('the refusal at the gate names the next step', () => {
  expect(awaitingApprovalError('T-3').message).toBe(
    'the approach of T-3 waits for a person: approve it (`tiller task approach T-3 --approve`) or replace it (`tiller task approach T-3 --correct <file|->`); enqueue does not start the run without an approved approach',
  )
})

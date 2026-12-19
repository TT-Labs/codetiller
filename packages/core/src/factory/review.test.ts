import { expect, it } from 'vitest'
import {
  concernsMessage,
  diffForPrompt,
  factorySection,
  lockfileWritten,
  lockfileWrittenText,
  MAX_DIFF_CHARS,
  parseReview,
  REVIEW_DEFAULTS,
  type ReviewReport,
  renderReview,
  resolveReview,
  reviewSettings,
  reviewVerdict,
  sendsBack,
} from './review.js'

const answer = (report: unknown) => `Read it.\n\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``

it('reads the findings from the last JSON block and renders them for the human', () => {
  const r = parseReview(
    answer({
      summary: 'Adds a JSON 404.',
      findings: [
        {
          kind: 'quality',
          file: 'apps/api/server.go',
          line: 8,
          title: 'test package in server code',
          detail: 'net/http/httptest is imported into the binary.',
        },
        {
          kind: 'quality',
          weight: 'note',
          file: 'auth.go',
          line: 3,
          title: 'same limit elsewhere',
        },
        // the reader called it a note; a finding about the checks is never one
        {
          kind: 'verification',
          weight: 'note',
          file: 'vitest.config.ts',
          title: 'alias replaces the code under test',
        },
      ],
    }),
  )
  expect(reviewVerdict(r)).toBe('concerns')
  expect(renderReview(r)).toBe(
    [
      'second reader: 2 concerns, 1 note',
      '',
      'Adds a JSON 404.',
      '',
      '- [quality] `apps/api/server.go:8` test package in server code: net/http/httptest is imported into the binary.',
      '- [verification] `vitest.config.ts` alias replaces the code under test',
      '- [note] `auth.go:3` same limit elsewhere',
    ].join('\n'),
  )
  // remarks alone are not concerns
  const remarks = parseReview(
    answer({ findings: [{ kind: 'quality', weight: 'note', title: 't' }] }),
  )
  expect(reviewVerdict(remarks)).toBe('notes')
  expect(renderReview(remarks).split('\n')[0]).toBe('second reader: no concerns, 1 note')
})

it('no findings is a verdict of its own; a loosely shaped answer is still read', () => {
  const clean = parseReview(answer({ summary: 'Does what the issue asks.', findings: [] }))
  expect(reviewVerdict(clean)).toBe('ok')
  expect(renderReview(clean)).toBe('second reader: no concerns\n\nDoes what the issue asks.')
  // an unknown kind, a line that is not a number, missing fields
  const loose = parseReview(answer({ findings: [{ kind: 'nitpick', line: 'x', title: 't' }] }))
  expect(loose.findings).toEqual([
    { kind: 'quality', weight: 'change', file: '', title: 't', detail: '' },
  ])
  expect(() => parseReview('no block here')).toThrow('no JSON block')
  expect(() => parseReview(answer({ findings: [{ kind: 'quality' }] }))).toThrow()
})

it('a diff too long for the prompt is cut, and the reader is told', () => {
  expect(diffForPrompt('abc')).toBe('abc')
  const long = diffForPrompt('x'.repeat(MAX_DIFF_CHARS + 500))
  expect(long.length).toBeLessThan(MAX_DIFF_CHARS + 200)
  expect(long).toContain('500 more characters; read the files in /workspace')
})

it("the lockfile step's timeline line reads back; other lines do not", () => {
  const w = {
    files: ['pnpm-lock.yaml', 'web/package-lock.json'],
    commands: ['pnpm install --lockfile-only', 'cd web && npm install --package-lock-only'],
    commit: 'abcdef12',
  }
  const text = lockfileWrittenText(w)
  expect(text).toBe(
    'lockfile written by the factory through the registry proxy: pnpm-lock.yaml, web/package-lock.json (`pnpm install --lockfile-only`, `cd web && npm install --package-lock-only`) → abcdef12',
  )
  expect(lockfileWritten(text)).toEqual(w)
  expect(lockfileWritten('lockfile in step with the manifests (`pnpm i`)')).toBeUndefined()
})

it("the reader's factory section: what the factory wrote and checked, nothing when it did neither", () => {
  expect(factorySection({ written: [] })).toBe('')
  expect(factorySection({ written: [], resolved: [] })).toBe('')
  const written = [{ files: ['pnpm-lock.yaml'], commands: ['pnpm i'], commit: 'abcdef12' }]
  const both = factorySection({
    written,
    resolved: ['resolved lodash 4.18.1: allowed (target)'],
  })
  expect(both).toContain('## What the factory wrote and checked after the agent')
  expect(both).toContain('- `pnpm-lock.yaml`: `pnpm i`, commit abcdef12')
  expect(both).toContain('need no check by hand')
  expect(both).toContain('Whether the manifest change that caused them is right is still yours')
  expect(both).toContain('- resolved lodash 4.18.1: allowed (target)')
  // the heading names only what is there
  const wrote = factorySection({ written })
  expect(wrote).toMatch(/^## What the factory wrote after the agent\n/)
  expect(wrote).not.toContain('checked')
  expect(wrote).not.toContain('resolved-version')
  const checked = factorySection({ written: [], resolved: ['resolved lodash 4.18.1: allowed'] })
  expect(checked).toMatch(/^## What the factory checked after the agent\n/)
  expect(checked).not.toContain('need no check by hand')
})

const auto = { enabled: true, fix: 'auto' as const, max_rounds: 1 }
const fresh = { agentRun: true, prOpen: false, rounds: 0 }

it('review settings: off and advisory by default; tiller.yaml sets them, unknown keys are refused', () => {
  expect(reviewSettings(undefined)).toEqual(REVIEW_DEFAULTS)
  expect(REVIEW_DEFAULTS).toEqual({ enabled: false, fix: 'off', max_rounds: 1 })
  expect(reviewSettings({ enabled: true, fix: 'auto', model: 'claude-opus-5-5' })).toEqual({
    enabled: true,
    fix: 'auto',
    max_rounds: 1,
    model: 'claude-opus-5-5',
  })
  expect(() => reviewSettings({ fix: 'always' })).toThrow()
  expect(() => reviewSettings({ rounds: 2 })).toThrow()
})

it("a repository's .factory/factory.yaml overrides the factory's review settings, field by field", () => {
  const factory = { ...auto, model: 'claude-opus-5-5' }
  expect(resolveReview(factory, undefined)).toBe(factory)
  expect(resolveReview(factory, 'sandbox: {}\n')).toEqual(factory)
  expect(resolveReview(factory, 'review: { fix: off }\n')).toEqual({ ...factory, fix: 'off' })
  expect(resolveReview(REVIEW_DEFAULTS, 'review: { enabled: true, max_rounds: 2 }\n')).toEqual({
    enabled: true,
    fix: 'off',
    max_rounds: 2,
  })
  expect(() => resolveReview(factory, 'review: { fix: maybe }\n')).toThrow(
    /^\.factory\/factory\.yaml review: /,
  )
})

it('concerns go back to the agent only with fix auto, before the PR, while rounds are left', () => {
  expect(sendsBack(auto, 'concerns', fresh)).toBe(true)
  // advisory, or off
  expect(sendsBack({ ...auto, fix: 'off' }, 'concerns', fresh)).toBe(false)
  expect(sendsBack({ ...auto, enabled: false }, 'concerns', fresh)).toBe(false)
  // nothing to fix, or the reader failed: deliver
  for (const v of ['ok', 'notes', 'error', undefined] as const)
    expect(sendsBack(auto, v, fresh)).toBe(false)
  // rounds used up
  expect(sendsBack(auto, 'concerns', { ...fresh, rounds: 1 })).toBe(false)
  expect(sendsBack({ ...auto, max_rounds: 2 }, 'concerns', { ...fresh, rounds: 1 })).toBe(true)
  expect(sendsBack({ ...auto, max_rounds: 0 }, 'concerns', fresh)).toBe(false)
  // a pull request exists: from there the reader advises, humans send rounds
  expect(sendsBack(auto, 'concerns', { ...fresh, prOpen: true })).toBe(false)
  // a factory update of the branch is not the agent's change to fix
  expect(sendsBack(auto, 'concerns', { ...fresh, agentRun: false })).toBe(false)
})

it('the message to the agent carries the concerns, not the notes', () => {
  const report: ReviewReport = {
    summary: 's',
    findings: [
      {
        kind: 'quality',
        weight: 'change',
        file: 'a.ts',
        line: 3,
        title: 'wrong name',
        detail: 'd',
      },
      {
        kind: 'verification',
        weight: 'note',
        file: 'a.test.ts',
        title: 'asserts nothing',
        detail: '',
      },
      { kind: 'quality', weight: 'note', file: '', title: 'style', detail: 'x' },
    ],
  }
  const m = concernsMessage(report, 1, 2)
  expect(m).toContain('review round 1 of 2')
  expect(m).toContain('- [quality] `a.ts:3` wrong name: d')
  // a finding about the checks is a concern whatever its weight
  expect(m).toContain('- [verification] `a.test.ts` asserts nothing')
  expect(m).not.toContain('style')
})

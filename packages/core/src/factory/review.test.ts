import { expect, it } from 'vitest'
import {
  classified,
  combinedVerdict,
  deepMaxDiff,
  deepModel,
  deepPaths,
  deepPathsText,
  diffForPrompt,
  factorySection,
  findingIds,
  findingsAt,
  findingsMessage,
  lockfileWrittenEvent,
  MAX_DIFF_CHARS,
  numberedFindings,
  operatorReview,
  parseReview,
  parseRoundAnswer,
  pickFindings,
  placeIds,
  proofLines,
  proves,
  provesAfterFix,
  provesEveryHead,
  proveTimeout,
  REVIEW_DEFAULTS,
  type ReviewReport,
  renderReview,
  reopensOnFailedRerun,
  resolveReview,
  reviewSettings,
  reviewVerdict,
  roundFindings,
  roundReport,
  sendsBack,
  sentFindings,
  sentFindingsList,
} from './review.js'

const answer = (report: unknown) => `Read it.\n\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``

it('review.classify scenario: a finding that names its failing case is a concern, whatever its weight', () => {
  const text = answer({
    summary: 'Adds a lockfile rule.',
    findings: [
      {
        kind: 'quality',
        weight: 'note',
        file: 'rules.ts',
        line: 4,
        title: 'rule matches every manifest',
        detail: 'The glob is `**`.',
        scenario: 'a repository with package.json and go.mod → both are treated as npm',
      },
      { kind: 'quality', weight: 'note', file: 'a.ts', title: 'naming', scenario: null },
      { kind: 'quality', weight: 'note', file: 'b.ts', title: 'docs', scenario: ' none ' },
      { kind: 'quality', weight: 'note', file: 'c.ts', title: 'follow-up' },
    ],
  })
  const r = parseReview(text)
  expect(r.findings.map((f) => [f.title, f.weight, f.scenario])).toEqual([
    [
      'rule matches every manifest',
      'change',
      'a repository with package.json and go.mod → both are treated as npm',
    ],
    ['naming', 'note', null],
    ['docs', 'note', null],
    ['follow-up', 'note', undefined],
  ])
  expect(reviewVerdict(r)).toBe('concerns')
  // the failing case goes wherever the finding is shown
  expect(renderReview(r)).toContain(
    '- [quality] `rules.ts:4` rule matches every manifest: The glob is `**`. (failing case: a repository with package.json and go.mod → both are treated as npm)',
  )
  expect(numberedFindings(r)[0]).toContain('(failing case: a repository')
  expect(findingsMessage(findingsAt(r, 'concerns'), { person: 'jan' })).toContain(
    '(failing case: a repository',
  )
  // weight: the classification of before; the failing case is shown, the weight stands
  const before = parseReview(text, 'second', 'weight')
  expect(reviewVerdict(before)).toBe('notes')
  expect(before.findings[0]?.scenario).toContain('package.json')
  // the deep reader is asked for a failing case too: one it names is a concern, by the same rule
  expect(reviewVerdict(parseReview(text, 'deep'))).toBe('concerns')
  expect(reviewVerdict(parseReview(text, 'deep', 'weight'))).toBe('concerns')
  // a deep note without one stays a note
  const deepNote =
    '```json\n{"findings":[{"kind":"quality","weight":"note","title":"maybe","scenario":null}]}\n```'
  expect(reviewVerdict(parseReview(deepNote, 'deep'))).toBe('notes')
  // a round's report: the new findings and the resolved ones alike; classifying twice changes nothing
  const round = {
    ...r,
    findings: [...before.findings],
    round: { from: 'abc', resolved: [before.findings[0] as (typeof r.findings)[0]] },
  }
  const once = classified(round, 'scenario')
  expect(once.findings[0]?.weight).toBe('change')
  expect(once.round?.resolved[0]?.weight).toBe('change')
  expect(classified(once, 'scenario')).toEqual(once)
  expect(classified(round, 'weight')).toBe(round)
})

it('review.classify scenario: what a reader writes for no failing case is none, a note stays a note', () => {
  const none = [
    'null',
    '"null"',
    'NULL',
    'None',
    'none.',
    'none: naming only',
    'n/a',
    'N/A',
    'n/a (docs)',
    'na',
    'not applicable',
    'Not applicable.',
    'No failing case',
    'no failing case: a follow-up',
    'not a failing case',
    'no scenario',
    'No concrete input',
    '-',
    '—',
    '',
    '   ',
  ]
  for (const scenario of none) {
    const r = parseReview(
      answer({ findings: [{ kind: 'quality', weight: 'note', title: 'naming', scenario }] }),
    )
    expect([scenario, r.findings[0]?.scenario, reviewVerdict(r)]).toEqual([scenario, null, 'notes'])
  }
  // the word must stand alone: a case that starts with it is a case
  for (const scenario of [
    'None of the lockfiles is parsed → the build passes on a broken lockfile',
    'null as the port → the server listens on a random port',
    'N/A rows in the CSV → they are counted as 0',
    '-1 as the limit → every request is refused',
    'not applicable to Windows paths: C:\\x → read as relative',
  ]) {
    const r = parseReview(
      answer({ findings: [{ kind: 'quality', weight: 'note', title: 'x', scenario }] }),
    )
    expect([scenario, reviewVerdict(r)]).toEqual([scenario, 'concerns'])
  }
})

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

it("the lockfile step's timeline entry: its text, and what the text names as data", () => {
  const w = {
    files: ['pnpm-lock.yaml', 'web/package-lock.json'],
    commands: ['pnpm install --lockfile-only', 'cd web && npm install --package-lock-only'],
    commit: 'abcdef12',
  }
  expect(lockfileWrittenEvent(w)).toEqual({
    text: 'lockfile written by the factory through the registry proxy: pnpm-lock.yaml, web/package-lock.json (`pnpm install --lockfile-only`, `cd web && npm install --package-lock-only`) → abcdef12',
    cause: 'lockfile_written',
    detail: w,
  })
})

it("the reader's factory section: what the factory wrote and checked, nothing when it did neither", () => {
  expect(factorySection({ written: [] })).toBe('')
  expect(factorySection({ written: [], resolved: [] })).toBe('')
  const written = [
    {
      files: ['pnpm-lock.yaml'],
      commands: ['pnpm i'],
      commit: 'abcdef12',
      derived: ['pnpm-lock.yaml'],
    },
  ]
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

it("the reader's factory section vouches only for files made from the base's lockfile", () => {
  const go = { files: ['go.mod', 'go.sum'], commands: ['go mod tidy'], commit: 'abcdef12' }
  const [vouched, rest] = factorySection({ written: [{ ...go, derived: ['go.sum'] }] }).split(
    'An entry the agent wrote may still be in these files',
  )
  expect(vouched).toContain('need no check by hand')
  expect(vouched).toContain('- `go.sum`: `go mod tidy`, commit abcdef12')
  expect(vouched).not.toContain('- `go.mod`')
  expect(rest).toContain('- `go.mod`: `go mod tidy`, commit abcdef12')
  expect(rest).not.toContain('go.sum')
  // written by a build that started from the change's own lockfile, or by a `lock` of the profile
  for (const w of [go, { ...go, derived: [] }]) {
    const text = factorySection({ written: [w] })
    expect(text).toContain('- `go.mod`, `go.sum`: `go mod tidy`, commit abcdef12')
    expect(text).not.toContain('need no check by hand')
  }
})

const auto = { enabled: true, fix: 'auto' as const, level: 'concerns' as const, max_rounds: 1 }
const fresh = { agentRun: true, prOpen: false, rounds: 0 }

it('review settings: off and advisory by default; tiller.yaml sets them, unknown keys are refused', () => {
  expect(reviewSettings(undefined)).toEqual(REVIEW_DEFAULTS)
  expect(REVIEW_DEFAULTS).toEqual({
    enabled: false,
    fix: 'off',
    level: 'concerns',
    max_rounds: 2,
    counts: 'evidence',
    budget_usd: 3,
    after_pr_budget_usd: 2,
    after_pr_unknown_cost_usd: 0,
    after_pr_cap_per_reading: false,
    skip_base_update_readings: false,
    deep_prove: true,
    prove: false,
    prove_timeout_s: 300,
    prove_after_fix: true,
    prove_every_head: true,
    reopen_on_failed_rerun: true,
    deep_send: true,
    round_reading: true,
    classify: 'scenario',
  })
  expect(reviewSettings({ enabled: true, fix: 'auto', model: 'claude-opus-5-5' })).toEqual({
    ...REVIEW_DEFAULTS,
    enabled: true,
    fix: 'auto',
    model: 'claude-opus-5-5',
  })
  expect(reviewSettings({ fix: 'auto', level: 'notes' }).level).toBe('notes')
  expect(reviewSettings({ classify: 'weight' }).classify).toBe('weight')
  expect(() => reviewSettings({ classify: 'strict' })).toThrow()
  expect(() => reviewSettings({ fix: 'always' })).toThrow()
  expect(() => reviewSettings({ level: 'all' })).toThrow()
  expect(() => reviewSettings({ rounds: 2 })).toThrow()
  expect(reviewSettings({ counts: 'all', budget_usd: 0.5 })).toMatchObject({
    counts: 'all',
    budget_usd: 0.5,
  })
  expect(() => reviewSettings({ counts: 'some' })).toThrow()
  expect(() => reviewSettings({ budget_usd: -1 })).toThrow()
  expect(
    reviewSettings({ after_pr_budget_usd: 0.5, skip_base_update_readings: true }),
  ).toMatchObject({ after_pr_budget_usd: 0.5, skip_base_update_readings: true })
  expect(() => reviewSettings({ after_pr_budget_usd: -1 })).toThrow()
  expect(
    reviewSettings({ after_pr_unknown_cost_usd: 1, after_pr_cap_per_reading: true }),
  ).toMatchObject({ after_pr_unknown_cost_usd: 1, after_pr_cap_per_reading: true })
  expect(() => reviewSettings({ after_pr_unknown_cost_usd: -1 })).toThrow()
  expect(() => reviewSettings({ skip_base_update_readings: 'yes' })).toThrow()
})

it("a repository's .factory/factory.yaml overrides the factory's review settings, field by field", () => {
  const factory = { ...REVIEW_DEFAULTS, ...auto, model: 'claude-opus-5-5' }
  expect(resolveReview(factory, undefined)).toBe(factory)
  expect(resolveReview(factory, 'sandbox: {}\n')).toEqual(factory)
  expect(resolveReview(factory, 'review: { fix: off }\n')).toEqual({ ...factory, fix: 'off' })
  // a value equal to the factory's raises nothing
  expect(
    resolveReview(
      { ...REVIEW_DEFAULTS, enabled: true },
      'review: { enabled: true, max_rounds: 2 }\n',
    ),
  ).toEqual({ ...REVIEW_DEFAULTS, enabled: true, max_rounds: 2 })
  expect(
    resolveReview({ ...REVIEW_DEFAULTS, classify: 'weight' }, 'review: { classify: scenario }\n')
      .classify,
  ).toBe('scenario')
  expect(resolveReview({ ...factory, level: 'notes' }, 'review: { level: concerns }\n')).toEqual({
    ...factory,
    level: 'concerns',
  })
  expect(() => resolveReview(factory, 'review: { fix: maybe }\n')).toThrow(
    /^\.factory\/factory\.yaml review: /,
  )
})

it("the review's spend is the operator's: a repository may narrow it, never widen it", () => {
  const off = REVIEW_DEFAULTS
  const on = { ...REVIEW_DEFAULTS, enabled: true, fix: 'auto' as const, model: 'claude-sonnet-5-5' }
  const raises = (factory: typeof off, file: string) => () => resolveReview(factory, file)
  // turning the reader or the review loop on, picking a model, or more rounds: rejected, named
  expect(raises(off, 'review: { enabled: true }\n')).toThrow(
    ".factory/factory.yaml review: enabled: true would raise what the factory's tiller.yaml sets for this repository (enabled: false); a repository may only lower the review's spend, the operator raises it in tiller.yaml (factory.review, or factory.repos.<owner/name>.review)",
  )
  expect(raises(on, 'review: { fix: auto }\n')).not.toThrow()
  expect(raises({ ...on, fix: 'off' }, 'review: { fix: auto }\n')).toThrow(
    /fix: auto would raise .* \(fix: off\)/,
  )
  expect(raises(on, 'review: { deep_model: claude-opus-5-5 }\n')).toThrow(
    /deep_model: claude-opus-5-5 would raise .* \(deep_model: claude-sonnet-5-5\)/,
  )
  expect(raises(off, 'review: { deep_model: claude-opus-5-5 }\n')).toThrow(
    /\(deep_model: the task's model\)/,
  )
  expect(raises(on, 'review: { model: claude-opus-5-5 }\n')).toThrow(/model: claude-opus-5-5/)
  expect(raises(on, 'review: { max_rounds: 3 }\n')).toThrow(
    /max_rounds: 3 would raise .* \(max_rounds: 2\)/,
  )
  // every other key that raises spend: only toward less
  expect(raises(on, 'review: { level: notes }\n')).toThrow(/level: notes/)
  expect(raises(on, 'review: { counts: all }\n')).toThrow(/counts: all/)
  expect(raises(on, 'review: { round_reading: false }\n')).toThrow(/round_reading: false/)
  // the cap on readings after the pull request opens: lowered, never raised
  expect(raises(on, 'review: { after_pr_budget_usd: 5 }\n')).toThrow(
    /after_pr_budget_usd: 5 would raise .* \(after_pr_budget_usd: 2\)/,
  )
  expect(resolveReview(on, 'review: { after_pr_budget_usd: 0.5 }\n').after_pr_budget_usd).toBe(0.5)
  // what a reading without a recorded cost counts: raised, never lowered
  const counted = { ...on, after_pr_unknown_cost_usd: 1 }
  expect(raises(counted, 'review: { after_pr_unknown_cost_usd: 0 }\n')).toThrow(
    /after_pr_unknown_cost_usd: 0 would raise .* \(after_pr_unknown_cost_usd: 1\)/,
  )
  expect(
    resolveReview(counted, 'review: { after_pr_unknown_cost_usd: 2 }\n').after_pr_unknown_cost_usd,
  ).toBe(2)
  // the cap per reading: switched on, never off against the operator
  expect(
    resolveReview(on, 'review: { after_pr_cap_per_reading: true }\n').after_pr_cap_per_reading,
  ).toBe(true)
  expect(
    raises(
      { ...on, after_pr_cap_per_reading: true },
      'review: { after_pr_cap_per_reading: false }\n',
    ),
  ).toThrow(/after_pr_cap_per_reading: false would raise .* \(after_pr_cap_per_reading: true\)/)
  // skipping the readings of base updates: switched on, never off against the operator
  expect(resolveReview(on, 'review: { skip_base_update_readings: true }\n')).toMatchObject({
    skip_base_update_readings: true,
  })
  expect(
    raises(
      { ...on, skip_base_update_readings: true },
      'review: { skip_base_update_readings: false }\n',
    ),
  ).toThrow(/skip_base_update_readings: false would raise .* \(skip_base_update_readings: true\)/)
  // under weight every concern weighed blocking starts a round, as counts: all does
  expect(raises(on, 'review: { classify: weight }\n')).toThrow(
    /classify: weight would raise .* \(classify: scenario\)/,
  )
  expect(raises({ ...on, classify: 'weight' }, 'review: { classify: weight }\n')).not.toThrow()
  // a deep finding sent by hand starts a run: a repository may turn sending off, not on
  expect(raises({ ...on, deep_send: false }, 'review: { deep_send: true }\n')).toThrow(
    /deep_send: true would raise .* \(deep_send: false\)/,
  )
  expect(resolveReview(on, 'review: { deep_send: false }\n').deep_send).toBe(false)
  expect(raises(on, 'review: { prove_every_head: false }\n')).toThrow(
    /prove_every_head is a setting of the factory's tiller\.yaml/,
  )
  expect(raises(on, 'review: { deep_max_diff_chars: 100000 }\n')).toThrow(
    /deep_max_diff_chars: 100000 would raise .* \(deep_max_diff_chars: 80000\)/,
  )
  // several at once: each named
  expect(raises(off, 'review: { enabled: true, fix: auto, max_rounds: 9 }\n')).toThrow(
    /review: enabled: true, fix: auto, max_rounds: 9 would raise .* \(enabled: false, fix: off, max_rounds: 2\)/,
  )
  // deep paths: the repository adds to the operator's, which are a floor it cannot drop
  const guarded = { ...on, deep: ['src/auth/**', 'migrations/**'] }
  expect(resolveReview(guarded, 'review: { deep: [src/billing/**, src/auth/**] }\n').deep).toEqual([
    'src/auth/**',
    'migrations/**',
    'src/billing/**',
  ])
  expect(resolveReview(guarded, 'review: { deep: [src/billing/**] }\n').deep).toEqual([
    'src/auth/**',
    'migrations/**',
    'src/billing/**',
  ])
  expect(resolveReview(guarded, 'review: { deep: [] }\n').deep).toEqual([
    'src/auth/**',
    'migrations/**',
  ])
  expect(resolveReview(guarded, 'review: { fix: off }\n').deep).toEqual(guarded.deep)
  // deep paths are the repository's; turning things off or lowering is accepted
  expect(resolveReview(on, 'review: { deep: [src/auth/**], enabled: false }\n')).toEqual({
    ...on,
    deep: ['src/auth/**'],
    enabled: false,
  })
  expect(
    resolveReview(
      {
        ...on,
        level: 'notes',
        counts: 'all',
        round_reading: false,
        deep_max_diff_chars: 200_000,
        classify: 'weight',
      },
      'review: { classify: scenario, fix: off, max_rounds: 1, level: concerns, counts: evidence, round_reading: true, deep_max_diff_chars: 50000, model: claude-sonnet-5-5, deep_model: claude-sonnet-5-5 }\n',
    ),
  ).toMatchObject({
    fix: 'off',
    max_rounds: 1,
    level: 'concerns',
    counts: 'evidence',
    round_reading: true,
    deep_max_diff_chars: 50_000,
    classify: 'scenario',
  })
  // what the operator sets for the repository in tiller.yaml is the bound the file is held to
  const forRepo = operatorReview(off, { enabled: true, fix: 'auto', max_rounds: 4 })
  expect(forRepo).toMatchObject({ enabled: true, fix: 'auto', max_rounds: 4, budget_usd: 3 })
  expect(operatorReview(off, undefined)).toBe(off)
  expect(
    resolveReview(forRepo, 'review: { enabled: true, fix: auto, max_rounds: 3 }\n'),
  ).toMatchObject({
    max_rounds: 3,
  })
  expect(raises(forRepo, 'review: { max_rounds: 5 }\n')).toThrow(/\(max_rounds: 4\)/)
})

it("proving is the factory's setting: on for the deep reader, off for the second, never set by a repository", () => {
  expect(proves(REVIEW_DEFAULTS, 'deep')).toBe(true)
  expect(proves(REVIEW_DEFAULTS, 'second')).toBe(false)
  expect(proves({}, 'deep')).toBe(true)
  expect(proveTimeout({})).toBe(300)
  const set = reviewSettings({ deep_prove: false, prove: true, prove_timeout_s: 600 })
  expect([proves(set, 'deep'), proves(set, 'second'), proveTimeout(set)]).toEqual([
    false,
    true,
    600,
  ])
  expect(() => reviewSettings({ prove_timeout_s: 10 })).toThrow()
  expect(() => reviewSettings({ prove_timeout_s: 7200 })).toThrow()
  expect(() => reviewSettings({ prove: 'yes' })).toThrow()
  expect(provesAfterFix({})).toBe(true)
  expect(provesAfterFix(reviewSettings({ prove_after_fix: false }))).toBe(false)
  expect(() => resolveReview(REVIEW_DEFAULTS, 'review: { prove_after_fix: false }\n')).toThrow(
    ".factory/factory.yaml: review.prove_after_fix is a setting of the factory's tiller.yaml only (factory.review, or factory.repos.<owner/name>.review); a repository cannot set it",
  )
  expect(provesEveryHead({})).toBe(true)
  expect(provesEveryHead(reviewSettings({ prove_every_head: false }))).toBe(false)
  // whether an unsent proof holds the merge is the factory's, as the proving itself
  expect(() => resolveReview(REVIEW_DEFAULTS, 'review: { prove_every_head: false }\n')).toThrow(
    ".factory/factory.yaml: review.prove_every_head is a setting of the factory's tiller.yaml only (factory.review, or factory.repos.<owner/name>.review); a repository cannot set it",
  )
  // a fixed finding whose proven test fails again is open again: on by default, the factory's
  expect(reopensOnFailedRerun({})).toBe(true)
  expect(reopensOnFailedRerun(reviewSettings({}))).toBe(true)
  expect(reopensOnFailedRerun(reviewSettings({ reopen_on_failed_rerun: false }))).toBe(false)
  expect(() => reviewSettings({ reopen_on_failed_rerun: 'no' })).toThrow()
  expect(() =>
    resolveReview(REVIEW_DEFAULTS, 'review: { reopen_on_failed_rerun: false }\n'),
  ).toThrow(
    ".factory/factory.yaml: review.reopen_on_failed_rerun is a setting of the factory's tiller.yaml only (factory.review, or factory.repos.<owner/name>.review); a repository cannot set it",
  )
  // a repository's file is written by the changes the readers read: it cannot switch proving on
  expect(() => resolveReview(REVIEW_DEFAULTS, 'review: { prove: true }\n')).toThrow(
    ".factory/factory.yaml: review.prove is a setting of the factory's tiller.yaml only (factory.review, or factory.repos.<owner/name>.review); a repository cannot set it",
  )
  expect(() =>
    resolveReview(
      REVIEW_DEFAULTS,
      'review: { enabled: false, deep_prove: false, prove_timeout_s: 60 }\n',
    ),
  ).toThrow(
    ".factory/factory.yaml: review.deep_prove, review.prove_timeout_s are settings of the factory's tiller.yaml only (factory.review, or factory.repos.<owner/name>.review); a repository cannot set them",
  )
  // what the factory set stays as it is under a repository's other settings
  expect(resolveReview(set, 'review: { enabled: false }\n')).toMatchObject({
    enabled: false,
    deep_prove: false,
    prove: true,
    prove_timeout_s: 600,
  })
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

it('at level notes a reading with only notes goes back too, under the same cap', () => {
  const notes = { ...auto, level: 'notes' as const }
  expect(sendsBack(notes, 'notes', fresh)).toBe(true)
  expect(sendsBack(notes, 'concerns', fresh)).toBe(true)
  for (const v of ['ok', 'error', undefined] as const)
    expect(sendsBack(notes, v, fresh)).toBe(false)
  // the limit of rounds still holds: notes cannot loop
  expect(sendsBack(notes, 'notes', { ...fresh, rounds: 1 })).toBe(false)
  expect(sendsBack({ ...notes, fix: 'off' }, 'notes', fresh)).toBe(false)
  expect(sendsBack(notes, 'notes', { ...fresh, prOpen: true })).toBe(false)
})

const mixed: ReviewReport = {
  summary: 's',
  findings: [
    { kind: 'quality', weight: 'note', file: '', title: 'style', detail: 'x' },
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
  ],
}

it('the automatic round sends the concerns, or at level notes the notes as well', () => {
  const m = findingsMessage(findingsAt(mixed, 'concerns'), { round: { n: 1, of: 2 } })
  expect(m).toContain('has concerns about this change. This is review round 1 of 2')
  // numbered: the agent answers each by its number
  expect(m).toContain('1. [quality] `a.ts:3` wrong name: d')
  // a finding about the checks is a concern whatever its weight
  expect(m).toContain('2. [verification] `a.test.ts` asserts nothing')
  expect(m).toContain('`Fixed finding <n>: <test path>`')
  expect(m).toContain('`Refuse finding <n>: <reason>`')
  expect(m).toContain('A refused finding is not sent to you again')
  expect(m).not.toContain('style')
  const all = findingsMessage(findingsAt(mixed, 'notes'), { round: { n: 1, of: 1 } })
  expect(all).toContain('3. [note] style: x')
  // concerns first
  expect(all.indexOf('wrong name')).toBeLessThan(all.indexOf('style'))
  // only notes: the agent is told they are notes
  const notes = findingsMessage(pickFindings(mixed, 'notes'), { round: { n: 1, of: 1 } })
  expect(notes).toContain('has notes on this change')
  // a person's send keeps the bullets and the words of before
  const byHand = findingsMessage(pickFindings(mixed, 'notes'), { person: 'jan' })
  expect(byHand).toContain('- [note] style: x')
  expect(byHand).toContain('Where a note is wrong or not worth a change')
  expect(byHand).not.toContain('Refuse finding')
})

it('a person picks findings by number, concerns first, or by kind; the message names them', () => {
  expect(numberedFindings(mixed)).toEqual([
    '1. [quality] `a.ts:3` wrong name: d',
    '2. [verification] `a.test.ts` asserts nothing',
    '3. [note] style: x',
  ])
  expect(pickFindings(mixed, 'all').map((f) => f.title)).toEqual([
    'wrong name',
    'asserts nothing',
    'style',
  ])
  expect(pickFindings(mixed, 'concerns').map((f) => f.title)).toEqual([
    'wrong name',
    'asserts nothing',
  ])
  expect(pickFindings(mixed, [3, 1]).map((f) => f.title)).toEqual(['wrong name', 'style'])
  expect(() => pickFindings(mixed, [4])).toThrow('no finding 4: the reading has 3 findings')
  expect(() => pickFindings(mixed, [])).toThrow('no findings chosen')
  const onlyConcern = { ...mixed, findings: mixed.findings.slice(1, 2) }
  expect(() => pickFindings(onlyConcern, 'notes')).toThrow('the reading has no notes')
  const m = findingsMessage(pickFindings(mixed, [1, 3]), { person: 'alice' })
  expect(m).toMatch(/^alice sends you these findings of a second reader/)
  expect(m).not.toContain('round')
  expect(findingsMessage(pickFindings(mixed, [3]), {})).toMatch(/^A human sends you/)
  // the timeline's line: how many, which
  expect(sentFindings(pickFindings(mixed, [1, 3]))).toBe(
    '1 concern and 1 note ([quality] wrong name; [note] style)',
  )
  expect(sentFindings(pickFindings(mixed, 'notes'))).toBe('1 note ([note] style)')
})

const finding = (title: string, weight: 'change' | 'note' = 'change') => ({
  kind: 'quality' as const,
  weight,
  file: 'gw.ts',
  title,
  detail: '',
})

it('review.deep and review.deep_model: set in tiller.yaml or by the repository, field by field', () => {
  expect(reviewSettings({ deep: ['src/sandbox/**'], deep_model: 'claude-opus-5-5' })).toEqual({
    ...REVIEW_DEFAULTS,
    deep: ['src/sandbox/**'],
    deep_model: 'claude-opus-5-5',
  })
  expect(() => reviewSettings({ deep: 'src/**' })).toThrow()
  expect(() => reviewSettings({ deep: [''] })).toThrow(/deep entry .* is empty/)
  expect(() => resolveReview(REVIEW_DEFAULTS, 'review: { deep: [src/../auth] }\n')).toThrow(
    /^\.factory\/factory\.yaml review: .*deep entry 'src\/\.\.\/auth' has a \. or \.\. segment/,
  )
  const factory = { ...REVIEW_DEFAULTS, enabled: true, deep: ['a/**'] }
  expect(resolveReview(factory, 'review: { deep: [b/**, c.ts] }\n')).toEqual({
    ...factory,
    deep: ['a/**', 'b/**', 'c.ts'],
  })
  // the deep reader reads on its own model, else the second reader's, else the task's
  expect(deepModel({ ...REVIEW_DEFAULTS, model: 'a', deep_model: 'b' })).toBe('b')
  expect(deepModel({ ...REVIEW_DEFAULTS, model: 'a' })).toBe('a')
  expect(deepModel(REVIEW_DEFAULTS)).toBeUndefined()
})

it('the deep reader is for the changed paths review.deep lists, and for none without it', () => {
  const changed = [
    'src/sandbox/gateway.ts',
    'README.md',
    'src/verify/run.ts',
    'src/sandbox/gateway.ts',
  ]
  expect(deepPaths(changed, { deep: ['src/verify/**', 'src/sandbox/**'] })).toEqual([
    'src/sandbox/gateway.ts',
    'src/verify/run.ts',
  ])
  expect(deepPaths(changed, { deep: ['docs/**'] })).toEqual([])
  expect(deepPaths(changed, {})).toEqual([])
  expect(deepPathsText(['a', 'b'])).toBe('(read for the guarded paths of review.deep: `a`, `b`)')
  const many = Array.from({ length: 12 }, (_, i) => `f${i}`)
  expect(deepPathsText(many)).toMatch(/`f9`, and 2 more\)$/)
})

it("the two readings' verdict is the weightier one; a failed deep reading outweighs no concerns", () => {
  expect(combinedVerdict('ok', 'ok')).toBe('ok')
  expect(combinedVerdict('ok', 'notes')).toBe('notes')
  expect(combinedVerdict('notes', 'error')).toBe('error')
  expect(combinedVerdict('concerns', 'error')).toBe('concerns')
  expect(combinedVerdict('ok', 'concerns')).toBe('concerns')
  expect(combinedVerdict('error', 'ok')).toBe('error')
})

it('the deep reader is named as such in its rendering and its parse error', () => {
  expect(renderReview({ summary: '', findings: [finding('symlinked parent')] }, 'deep')).toMatch(
    /^deep reader: 1 concern\n\n- \[quality\] `gw.ts` symlinked parent$/,
  )
  expect(renderReview({ summary: 's', findings: [] }, 'deep')).toBe('deep reader: no concerns\n\ns')
  expect(() => parseReview('no block', 'deep')).toThrow("no JSON block in the deep reader's answer")
})

it("the message to the agent carries the deep reader's concerns, also without the second's", () => {
  const second: ReviewReport = { summary: '', findings: [finding('wrong name')] }
  const deep: ReviewReport = {
    summary: '',
    findings: [finding('URL field leaks'), finding('maybe', 'note')],
  }
  const round = { round: { n: 1, of: 1 } }
  const both = findingsMessage(findingsAt(second, 'concerns'), round, findingsAt(deep, 'concerns'))
  expect(both).toMatch(/^A second reader and a deep reader .* have concerns about this change/)
  expect(both).toContain(
    '1. [quality] `gw.ts` wrong name\n\nThe deep reader:\n\n2. [quality] `gw.ts` URL field leaks',
  )
  expect(both).not.toContain('maybe')
  const deepOnly = findingsMessage([], round, findingsAt(deep, 'concerns'))
  expect(deepOnly).toMatch(/^A deep reader \(.* has concerns about this change/)
  expect(deepOnly).toContain('1. [quality] `gw.ts` URL field leaks')
  expect(deepOnly).not.toContain('The deep reader:')
  // at level notes, the deep reader's notes go too
  expect(findingsMessage([], round, findingsAt(deep, 'notes'))).toContain('2. [note] `gw.ts` maybe')
  // the second reader alone: as before
  expect(findingsMessage(findingsAt(second, 'concerns'), round)).toMatch(/^A second reader \(/)
})

it("a failed deep reading holds back none of the second reader's findings in the round; it still weighs as an error", () => {
  const notes = { ...REVIEW_DEFAULTS, enabled: true, fix: 'auto' as const, level: 'notes' as const }
  const fresh = { agentRun: true, prOpen: false, rounds: 0 }
  const second: ReviewReport = { summary: '', findings: [finding('rename it', 'note')] }
  const failedDeep = {
    verdict: combinedVerdict('notes', 'error'),
    report: second,
    deep: null,
    verdicts: { second: 'notes' as const, deep: 'error' as const },
  }
  // the combined verdict stays error: the PR and the merge decision fail closed on it
  expect(failedDeep.verdict).toBe('error')
  expect(roundFindings(notes, failedDeep, fresh)).toEqual({
    findings: [finding('rename it', 'note')],
    deep: [],
  })
  // at level concerns the second reader's notes stay with the human, as without a deep reading
  expect(roundFindings({ ...notes, level: 'concerns' }, failedDeep, fresh)).toEqual({
    findings: [],
    deep: [],
  })
  // the deep reader's concerns go, while the second reader had nothing to send
  const deep: ReviewReport = { summary: '', findings: [finding('URL field leaks')] }
  expect(
    roundFindings(
      notes,
      {
        verdict: 'concerns',
        report: { summary: '', findings: [] },
        deep,
        verdicts: { second: 'ok', deep: 'concerns' },
      },
      fresh,
    ),
  ).toEqual({ findings: [], deep: [finding('URL field leaks')] })
  // the usual rules: advisory, rounds used up, a pull request open
  for (const [s, at] of [
    [{ ...notes, fix: 'off' as const }, fresh],
    [notes, { ...fresh, rounds: 2 }],
    [notes, { ...fresh, prOpen: true }],
  ] as const)
    expect(roundFindings(s, failedDeep, at)).toEqual({ findings: [], deep: [] })
  // a reading without a deep one: its verdict is the second reader's
  expect(roundFindings(notes, { verdict: 'notes', report: second }, fresh).findings).toHaveLength(1)
  expect(roundFindings(notes, undefined, fresh)).toEqual({ findings: [], deep: [] })
})

it('review.deep_max_diff_chars: default the prompt limit, bounded', () => {
  expect(deepMaxDiff(REVIEW_DEFAULTS)).toBe(MAX_DIFF_CHARS)
  expect(deepMaxDiff(reviewSettings({ deep_max_diff_chars: 200_000 }))).toBe(200_000)
  expect(() => reviewSettings({ deep_max_diff_chars: 10 })).toThrow()
  expect(() => reviewSettings({ deep_max_diff_chars: 5_000_000 })).toThrow()
  expect(() => reviewSettings({ deep_max_diff_chars: 1.5e4 + 0.5 })).toThrow()
})

const PREVIOUS: ReviewReport = {
  summary: 'first',
  findings: [
    { id: 7, kind: 'quality', weight: 'note', file: '', title: 'style', detail: 'x' },
    {
      id: 8,
      kind: 'quality',
      weight: 'change',
      file: 'a.ts',
      line: 3,
      title: 'not asked',
      detail: 'd',
    },
    {
      id: 9,
      kind: 'verification',
      weight: 'change',
      file: 'a.test.ts',
      title: 'skipped',
      detail: '',
    },
  ],
}

it('a round reading: a sent finding resolved goes, one not resolved or not answered stays open, one not sent stays as it was', () => {
  // a person picks by number, concerns first: 1 = not asked, 2 = skipped, 3 = style; the reading
  // keeps the ids of those findings
  expect(findingIds(pickFindings(PREVIOUS, [1, 3]))).toEqual([8, 7])
  expect(findingIds(structuredClone(pickFindings(PREVIOUS, [2, 3])))).toEqual([9, 7])
  const sent = [8, 7]
  // the round reader's list: numbered in the order they were sent
  expect(sentFindingsList(PREVIOUS, sent)).toBe(
    '1. [quality] `a.ts:3` not asked: d\n2. [note] style: x',
  )
  const answer = parseRoundAnswer(
    `Done.\n\n\`\`\`json\n${JSON.stringify({
      summary: 'Partly.',
      answers: [
        { finding: 1, resolved: false, detail: 'only one of two call sites' },
        { finding: 2, resolved: true },
      ],
      findings: [{ kind: 'quality', weight: 'note', file: 'b.ts', title: 'new', detail: '' }],
    })}\n\`\`\``,
  )
  const r = roundReport(PREVIOUS, sent, answer, 'abcdef0123')
  expect(r.findings.map((f) => f.title)).toEqual(['not asked', 'skipped', 'new'])
  // each finding of the reading before keeps its id; the new one has none until it is recorded
  expect(r.findings.map((f) => f.id)).toEqual([8, 9, undefined])
  expect(r.findings[0]?.detail).toBe('d (still open after the round: only one of two call sites)')
  expect(r.round).toEqual({ from: 'abcdef0123', resolved: [PREVIOUS.findings[0]] })
  // what stays open decides the verdict: the task keeps its concerns
  expect(reviewVerdict(r)).toBe('concerns')
  expect(renderReview(r).split('\n').slice(0, 2)).toEqual([
    "second reader, this round's change since abcdef0: resolved [note] style",
    'second reader: 2 concerns, 1 note',
  ])
  // an answer that leaves a finding out: it stays open
  const silent = roundReport(PREVIOUS, [8], parseRoundAnswer(answer_({ summary: 's' })), 'f')
  expect(silent.findings.map((f) => f.title)).toEqual(['not asked', 'skipped', 'style'])
  expect(renderReview(silent).split('\n')[0]).toBe(
    "second reader, this round's change since f: none of the sent findings resolved",
  )
  // everything resolved, nothing new: no concerns left
  const all = roundReport(
    { summary: '', findings: [PREVIOUS.findings[1] as never] },
    [8],
    parseRoundAnswer(answer_({ answers: [{ finding: 1, resolved: true }] })),
    'f',
  )
  expect(reviewVerdict(all)).toBe('ok')
  // a stored round report reads back with its round
  expect(parseReview(answer_(r)).round?.resolved).toHaveLength(1)
  expect(() => parseRoundAnswer('no block')).toThrow('no JSON block')
})

it('a reordered round report keeps proofs on the right finding: they follow the id, not the place', () => {
  // the reading before, as the reader wrote it: `style` (a note) first, `skipped` third, proven
  const proof = {
    finding_id: 9,
    test: 'a.test.ts',
    test_name: 'skips',
    assertion: 'expected skip',
    state: 'proven' as const,
    outcome: 'failed' as const,
    detail: 'AssertionError: expected skip',
  }
  expect(proofLines(PREVIOUS, [proof])[2]).toBe('2. proven: [verification] `a.test.ts` skipped')
  // the round report lists the open ones concerns first, then what the round brought: `skipped`
  // is second now, and place 2 holds the new finding
  const r = roundReport(
    PREVIOUS,
    [8],
    parseRoundAnswer(
      answer_({
        answers: [{ finding: 1, resolved: true }],
        findings: [{ kind: 'quality', weight: 'change', file: 'b.ts', title: 'new', detail: '' }],
      }),
    ),
    'f',
  )
  expect(r.findings.map((f) => f.title)).toEqual(['skipped', 'style', 'new'])
  const recorded = { ...r, findings: r.findings.map((f) => ({ ...f, id: f.id ?? 10 })) }
  const lines = proofLines(recorded, [proof])
  expect(lines[0]).toBe('1. proven: [verification] `a.test.ts` skipped')
  expect(lines).toContain('2. claimed: [quality] `b.ts` new')
  // the timeline's text marks it the same way, wherever the report lists it
  const { round: _, ...full } = recorded
  expect(renderReview(full, 'second', [proof])).toContain(
    '- [verification, proven] `a.test.ts` skipped',
  )
})

it("a reader's own ids are not taken: the factory gives them", () => {
  const raw = { kind: 'quality', weight: 'change', file: 'a.ts', title: 'x', detail: '', id: 3 }
  expect(parseReview(answer_({ summary: '', findings: [raw] })).findings[0]).not.toHaveProperty(
    'id',
  )
  expect(parseRoundAnswer(answer_({ findings: [raw] })).findings[0]).not.toHaveProperty('id')
  // a reading that is not recorded numbers its findings by place, for its proofs alone
  expect(placeIds({ summary: '', findings: [raw, raw] }).findings.map((f) => f.id)).toEqual([1, 2])
})

const answer_ = (report: unknown) => `\`\`\`json\n${JSON.stringify(report)}\n\`\`\``

it('review.round_reading: on by default, set in tiller.yaml, turned on by the repository', () => {
  expect(REVIEW_DEFAULTS.round_reading).toBe(true)
  expect(reviewSettings({ round_reading: false }).round_reading).toBe(false)
  expect(() => reviewSettings({ round_reading: 'no' })).toThrow()
  const full = { ...REVIEW_DEFAULTS, round_reading: false }
  expect(resolveReview(full, 'review: { round_reading: true }\n').round_reading).toBe(true)
  // full readings cost more: only the operator turns round readings off
  expect(() => resolveReview(REVIEW_DEFAULTS, 'review: { round_reading: false }\n')).toThrow(
    /round_reading: false would raise/,
  )
})

it('a proving reading marks each finding proven or claimed, with what its test did', () => {
  const f = (title: string, weight: 'change' | 'note' = 'change') => ({
    kind: 'quality' as const,
    weight,
    file: 'g.ts',
    title,
    detail: '',
  })
  const r = {
    summary: '',
    findings: [
      { ...f('a note', 'note'), id: 1 },
      { ...f('through'), id: 2 },
      { ...f('passes'), id: 3 },
    ],
  }
  const proofs = [
    {
      finding_id: 2,
      test: 'g.proof.test.ts',
      test_name: 'g > through',
      assertion: 'accepted a link',
      state: 'proven' as const,
      outcome: 'failed' as const,
      detail: 'AssertionError: accepted a link',
    },
    {
      finding_id: 3,
      test: 'g.proof.test.ts',
      test_name: 'g > passes',
      assertion: 'accepted a link',
      state: 'claimed' as const,
      reason: 'passed' as const,
      outcome: 'passed' as const,
      detail: 'the test passed on the branch',
    },
  ]
  expect(renderReview(r, 'deep', proofs)).toBe(
    [
      'deep reader: 2 concerns, 1 note, 1 of 3 proven by a test',
      '',
      '- [quality, proven] `g.ts` through\n  test `g.proof.test.ts` › `g > through` fails on the branch: AssertionError: accepted a link',
      '- [quality, claimed] `g.ts` passes\n  test `g.proof.test.ts` › `g > passes` proves nothing (passed): the test passed on the branch',
      '- [note, claimed] `g.ts` a note',
    ].join('\n'),
  )
  // without proofs: as before, nothing marked
  expect(renderReview(r, 'deep')).not.toMatch(/proven|claimed/)
  expect(proofLines(r, proofs)).toEqual([
    '1. proven: [quality] `g.ts` through',
    '   test `g.proof.test.ts` › `g > through`: failed on the branch: AssertionError: accepted a link',
    '2. claimed: [quality] `g.ts` passes',
    '   test `g.proof.test.ts` › `g > passes`: passed on the branch (passed): the test passed on the branch',
    '3. claimed: [note] `g.ts` a note',
    '   no test: a claim in words',
  ])
})

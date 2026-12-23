import { expect, it } from 'vitest'
import { UserError } from '../util/errors.js'
import {
  describeSizeLimits,
  factoryOnlyError,
  gate,
  hasRecommendation,
  PreflightLimitsSchema,
  type PreflightReport,
  PreflightReportSchema,
  parsePreflight,
  recommendsAll,
  renderPreflight,
  resolveLimits,
  tolerated,
} from './preflight.js'

const defaults = PreflightLimitsSchema.parse({})
/** as a task without limits of its own is judged */
const limits = resolveLimits(defaults)
const report = (over: Partial<PreflightReport> = {}): PreflightReport =>
  PreflightReportSchema.parse({
    summary: 'Add a thing.',
    files: ['a.ts'],
    concepts: ['x'],
    ...over,
  })

it('reads the last fenced JSON block and fills the lists the gate does not count', () => {
  const text =
    'Example:\n```json\n{"summary": "example"}\n```\nMy assessment:\n```json\n{"summary": "Real", "files": ["a.go", "a_test.go"], "concepts": []}\n```\n'
  expect(parsePreflight(text)).toEqual({
    summary: 'Real',
    files: ['a.go', 'a_test.go'],
    concepts: [],
    dependencies: [],
    risks: [],
    questions: [],
    subtasks: [],
  })
  expect(() => parsePreflight('I think it is fine.')).toThrow(/no JSON block/)
  expect(() => parsePreflight('```json\n{"files": "many"}\n```')).toThrow()
  expect(() => parsePreflight('```json\n{"subtasks": [{"body": "no title"}]}\n```')).toThrow()
  expect(() => parsePreflight(undefined)).toThrow(/no JSON block/)
})

it('accepts list entries the agent structured on its own', () => {
  const r = parsePreflight(
    `\`\`\`json\n${JSON.stringify({
      concepts: [],
      files: ['a.go', { path: 'b.go', reason: 'new handler' }],
      questions: [
        { question: 'Sessions or tokens?', options: ['cookie session', 'JWT'] },
        '',
        null,
      ],
      risks: [42],
    })}\n\`\`\``,
  )
  expect(r.files).toEqual(['a.go', 'b.go — new handler'])
  expect(r.questions).toEqual(['Sessions or tokens? — cookie session; JWT'])
  expect(r.risks).toEqual(['42'])
})

it('defaults: enabled, 10 files, 3 concepts, 20 % tolerance', () => {
  expect(defaults).toEqual({
    enabled: true,
    max_files: 10,
    max_concepts: 3,
    tolerance: 0.2,
    accept_recommendations: false,
  })
})

it('tolerates a small overrun: two files over a limit of ten is not worth a split', () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.ts`)
  expect(tolerated(limits)).toEqual({ files: 12, concepts: 3 })
  expect(gate(report({ files: files(12) }), limits)).toBe('pass')
  expect(gate(report({ files: files(13) }), limits)).toBe('too_large')
  // the tolerance is a share of the limit, so it scales with it; zero switches it off
  expect(tolerated({ ...limits, max_files: 20, max_concepts: 5 })).toEqual({
    files: 24,
    concepts: 6,
  })
  expect(gate(report({ files: files(11) }), { ...limits, tolerance: 0 })).toBe('too_large')
  expect(renderPreflight(report({ files: files(12) }), 'pass', limits).split('\n')[0]).toBe(
    'Preflight passed · 12 files (limit 10, within tolerance up to 12) · 1 concepts (limit 3)',
  )
})

it('gates on the numbers; size wins over questions', () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.ts`)
  expect(gate(report(), limits)).toBe('pass')
  expect(gate(report({ files: files(10), concepts: ['a', 'b', 'c'] }), limits)).toBe('pass')
  expect(gate(report({ files: files(13) }), limits)).toBe('too_large')
  expect(gate(report({ concepts: ['a', 'b', 'c', 'd'] }), limits)).toBe('too_large')
  expect(gate(report({ questions: ['A or B?'] }), limits)).toBe('unclear')
  expect(gate(report({ files: files(13), questions: ['A or B?'] }), limits)).toBe('too_large')
  // the agent proposing a split does not block a task that fits
  expect(gate(report({ subtasks: [{ title: 'part', body: 'b' }] }), limits)).toBe('pass')
})

it('answers questions that each carry a recommendation when the setting says so; size still stops', () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.ts`)
  const accepts = { ...limits, accept_recommendations: true }
  const recommended = ['A or B? Recommended: A', 'Keep the old flag?\nRecommended: keep it']
  expect(recommended.every(hasRecommendation)).toBe(true)
  expect(recommendsAll([])).toBe(false)
  // off by default: questions stop the task
  expect(gate(report({ questions: recommended }), limits)).toBe('unclear')
  expect(gate(report({ questions: recommended }), accepts)).toBe('answered')
  // one question without a recommendation is the human's to answer
  expect(gate(report({ questions: [...recommended, 'C or D?'] }), accepts)).toBe('unclear')
  expect(gate(report(), accepts)).toBe('pass')
  // the size limits stop a task whatever the setting
  expect(gate(report({ files: files(13), questions: recommended }), accepts)).toBe('too_large')
  expect(gate(report({ concepts: ['a', 'b', 'c', 'd'], questions: recommended }), accepts)).toBe(
    'too_large',
  )
})

it('a question that only mentions the word carries no recommendation', () => {
  const accepts = { ...limits, accept_recommendations: true }
  const mentions = [
    'Keep the not-recommended legacy API or drop it?',
    'Not recommended: the old API. Keep it or drop it?',
    'Use the recommended defaults of the library, or ours?',
    'Which one do you recommend?',
    'Should the docs say what is recommended: A or B?',
  ]
  for (const q of mentions) {
    expect(hasRecommendation(q), q).toBe(false)
    expect(gate(report({ questions: [q] }), accepts), q).toBe('unclear')
  }
  // the form the prompt asks for, after the question or a separator
  for (const q of ['A or B? Recommended: A', 'A or B — Recommended: B', 'Recommended: A. A or B?'])
    expect(hasRecommendation(q), q).toBe(true)
})

it('keeps the recommendation of a question the agent structured on its own', () => {
  const r = parsePreflight(
    `\`\`\`json\n${JSON.stringify({
      files: [],
      concepts: [],
      questions: [
        { question: 'Sessions or tokens?', options: ['session', 'JWT'], recommendation: 'session' },
      ],
    })}\n\`\`\``,
  )
  expect(r.questions).toEqual(['Sessions or tokens? — session; JWT — Recommended: session'])
  expect(recommendsAll(r.questions)).toBe(true)
  // the recommendation trails whatever order the keys came in; an empty one is none
  const first = parsePreflight(
    `\`\`\`json\n${JSON.stringify({
      files: [],
      concepts: [],
      questions: [
        { recommended: 'JWT', question: 'Sessions or tokens?' },
        { question: 'Keep it?', recommendation: '' },
      ],
    })}\n\`\`\``,
  )
  expect(first.questions).toEqual(['Sessions or tokens? — Recommended: JWT', 'Keep it?'])
  expect(recommendsAll(first.questions)).toBe(false)
})

it('renders the verdict with its numbers and the next steps', () => {
  const big = report({
    files: Array.from({ length: 14 }, (_, i) => `f${i}.ts`),
    concepts: ['accounts', 'sharing'],
    risks: ['data migration'],
    subtasks: [
      { title: 'Accounts', body: 'b' },
      { title: 'Sharing', body: 'b' },
    ],
  })
  const text = renderPreflight(big, 'too_large', limits)
  expect(text.split('\n')[0]).toBe(
    'Preflight: too large for one run · 14 files (limit 10) · 2 concepts (limit 3)',
  )
  expect(text).toContain('Files:\n- f0.ts\n')
  expect(text).toContain('- f11.ts\n- … and 2 more\n\nRisks:')
  expect(
    renderPreflight({ ...big, files: [...big.files, 'f12.ts'] }, 'too_large', limits),
  ).toContain('- f11.ts\n- … and 3 more\n\nRisks:')
  expect(text).toContain('Proposed split:\n1. Accounts\n2. Sharing')
  expect(text).toContain('Next: split into these tasks')
  expect(renderPreflight(report({ questions: ['A or B?'] }), 'unclear', limits)).toContain(
    'Questions:\n1. A or B?\n\nNext: enqueue with your answers, or cancel.',
  )
  const recommended = report({ questions: ['A or B? Recommended: A'] })
  expect(renderPreflight(recommended, 'unclear', limits)).toContain(
    'Next: accept the recommendations, enqueue with your answers, or cancel.',
  )
  const answered = renderPreflight(recommended, 'answered', {
    ...resolveLimits(defaults, { accept_recommendations: true }),
  })
  expect(answered.split('\n')[0]).toBe(
    'Preflight passed: questions answered with their recommendations · 1 files (limit 10) · 1 concepts (limit 3) · limits set for this project (tiller.yaml)',
  )
  expect(answered).toContain('Questions:\n1. A or B? Recommended: A')
  expect(answered).toContain(
    'Each question is answered with its recommendation (accept_recommendations, the project in tiller.yaml). The run starts.',
  )
  expect(renderPreflight(report({ subtasks: [] }), 'too_large', limits)).toContain(
    'Next: run it as one task anyway, or cancel.',
  )
  const pass = renderPreflight(report(), 'pass', limits)
  expect(pass).not.toContain('Next:')
  expect(pass).not.toContain('Proposed split')
})

it('resolves limits per repository: repo file over project entry over default, field by field', () => {
  expect(resolveLimits(defaults)).toMatchObject({ ...defaults, source: 'default', model: null })
  expect(resolveLimits(defaults, { max_files: 15 })).toMatchObject({
    enabled: true,
    max_files: 15,
    max_concepts: 3,
    tolerance: 0.2,
    source: 'project',
  })
  // the repository sets one number: the other still comes from the project
  expect(
    resolveLimits(defaults, { max_files: 15, max_concepts: 5 }, 'preflight:\n  max_files: 25\n'),
  ).toMatchObject({
    enabled: true,
    max_files: 25,
    max_concepts: 5,
    tolerance: 0.2,
    source: 'repository',
    from: {
      enabled: 'default',
      max_files: 'repository',
      max_concepts: 'project',
      tolerance: 'default',
    },
  })
  // tolerance is set per level like the limits
  expect(resolveLimits(defaults, { tolerance: 0.5 }, 'preflight: { tolerance: 0 }').tolerance).toBe(
    0,
  )
  expect(resolveLimits(defaults, { tolerance: 0.5 }).tolerance).toBe(0.5)
  expect(resolveLimits(defaults, undefined, 'preflight: { enabled: false }').enabled).toBe(false)
  // tiller.yaml lets recommendations answer the questions: for all, or for one project
  expect(resolveLimits(defaults, { accept_recommendations: true })).toMatchObject({
    accept_recommendations: true,
    from: { accept_recommendations: 'project' },
  })
  expect(
    resolveLimits({ ...defaults, accept_recommendations: true }, undefined, 'preflight: {}'),
  ).toMatchObject({ accept_recommendations: true, from: { accept_recommendations: 'default' } })
  // a file without a preflight section, or an empty one, changes nothing
  expect(resolveLimits(defaults, { max_files: 15 }, 'other: 1\n').source).toBe('project')
  expect(resolveLimits(defaults, undefined, '').source).toBe('default')
})

it('resolves size limits: repository > project > model > factory.preflight, field by field', () => {
  const opus = {
    name: 'claude-opus-5-5',
    limits: { max_files: 20, max_concepts: 5, max_turns: 200 },
  }
  // the model's entry over factory.preflight
  expect(resolveLimits(defaults, undefined, undefined, opus)).toEqual({
    enabled: true,
    max_files: 20,
    max_concepts: 5,
    tolerance: 0.2,
    accept_recommendations: false,
    source: 'model',
    model: 'claude-opus-5-5',
    from: {
      enabled: 'default',
      max_files: 'model',
      max_concepts: 'model',
      tolerance: 'default',
      accept_recommendations: 'default',
    },
  })
  // the project's entry over the model's; what it leaves out still comes from the model
  expect(resolveLimits(defaults, { max_files: 12 }, undefined, opus)).toMatchObject({
    max_files: 12,
    max_concepts: 5,
    source: 'project',
    from: { max_files: 'project', max_concepts: 'model' },
  })
  // the repository's own file over everything
  expect(
    resolveLimits(defaults, { max_files: 12 }, 'preflight: { max_concepts: 2 }', opus),
  ).toMatchObject({
    max_files: 12,
    max_concepts: 2,
    source: 'repository',
    from: { max_files: 'project', max_concepts: 'repository' },
  })
  // a model without an entry (or one with run limits only) keeps today's behaviour
  for (const model of [{ name: 'local-7b' }, { name: 'm', limits: { max_turns: 60 } }])
    expect(resolveLimits(defaults, undefined, undefined, model)).toMatchObject({
      ...defaults,
      source: 'default',
      model: model.name,
    })
})

it("a repository cannot switch off the human gate: accept_recommendations is the factory's", () => {
  for (const value of ['true', 'false'])
    expect(() =>
      resolveLimits(
        { ...defaults, accept_recommendations: true },
        undefined,
        `preflight:\n  max_files: 20\n  accept_recommendations: ${value}\n`,
      ),
    ).toThrow(
      ".factory/factory.yaml: preflight.accept_recommendations is a setting of the factory's tiller.yaml only (factory.preflight, or preflight: of the repository's entry in factory.projects); a repository cannot set it",
    )
  // the limits next to it stay the repository's to set
  expect(resolveLimits(defaults, undefined, 'preflight: { max_files: 20 }').max_files).toBe(20)
})

it('an empty preflight: in the repository file sets nothing, as review: does', () => {
  for (const file of ['preflight:\n', 'preflight:\nreview:\n', 'preflight: null\n', ''])
    expect(resolveLimits(defaults, { max_files: 15 }, file)).toMatchObject({
      max_files: 15,
      source: 'project',
      from: { max_files: 'project', max_concepts: 'default' },
    })
  expect(resolveLimits(defaults, undefined, 'preflight:\n').source).toBe('default')
})

it('the factory-only keys of preflight: and review: are refused in one wording, naming each key and where tiller.yaml sets it', () => {
  expect(
    factoryOnlyError('preflight', ['accept_recommendations'], 'factory.preflight').message,
  ).toBe(
    ".factory/factory.yaml: preflight.accept_recommendations is a setting of the factory's tiller.yaml only (factory.preflight); a repository cannot set it",
  )
  expect(factoryOnlyError('review', ['prove', 'budget_usd'], 'factory.review').message).toBe(
    ".factory/factory.yaml: review.prove, review.budget_usd are settings of the factory's tiller.yaml only (factory.review); a repository cannot set them",
  )
  expect(factoryOnlyError('review', ['prove'], 'factory.review')).toBeInstanceOf(UserError)
})

it('a broken repository config is an error that names the file, not a silent default', () => {
  expect(() => resolveLimits(defaults, undefined, 'preflight:\n  max_fiels: 25\n')).toThrow(
    /^\.factory\/factory\.yaml: /,
  )
  expect(() => resolveLimits(defaults, undefined, 'preflight: { max_files: 0 }')).toThrow(
    /\.factory\/factory\.yaml/,
  )
  expect(() => resolveLimits(defaults, undefined, 'preflight: [')).toThrow(
    /\.factory\/factory\.yaml/,
  )
})

it('says where non-default limits came from', () => {
  const r = report({ questions: ['A or B?'] })
  expect(
    renderPreflight(r, 'unclear', { ...limits, max_files: 25, source: 'repository' }),
  ).toContain(
    '1 files (limit 25) · 1 concepts (limit 3) · limits set by the repository (.factory/factory.yaml)',
  )
  expect(
    renderPreflight(r, 'unclear', { ...limits, source: 'default' }).split('\n')[0],
  ).not.toContain('limits set')
})

it("says which model's limits the size was judged by", () => {
  const r = report({ files: Array.from({ length: 15 }, (_, i) => `f${i}.ts`) })
  const opus = resolveLimits(defaults, undefined, undefined, {
    name: 'claude-opus-5-5',
    limits: { max_files: 20 },
  })
  expect(renderPreflight(r, gate(r, opus), opus).split('\n')[0]).toBe(
    'Preflight passed · 15 files (limit 20) · 1 concepts (limit 3) · limits of claude-opus-5-5 (factory.model_limits)',
  )
  // the repository's limit wins over the model's: only what the model set is said to be its
  const mixed = resolveLimits(defaults, undefined, 'preflight: { max_files: 30 }', {
    name: 'claude-opus-5-5',
    limits: { max_files: 20, max_concepts: 5 },
  })
  expect(renderPreflight(r, 'pass', mixed).split('\n')[0]).toContain(
    'limits set by the repository (.factory/factory.yaml) · limits of claude-opus-5-5',
  )
  // no entry for the model: nothing said, as before
  const none = resolveLimits(defaults, undefined, undefined, { name: 'local-7b' })
  expect(renderPreflight(report(), 'pass', none).split('\n')[0]).not.toContain('limits')
  expect(describeSizeLimits(opus)).toBe(
    '20 files (model claude-opus-5-5) · 3 concepts (default) · tolerance 0.2 (default) · judged for claude-opus-5-5',
  )
  // no model known, as in the records of older builds after the migration
  expect(describeSizeLimits(limits)).toBe(
    '10 files (default) · 3 concepts (default) · tolerance 0.2 (default)',
  )
  expect(describeSizeLimits(resolveLimits(defaults, { accept_recommendations: true }))).toBe(
    '10 files (default) · 3 concepts (default) · tolerance 0.2 (default) · accepts recommendations (project)',
  )
})

it('warns up front when the change is expected to touch GitHub workflows', () => {
  const touches = renderPreflight(
    report({ files: ['src/a.ts', '.github/workflows/release.yml — add the k8s job'] }),
    'pass',
    limits,
  )
  expect(touches).toContain('Workflows: the change is expected to touch .github/workflows/')
  expect(touches).toContain('.github/workflows/release.yml — add the k8s job')
  expect(touches).toContain('Workflows permission')
  expect(touches).toContain('tiller task diff')
  expect(
    renderPreflight(report({ files: ['.github/dependabot.yml'] }), 'pass', limits),
  ).not.toContain('Workflows:')
})

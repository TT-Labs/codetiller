import { expect, it } from 'vitest'
import { parse } from 'yaml'
import { DEFAULT_IMAGE, LOCAL_IMAGE } from '../sandbox/image.js'
import { cutShort, isCut, repoSandbox, sandboxYaml, testUnit, unstableTests } from './onboard.js'

const sandbox = {
  toolchains: [{ lockfile: 'pnpm-lock.yaml', setup: 'pnpm install', test: 'pnpm test' }],
  parser: 'vitest-json',
}

it('proposes no image when it is the factory own, so an upgraded factory runs its own', () => {
  for (const image of [DEFAULT_IMAGE, LOCAL_IMAGE, 'ghcr.io/tt-labs/codetiller-base:0.1.2']) {
    const profile = repoSandbox(JSON.stringify({ sandbox: { ...sandbox, image } }))
    if (!profile) throw new Error('no profile')
    const yaml = sandboxYaml(profile)
    expect(parse(yaml).sandbox.image).toBeUndefined()
    // committed as proposed, it runs in this factory's image
    expect(repoSandbox(yaml)?.image).toBe(DEFAULT_IMAGE)
  }
})

it("keeps an image of the repository's own", () => {
  const profile = repoSandbox(JSON.stringify({ sandbox: { ...sandbox, image: 'acme/ci:3' } }))
  if (!profile) throw new Error('no profile')
  expect(parse(sandboxYaml(profile)).sandbox.image).toBe('acme/ci:3')
})

it('runs a repository without image in the factory sandbox image', () => {
  expect(repoSandbox(JSON.stringify({ sandbox }))?.image).toBe(DEFAULT_IMAGE)
})

it('treats an empty image like a missing one', () => {
  expect(
    repoSandbox(
      'sandbox:\n  image:\n  parser: vitest-json\n  toolchains:\n    - lockfile: pnpm-lock.yaml\n      setup: pnpm install\n      test: pnpm test\n',
    )?.image,
  ).toBe(DEFAULT_IMAGE)
})

it('runs a committed factory image of an earlier release in the image of this one', () => {
  for (const image of [LOCAL_IMAGE, 'ghcr.io/tt-labs/codetiller-base:0.1.2'])
    expect(repoSandbox(JSON.stringify({ sandbox: { ...sandbox, image } }))?.image).toBe(
      DEFAULT_IMAGE,
    )
})

it('finds the tests that passed in one run and failed in the other', () => {
  const run = (cases: Record<string, boolean>) =>
    Object.entries(cases).map(([id, passed]) => ({ id, passed }))
  expect(
    unstableTests(
      run({ steady: true, broken: false, flips: true, back: false }),
      run({ steady: true, broken: false, flips: false, back: true }),
    ),
  ).toEqual([
    { id: 'back', outcomes: ['fail', 'pass'] },
    { id: 'flips', outcomes: ['pass', 'fail'] },
  ])
  // reported by one run only: cut off (a panic, a crash), not compared
  expect(unstableTests(run({ gone: true, both: true }), run({ new: false, both: true }))).toEqual(
    [],
  )
  // a test reported twice in a run failed when one of them did
  expect(
    unstableTests(
      [
        { id: 't', passed: true },
        { id: 't', passed: false },
      ],
      [{ id: 't', passed: false }],
    ),
  ).toEqual([])
})

it('leaves out the ids parsers make up for a package or a file that failed as a whole', () => {
  const first = [
    { id: 'm/cart > (package)', passed: true },
    { id: 'a.test.ts > (file)', passed: true },
    { id: 'm/cart > TestTotal', passed: true },
  ]
  const second = first.map((c) => ({ ...c, passed: false }))
  expect(unstableTests(first, second)).toEqual([
    { id: 'm/cart > TestTotal', outcomes: ['pass', 'fail'] },
  ])
})

it('names the files and packages a run did not get through', () => {
  expect(
    cutShort([
      { id: 'm/cart > (package)', passed: false },
      { id: 'm/shop > (package)', passed: true },
      { id: 'a.test.ts > (file)', passed: false },
      { id: 'b.test.ts > adds', passed: false },
    ]),
  ).toEqual(new Set(['m/cart', 'a.test.ts']))
  expect(testUnit('a.test.ts > suite > adds')).toBe('a.test.ts')
})

it('a JUnit case that errored outside a test (a pytest collection error) cuts its module short', () => {
  // pytest names the module alone, or after the report's suite name
  for (const id of ['tests.test_cart', 'pytest > tests.test_cart']) {
    const cut = cutShort([
      { id, passed: false, errored: true },
      { id: 'tests.test_shop > test_x', passed: false },
    ])
    expect(isCut('tests.test_cart > test_total', cut)).toBe(true)
    expect(isCut('tests.test_cart.TestCart > test_total', cut)).toBe(true)
    expect(isCut('tests.test_cart_extra > test_total', cut)).toBe(false)
    expect(isCut('tests.test_shop > test_x', cut)).toBe(false)
  }
  // a setup error of one test: its class
  const setup = cutShort([{ id: 'tests.test_a.TestA > test_x', passed: false, errored: true }])
  expect(isCut('tests.test_a.TestA > test_y', setup)).toBe(true)
  expect(isCut('tests.test_a > test_z', setup)).toBe(false)
  expect(isCut('m/cart > TestTotal', cutShort([{ id: 'm/cart > (package)', passed: false }]))).toBe(
    true,
  )
  expect(isCut('a > x', undefined)).toBe(false)
})

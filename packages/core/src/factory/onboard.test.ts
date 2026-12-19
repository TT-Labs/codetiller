import { expect, it } from 'vitest'
import { parse } from 'yaml'
import { DEFAULT_IMAGE, LOCAL_IMAGE } from '../sandbox/image.js'
import { repoSandbox, sandboxYaml, unstableTests } from './onboard.js'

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

it('finds the tests whose outcome differs between two runs, one reported by one run only too', () => {
  const run = (cases: Record<string, boolean>) =>
    Object.entries(cases).map(([id, passed]) => ({ id, passed }))
  expect(
    unstableTests(
      run({ steady: true, broken: false, flips: true, gone: true }),
      run({ steady: true, broken: false, flips: false, new: false }),
    ),
  ).toEqual([
    { id: 'flips', outcomes: ['pass', 'fail'] },
    { id: 'gone', outcomes: ['pass', 'absent'] },
    { id: 'new', outcomes: ['absent', 'fail'] },
  ])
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

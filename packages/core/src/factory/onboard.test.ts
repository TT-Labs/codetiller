import { expect, it } from 'vitest'
import { parse } from 'yaml'
import { DEFAULT_IMAGE, LOCAL_IMAGE } from './detect.js'
import { repoSandbox, sandboxYaml } from './onboard.js'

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

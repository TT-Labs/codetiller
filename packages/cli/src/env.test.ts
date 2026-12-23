import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UserError } from '@codetiller/core'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadFactoryConfig, loadPrices } from './env.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tiller-env-'))
  vi.spyOn(process, 'cwd').mockReturnValue(dir)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

/** what reading tiller.yaml with this content throws */
const refused = async (yaml: string, load: () => unknown = loadFactoryConfig) => {
  await writeFile(join(dir, 'tiller.yaml'), yaml)
  try {
    load()
  } catch (e) {
    return e
  }
  throw new Error('tiller.yaml was taken')
}

it('a tiller.yaml that is wrong is a one-line error naming the key, not a stack', async () => {
  for (const [yaml, message, load] of [
    ['factory:\n  projects:\n    - repo: 7\n', /^tiller\.yaml factory\.projects: 0\.repo: /],
    ['factory:\n  preflight:\n    enabled: maybe\n', /^tiller\.yaml factory\.preflight: enabled: /],
    ['factory:\n  skills: review@1\n', /^tiller\.yaml factory\.skills must be a list of strings$/],
    ['factory:\n  projects: [\n', /^tiller\.yaml: /],
    ['prices:\n  some-model: cheap\n', /^tiller\.yaml prices: some-model: /, loadPrices],
  ] as const) {
    const e = await refused(yaml, load)
    expect(e).toBeInstanceOf(UserError)
    expect((e as Error).message).toMatch(message)
  }
})

it('without a tiller.yaml the defaults apply', () => {
  expect(loadFactoryConfig()).toMatchObject({ projects: [], ci: { fix: 'ask', max_attempts: 2 } })
})

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { parse } from 'yaml'
import { register } from './dataset.js'

// what the hidden tests say needs containers; what the command does with it is tested here
vi.mock('@codetiller/core', async (original) => ({
  ...(await original<typeof import('@codetiller/core')>()),
  inferFailToPass: async (draft: { id: string }) => ({
    id: draft.id,
    ok: true,
    fail_to_pass: ['a.test.ts > works'],
  }),
}))

afterEach(() => vi.restoreAllMocks())

it('infer on a fresh dataset, with drafts and no tasks/ yet, writes its first task', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tiller-dataset-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  await writeFile(
    join(dir, 'profile.yaml'),
    'image: img\ntoolchains:\n  - { lockfile: l, setup: s, test: t }\nparser: vitest-json\n',
  )
  // as `dataset mine` leaves it
  await mkdir(join(dir, 'drafts'))
  await writeFile(
    join(dir, 'drafts', 'x-1.yaml'),
    'id: x-1\nrepo: o/r\npr: 7\nflags: []\nsource_files: [a.ts]\nhidden_tests: [a.test.ts]\n',
  )
  const p = new Command('tiller').exitOverride()
  register(p)
  await p.parseAsync(['dataset', 'infer', dir], { from: 'user' })
  expect(await readdir(join(dir, 'tasks'))).toEqual(['x-1.yaml'])
  expect(parse(await readFile(join(dir, 'tasks', 'x-1.yaml'), 'utf8'))).toMatchObject({
    id: 'x-1',
    fail_to_pass: ['a.test.ts > works'],
    pass_to_pass: 'suite',
  })
})

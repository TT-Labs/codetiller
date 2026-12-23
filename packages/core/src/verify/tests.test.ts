import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { type Parser, RepoProfileSchema } from '../profile/profile.js'
import type { DepsMount } from '../sandbox/deps.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { pipeAt } from '../util/pipe.testing.js'
import { MAX_REPORT, runTests } from './tests.js'

const passing = JSON.stringify({
  testResults: [
    {
      name: '/workspace/a.test.ts',
      assertionResults: [{ ancestorTitles: ['s'], title: 't', status: 'passed' }],
    },
  ],
})
const cases = [{ id: 'a.test.ts > s > t', passed: true }]

/** Run the tests with a sandbox in which the tested code does `write` in the report's directory. */
async function run(write: (out: string, root: string) => void, parser: Parser = 'vitest-json') {
  const root = mkdtempSync(join(tmpdir(), 'tiller-tests-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const sandbox: Sandbox = {
    exec: async (req) => {
      write(req.mounts?.find((m) => m.container === '/tiller-out')?.host as string, root)
      return { exitCode: 0, timedOut: false, stdout: 'out', stderr: 'err', duration_s: 0 }
    },
  }
  const toolchain = { lockfile: 'l', setup: 's', test: 'run {{files}} > {{out}}' }
  const profile = RepoProfileSchema.parse({ image: 'i', toolchains: [toolchain], parser })
  const deps = {
    toolchain: profile.toolchains[0],
    volumes: [],
    scratch: [],
  } as unknown as DepsMount
  const result = await runTests(sandbox, profile, join(root, 'work', 'ws'), [], { deps })
  return { ...result, root, left: readdirSync(join(root, 'out')) }
}

it('reads the report of each parser and removes its directory', async () => {
  const reports: [Parser, string, unknown][] = [
    ['vitest-json', passing, cases],
    [
      'go-test-json',
      '{"Action":"pass","Package":"m/p","Test":"TestA"}\n',
      [{ id: 'm/p > TestA', passed: true }],
    ],
    [
      'junit-xml',
      '<testsuite name="s"><testcase classname="c" name="t"/></testsuite>',
      [{ id: 'c > t', passed: true }],
    ],
  ]
  for (const [parser, text, expected] of reports) {
    const r = await run((out) => writeFileSync(join(out, 'report.json'), text), parser)
    expect(r.cases).toEqual(expected)
    expect(r.exec.stderr).toBe('err')
    expect(r.left).toEqual([])
  }
})

it('no report and an empty one are no report', async () => {
  for (const write of [() => {}, (out: string) => writeFileSync(join(out, 'report.json'), '')]) {
    const r = await run(write)
    expect(r.cases).toBeNull()
    expect(r.exec.stderr).toBe('err')
  }
})

it('a pipe in place of the report is not waited on', async () => {
  const r = await run((out) => pipeAt(join(out, 'report.json')))
  expect(r.cases).toBeNull()
  expect(r.exec.stderr).toBe(
    'err\n[tiller: the test report was not read: it is not a regular file]',
  )
  expect(r.left).toEqual([])
})

it('a link in place of the report is not followed, and its target stays', async () => {
  const r = await run((out, root) => {
    writeFileSync(join(root, 'outside.json'), passing)
    symlinkSync(join(root, 'outside.json'), join(out, 'report.json'))
  })
  expect(r.cases).toBeNull()
  expect(r.exec.stderr).toContain('it is a link')
  expect(r.left).toEqual([])
  expect(readFileSync(join(r.root, 'outside.json'), 'utf8')).toBe(passing)
  const device = await run((out) => symlinkSync('/dev/zero', join(out, 'report.json')))
  expect(device.cases).toBeNull()
  expect(device.exec.stderr).toContain('it is a link')
})

it('a directory in place of the report is no report', async () => {
  const r = await run((out) => mkdirSync(join(out, 'report.json', 'x'), { recursive: true }))
  expect(r.cases).toBeNull()
  expect(r.exec.stderr).toContain('it is not a regular file')
  expect(r.left).toEqual([])
})

it('a report over the limit is no report, not its first part', async () => {
  // go's report is read line by line: a part of it would parse
  const r = await run((out) => {
    const report = join(out, 'report.json')
    writeFileSync(report, '{"Action":"pass","Package":"m/p","Test":"TestA"}\n')
    truncateSync(report, MAX_REPORT + 1)
  }, 'go-test-json')
  expect(r.cases).toBeNull()
  expect(r.exec.stderr).toContain(`it is larger than ${MAX_REPORT} bytes`)
  expect(r.left).toEqual([])
})

it('links beside the report are removed, not followed', async () => {
  const r = await run((out, root) => {
    mkdirSync(join(root, 'kept'))
    writeFileSync(join(root, 'kept', 'f'), 'x')
    symlinkSync(join(root, 'kept'), join(out, 'dir'))
    writeFileSync(join(out, 'report.json'), passing)
  })
  expect(r.cases).toEqual(cases)
  expect(r.left).toEqual([])
  expect(existsSync(join(r.root, 'kept', 'f'))).toBe(true)
})

// root may remove everything: there is nothing to see
it.skipIf(process.getuid?.() === 0)(
  'what cannot be removed does not take the result with it',
  async () => {
    const r = await run((out) => {
      writeFileSync(join(out, 'report.json'), passing)
      const locked = join(out, 'locked')
      mkdirSync(locked)
      writeFileSync(join(locked, 'f'), 'x')
      // as a directory another user made
      chmodSync(locked, 0o000)
      onTestFinished(() => chmodSync(locked, 0o700))
    })
    expect(r.cases).toEqual(cases)
    expect(r.left).toHaveLength(1)
    expect(r.exec.stderr).toContain(`[tiller: out/${r.left[0]} could not be removed (`)
  },
)

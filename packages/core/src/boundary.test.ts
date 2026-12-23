import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import * as core from './index.js'

const PACKAGE = fileURLToPath(new URL('..', import.meta.url))
const read = (path: string) => readFileSync(join(PACKAGE, path), 'utf8')

/** names `index.ts` exports, types among them, without its comments */
const exported = () =>
  new Set(
    read('src/index.ts')
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
      .replace(/from '[^']*'/g, '')
      .match(/\b[A-Za-z_]\w*\b/g),
  )

it('the index exports no storage class, and no type only this package names', () => {
  const names = exported()
  // the text is read as it should be: a value and a type that are there
  expect([names.has('createFactory'), names.has('TaskItem')]).toEqual([true, true])
  const internal = [
    'WorkItems',
    'Analysis',
    'Actor',
    'AgentSignal',
    'Via',
    'WorkEventKind',
    'OverlapMode',
    'PreflightVerdict',
    'ResolvedLimits',
    'ClaimReason',
    'ProofOutcome',
    'ProofState',
    'PrSyncState',
    'FindingOutcome',
    'LoopStop',
    'RoundState',
    'Reader',
    'ReviewScope',
    'ReviewVerdict',
  ]
  expect(internal.filter((n) => names.has(n))).toEqual([])
  // a type outside this package: `createFactory` makes one
  expect(read('src/index.ts')).toMatch(/\btype Factory\b/)
  expect(core).not.toHaveProperty('Factory')
})

it('what is built has no test helper, and `./testing` is there for the source only', () => {
  const { exports } = JSON.parse(read('package.json')) as { exports: Record<string, unknown> }
  expect(exports['./testing']).toEqual({ source: './src/index.testing.ts' })
  // as an installation resolves it: without the `source` condition there is no such entry
  const r = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "import.meta.resolve('@codetiller/core/testing')"],
    { cwd: join(PACKAGE, '..', 'server'), encoding: 'utf8' },
  )
  expect(r.stderr).toContain('ERR_PACKAGE_PATH_NOT_EXPORTED')

  // the package built as `pnpm build` builds it, somewhere else
  const dist = mkdtempSync(join(tmpdir(), 'tiller-dist-'))
  try {
    const tsc = join(PACKAGE, '..', '..', 'node_modules', '.bin', 'tsc')
    execFileSync(tsc, ['-p', join(PACKAGE, 'tsconfig.json'), '--outDir', dist], { stdio: 'pipe' })
    const files = readdirSync(dist, { recursive: true, encoding: 'utf8' })
    expect(files).toContain('index.js')
    expect(files.filter((f) => /\.(testing|test)\./.test(f))).toEqual([])
  } finally {
    rmSync(dist, { recursive: true, force: true })
  }
}, 120_000)

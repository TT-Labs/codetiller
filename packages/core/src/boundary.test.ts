import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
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

/** the TypeScript of `dir` and below, without what is installed or built */
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory())
      return ['node_modules', 'dist'].includes(e.name) ? [] : sources(join(dir, e.name))
    return /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []
  })

// anywhere else it would typecheck and pass the tests, by the `source` condition, and fail when
// the built CLI starts
it('only `*.test.ts` files import `@codetiller/core/testing`', () => {
  const packages = join(PACKAGE, '..')
  const importing = sources(packages)
    .filter((f) => /['"]@codetiller\/core\/testing['"]/.test(readFileSync(f, 'utf8')))
    .map((f) => relative(packages, f))
  // the files are read as they should be: one that does is found
  expect(importing).toContain(join('server', 'src', 'app.test.ts'))
  expect(importing.filter((f) => !f.endsWith('.test.ts'))).toEqual([])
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

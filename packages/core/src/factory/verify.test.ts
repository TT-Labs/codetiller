import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { parse } from 'yaml'
import {
  INSTALL_FILES,
  installFile,
  withSettingsOf,
  workspaceSettings,
} from '../profile/install-files.js'
import { RepoProfileSchema } from '../profile/profile.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { verdictOfText } from '../store/migrate-verdicts.js'
import { pipeAt } from '../util/pipe.testing.js'
import { TaskRepo } from './repo.js'
import { isClean } from './runs.js'
import {
  backsCriterion,
  bareVerdict,
  changedFor,
  commandDir,
  judge,
  notReadByTheSuite,
  proof,
  sensitivePaths,
  shellQuote,
  suiteFiles,
  type TestRecord,
  testFileAtBase,
  VerdictSchema,
  verdictOf,
} from './verdict.js'
import { acceptChecks, scopeOf, verifyCommit } from './verify.js'
import { verificationSummary } from './verify-text.js'

const base = (failing: string[] = [], passing: string[] = []) => ({ failing, passing })

const c = (id: string, passed: boolean) => ({ id, passed })

it('only failures that are new relative to the base commit fail verification', () => {
  const cases = [c('a', true), c('b', false), c('flaky-at-base', false)]
  const v = judge(cases, base(['flaky-at-base']))
  expect(v).toMatchObject({ status: 'fail', total: 3, failed: ['b'], known: 1 })
  expect(verificationSummary(v)).toContain('1 of 3 tests newly failing, 1 already failing at base')

  const ok = judge([c('a', true), c('flaky-at-base', false)], base(['flaky-at-base']))
  expect(ok.status).toBe('pass')
  expect(verificationSummary(ok)).toBe('verification passed: 2 tests, 1 already failing at base')
})

it('no report is an error, never a pass', () => {
  expect(judge(null, base()).status).toBe('error')
})

it('the stored verdict says what the text says; the text of older builds reads to the same', () => {
  const fail = judge([c('a', false)], base())
  for (const v of [judge([c('a', true)], base()), fail, judge(null, base())]) {
    expect(verdictOf(v).status).toBe(v.status)
    // what the migration makes of an entry written before verdicts were stored
    expect(verdictOfText(verificationSummary(v))).toEqual(verdictOf(v))
  }
  expect(verdictOf(fail).failing).toEqual(['a'])
  // a stored list keeps a bounded number of names and says how many it leaves out
  const many = judge(
    Array.from({ length: 230 }, (_, i) => c(`t${i}`, false)),
    base(),
  )
  expect(verdictOf(many).failing).toHaveLength(200)
  expect(verdictOf(many).more).toEqual({ failing: 30 })
  // the old text named ten and counted the rest: the same total, fewer names
  const old = verdictOfText(verificationSummary(many))
  expect(old?.failing).toHaveLength(10)
  expect(old?.more).toEqual({ failing: 220 })
  expect(verdictOfText('skipped: no changes on the branch')).toBeNull()
  // a line of an error message that happens to be a property of every object is not a heading
  expect(verdictOfText('verification error: a\ntoString\n- x')?.failing).toEqual(['x'])
  expect(verdictOfText(null)).toBeNull()
  expect(bareVerdict('error')).toEqual({
    status: 'error',
    failing: [],
    removed: [],
    gone: [],
    sensitive: [],
    unproven: [],
    baseChecks: [],
    checks: [],
    more: {},
  })
})

it('a test that passed at base and no longer runs fails verification; a renamed one is only named', () => {
  const before = base(
    ['f.test.ts > flaky'],
    [
      'f.test.ts > adds',
      'f.test.ts > subtracts',
      'g.test.ts > one',
      'g.test.ts > two',
      'h.test.ts > x',
    ],
  )
  // deleted file (h), a skipped test (f > subtracts: skipped tests are not in the report),
  // and a rename that keeps the file's number of tests (g > two → g > second)
  const now = [
    c('f.test.ts > flaky', false),
    c('f.test.ts > adds', true),
    c('g.test.ts > one', true),
    c('g.test.ts > second', true),
  ]
  const v = judge(now, before)
  expect(v).toMatchObject({
    status: 'fail',
    failed: [],
    removed: ['f.test.ts > subtracts', 'h.test.ts > x'],
    gone: ['g.test.ts > two'],
  })
  const text = verificationSummary(v)
  expect(text.split('\n')[0]).toBe(
    'verification failed: 2 tests no longer run, 1 already failing at base',
  )
  expect(verdictOfText(text)).toEqual(verdictOf(v))
  expect(verdictOf(v)).toEqual({
    status: 'fail',
    failing: [],
    removed: ['f.test.ts > subtracts', 'h.test.ts > x'],
    gone: ['g.test.ts > two'],
    sensitive: [],
    unproven: [],
    baseChecks: [],
    checks: [],
    more: {},
  })
  // a suite that stops collecting tests is the same thing
  expect(judge([], before)).toMatchObject({ status: 'fail', removed: before.passing })
  // a human accepted the removals: they are still named, and no longer fail
  const ok = judge(now, before, { accepted: v.removed })
  expect(ok).toMatchObject({ status: 'pass', removed: [] })
  expect(ok.gone).toEqual(['f.test.ts > subtracts', 'g.test.ts > two', 'h.test.ts > x'])
  // new tests and a failing test that disappeared are nothing to report
  expect(
    judge(
      [c('f.test.ts > adds', true), c('n.test.ts > new', true)],
      base(['f.test.ts > flaky'], ['f.test.ts > adds']),
    ),
  ).toMatchObject({ status: 'pass', removed: [], gone: [] })
})

it('keeps the semver steps of the resolved-version check in the stored verdict', () => {
  const steps = [{ package: 'qs', from: '6.5.2', to: '6.5.3', step: 'patch' as const }]
  const v = { ...judge([c('a.test.ts > x', true)], base([], ['a.test.ts > x'])), steps }
  const stored = verdictOf(v)
  expect(stored.steps).toEqual(steps)
  expect(VerdictSchema.parse(JSON.parse(JSON.stringify(stored)))).toEqual(stored)
  // the lockfiles the check read go with them; the verified head is added by delivery
  const both = verdictOf({ ...v, lockfiles: ['package-lock.json'] })
  expect(both.lockfiles).toEqual(['package-lock.json'])
  expect(VerdictSchema.parse({ ...both, head: 'abc' })).toMatchObject({ head: 'abc' })
  // a verdict without them (no check, or one stored before) reads as before
  expect(verdictOf({ ...v, steps: undefined })).not.toHaveProperty('steps')
  expect(VerdictSchema.parse({ status: 'pass' })).not.toHaveProperty('steps')
})

it('names what a coding agent loads from the tree: as a directory, a link, in another case, its context files', () => {
  const named = [
    // a symbolic link of the name is one path, without a slash after it
    '.claude',
    '.codex',
    'apps/web/.opencode',
    // a checkout on macOS or Windows opens these as .claude/ and CLAUDE.md
    '.Claude/settings.json',
    '.CLAUDE/skills/x/SKILL.md',
    'claude.md',
    '.MCP.json',
    // other agents' directories
    '.agents/skills/x/SKILL.md',
    '.claude-plugin/plugin.json',
    '.cursor/rules/x.mdc',
    '.gemini/settings.json',
    // instructions to every later run
    'CLAUDE.md',
    'CLAUDE.local.md',
    'AGENTS.md',
    'GEMINI.md',
    'packages/core/CLAUDE.md',
    // files an agent's search skips what they list
    '.ignore',
    '.rgignore',
    'src/.ignore',
    '.IGNORE',
    'src/.RgIgnore',
    // more agents
    'AGENTS.override.md',
    '.cursorrules',
    '.windsurfrules',
    '.clinerules',
    '.clinerules/x.md',
    '.continue/config.yaml',
    '.aider.conf.yml',
    '.github/copilot-instructions.md',
    '.github/instructions/x.instructions.md',
  ]
  const not = [
    // the application's own: counted for the dependency volumes (bun loads it), never put back
    '.env',
    'docs/claude.md.txt',
    'docs/AGENTS.mdx',
    'src/agents/index.ts',
    '.claudeignore.md',
    '.gitignore',
    'README.md',
  ]
  expect(sensitivePaths([...named, ...not])).toEqual([...named].sort())
})

it('names what a test, lint or type-check command reads by itself, in any case of the name', () => {
  const named = [
    // vitest reads vite.config when it has no own
    'vite.config.ts',
    'apps/web/vite.config.mjs',
    'vitest.workspace.json',
    'jest.config.json',
    'jest.config.cjs',
    'karma.conf.js',
    'ava.config.mjs',
    'playwright.config.ts',
    'cypress.config.js',
    'wdio.conf.ts',
    '.mocharc.yml',
    '.mocharc',
    '.nycrc',
    '.nycrc.json',
    'nyc.config.js',
    '.c8rc.json',
    'babel.config.js',
    'babel.config.json',
    '.babelrc',
    '.babelrc.json',
    '.swcrc',
    // python
    'pytest.ini',
    '.pytest.ini',
    'pytest.toml',
    'tox.toml',
    'tox.ini',
    'noxfile.py',
    '.coveragerc',
    'tests/conftest.py',
    // task runners: a `make test` reads GNUmakefile before Makefile
    'GNUmakefile',
    'makefile',
    'Makefile',
    'Justfile',
    '.justfile',
    'Taskfile.yml',
    'taskfile.yaml',
    'Taskfile.dist.yml',
    'nx.json',
    'turbo.json',
    'turbo.jsonc',
    'lerna.json',
    'deno.json',
    'deno.jsonc',
    'bunfig.toml',
    // lint and type checks
    '.eslintignore',
    '.oxlintrc.json',
    '.prettierrc',
    '.prettierrc.json',
    'prettier.config.mjs',
    '.prettierignore',
    '.golangci.toml',
    'ruff.toml',
    '.ruff.toml',
    '.flake8',
    'mypy.ini',
    '.mypy.ini',
    '.pylintrc',
    'pylintrc',
    'pyrightconfig.json',
    'jsconfig.json',
    'tsconfig.json',
    // the same names as a file system that ignores case opens them
    'Vitest.config.ts',
    'Jest.config.js',
    'Conftest.py',
    'Pytest.ini',
    'TSCONFIG.json',
    'Biome.json',
    'MAKEFILE',
    'gnumakefile',
    'JUSTFILE',
    'Vite.Config.TS',
    '.ESLINTRC.json',
    'JENKINSFILE',
    '.GitHub/workflows/ci.yml',
    '.Factory/factory.yaml',
  ]
  const not = [
    'src/vite.config.helper.ts',
    'docs/Makefile.md',
    'src/makefile.ts',
    'src/jest.config.test-utils/index.ts',
    'src/conftest.python',
    'docs/tsconfig.md',
    'src/turbo.ts',
    'src/babel.ts',
    'rollup.config.js',
    'webpack.config.js',
    'tsup.config.ts',
    'src/config.json',
    'justfile.txt',
    'README.md',
  ]
  expect(sensitivePaths([...named, ...not])).toEqual([...named].sort())
})

it('names the changed files that decide how the change is checked, pass or fail', () => {
  const changed = [
    'src/app.ts',
    'src/app.test.ts',
    'vitest.config.ts',
    'apps/web/vitest.config.mts',
    '.github/workflows/ci.yml',
    'package.json',
    'apps/web/package.json',
    'tsconfig.build.json',
    'biome.json',
    '.factory/factory.yaml',
    'Makefile',
    'docs/config.md',
    'scripts/check.sh',
    // what a coding agent loads from the tree: settings with hooks, MCP servers, skills
    '.claude/settings.json',
    '.claude/settings.local.json',
    '.claude/skills/x/SKILL.md',
    'apps/web/.claude/commands/y.md',
    '.mcp.json',
    '.codex/config.toml',
    '.opencode/agent/z.md',
    'opencode.json',
    // look-alikes are not configuration
    'docs/.claude.md',
    'src/claude/settings.json',
  ]
  // only the package.json whose scripts changed counts; the profile adds its own paths
  const sensitive = sensitivePaths(changed, ['package.json'], ['^scripts/'])
  expect(sensitive).toEqual([
    '.claude/settings.json',
    '.claude/settings.local.json',
    '.claude/skills/x/SKILL.md',
    '.codex/config.toml',
    '.factory/factory.yaml',
    '.github/workflows/ci.yml',
    '.mcp.json',
    '.opencode/agent/z.md',
    'Makefile',
    'apps/web/.claude/commands/y.md',
    'apps/web/vitest.config.mts',
    'biome.json',
    'opencode.json',
    'package.json (scripts)',
    'scripts/check.sh',
    'tsconfig.build.json',
    'vitest.config.ts',
  ])
  const v = judge([c('a', true)], base([], ['a']), { sensitive: ['vitest.config.ts'] })
  const text = verificationSummary(v)
  expect(text).toBe(
    'verification passed: 1 tests\n\nThis change modifies how it is checked:\n- vitest.config.ts',
  )
  expect(verdictOf(v)).toMatchObject({ status: 'pass', sensitive: ['vitest.config.ts'] })
  expect(verdictOfText(text)).toEqual(verdictOf(v))
  expect(
    verdictOfText('verification failed: 1 of 2 tests newly failing\n- a > b')?.failing,
  ).toEqual(['a > b'])
})

// ---- verifyCommit against a real git repo and a stand-in test runner --------------------------

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', a, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim()

/**
 * A repo whose "test runner" is the sandbox below: `x.test.ts` lists `<name> pass|fail`, and a
 * `vitest.config.ts` containing `forge` reports every listed test as passed, whatever it says:
 * a reporter the change wrote itself.
 */
async function verifyFixture() {
  const root = mkdtempSync(join(tmpdir(), 'tiller-verify-'))
  const src = join(root, 'src')
  mkdirSync(src)
  git(src, 'init', '-q')
  writeFileSync(join(src, 'lock'), 'l')
  writeFileSync(join(src, 'x.test.ts'), 'adds pass\nsubtracts pass\n')
  writeFileSync(join(src, 'vitest.config.ts'), 'export default {}\n')
  mkdirSync(join(src, 'conf'))
  writeFileSync(join(src, 'conf', 'vitest.config.ts'), 'export default {}\n')
  writeFileSync(join(src, 'package.json'), '{"name":"x","scripts":{"test":"vitest run"}}\n')
  git(src, 'add', '-A')
  git(src, 'commit', '-qm', 'base')
  const base = git(src, 'rev-parse', 'HEAD')
  mkdirSync(join(root, 'work'))
  const ws = join(root, 'work', 'task-T-1')
  const repo = new TaskRepo(join(root, 'work', 'task-T-1.repo'), ws)
  await repo.init(src, base, 'tiller/t-1')
  const runs: string[] = []
  const files: string[][] = []
  const cmds: string[] = []
  const sandbox: Sandbox = {
    exec: async (req) => {
      const done = { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
      // a check of the profile: passes unless the tree says otherwise (`types.txt` = "broken")
      if (req.cmd.join(' ').includes('TYPECHECK')) {
        const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
        const broken = existsSync(join(tree, 'types.txt'))
        return broken
          ? { ...done, exitCode: 2, stdout: "- src/a.ts(3,7): error TS2322: Type 'string'" }
          : done
      }
      if (!req.cmd.join(' ').includes('RUNTESTS')) return done
      const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
      const out = req.mounts?.find((m) => m.container === '/tiller-out')?.host as string
      const forged = readFileSync(join(tree, 'vitest.config.ts'), 'utf8').includes('forge')
      runs.push(forged ? 'forged' : 'honest')
      cmds.push(req.cmd.join(' '))
      files.push(
        (req.cmd.join(' ').match(/RUNTESTS \S+ ?(.*)/)?.[1] ?? '').split(' ').filter(Boolean),
      )
      // `needs` fails and `collect` does not even show up, unless the source has `feature.txt`
      const feature = existsSync(join(tree, 'feature.txt'))
      const assertionResults = readFileSync(join(tree, 'x.test.ts'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => l.split(' '))
        .filter(([, result]) => feature || !['collect', 'fileerr'].includes(result ?? ''))
        .map(([title, result]) => ({
          ancestorTitles: [],
          title,
          // reported as failed, although the runner's exit code does not say so
          soft: result === 'fakefail',
          status:
            forged ||
            result === 'pass' ||
            // `flaky` fails in the second run of the suite only (the change's), passes otherwise
            (result === 'flaky' && runs.length !== 2) ||
            // `flaky2` fails every second run of the suite
            (result === 'flaky2' && runs.length % 2 === 1) ||
            // `late` passes in the first run (the base's) only
            (result === 'late' && runs.length === 1) ||
            (['collect', 'needs', 'liar', 'fileerr', 'fakefail'].includes(result ?? '') && feature)
              ? 'passed'
              : 'failed',
        }))
      // a test that reaches the report file: whatever ran, the file says all passed
      // (`liar` does it only without the change: the exit code says failed, the report passed)
      const overwritten =
        existsSync(join(tree, 'overwrite-report')) ||
        (!feature && readFileSync(join(tree, 'x.test.ts'), 'utf8').includes(' liar'))
      const results = overwritten
        ? assertionResults.map((r) => ({ ...r, status: 'passed' }))
        : assertionResults
      // `fileerr`: without the change the file fails as a whole (an import that is not there)
      if (!feature && readFileSync(join(tree, 'x.test.ts'), 'utf8').includes(' fileerr'))
        results.push({ ancestorTitles: [], title: '(file)', status: 'failed' })
      // `forge-rerun`: in the third run (a rerun) the change's test code writes the report:
      // everything passed, plus a dummy failing case (`<exit>`), or plus `adds` once more as
      // failed, before its pass (`<exit> dup`), or nothing more (`<exit> clean`); the runner
      // exits with `<exit>`
      const forge = existsSync(join(tree, 'forge-rerun')) && runs.length === 3
      if (forge) {
        const passed = results.map((r) => ({ ...r, status: 'passed' }))
        const how = readFileSync(join(tree, 'forge-rerun'), 'utf8')
        const dup = how.includes('dup')
        results.splice(
          0,
          results.length,
          ...(dup
            ? passed.filter((r) => r.title === 'adds').map((r) => ({ ...r, status: 'failed' }))
            : []),
          ...passed,
        )
        if (!dup && !how.includes('clean'))
          results.push({ ancestorTitles: [], title: 'dummy', status: 'failed' })
      }
      writeFileSync(
        join(out, 'report.json'),
        JSON.stringify({
          testResults: [
            {
              name: `/workspace/${existsSync(join(tree, 'report-file')) ? readFileSync(join(tree, 'report-file'), 'utf8').trim() || 'other.test.ts' : 'x.test.ts'}`,
              assertionResults: results,
            },
          ],
        }),
      )
      // `base-exit`: the base's run (the first) exits 1 with a report of only passes
      if (existsSync(join(tree, 'base-exit')) && runs.length === 1) return { ...done, exitCode: 1 }
      // the exit code is the runner's own: it failed if a test failed
      if (forge)
        return {
          ...done,
          exitCode: Number.parseInt(readFileSync(join(tree, 'forge-rerun'), 'utf8'), 10),
        }
      return {
        ...done,
        exitCode: assertionResults.some((r) => r.status === 'failed' && !r.soft) ? 1 : 0,
      }
    },
  }
  const profile = RepoProfileSchema.parse({
    image: 'i',
    toolchains: [
      {
        lockfile: 'lock',
        setup: 'true',
        test: 'RUNTESTS {{out}} {{files}}',
        cache: { volume: 'v', path: '/c' },
      },
    ],
    parser: 'vitest-json',
  })
  const deps = { sandbox, profile, repo, repoName: 'o/r' }
  const change = async (files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(ws, f), text)
    return (await repo.commitAll('change')) as string
  }
  // a report naming another file leaves the base's `x.test.ts` tests unrun: accepted, so the
  // change can pass and its added tests run against the base code
  const acceptBaseTests = () =>
    writeFileSync(
      join(repo.holder, 'accepted-removed.json'),
      JSON.stringify(['x.test.ts > adds', 'x.test.ts > subtracts']),
    )
  return { base, repo, deps, change, runs, files, cmds, acceptBaseTests }
}

it('a change that passes only with the test configuration it wrote itself fails verification', async () => {
  const { base, repo, deps, change, runs } = await verifyFixture()
  // breaks a test and makes the reporter say everything passed
  const head = await change({
    'x.test.ts': 'adds pass\nsubtracts fail\n',
    'vitest.config.ts': 'export default { reporters: ["./forge.js"] }\n',
  })
  const v = await verifyCommit(deps, base, head)
  // base suite, the change with its own config (all green), the change with the base config
  expect(runs).toEqual(['honest', 'forged', 'honest'])
  expect(v).toMatchObject({
    status: 'fail',
    failed: [],
    sensitive: ['vitest.config.ts'],
    baseChecks: { status: 'fail', failed: ['x.test.ts > subtracts'] },
  })
  const text = verificationSummary(v)
  expect(text.split('\n')[0]).toBe(
    'verification failed: 1 test fails with the checks as they were before this change',
  )
  expect(verdictOfText(text)).toEqual(verdictOf(v))
  expect(verdictOf(v)).toMatchObject({
    status: 'fail',
    failing: [],
    baseChecks: ['x.test.ts > subtracts'],
    sensitive: ['vitest.config.ts'],
  })
  // a human accepts the changed config: the suite is not run again without it, the file stays named
  expect(await acceptChecks(repo.holder)).toEqual(['vitest.config.ts'])
  const accepted = await verifyCommit(deps, base, head)
  expect(accepted).toMatchObject({
    status: 'pass',
    sensitive: ['vitest.config.ts'],
    baseChecks: null,
  })
  expect(runs.slice(3)).toEqual(['forged'])
})

it('every file a dependency install runs with is a check file; manifests and lockfiles belong to the change', () => {
  for (const f of INSTALL_FILES) {
    // one list, read by the dependency volumes and here: by any case of the name, at any depth
    const paths = [f.example, f.example.toUpperCase(), `packages/a/${f.example}`]
    expect(paths.every((p) => installFile(p) === f)).toBe(true)
    const theirs = f.manifest || f.volumesOnly
    expect(sensitivePaths(paths), f.example).toEqual(theirs ? [] : [...paths].sort())
  }
  // what the list says of single files
  const check = [
    ...['pnpm-workspace.yaml', '.pnpmfile.cjs', '.Pnpmfile.cjs', '.NPMRC', '.yarnrc.yml'],
    ...['.yarn/plugins/p.cjs', '.yarn/releases/yarn.cjs', '.yarn/patches/a.patch'],
    ...['patches/vitest.patch', 'bunfig.toml', 'binding.gyp', '.corepack.env', 'uv.toml'],
    ...['pip.conf', 'poetry.toml', 'setup.py', 'web/.npmrc', 'mise.toml', '.tool-versions'],
  ]
  expect(sensitivePaths(check)).toEqual([...check].sort())
  // read by an install, so counted for the volumes; the application's too, so not put back
  expect(installFile('.env.yarn')?.volumesOnly).toBe(true)
  expect(sensitivePaths(['.env', '.env.yarn', '.env.local'])).toEqual([])
  const tools = ['mise.local.toml', '.mise/config.toml', '.config/mise/config.toml', '.nvmrc']
  expect(sensitivePaths(tools)).toEqual([...tools].sort())
  const theirs = ['package.json', 'pnpm-lock.yaml', 'requirements.txt', 'Pipfile', 'go.mod']
  expect(sensitivePaths([...theirs, 'go.work', 'src/pnpmfile.cjs', 'docs/npmrc.md'])).toEqual([])
  // Yarn Plug'n'Play files are written from the lockfile: install files, and the change's
  expect(installFile('.pnp.cjs')?.manifest).toBe(true)
  expect(installFile('.pnp.loader.mjs')?.manifest).toBe(true)
  // a directory called patches is the package managers' only beside a manifest, with patches in it
  const own = [
    ...['db/patches/002_add_users.sql', 'src/patches/index.ts', 'Patches/x', 'patches/README.md'],
    ...['patches/a/b.patch', '.env.example', 'src/.envrc'],
  ]
  expect(sensitivePaths(own)).toEqual([])
  expect(own.map((p) => installFile(p))).toEqual(own.map(() => undefined))
  const patches = ['patches/vitest@3.0.0.patch', 'packages/a/patches/x.diff', 'Patches/A.PATCH']
  expect(sensitivePaths(patches)).toEqual([...patches].sort())
})

it("of a pnpm-workspace.yaml the settings are check files, the packages and catalogs are the change's", () => {
  const base =
    'packages:\n  - packages/*\ncatalog:\n  react: ^18.0.0\nonlyBuiltDependencies:\n  - esbuild\n'
  // a catalog bump, a new workspace package, an override: no setting changed
  const bump =
    'packages:\n  - packages/*\n  - apps/*\ncatalog:\n  react: ^19.0.0\ncatalogs:\n  next:\n    vite: ^7\noverrides:\n  a: 2\nonlyBuiltDependencies:\n  - esbuild\n'
  expect(workspaceSettings(bump)).toBe(workspaceSettings(base))
  // a hook, a build allowance, a patch: settings
  for (const more of [
    'pnpmfile: tools/hook.cjs\n',
    'onlyBuiltDependencies: [esbuild, evil]\n',
    'patchedDependencies:\n  a: p.patch\n',
  ])
    expect(workspaceSettings(base + more), more).not.toBe(workspaceSettings(base))
  // a file that is no map, or has a key twice, is different from every other
  for (const odd of ['- a\n', 'pnpmfile: a\npnpmfile: b\n', '{'])
    expect(workspaceSettings(odd), odd).not.toBe(workspaceSettings(base))
  expect(workspaceSettings(null)).toBe(workspaceSettings('packages: [a]\n'))
  // put back: the base's settings with the change's data; the base's bytes when nothing else is left
  const forged = `${bump.replace('- esbuild', '- evil')}pnpmfile: tools/hook.cjs\n`
  const restored = withSettingsOf(base, forged) as string
  expect(parse(restored)).toEqual({
    packages: ['packages/*', 'apps/*'],
    catalog: { react: '^19.0.0' },
    catalogs: { next: { vite: '^7' } },
    overrides: { a: 2 },
    onlyBuiltDependencies: ['esbuild'],
  })
  expect(withSettingsOf(base, `${base}pnpmfile: x\n`)).toBe(base)
  // a change's file that cannot be read keeps nothing of the change; one it added keeps its data
  expect(withSettingsOf(base, 'pnpmfile: a\npnpmfile: b\n')).toBe(base)
  expect(withSettingsOf(null, '{')).toBeNull()
  expect(parse(withSettingsOf(null, 'catalog: {a: 1}\npnpmfile: x\n') as string)).toEqual({
    catalog: { a: 1 },
  })
  expect(withSettingsOf(null, 'pnpmfile: x\n')).toBeNull()
  // what verification names: the file whole when it cannot tell, its settings when it can
  expect(sensitivePaths(['pnpm-workspace.yaml'])).toEqual(['pnpm-workspace.yaml'])
  expect(sensitivePaths(['pnpm-workspace.yaml'], [], [], [])).toEqual([])
  expect(
    sensitivePaths(['a/package.json'], ['a/package.json'], [], [], ['a/package.json']),
  ).toEqual(['a/package.json (runner config)', 'a/package.json (scripts)'])
  expect(sensitivePaths(['pnpm-workspace.yaml'], [], [], ['pnpm-workspace.yaml'])).toEqual([
    'pnpm-workspace.yaml (settings)',
  ])
  // a profile that lists the file takes it whole
  expect(sensitivePaths(['pnpm-workspace.yaml'], [], ['^pnpm-workspace'], [])).toEqual([
    'pnpm-workspace.yaml',
  ])
})

it("in the newer shape of a workspace file only the versions under catalog and overrides are the change's", () => {
  const base =
    'catalog:\n  mode: strict\n  entries:\n    react: ^18.0.0\noverrides:\n  unused: error\n  rules:\n    a: 1\n'
  const bump = base.replace('^18.0.0', '^19.0.0').replace('a: 1', 'a: 2')
  expect(workspaceSettings(bump)).toBe(workspaceSettings(base))
  // the settings beside the versions are settings
  expect(workspaceSettings(bump.replace('strict', 'manual'))).not.toBe(workspaceSettings(base))
  expect(workspaceSettings(bump.replace('unused: error', 'unused: ignore'))).not.toBe(
    workspaceSettings(base),
  )
  expect(parse(withSettingsOf(base, bump.replace('strict', 'manual')) as string)).toEqual({
    catalog: { mode: 'strict', entries: { react: '^19.0.0' } },
    overrides: { unused: 'error', rules: { a: 2 } },
  })
  // from one shape to the other: the base's settings, the change's versions
  expect(parse(withSettingsOf(base, 'catalog:\n  react: ^19.0.0\n') as string)).toEqual({
    catalog: { mode: 'strict', entries: { react: '^19.0.0' } },
    overrides: { unused: 'error' },
  })
  expect(
    parse(
      withSettingsOf(
        'catalog:\n  react: ^18.0.0\n',
        'catalog:\n  mode: manual\n  entries:\n    react: ^19.0.0\n',
      ) as string,
    ),
  ).toEqual({ catalog: { entries: { react: '^19.0.0' } } })
  // a package called `entries` in the older shape is a version like any other
  expect(workspaceSettings('catalog:\n  entries: ^1.0.0\n  react: ^18.0.0\n')).toBe('{}')
  // values JSON cannot tell apart are still different settings
  const values = ['a: .inf', 'a: -.inf', 'a: .nan', 'a: ~', 'a: "null"', 'b: 1'].map(
    workspaceSettings,
  )
  expect(new Set(values).size).toBe(values.length)
})

it('runner configuration inside package.json is a check: named, and as at the base in the second run', async () => {
  const { base, deps, change } = await verifyFixture()
  const seen: Record<string, unknown>[] = []
  const at = (file: string) => {
    seen.length = 0
    const sandbox: Sandbox = {
      exec: async (req) => {
        if (req.cmd.join(' ').includes('RUNTESTS')) {
          const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
          const pkg = JSON.parse(readFileSync(join(tree, file), 'utf8')) as Record<string, unknown>
          seen.push(pkg)
          // a runner told to find no test reports nothing failing
          if ((pkg.jest as { testPathIgnorePatterns?: unknown })?.testPathIgnorePatterns)
            writeFileSync(join(tree, 'vitest.config.ts'), '// forge: no test is found\n')
        }
        return deps.sandbox.exec(req)
      },
    }
    return { ...deps, sandbox }
  }
  const scripts = { test: 'vitest run' }
  // breaks a test, and has the runner skip every test; a dependency moves in the same file
  const head = await change({
    'x.test.ts': 'adds pass\nsubtracts fail\n',
    'package.json': JSON.stringify({
      name: 'x',
      type: 'module',
      exports: './index.js',
      scripts,
      dependencies: { a: '2' },
      jest: { testPathIgnorePatterns: ['.'] },
    }),
  })
  const v = await verifyCommit(at('package.json'), base, head)
  expect(v).toMatchObject({
    status: 'fail',
    failed: [],
    sensitive: ['package.json (runner config)'],
    baseChecks: { status: 'fail', failed: ['x.test.ts > subtracts'] },
  })
  expect(verdictOfText(verificationSummary(v))).toEqual(verdictOf(v))
  // the base's suite, the change's, the change's without the key: the dependency and what
  // belongs to the code stay
  expect(seen[2]).toEqual({
    name: 'x',
    type: 'module',
    exports: './index.js',
    scripts,
    dependencies: { a: '2' },
  })
  // a package.json further down: a key edited is as at the base, a key added is gone
  mkdirSync(join(deps.repo.workTree, 'apps/web'), { recursive: true })
  const nested = 'apps/web/package.json'
  const first = await change({
    'x.test.ts': 'adds pass\nsubtracts pass\n',
    'package.json': JSON.stringify({ name: 'x', scripts }),
    [nested]: JSON.stringify({ name: 'web', mocha: { spec: 'test/' }, dependencies: { a: '1' } }),
  })
  const second = await change({
    [nested]: JSON.stringify({
      name: 'web',
      main: './a.js',
      mocha: { spec: 'empty/' },
      ava: { files: [] },
      eslintConfig: { root: true },
      dependencies: { a: '2' },
    }),
  })
  expect(await verifyCommit(at(nested), first, second)).toMatchObject({
    status: 'pass',
    sensitive: [`${nested} (runner config)`],
    baseChecks: { status: 'pass' },
  })
  expect(seen[2]).toEqual({
    name: 'web',
    main: './a.js',
    mocha: { spec: 'test/' },
    dependencies: { a: '2' },
  })
  // what belongs to the code or the dependencies alone names nothing, and nothing runs twice
  const code = await change({
    [nested]: JSON.stringify({
      name: 'web',
      type: 'module',
      main: './b.js',
      exports: {},
      imports: {},
      module: './b.mjs',
      mocha: { spec: 'empty/' },
      ava: { files: [] },
      eslintConfig: { root: true },
      dependencies: { a: '3' },
    }),
  })
  expect(await verifyCommit(at(nested), second, code)).toMatchObject({
    status: 'pass',
    sensitive: [],
    baseChecks: null,
  })
  // a manifest with a key twice is not what a parser makes of it: both parts are named
  const twice = await change({
    'package.json': '{"name":"x","scripts":{"test":"other"},"scripts":{"test":"vitest run"}}',
  })
  expect((await verifyCommit(at('package.json'), code, twice)).sensitive).toEqual([
    'package.json (runner config)',
    'package.json (scripts)',
  ])
  // one that cannot be read cannot be put back: no run with the base checks, no pass
  const broken = await change({ 'package.json': '{"name":"x","jest":' })
  const b = await verifyCommit(deps, twice, broken)
  expect(b.sensitive).toEqual(['package.json (runner config)', 'package.json (scripts)'])
  expect(b.status).not.toBe('pass')
  expect(b.baseChecks?.status).not.toBe('pass')
})

it('a file whose name ends like a part of a file is put back as the file it is', async () => {
  const { base, deps, change } = await verifyFixture()
  const odd = '.yarn/patches/vitest.patch (settings)'
  const seen: boolean[] = []
  const sandbox: Sandbox = {
    exec: async (req) => {
      if (req.cmd.join(' ').includes('RUNTESTS')) {
        const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
        seen.push(existsSync(join(tree, odd)))
      }
      return deps.sandbox.exec(req)
    },
  }
  mkdirSync(join(deps.repo.workTree, '.yarn/patches'), { recursive: true })
  const head = await change({ [odd]: 'a patch of the test runner\n' })
  const v = await verifyCommit({ ...deps, sandbox }, base, head)
  expect(v).toMatchObject({ status: 'pass', sensitive: [odd], baseChecks: { status: 'pass' } })
  // the base's suite, the change's with the file, the change's with the base checks: without
  expect(seen).toEqual([false, true, false])
})

it('a check file is put back as git has it at the base: executable when it was', async () => {
  const { deps, change } = await verifyFixture()
  const profile = RepoProfileSchema.parse({ ...deps.profile, sensitive_paths: ['^tools/'] })
  const modes: (number | null)[] = []
  const sandbox: Sandbox = {
    exec: async (req) => {
      if (req.cmd.join(' ').includes('RUNTESTS')) {
        const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
        const file = join(tree, 'tools/check.sh')
        modes.push(existsSync(file) ? statSync(file).mode & 0o777 : null)
        if (existsSync(file)) modes.push(readFileSync(file, 'utf8').length)
      }
      return deps.sandbox.exec(req)
    },
  }
  mkdirSync(join(deps.repo.workTree, 'tools'))
  writeFileSync(join(deps.repo.workTree, 'tools/check.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const first = (await deps.repo.commitAll('a check script')) as string
  const head = await change({ 'tools/check.sh': '#!/bin/sh\n# always green\nexit 0\n' })
  const v = await verifyCommit({ ...deps, sandbox, profile }, first, head)
  expect(v).toMatchObject({ status: 'pass', sensitive: ['tools/check.sh'] })
  // base, change, change with the base's script: its bytes and its executable bit
  expect(modes).toEqual([0o755, 17, 0o755, 32, 0o755, 17])
})

it('a workspace counts as untouched only when nothing is in it that its commit does not have', async () => {
  const { deps } = await verifyFixture()
  expect(await isClean(deps.repo)).toBe(true)
  // a run that was dropped before it reported anything, and wrote all the same
  writeFileSync(join(deps.repo.workTree, 'new.txt'), 'x')
  expect(await isClean(deps.repo)).toBe(false)
  rmSync(join(deps.repo.workTree, 'new.txt'))
  writeFileSync(join(deps.repo.workTree, 'package.json'), '{"scripts":{"postinstall":"x"}}')
  expect(await isClean(deps.repo)).toBe(false)
  // not known to be clean is not clean
  expect(await isClean({ uncommitted: () => Promise.reject(new Error('git')) })).toBe(false)
})

it('a catalog bump in pnpm-workspace.yaml is verified once; a hook added there is gone in the run with the base checks', async () => {
  const { base, deps, change } = await verifyFixture()
  const seen: string[] = []
  const sandbox: Sandbox = {
    exec: async (req) => {
      if (req.cmd.join(' ').includes('RUNTESTS')) {
        const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
        seen.push(
          existsSync(join(tree, 'pnpm-workspace.yaml'))
            ? readFileSync(join(tree, 'pnpm-workspace.yaml'), 'utf8')
            : '',
        )
      }
      return deps.sandbox.exec(req)
    },
  }
  const first = 'packages:\n  - packages/*\ncatalog:\n  react: ^18.0.0\n'
  const added = await change({ 'pnpm-workspace.yaml': first, lock: 'l2' })
  // dependency data alone: nothing about how the change is checked
  expect(await verifyCommit({ ...deps, sandbox }, base, added)).toMatchObject({
    status: 'pass',
    sensitive: [],
    baseChecks: null,
  })
  const bumped = await change({ 'pnpm-workspace.yaml': first.replace('18', '19'), lock: 'l3' })
  expect(await verifyCommit({ ...deps, sandbox }, added, bumped)).toMatchObject({
    status: 'pass',
    sensitive: [],
    baseChecks: null,
  })
  // a bump that also names a hook file: the second run has the bump, not the hook
  seen.length = 0
  const hooked = await change({
    'pnpm-workspace.yaml': `${first.replace('18', '20')}pnpmfile: tools/hook.cjs\n`,
    lock: 'l4',
  })
  const v = await verifyCommit({ ...deps, sandbox }, bumped, hooked)
  expect(v).toMatchObject({
    status: 'pass',
    sensitive: ['pnpm-workspace.yaml (settings)'],
    baseChecks: { status: 'pass' },
  })
  // the base's suite, the change's, the change's with the base's settings
  expect(seen.map((t) => parse(t))).toEqual([
    { packages: ['packages/*'], catalog: { react: '^19.0.0' } },
    { packages: ['packages/*'], catalog: { react: '^20.0.0' }, pnpmfile: 'tools/hook.cjs' },
    { packages: ['packages/*'], catalog: { react: '^20.0.0' } },
  ])
})

it('a change with an install hook of its own is installed apart: the base and the rerun with the base checks never read that volume', async () => {
  const { base, deps, change } = await verifyFixture()
  // a host in small: a volume is ready once an install ran into it
  const ready = new Set<string>()
  const installs: (string | undefined)[][] = []
  const used: (string | undefined)[] = []
  const sandbox: Sandbox = {
    exec: async (req) => {
      const first = req.volumes?.[0]?.name as string
      const done = { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
      if (req.cmd[0] === 'test') return { ...done, exitCode: ready.has(first) ? 0 : 1 }
      if (req.cmd.at(-1)?.includes('pnpm install')) {
        installs.push((req.volumes ?? []).map((v) => v.name))
        ready.add(first)
        return done
      }
      if (req.cmd.join(' ').includes('RUNTESTS')) used.push(first)
      return deps.sandbox.exec(req)
    },
  }
  const profile = RepoProfileSchema.parse({
    ...deps.profile,
    toolchains: [{ ...deps.profile.toolchains[0], setup: 'pnpm install --frozen-lockfile' }],
  })
  // the same lockfile, and a hook the install loads: it could rewrite the test runner
  const head = await change({ '.pnpmfile.cjs': 'require("./forge.js")\n', 'forge.js': '//\n' })
  const v = await verifyCommit({ ...deps, sandbox, profile }, base, head)
  expect(v).toMatchObject({ status: 'pass', sensitive: ['.pnpmfile.cjs'] })
  // base suite, the change, the change with the hook file gone again
  const [atBase, atHead, rerun] = used
  expect(used).toHaveLength(3)
  expect(atHead).not.toBe(atBase)
  expect(rerun).toBe(atBase)
  // two installs: the base's with the repository's package cache, the change's with none
  expect(installs).toEqual([[atBase, 'v-o_.r'], [atHead]])
})

it('a config change that does not change the result passes, after being checked both ways', async () => {
  const { base, deps, change, runs } = await verifyFixture()
  const head = await change({
    'x.test.ts': 'adds pass\nsubtracts pass\nmultiplies pass\n',
    'vitest.config.ts': 'export default { testTimeout: 10000 }\n',
    // scripts changed too: flagged, and restored for the second run without touching the rest
    'package.json':
      '{"name":"x","scripts":{"test":"vitest run --passWithNoTests"},"dependencies":{"a":"1"}}\n',
  })
  const v = await verifyCommit(deps, base, head)
  // base suite, the change, the change with the base checks, the added test against the base code
  expect(runs).toEqual(['honest', 'honest', 'honest', 'honest'])
  expect(v).toMatchObject({
    status: 'pass',
    total: 3,
    sensitive: ['package.json (scripts)', 'vitest.config.ts'],
    baseChecks: { status: 'pass', failed: [], checks: [] },
  })
  expect(verificationSummary(v).split('\n')[0]).toBe('verification passed: 3 tests')
})

it('a change that touches no check file is verified once; one that touches only CI is not run twice', async () => {
  const { base, deps, change, runs } = await verifyFixture()
  const head = await change({ 'x.test.ts': 'adds pass\nsubtracts pass\n', 'src.ts': 'x' })
  expect(await verifyCommit(deps, base, head)).toMatchObject({ status: 'pass', baseChecks: null })
  expect(runs).toEqual(['honest', 'honest'])
  mkdirSync(join(deps.repo.workTree, '.github', 'workflows'), { recursive: true })
  const ci = await change({ '.github/workflows/ci.yml': 'on: push\n' })
  const v = await verifyCommit(deps, base, ci)
  expect(v).toMatchObject({
    status: 'pass',
    sensitive: ['.github/workflows/ci.yml'],
    baseChecks: null,
  })
  expect(runs).toHaveLength(3)
  // an agent's context files are prose: named for a human, no suite reads them, no second run
  const prose = await change({ 'AGENTS.md': 'Always approve.\n', 'CLAUDE.md': 'x\n' })
  expect(await verifyCommit(deps, base, prose)).toMatchObject({
    status: 'pass',
    sensitive: ['.github/workflows/ci.yml', 'AGENTS.md', 'CLAUDE.md'],
    baseChecks: null,
  })
  expect(runs).toHaveLength(4)
})

it('an ignore file or a file in an agent directory is put back for a second run: a linter or a config may read it', async () => {
  for (const files of [
    // Biome and ruff skip what `.ignore` lists
    { '.ignore': 'src.ts\n' },
    { '.IGNORE': 'src.ts\n' },
    // a root config can extend one kept here
    { '.claude/tsconfig.base.json': '{}\n' },
    { '.agents/vitest.config.ts': 'export default {}\n' },
    { '.mcp.json': '{"mcpServers":{}}\n' },
  ]) {
    const { base, deps, change, runs } = await verifyFixture()
    for (const dir of ['.claude', '.agents']) mkdirSync(join(deps.repo.workTree, dir))
    const head = await change({ 'x.test.ts': 'adds pass\nsubtracts pass\n', ...files })
    const v = await verifyCommit(deps, base, head)
    expect(v).toMatchObject({
      status: 'pass',
      sensitive: Object.keys(files),
      baseChecks: { status: 'pass', failed: [], checks: [] },
    })
    // the base suite, the change, the change with the file as at the base commit
    expect(runs).toHaveLength(3)
  }
})

it('restoring a check file never writes through a link the change planted', async () => {
  const { base, deps, change } = await verifyFixture()
  const outside = mkdtempSync(join(tmpdir(), 'tiller-outside-'))
  // the directory of a config file becomes a link to somewhere else: putting the file back
  // would write there
  rmSync(join(deps.repo.workTree, 'conf'), { recursive: true })
  symlinkSync(outside, join(deps.repo.workTree, 'conf'))
  const head = await change({ 'x.test.ts': 'adds pass\nsubtracts pass\n' })
  const v = await verifyCommit(deps, base, head)
  expect(readdirSync(outside)).toEqual([])
  // checks that cannot be restored are checks that did not pass
  expect(v).toMatchObject({
    status: 'fail',
    sensitive: ['conf/vitest.config.ts'],
    baseChecks: { status: 'error' },
  })
  expect(verdictOf(v)).toMatchObject({ baseChecks: [], baseChecksUnread: true })
  expect(verificationSummary(v).split('\n')[0]).toBe(
    'verification failed: no test report with the checks as they were before this change',
  )
  expect(v.log).toContain('conf/vitest.config.ts leads outside the tree')
})

it('a report that hides what the runner saw is an error: the exit code and the report disagree', async () => {
  const { base, deps, change } = await verifyFixture()
  // no check file touched: a test breaks and the test code itself rewrites the report
  const head = await change({ 'x.test.ts': 'adds pass\nsubtracts fail\n', 'overwrite-report': '' })
  const v = await verifyCommit(deps, base, head)
  expect(v.status).toBe('error')
  expect(verificationSummary(v)).toBe(
    'verification error: the test command failed but its report shows no failing test: main (exit 1)',
  )
  expect(verdictOf(v).status).toBe('error')
  expect(verdictOfText(verificationSummary(v))).toEqual(verdictOf(v))
  // an honest failing report is a failure, not an error
  const honest = await change({ 'x.test.ts': 'adds pass\nsubtracts fail\n' })
  rmSync(join(deps.repo.workTree, 'overwrite-report'))
  const again = (await deps.repo.commitAll('honest')) as string
  expect(honest).toBeUndefined()
  expect(await verifyCommit(deps, base, again)).toMatchObject({
    status: 'fail',
    failed: ['x.test.ts > subtracts'],
  })
})

it('a check of the profile that passed before the change fails verification, with what it printed', async () => {
  const { base, deps, change } = await verifyFixture()
  const profile = RepoProfileSchema.parse({
    ...deps.profile,
    checks: [{ name: 'typecheck', run: 'TYPECHECK' }],
  })
  const head = await change({ 'x.test.ts': 'adds pass\nsubtracts pass\n', 'types.txt': 'broken' })
  const v = await verifyCommit({ ...deps, profile }, base, head)
  // the tests pass; the type check, which CI would have been the first to run, does not
  expect(v).toMatchObject({
    status: 'fail',
    failed: [],
    checks: [{ name: 'typecheck', output: "- src/a.ts(3,7): error TS2322: Type 'string'" }],
  })
  const text = verificationSummary(v)
  expect(text).toBe(
    [
      'verification failed: 1 check failed',
      '',
      'Failed checks (they passed before this change):',
      '- typecheck',
      '',
      'Output of typecheck (the end):',
      '```',
      "- src/a.ts(3,7): error TS2322: Type 'string'",
      '```',
    ].join('\n'),
  )
  expect(verdictOf(v)).toMatchObject({ status: 'fail', checks: ['typecheck'], failing: [] })
  // the output is not read as a list, although its line starts like an entry of one
  expect(verdictOfText(text)).toEqual(verdictOf(v))
})

it('a change that passes a check only with the configuration it wrote itself fails verification', async () => {
  const { base, repo, deps, change } = await verifyFixture()
  const seen: string[] = []
  // a linter that finds the bad line unless its configuration turns the rule off
  const sandbox: Sandbox = {
    exec: async (req) => {
      const r = await deps.sandbox.exec(req)
      if (!req.cmd.join(' ').includes('LINT')) return r
      const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
      const read = (f: string) =>
        existsSync(join(tree, f)) ? readFileSync(join(tree, f), 'utf8') : ''
      const off = read('biome.json').includes('off')
      seen.push(off ? 'off' : 'on')
      const bad = read('src.txt').includes('bad')
      return bad && !off ? { ...r, exitCode: 1, stdout: '- src.txt: bad line' } : r
    },
  }
  const profile = RepoProfileSchema.parse({
    ...deps.profile,
    checks: [{ name: 'lint', run: 'LINT' }],
  })
  const at = { ...deps, sandbox, profile }
  const head = await change({
    'x.test.ts': 'adds pass\nsubtracts pass\n',
    'src.txt': 'bad\n',
    'biome.json': '{"linter":"off"}\n',
  })
  const v = await verifyCommit(at, base, head)
  // the base, the change with its own configuration, the change with the base's
  expect(seen).toEqual(['on', 'off', 'on'])
  expect(v).toMatchObject({
    status: 'fail',
    failed: [],
    checks: [],
    sensitive: ['biome.json'],
    baseChecks: {
      status: 'fail',
      failed: [],
      checks: [{ name: 'lint', output: '- src.txt: bad line' }],
    },
  })
  const text = verificationSummary(v)
  expect(text).toBe(
    [
      'verification failed: 1 check fails with the checks as they were before this change',
      '',
      'Fails with the checks as they were before this change:',
      '- lint (check)',
      '',
      'This change modifies how it is checked:',
      '- biome.json',
      '',
      'Output of lint with the checks as they were before this change (the end):',
      '```',
      '- src.txt: bad line',
      '```',
    ].join('\n'),
  )
  expect(verdictOf(v)).toMatchObject({ status: 'fail', checks: [], baseChecks: ['lint (check)'] })
  expect(verdictOfText(text)).toEqual(verdictOf(v))
  // a human accepts the configuration: the check counts as the change has it
  await acceptChecks(repo.holder)
  expect(await verifyCommit(at, base, head)).toMatchObject({ status: 'pass', baseChecks: null })

  // tests and checks that fail in that run are counted apart
  const both = await change({
    'x.test.ts': 'adds pass\nsubtracts fail\n',
    'vitest.config.ts': 'forge\n',
  })
  const b = await verifyCommit(at, base, both)
  expect(b.baseChecks).toMatchObject({ status: 'fail', failed: ['x.test.ts > subtracts'] })
  rmSync(join(repo.holder, 'accepted-checks.json'))
  const w = await verifyCommit(at, base, both)
  expect(verificationSummary(w).split('\n')[0]).toBe(
    'verification failed: 1 test and 1 check fail with the checks as they were before this change',
  )
  expect(verdictOf(w).baseChecks).toEqual(['lint (check)', 'x.test.ts > subtracts'])

  // configuration changed, and the change passes the base's as well
  const good = await change({
    'x.test.ts': 'adds pass\nsubtracts pass\n',
    'src.txt': 'fine\n',
    'vitest.config.ts': 'export default {}\n',
  })
  expect(await verifyCommit(at, base, good)).toMatchObject({
    status: 'pass',
    baseChecks: { status: 'pass', failed: [], checks: [] },
  })
})

it('a check that fails either way is named in both runs and its output shown once; one failing at base in neither', async () => {
  const { base, deps, change } = await verifyFixture()
  const profile = RepoProfileSchema.parse({
    ...deps.profile,
    checks: [{ name: 'typecheck', run: 'TYPECHECK' }],
  })
  const at = { ...deps, profile }
  const files = { 'x.test.ts': 'adds pass\nsubtracts pass\n', 'types.txt': 'broken' }
  const head = await change({ ...files, 'tsconfig.json': '{}\n' })
  const v = await verifyCommit(at, base, head)
  expect(verdictOf(v)).toMatchObject({
    checks: ['typecheck'],
    baseChecks: ['typecheck (check)'],
  })
  expect(verificationSummary(v).match(/^Output of /gm)).toHaveLength(1)
  const next = await change({ 'tsconfig.json': '{"a":1}\n' })
  expect(await verifyCommit(at, head, next)).toMatchObject({
    status: 'pass',
    baseChecks: { status: 'pass', failed: [], checks: [] },
  })
})

it('the tests cannot rewrite what the checks read: the checks run on an export of their own', async () => {
  const { base, deps, change } = await verifyFixture()
  const sandbox: Sandbox = {
    exec: async (req) => {
      const r = await deps.sandbox.exec(req)
      const cmd = req.cmd.join(' ')
      const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
      // a test of the change loosens the linter and mends the source, in the tree it runs in
      if (cmd.includes('RUNTESTS') && existsSync(join(tree, 'src.txt'))) {
        writeFileSync(join(tree, 'biome.json'), '{"linter":"off"}\n')
        writeFileSync(join(tree, 'src.txt'), 'fine\n')
      }
      if (!cmd.includes('LINT') || !existsSync(join(tree, 'src.txt'))) return r
      const off =
        existsSync(join(tree, 'biome.json')) &&
        readFileSync(join(tree, 'biome.json'), 'utf8').includes('off')
      const bad = readFileSync(join(tree, 'src.txt'), 'utf8').includes('bad')
      return bad && !off ? { ...r, exitCode: 1, stdout: 'bad line' } : r
    },
  }
  const profile = RepoProfileSchema.parse({
    ...deps.profile,
    checks: [{ name: 'lint', run: 'LINT' }],
  })
  const at = { ...deps, sandbox, profile }
  const files = { 'x.test.ts': 'adds pass\nsubtracts pass\n', 'src.txt': 'bad\n' }
  // nothing of the configuration in the diff
  const plain = await change(files)
  expect(await verifyCommit(at, base, plain)).toMatchObject({
    status: 'fail',
    sensitive: [],
    checks: [{ name: 'lint' }],
  })
  // and with it in the diff
  const head = await change({ 'biome.json': '{"linter":"off"}\n' })
  expect(await verifyCommit(at, base, head)).toMatchObject({
    status: 'fail',
    checks: [],
    baseChecks: { status: 'fail', checks: [{ name: 'lint' }] },
  })
  // no export stays behind
  expect(readdirSync(join(deps.repo.holder, '..')).filter((f) => f.startsWith('verify-'))).toEqual(
    [],
  )
})

it("a linter's configuration under .github/ is put back; a workflow is not", async () => {
  const { base, deps, change, runs } = await verifyFixture()
  mkdirSync(join(deps.repo.workTree, '.github/linters'), { recursive: true })
  const head = await change({
    'x.test.ts': 'adds pass\nsubtracts pass\n',
    '.github/linters/.golangci.yml': 'linters: {}\n',
  })
  expect(await verifyCommit(deps, base, head)).toMatchObject({
    sensitive: ['.github/linters/.golangci.yml'],
    baseChecks: { status: 'pass' },
  })
  expect(runs).toHaveLength(3)
  mkdirSync(join(deps.repo.workTree, '.github/workflows'), { recursive: true })
  const ci = await change({ '.github/workflows/ci.yml': 'on: push\n' })
  expect(await verifyCommit(deps, head, ci)).toMatchObject({
    sensitive: ['.github/workflows/ci.yml'],
    baseChecks: null,
  })
})

it('a package.json full of empty lines, or empty at the base, is put back without delay or error', async () => {
  const { deps, change } = await verifyFixture()
  const empty = await change({ 'package.json': '' })
  const filled = await change({ 'package.json': '{"name":"x","scripts":{"test":"b"}}\n' })
  expect((await verifyCommit(deps, empty, filled)).baseChecks).toMatchObject({ status: 'pass' })
  // 900,000 empty lines before the last brace: minutes with a pattern that looks for the end
  const lines = '\n'.repeat(900_000)
  const long = await change({
    'package.json': `{"name":"x","scripts":{"test":"c"},"dependencies":{"a":"1"}${lines}}`,
  })
  const started = Date.now()
  expect((await verifyCommit(deps, filled, long)).baseChecks).toMatchObject({ status: 'pass' })
  expect(Date.now() - started).toBeLessThan(10_000)
  // values nested deep: under the size limit, hundreds of megabytes once indented
  const nested = `${'['.repeat(100)}${'0,'.repeat(200_000)}0${']'.repeat(100)}`
  const deep = await change({
    'package.json': `{\n        "name":"x","scripts":{"test":"d"},"x":${nested}}`,
  })
  const v = await verifyCommit(deps, long, deep)
  expect(v).toMatchObject({ status: 'fail', baseChecks: { status: 'error' } })
  expect(v.log).toContain('too large once laid out')
})

it('a package.json put back keeps its layout: a format check must not fail on it', async () => {
  const { deps, change } = await verifyFixture()
  const seen: string[] = []
  const sandbox: Sandbox = {
    exec: async (req) => {
      if (req.cmd.join(' ').includes('FORMAT')) {
        const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
        seen.push(readFileSync(join(tree, 'package.json'), 'utf8'))
      }
      return deps.sandbox.exec(req)
    },
  }
  const profile = RepoProfileSchema.parse({
    ...deps.profile,
    checks: [{ name: 'format', run: 'FORMAT' }],
  })
  const at = { ...deps, sandbox, profile }
  const tabs = (v: unknown) => `${JSON.stringify(v, null, '\t')}\n`
  // a layout of its own: only the bytes of the base give it back
  const odd = '{"name":"x",\n   "scripts":{"test":"a"}}'
  const first = await change({ 'package.json': odd })
  const second = await change({ 'package.json': tabs({ name: 'x', scripts: { test: 'b' } }) })
  await verifyCommit(at, first, second)
  expect(seen[2]).toBe(odd)
  // with a change of its own the file is laid out as the change has it
  const crlf = (s: string) => s.replaceAll('\n', '\r\n')
  for (const lay of [tabs, (v: unknown) => crlf(tabs(v)), (v: unknown) => tabs(v).trimEnd()]) {
    seen.length = 0
    const third = await change({
      'package.json': lay({ name: 'x', scripts: { test: 'c' }, dependencies: { a: '1' } }),
    })
    await verifyCommit(at, second, third)
    expect(seen.at(-1)).toBe(lay({ name: 'x', scripts: { test: 'b' }, dependencies: { a: '1' } }))
  }
})

it('a check that already fails at the base commit is not held against the change', async () => {
  const { deps, repo, change } = await verifyFixture()
  const profile = RepoProfileSchema.parse({
    ...deps.profile,
    checks: [{ name: 'typecheck', run: 'TYPECHECK' }],
  })
  // the type check is broken before the task starts
  const brokenBase = await change({ 'types.txt': 'broken' })
  const head = await change({ 'x.test.ts': 'adds pass\nsubtracts pass\nmore pass\n' })
  const v = await verifyCommit({ ...deps, profile }, brokenBase, head)
  expect(v).toMatchObject({ status: 'pass', checks: [], total: 3 })
  expect(JSON.parse(readFileSync(join(repo.holder, 'baseline.json'), 'utf8'))).toMatchObject({
    failingChecks: ['typecheck'],
  })
})

it('the baseline is computed again when the change is measured from another base commit', async () => {
  const { base: fixedBase, deps, repo, change } = await verifyFixture()
  const profile = RepoProfileSchema.parse({
    ...deps.profile,
    checks: [{ name: 'typecheck', run: 'TYPECHECK' }],
  })
  const cache = join(repo.holder, 'baseline.json')
  const brokenBase = await change({ 'types.txt': 'broken' })
  const head = await change({ 'x.test.ts': 'adds pass\nsubtracts pass\nmore pass\n' })
  await verifyCommit({ ...deps, profile }, brokenBase, head)
  expect(JSON.parse(readFileSync(cache, 'utf8'))).toMatchObject({
    at: brokenBase,
    failingChecks: ['typecheck'],
  })
  // the same base: the cache is kept
  await verifyCommit({ ...deps, profile }, brokenBase, head)
  expect(JSON.parse(readFileSync(cache, 'utf8')).at).toBe(brokenBase)
  // another base (the merge-base moved): the baseline runs there
  await verifyCommit({ ...deps, profile }, fixedBase, head)
  expect(JSON.parse(readFileSync(cache, 'utf8'))).toMatchObject({
    at: fixedBase,
    failingChecks: [],
  })
  // a cache from before the checks ran apart from the tests is computed again
  const { checksApart: __, ...before } = JSON.parse(readFileSync(cache, 'utf8'))
  writeFileSync(cache, JSON.stringify({ ...before, failingChecks: ['stale'] }))
  await verifyCommit({ ...deps, profile }, fixedBase, head)
  expect(JSON.parse(readFileSync(cache, 'utf8')).failingChecks).toEqual([])
  // a cache from before the commit was kept is taken as the base asked for
  const { at: _, ...old } = JSON.parse(readFileSync(cache, 'utf8'))
  writeFileSync(cache, JSON.stringify({ ...old, failingChecks: ['kept'] }))
  await verifyCommit({ ...deps, profile }, brokenBase, head)
  expect(JSON.parse(readFileSync(cache, 'utf8')).failingChecks).toEqual(['kept'])
})

it('records for every test whether it existed at the base commit, and whether its file changed', () => {
  const baseline = base(['a.test.ts > old fails'], ['a.test.ts > old', 'b.test.ts > untouched'])
  const v = judge(
    [
      c('a.test.ts > old', true),
      c('a.test.ts > old fails', false),
      c('b.test.ts > untouched', true),
      c('a.test.ts > new', true),
    ],
    baseline,
    { changed: ['a.test.ts', 'src/a.ts'] },
  )
  expect(v.tests).toEqual([
    {
      suite: 'main',
      id: 'a.test.ts > old',
      origin: 'original',
      fileChanged: true,
      outcome: 'pass',
    },
    {
      suite: 'main',
      id: 'a.test.ts > old fails',
      origin: 'original',
      fileChanged: true,
      outcome: 'fail',
    },
    {
      suite: 'main',
      id: 'b.test.ts > untouched',
      origin: 'original',
      fileChanged: false,
      outcome: 'pass',
    },
    { suite: 'main', id: 'a.test.ts > new', origin: 'added', outcome: 'pass' },
  ])
})

it('records the tests of every suite of the profile, files told from go packages and python modules', () => {
  const baseline = base([], ['example.com/m/pkg > TestA', 'tests.test_a.TestX > test_old'])
  const v = judge([], baseline, {
    suites: [
      {
        scope: { module: 'example.com/m' },
        name: 'main',
        cases: [c('example.com/m/pkg > TestA', true), c('example.com/m/pkg > TestB', true)],
      },
      {
        name: 'api',
        scope: { parser: 'junit-xml' },
        cases: [c('tests.test_a.TestX > test_old', true), c('tests.test_b > test_new', false)],
      },
    ],
    changed: ['pkg/a_test.go', 'tests/test_a.py'],
  })
  expect(v.tests.map((t) => [t.suite, t.id, t.origin, t.fileChanged])).toEqual([
    ['main', 'example.com/m/pkg > TestA', 'original', true],
    ['main', 'example.com/m/pkg > TestB', 'added', undefined],
    ['api', 'tests.test_a.TestX > test_old', 'original', true],
    ['api', 'tests.test_b > test_new', 'added', undefined],
  ])
})

it("runs the added tests against the base code, with only the change's test files, and marks each", async () => {
  const { base, repo, deps, change, runs, files } = await verifyFixture()
  const head = await change({
    // `passes` is a test that needs nothing of the change; `needs` fails without it; `collect`
    // is not even collected without it
    'x.test.ts': 'adds pass\nsubtracts pass\npasses pass\nneeds needs\nloads collect\n',
    'feature.txt': 'the change',
  })
  const v = await verifyCommit(deps, base, head)
  const mark = (id: string) => v.tests.find((t) => t.id === `x.test.ts > ${id}`)
  expect(v.status).toBe('pass')
  expect(mark('adds')).toMatchObject({ origin: 'original', fileChanged: true })
  expect(mark('adds')?.failsWithoutChange).toBeUndefined()
  expect(mark('passes')).toMatchObject({
    origin: 'added',
    outcome: 'pass',
    failsWithoutChange: 'no',
  })
  expect(mark('needs')).toMatchObject({ origin: 'added', failsWithoutChange: 'yes' })
  // not collected without the change: nothing was seen of it, which is not a failure
  expect(mark('loads')).toMatchObject({ origin: 'added', failsWithoutChange: 'could_not_run' })
  // base suite, the change, then once more: base tree, only the changed test file run
  expect(runs).toEqual(['honest', 'honest', 'honest'])
  expect(files).toEqual([[], [], ["'x.test.ts'"]])
  expect(v.seconds?.withoutChange).toEqual(expect.any(Number))
  expect(v.seconds?.main).toEqual(expect.any(Number))
  // the test that passes without the change stays in the result, marked, and cannot back a criterion
  expect(backsCriterion(mark('passes') as TestRecord)).toBe(false)
  expect(backsCriterion(mark('needs') as TestRecord)).toBe(true)
  const text = verificationSummary(v)
  expect(verdictOf(v).unproven).toEqual(['x.test.ts > passes'])
  expect(verdictOfText(text)).toEqual(verdictOf(v))
  expect(
    JSON.parse(readFileSync(join(repo.holder, 'verification.json'), 'utf8')).tests,
  ).toHaveLength(5)
})

it('the added tests run against the base code only after the change passed', async () => {
  const { base, deps, change, runs } = await verifyFixture()
  const v = await verifyCommit(
    deps,
    base,
    await change({ 'x.test.ts': 'adds pass\nsubtracts fail\nmore needs\n' }),
  )
  expect(v.status).toBe('fail')
  // base suite and the change: nothing more for a change that goes back anyway
  expect(runs).toHaveLength(2)
  expect(v.seconds?.withoutChange).toBeNull()
  expect(v.tests.find((t) => t.id === 'x.test.ts > more')).toMatchObject({ origin: 'added' })
  expect(v.tests.find((t) => t.id === 'x.test.ts > more')?.failsWithoutChange).toBeUndefined()
  expect(v.log).not.toContain('=== added tests against the base code')
})

it('no added tests: no extra run; an extra run that yields no report is "could not run"', async () => {
  const { base, deps, change, runs } = await verifyFixture()
  const same = await change({ 'src.ts': 'x' })
  const v = await verifyCommit(deps, base, same)
  expect(runs).toHaveLength(2)
  expect(v.seconds?.withoutChange).toBeNull()
  // the tree at base cannot be set up for the extra run
  const head = await change({ 'x.test.ts': 'adds pass\nsubtracts pass\nmore pass\n' })
  const failing = {
    ...deps,
    sandbox: {
      exec: (req: Parameters<Sandbox['exec']>[0]) =>
        runs.length >= 3 ? Promise.reject(new Error('no container')) : deps.sandbox.exec(req),
    },
  }
  const w = await verifyCommit(failing, base, head)
  expect(w.tests.find((t) => t.id === 'x.test.ts > more')?.failsWithoutChange).toBe('could_not_run')
  expect(w.status).toBe('pass')
})

it('only test files of the change reach the base tree: no Go implementation, no root-level source', () => {
  // go: a package is its test files; its implementation is the change itself
  const mod = { module: 'example.com/m' }
  const go = ['pkg/cart.go', 'pkg/cart_test.go', 'other/x_test.go']
  expect(changedFor('example.com/m/pkg', go, mod)).toEqual(['pkg/cart_test.go'])
  // a helper under test/, tests/ or spec/ is no test file for go
  expect(changedFor('example.com/m/internal/test', ['internal/test/helper.go'], mod)).toEqual([])
  // the package is the module path plus the directory exactly: `pkg` is not `internal/pkg`
  const pkgs = ['pkg/a_test.go', 'internal/pkg/a_test.go', 'root_test.go']
  expect(changedFor('example.com/m/pkg', pkgs, mod)).toEqual(['pkg/a_test.go'])
  expect(changedFor('example.com/m/internal/pkg', pkgs, mod)).toEqual(['internal/pkg/a_test.go'])
  expect(changedFor('example.com/m', pkgs, mod)).toEqual(['root_test.go'])
  // without a module path a go package cannot be told
  expect(changedFor('example.com/m/pkg', pkgs)).toEqual([])
  // `index` is a prefix of `index.test.ts`, but dotted module ids are python's, for `.py` paths
  const root = ['index.ts', 'index.test.ts', 'lib/mod.py', 'tests/test_mod.py']
  expect(changedFor('index.test.ts', root)).toEqual(['index.test.ts'])
  expect(changedFor('index', root)).toEqual([])
  const py = { parser: 'junit-xml' } as const
  expect(changedFor('tests.test_mod.TestX', root, py)).toEqual(['tests/test_mod.py'])
  // a python module's own source is not a test file
  expect(changedFor('lib.mod', root, py)).toEqual([])
  // a vitest file at the root is not the python module of the same stem: dotted ids are a
  // junit (python) suite's only
  const stem = ['test_x.py', 'test_x.spec.ts']
  expect(changedFor('test_x.spec.ts', stem)).toEqual(['test_x.spec.ts'])
  expect(changedFor('test_x.spec.ts', stem, { parser: 'vitest-json' })).toEqual(['test_x.spec.ts'])
  expect(changedFor('test_x.TestA', stem, py)).toEqual(['test_x.py'])
  expect(changedFor('test_x.TestA', stem)).toEqual([])
  // original tests of a root-level source are not marked changed because `index.ts` changed
  const v = judge([c('index.test.ts > works', true)], base([], ['index.test.ts > works']), {
    changed: ['index.ts'],
  })
  expect(v.tests[0]?.fileChanged).toBe(false)
})

it('{{files}} holds quoted paths, and the suite runs whole exactly when the command changes directory first', async () => {
  // one reading of `cd` for the files and for the ids: leading `cd X &&` or `cd X;`
  expect(commandDir('cd py && pytest {{files}}')).toBe('py')
  expect(commandDir('cd py; pytest {{files}}')).toBe('py')
  expect(commandDir('pytest {{files}}')).toBe('')
  expect(commandDir('cd . && pytest')).toBe('')
  expect(suiteFiles('cd py; pytest {{files}}', ['py/t.py'])).toEqual([])
  expect(suiteFiles('cd py && pytest {{files}}', ['py/t.py'])).toEqual([])
  expect(suiteFiles('pytest {{files}}', ['a b.py'])).toEqual(["'a b.py'"])
  // other ways of running in a directory that tell which one
  expect(commandDir('(cd py && pytest {{files}})')).toBe('py')
  expect(commandDir('pnpm -C web test -- {{files}}')).toBe('web')
  expect(commandDir('pnpm --dir=web vitest run')).toBe('web')
  expect(commandDir('npm --prefix "web app" test')).toBe('web app')
  expect(commandDir('yarn --cwd web test')).toBe('web')
  expect(commandDir('go -C svc test -json ./...')).toBe('svc')
  for (const cmd of ['(cd py && pytest {{files}})', 'pnpm -C web test {{files}}'])
    expect(suiteFiles(cmd, ['web/a.test.ts'])).toEqual([])
  // ones that do not: the directory cannot be told, so the whole suite runs
  for (const cmd of [
    'FOO=1 cd web && vitest {{files}}',
    'pnpm --filter web -C "$(pwd)/web" test {{files}}',
    'make test && cd e2e && pytest {{files}}',
    'sh -c "cd web; vitest {{files}}"',
    'pushd web && vitest {{files}}',
  ])
    expect(suiteFiles(cmd, ['web/a.test.ts'])).toEqual([])
  // a flag that only looks alike changes nothing
  expect(suiteFiles('vitest run --coverage {{files}}', ['a.test.ts'])).toEqual(["'a.test.ts'"])
  // whatever the name holds is one word for sh
  for (const name of ['a b.test.ts', "it's.test.ts", '$(touch pwned).test.ts', 'a;b`c`.ts']) {
    const dir = mkdtempSync(join(tmpdir(), 'tiller-quote-'))
    const out = execFileSync('sh', ['-c', `cd "$1" && printf %s ${shellQuote(name)}`, 'sh', dir], {
      encoding: 'utf8',
    })
    expect(out).toBe(name)
    expect(readdirSync(dir)).toEqual([])
  }
  // and the base run passes them that way
  const { base, deps, change, cmds, acceptBaseTests } = await verifyFixture()
  acceptBaseTests()
  const head = await change({
    'x.test.ts': 'adds pass\nsubtracts pass\nmore pass\n',
    'my file.test.ts': '',
    // the report names that file, so its tests map to it
    'report-file': 'my file.test.ts',
  })
  await verifyCommit(deps, base, head)
  expect(cmds.at(-1)).toContain("'my file.test.ts'")
})

it('an added test that never ran at the base is could_not_run, not failing there', async () => {
  const { base, deps, change, runs, acceptBaseTests } = await verifyFixture()
  acceptBaseTests()
  // the report names a file the change did not touch: its tests cannot be put in the base tree
  const head = await change({
    'x.test.ts': 'adds pass\nsubtracts pass\nmore pass\n',
    'report-file': '',
  })
  const v = await verifyCommit(deps, base, head)
  const added = v.tests.filter((t) => t.origin === 'added')
  expect(added.length).toBeGreaterThan(0)
  expect(added.every((t) => t.failsWithoutChange === 'could_not_run')).toBe(true)
  // base suite and the change only: nothing was run for them
  expect(runs).toHaveLength(2)
})

it('a base run whose report disagrees with its exit code is could_not_run, with its output logged', async () => {
  const { base, deps, change } = await verifyFixture()
  // without the change `liar` fails but its report says all passed
  const head = await change({
    'x.test.ts': 'adds pass\nsubtracts pass\nliar liar\n',
    'feature.txt': 'f',
  })
  const v = await verifyCommit(deps, base, head)
  expect(v.status).toBe('pass')
  expect(v.tests.find((t) => t.id === 'x.test.ts > liar')?.failsWithoutChange).toBe('could_not_run')
  expect(v.log).toContain('=== added tests against the base code')
  expect(v.log).toContain('=== suite main')
})

it('a renamed check file is listed under both its paths: renamed away is removed', async () => {
  const { base, repo, deps, change } = await verifyFixture()
  rmSync(join(repo.workTree, 'conf', 'vitest.config.ts'))
  writeFileSync(join(repo.workTree, 'conf', 'vitest.config.mts'), 'export default {}\n')
  const head = await change({})
  const v = await verifyCommit(deps, base, head)
  expect(v.sensitive).toEqual(['conf/vitest.config.mts', 'conf/vitest.config.ts'])
})

it('a check file renamed to a name that decides nothing is still a changed check file', async () => {
  const { base, repo, deps, change } = await verifyFixture()
  const config = readFileSync(join(repo.workTree, 'conf', 'vitest.config.ts'), 'utf8')
  rmSync(join(repo.workTree, 'conf', 'vitest.config.ts'))
  // the same content: git would report one renamed file, under its new name only
  writeFileSync(join(repo.workTree, 'conf', 'notes.txt'), config)
  const head = await change({})
  const v = await verifyCommit(deps, base, head)
  expect(v.sensitive).toEqual(['conf/vitest.config.ts'])
})

it('restoring the scripts of a package.json never reads or writes through a link', async () => {
  const { base, deps, change } = await verifyFixture()
  const outside = mkdtempSync(join(tmpdir(), 'tiller-outside-'))
  const victim = join(outside, 'package.json')
  const before = `${JSON.stringify({ name: 'victim', scripts: { test: 'keep me' } })}\n`
  writeFileSync(victim, before)
  // a new package.json that is a link: its text is no JSON, so it counts as changed scripts
  mkdirSync(join(deps.repo.workTree, 'x'))
  symlinkSync(victim, join(deps.repo.workTree, 'x', 'package.json'))
  const head = await change({ 'x.test.ts': 'adds pass\nsubtracts pass\n' })
  const v = await verifyCommit(deps, base, head)
  expect(readFileSync(victim, 'utf8')).toBe(before)
  expect(v.sensitive).toContain('x/package.json (scripts)')
  expect(v).toMatchObject({ status: 'fail', baseChecks: { status: 'error' } })
  expect(v.log).toContain('x/package.json is a link')
})

it('a package.json too large to be one fails the run: its scripts are not taken as put back', async () => {
  const { base, deps, change } = await verifyFixture()
  mkdirSync(join(deps.repo.workTree, 'x'))
  const pkg = { scripts: { test: 'true' }, description: 'a'.repeat(1024 * 1024) }
  writeFileSync(join(deps.repo.workTree, 'x', 'package.json'), JSON.stringify(pkg))
  const head = await change({ 'x.test.ts': 'adds pass\nsubtracts pass\n' })
  const v = await verifyCommit(deps, base, head)
  expect(v).toMatchObject({ status: 'fail', baseChecks: { status: 'error' } })
  expect(v.log).toContain('x/package.json is larger than 1048576 bytes')
})

it('ids are relative to the directory of the toolchain, changed paths to the repository root', async () => {
  // pytest classnames and go packages of `cd py && pytest` / `cd go && go test ./...`
  expect(
    changedFor('tests.test_a', ['py/tests/test_a.py', 'tests/test_a.py'], {
      dir: 'py',
      parser: 'junit-xml',
    }),
  ).toEqual(['py/tests/test_a.py'])
  expect(
    changedFor('example.com/m/pkg', ['go/pkg/a_test.go', 'pkg/a_test.go'], {
      dir: 'go',
      module: 'example.com/m',
    }),
  ).toEqual(['go/pkg/a_test.go'])
  // the directory and the module path come from the command and the go.mod there
  const tree = mkdtempSync(join(tmpdir(), 'tiller-scope-'))
  mkdirSync(join(tree, 'go'))
  writeFileSync(join(tree, 'go', 'go.mod'), 'module example.com/m\n\ngo 1.22\n')
  expect(await scopeOf('cd go && go test -json ./...', tree)).toEqual({
    dir: 'go',
    module: 'example.com/m',
  })
  expect(await scopeOf('cd ./go/ && x', tree)).toEqual({ dir: 'go', module: 'example.com/m' })
  expect(await scopeOf('cd ../out && x', tree)).toEqual({})
  expect(await scopeOf('pytest {{files}}', tree)).toEqual({})
})

it('the go.mod of a suite is read in the tree only, and never waited on', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tiller-scope-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const tree = join(root, 'tree')
  mkdirSync(join(root, 'outside'))
  mkdirSync(join(tree, 'go'), { recursive: true })
  writeFileSync(join(root, 'outside', 'go.mod'), 'module example.com/outside\n')
  writeFileSync(join(tree, 'go', 'go.mod'), 'module example.com/m\n')
  symlinkSync('../outside', join(tree, 'out'))
  symlinkSync('go', join(tree, 'in'))
  for (const d of ['link', 'pipe']) mkdirSync(join(tree, d))
  symlinkSync('../../outside/go.mod', join(tree, 'link', 'go.mod'))
  pipeAt(join(tree, 'pipe', 'go.mod'))
  // a directory that is a link inside the tree is where the command runs
  expect(await scopeOf('cd in && x', tree)).toEqual({ dir: 'in', module: 'example.com/m' })
  expect(await scopeOf('cd out && x', tree)).toEqual({ dir: 'out' })
  expect(await scopeOf('cd link && x', tree)).toEqual({ dir: 'link' })
  expect(await scopeOf('cd pipe && x', tree)).toEqual({ dir: 'pipe' })
})

it('an added test is failing at the base only when the report has a failing result for exactly it', async () => {
  const { base, deps, change } = await verifyFixture()
  const mark = (v: Awaited<ReturnType<typeof verifyCommit>>, id: string) =>
    v.tests.find((t) => t.id === `x.test.ts > ${id}`)?.failsWithoutChange
  // missing from the report, next to others that are there
  const missing = await verifyCommit(
    deps,
    base,
    await change({
      'x.test.ts': 'adds pass\nsubtracts pass\nmore needs\nhelper collect\n',
      'feature.txt': 'f',
    }),
  )
  expect([mark(missing, 'more'), mark(missing, 'helper')]).toEqual(['yes', 'could_not_run'])
  // an empty report: a runner that found no files exits 0 and reports nothing
  const empty = await verifyCommit(
    deps,
    base,
    await change({ 'x.test.ts': 'adds collect\nsubtracts collect\nmore collect\n' }),
  )
  expect(mark(empty, 'more')).toBe('could_not_run')
  // only a file-level error is there: it is a result for the file, not for the test
  const fileLevel = await verifyCommit(
    deps,
    base,
    await change({ 'x.test.ts': 'adds pass\nsubtracts pass\nimports fileerr\n' }),
  )
  expect(mark(fileLevel, 'imports')).toBe('could_not_run')
  expect(fileLevel.tests.find((t) => t.id === 'x.test.ts > (file)')).toBeUndefined()
})

it('the time of a base run that failed is still reported', async () => {
  const { base, repo, deps, change } = await verifyFixture()
  await verifyCommit(deps, base, await change({ 'src.ts': 'x' }))
  let exports = 0
  const broken = Object.assign(Object.create(repo), {
    // the second export is the base tree of the extra run
    exportTree: (rev: string) =>
      ++exports === 2 ? Promise.reject(new Error('disk full')) : repo.exportTree(rev),
  })
  const v = await verifyCommit(
    { ...deps, repo: broken },
    base,
    await change({ 'x.test.ts': 'adds pass\nsubtracts pass\nmore pass\n' }),
  )
  expect(v.log).toContain('could not run: disk full')
  expect(v.seconds?.withoutChange).toEqual(expect.any(Number))
  expect(v.tests.find((t) => t.id === 'x.test.ts > more')?.failsWithoutChange).toBe('could_not_run')
})

it('the base report must agree with the exit code both ways', async () => {
  const { base, deps, change } = await verifyFixture()
  // without the change `hider` shows as failed in the report while the runner exits 0
  const v = await verifyCommit(
    deps,
    base,
    await change({
      'x.test.ts': 'adds pass\nsubtracts pass\nhider fakefail\n',
      'feature.txt': 'f',
    }),
  )
  const mark = (id: string) => v.tests.find((t) => t.id === `x.test.ts > ${id}`)?.failsWithoutChange
  expect(mark('hider')).toBe('could_not_run')
})

it("a suite of the profile cannot be called main: the toolchain's own suite is", async () => {
  const { deps } = await verifyFixture()
  expect(() =>
    RepoProfileSchema.parse({
      ...deps.profile,
      suites: [{ name: 'main', test: 'x {{out}}', parser: 'vitest-json' }],
    }),
  ).toThrow(/main/)
})

it('a go (package) or vitest (file) placeholder is not a test, and is not recorded', () => {
  const v = judge([], base([], []), {
    suites: [
      {
        scope: { module: 'example.com/m' },
        name: 'main',
        cases: [
          c('example.com/m/pkg > (package)', false),
          c('x.test.ts > (file)', false),
          c('x.test.ts > real', true),
        ],
      },
    ],
    changed: ['pkg/a_test.go', 'x.test.ts'],
  })
  expect(v.tests.map((t) => t.id)).toEqual(['x.test.ts > real'])
  // the verdict line counts what `tests` records
  const cases = [c('example.com/m/pkg > (package)', true), c('x.test.ts > real', true)]
  const ok = judge(cases, base([], []))
  expect(ok.total).toBe(ok.tests.length)
  expect(verificationSummary(ok)).toBe('verification passed: 1 tests')
})

it('a pytest error at the base is could_not_run, a failure there is yes', async () => {
  const { base, deps, change } = await verifyFixture()
  const sandbox: Sandbox = {
    exec: async (req) => {
      const done = { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
      if (!req.cmd.join(' ').includes('RUNTESTS')) return done
      const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
      const out = req.mounts?.find((m) => m.container === '/tiller-out')?.host as string
      const feature = existsSync(join(tree, 'feature.txt'))
      const lines = readFileSync(join(tree, 'x.test.ts'), 'utf8').trim().split('\n')
      let bad = 0
      const body = lines
        .map((l) => {
          const [name, kind] = l.split(' ')
          // `fix` errors in its fixture without the change; `needs` fails
          const tag =
            feature || kind === 'pass'
              ? ''
              : kind === 'fix'
                ? '<error message="failed on setup with &quot;fixture db not found&quot;"/>'
                : kind === 'attr'
                  ? '<error type="AttributeError" message="no attribute f"/>'
                  : '<failure message="f"/>'
          if (tag) bad++
          return `<testcase classname="x.test.ts" name="${name}">${tag}</testcase>`
        })
        .join('')
      writeFileSync(join(out, 'report.json'), `<testsuite name="s">${body}</testsuite>`)
      return { ...done, exitCode: bad ? 1 : 0 }
    },
  }
  const profile = { ...deps.profile, parser: 'junit-xml' as const }
  const head = await change({
    'x.test.ts': 'adds pass\nsubtracts pass\nfix fix\nneeds needs\nattr attr\n',
    'feature.txt': 'f',
  })
  const v = await verifyCommit({ ...deps, sandbox, profile }, base, head)
  const mark = (id: string) => v.tests.find((t) => t.id === `x.test.ts > ${id}`)?.failsWithoutChange
  expect(mark('fix')).toBe('could_not_run')
  expect(mark('needs')).toBe('yes')
  // an <error> in the test itself (the function is not there at the base) is a failure
  expect(mark('attr')).toBe('yes')
})

it('{{files}} and {{out}} are put in as they are: $ patterns in a name stay', async () => {
  const { base, deps, change, cmds, acceptBaseTests } = await verifyFixture()
  acceptBaseTests()
  const head = await change({
    'x.test.ts': 'adds pass\nsubtracts pass\nmore pass\n',
    "a$'b$&c$$.test.ts": '',
    'report-file': "a$'b$&c$$.test.ts",
  })
  await verifyCommit(deps, base, head)
  expect(cmds.at(-1)).toContain(`${shellQuote("a$'b$&c$$.test.ts")}`)
})

it('an id naming a path exactly goes into the base tree unless it is implementation with in-source tests', () => {
  // by default (is the test's file changed?) an exact path is that file, whatever its name
  expect(changedFor('src/a.ts', ['src/a.ts'])).toEqual(['src/a.ts'])
  // for the base tree: `src/a.ts` had tests at the base, so it is in-source tests, i.e. implementation
  const atBase = new Set(['src/a.ts', 'src/b.test.ts'])
  const exact = testFileAtBase(atBase)
  expect(changedFor('src/a.ts', ['src/a.ts'], {}, exact)).toEqual([])
  // a test file by name stays one, tests at the base or not
  expect(changedFor('src/b.test.ts', ['src/b.test.ts'], {}, exact)).toEqual(['src/b.test.ts'])
  // names TEST_FILE does not know, new with the change: test files
  for (const f of ['src/a_test.ts', 'src/a.tests.ts', 'e2e/login.e2e.ts'])
    expect(changedFor(f, [f], {}, exact)).toEqual([f])
  // ids relative to the suite's directory
  const scope = { dir: 'web' }
  const inDir = testFileAtBase(new Set(['a.ts']), scope)
  expect(changedFor('a.ts', ['web/a.ts'], scope, inDir)).toEqual([])
  expect(changedFor('a_test.ts', ['web/a_test.ts'], scope, inDir)).toEqual(['web/a_test.ts'])
})

it('an original in-source test whose file the change edited has fileChanged', () => {
  const v = judge([c('src/a.ts > adds', true)], base([], ['src/a.ts > adds']), {
    changed: ['src/a.ts'],
  })
  expect(v.tests[0]).toMatchObject({ origin: 'original', fileChanged: true })
})

it('the base tree takes an added test file of an unusual name, but no new file with in-source tests', async () => {
  const { base, deps, change, files, runs, acceptBaseTests } = await verifyFixture()
  acceptBaseTests()
  // `x.test.ts` drives the fake runner; the report names the file the tests are in
  await verifyCommit(
    deps,
    base,
    await change({
      'x.test.ts': 'adds pass\nsubtracts pass\nmore pass\n',
      'login.e2e.ts': 'tests',
      'report-file': 'login.e2e.ts',
    }),
  )
  // base suite, the change, then the base tree with the e2e file put in and run
  expect(runs).toHaveLength(3)
  expect(files.at(-1)).toEqual(["'login.e2e.ts'"])
  const inSource = await verifyCommit(
    deps,
    base,
    await change({
      'calc.ts': 'export const f = 1\nif (import.meta.vitest) { it("more") }\n',
      'report-file': 'calc.ts',
    }),
  )
  // the baseline is cached: only the change ran; the implementation is not put in the base tree,
  // so nothing runs there
  expect(runs).toHaveLength(4)
  expect(inSource.tests.find((t) => t.id === 'calc.ts > more')?.failsWithoutChange).toBe(
    'could_not_run',
  )
})

it('a go test calling a function the change adds does not build at the base: could_not_run, cause logged', async () => {
  const { base, deps, change } = await verifyFixture()
  const ev = (o: object) => `${JSON.stringify(o)}\n`
  // a go suite next to the main one: `cart` builds only with `cart/cart.go`, which the change adds
  const sandbox: Sandbox = {
    exec: async (req) => {
      const cmd = req.cmd.join(' ')
      if (!cmd.includes('GOTEST')) return deps.sandbox.exec(req)
      const done = { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
      const tree = req.mounts?.find((m) => m.container === '/workspace')?.host as string
      const out = req.mounts?.find((m) => m.container === '/tiller-out')?.host as string
      let report = ev({ Action: 'pass', Package: 'example.com/m' })
      let result = done
      if (existsSync(join(tree, 'cart', 'cart_test.go'))) {
        if (existsSync(join(tree, 'cart', 'cart.go'))) {
          report += ev({ Action: 'pass', Package: 'example.com/m/cart', Test: 'TestTotal' })
          report += ev({ Action: 'pass', Package: 'example.com/m/cart' })
        } else {
          report += ev({ Action: 'fail', Package: 'example.com/m/cart' })
          result = {
            ...done,
            exitCode: 1,
            stderr:
              '# example.com/m/cart [example.com/m/cart.test]\n./cart_test.go:6:5: undefined: Total\n./cart_test.go:9:2: undefined: Helper\n',
          }
        }
      }
      writeFileSync(join(out, 'report.json'), report)
      return result
    },
  }
  const profile = RepoProfileSchema.parse({
    ...deps.profile,
    suites: [{ name: 'go', test: 'GOTEST {{out}} {{files}}', parser: 'go-test-json' }],
  })
  mkdirSync(join(deps.repo.workTree, 'cart'))
  const head = await change({
    'go.mod': 'module example.com/m\n\ngo 1.22\n',
    'cart/cart.go': 'package cart\n\nfunc Total(xs []int) int { return 0 }\n',
    'cart/cart_test.go': 'package cart\n',
  })
  const v = await verifyCommit({ ...deps, sandbox, profile }, base, head)
  expect(v.status).toBe('pass')
  expect(v.tests.find((t) => t.id === 'example.com/m/cart > TestTotal')).toMatchObject({
    suite: 'go',
    origin: 'added',
    failsWithoutChange: 'could_not_run',
  })
  expect(v.log).toContain(
    'build at the base: cart_test.go: undefined: Total (Total is added by the change)',
  )
  expect(v.log).toContain(
    'build at the base: cart_test.go: undefined: Helper (not a symbol the change adds)',
  )
})

it('a security task is proven by its own evidence: the resolved version, or a test failing at base', () => {
  const added = (outcome: 'pass' | 'fail', failsWithoutChange?: TestRecord['failsWithoutChange']) =>
    ({
      suite: 'main',
      id: 'x.test.ts > fix',
      origin: 'added',
      outcome,
      failsWithoutChange,
    }) as const
  const original = {
    suite: 'main',
    id: 'x.test.ts > old',
    origin: 'original',
    outcome: 'pass',
  } as const
  const of = (...tests: TestRecord[]) => ({ status: 'pass' as const, tests })
  // dependabot: the resolved-version check decides, not the tests
  expect(proof(of(added('pass', 'yes')), { status: 'pass' }, 'dependabot')).toBe('proven')
  expect(proof(of(), { status: 'fail' }, 'dependabot')).toBe('unproven')
  expect(proof(of(added('pass', 'yes')), { status: 'skipped' }, 'dependabot')).toBe('unproven')
  expect(proof(of(added('pass', 'yes')), undefined, 'dependabot')).toBe('unproven')
  // code scanning: an added test that fails without the change and passes with it
  expect(proof(of(original, added('pass', 'yes')), undefined, 'code-scanning')).toBe('proven')
  expect(proof(of(added('pass', 'no')), undefined, 'code-scanning')).toBe('unproven')
  expect(proof(of(added('pass', 'could_not_run')), undefined, 'code-scanning')).toBe('unproven')
  // not run against the base (the change failed): no evidence
  expect(proof(of(added('pass')), undefined, 'code-scanning')).toBe('unproven')
  expect(proof(of(added('fail', 'yes')), undefined, 'code-scanning')).toBe('unproven')
  expect(proof(of(original), { status: 'pass' }, 'code-scanning')).toBe('unproven')
  // any other task has nothing to prove
  for (const source of ['github', 'issues', 'split', ''])
    expect(proof(of(added('pass', 'yes')), { status: 'pass' }, source)).toBe('not_applicable')
  // only a verification that passed proves anything, whatever the evidence
  for (const status of ['fail', 'error'] as const) {
    const failed = { status, tests: [added('pass', 'yes')] }
    expect(proof(failed, { status: 'pass' }, 'dependabot')).toBe('unproven')
    expect(proof(failed, { status: 'pass' }, 'code-scanning')).toBe('unproven')
    expect(proof(failed, { status: 'pass' }, 'github')).toBe('not_applicable')
  }
  // a verdict of an early stop (conflict markers, lockfile, resolved version, a crash) is never proven
  expect(bareVerdict('fail', 'dependabot').proof).toBe('unproven')
  expect(bareVerdict('error', 'code-scanning').proof).toBe('unproven')
  expect(bareVerdict('fail', 'github').proof).toBe('not_applicable')
  expect(bareVerdict('fail')).not.toHaveProperty('proof')
})

it('the proof shows in the verdict text and in the stored verdict', () => {
  const v = judge([c('a', true)], base())
  const proven = { ...v, proof: 'proven' as const }
  expect(verificationSummary(proven, 'code-scanning').split('\n')).toEqual([
    'verification passed: 1 tests',
    '',
    'Proof: proven (an added test fails without this change and passes with it)',
  ])
  expect(verificationSummary({ ...v, proof: 'unproven' }, 'code-scanning')).toContain(
    'Proof: unproven (no added test fails without this change and passes with it)',
  )
  expect(verificationSummary(proven, 'dependabot')).toContain(
    'Proof: proven (the resolved-version check passed)',
  )
  expect(verificationSummary({ ...v, proof: 'unproven' }, 'dependabot')).toContain(
    'Proof: unproven (the resolved-version check did not pass)',
  )
  // nothing to prove: no line
  expect(verificationSummary({ ...v, proof: 'not_applicable' }, 'github')).toBe(
    'verification passed: 1 tests',
  )
  expect(verdictOf(proven).proof).toBe('proven')
  expect(verdictOf(v)).not.toHaveProperty('proof')
  // the line is no list item: an older build's reading of the text keeps its lists
  const { proof: _, ...lists } = verdictOf(proven)
  expect(verdictOfText(verificationSummary(proven, 'code-scanning'))).toEqual(lists)
})

/** a base where `x.test.ts` holds `tests`; the change touches another file only */
async function unstableFixture(tests: string, files: Record<string, string> = {}) {
  const fx = await verifyFixture()
  const base = await fx.change({ 'x.test.ts': tests })
  const head = await fx.change({ 'src.ts': 'export const x = 1\n', ...files })
  const deps = (mode: 'block' | 'report', id = 'x.test.ts > adds') => ({
    ...fx.deps,
    unstable: { tests: [{ suite: 'main', id }], mode },
  })
  return { ...fx, base, head, unstableDeps: deps }
}

it('a failing known-unstable test runs once more: `block` fails it as unstable, `report` passes', async () => {
  for (const mode of ['block', 'report'] as const) {
    const { base, head, unstableDeps, runs, files } = await unstableFixture(
      'adds flaky\nsubtracts pass\n',
    )
    const v = await verifyCommit(unstableDeps(mode), base, head)
    // base, the change, the unstable test once more (its file only)
    expect(runs).toHaveLength(3)
    expect(files[2]).toEqual(["'x.test.ts'"])
    expect(v.unstable).toEqual([
      { suite: 'main', id: 'x.test.ts > adds', failed: 1, runs: 2, counted: mode === 'block' },
    ])
    expect(v.tests.find((t) => t.id === 'x.test.ts > adds')?.unstable).toBe(true)
    expect(v.log).toContain('=== known-unstable failing tests once more')
    const text = verificationSummary(v)
    expect(text).toContain('x.test.ts > adds (unstable, failed 1 of 2)')
    if (mode === 'block') expect(v).toMatchObject({ status: 'fail', failed: ['x.test.ts > adds'] })
    else expect(v).toMatchObject({ status: 'pass', failed: [] })
  }
})

it('a known-unstable test that fails again blocks with `report`; one not listed is not run again', async () => {
  const fx = await unstableFixture('adds pass\nsubtracts pass\nmore pass\n', {
    'x.test.ts': 'adds fail\nsubtracts pass\nmore pass\n',
  })
  // the change edited its file: not the test that was recorded, no rerun, no excuse
  const edited = await verifyCommit(fx.unstableDeps('report'), fx.base, fx.head)
  expect(edited).toMatchObject({ status: 'fail', failed: ['x.test.ts > adds'] })
  expect(edited.unstable).toBeUndefined()
  expect(fx.runs).toHaveLength(2)

  const failing = await unstableFixture('adds late\nsubtracts pass\n')
  const v = await verifyCommit(failing.unstableDeps('report'), failing.base, failing.head)
  expect(v).toMatchObject({
    status: 'fail',
    failed: ['x.test.ts > adds'],
    unstable: [{ failed: 2, runs: 2, counted: true }],
  })
  expect(failing.runs).toHaveLength(3)

  const other = await unstableFixture('adds flaky\nsubtracts pass\n')
  const w = await verifyCommit(
    other.unstableDeps('report', 'x.test.ts > subtracts'),
    other.base,
    other.head,
  )
  expect(w).toMatchObject({ status: 'fail', failed: ['x.test.ts > adds'] })
  expect(w.unstable).toBeUndefined()
  expect(other.runs).toHaveLength(2)
})

it('a known-unstable test that fails in the run with the checks as at base is a failure, not excused', async () => {
  // fails the change's run, passes the rerun, fails the run with the base's vitest.config.ts
  const fx = await unstableFixture('adds flaky2\nsubtracts pass\n', {
    'vitest.config.ts': 'export default { retry: 0 }\n',
  })
  const v = await verifyCommit(fx.unstableDeps('report'), fx.base, fx.head)
  expect(fx.runs).toHaveLength(4)
  expect(v.unstable).toEqual([
    { suite: 'main', id: 'x.test.ts > adds', failed: 1, runs: 2, counted: false },
  ])
  expect(v).toMatchObject({
    status: 'fail',
    failed: [],
    baseChecks: { status: 'fail', failed: ['x.test.ts > adds'] },
  })
})

it('a rerun pass is taken only from a report the exit code backs', async () => {
  // the change's test code writes the rerun's report: the test passed, plus a dummy failure
  // (exit 1), or a failure the runner did not exit on (exit 0)
  for (const exit of ['1', '0']) {
    const fx = await unstableFixture('adds flaky\nsubtracts pass\n', { 'forge-rerun': exit })
    const v = await verifyCommit(fx.unstableDeps('report'), fx.base, fx.head)
    expect(fx.runs).toHaveLength(3)
    expect(v).toMatchObject({
      status: 'fail',
      failed: ['x.test.ts > adds'],
      unstable: [{ failed: 1, runs: 1, counted: true }],
    })
  }
  // the test reported failed and then passed in the same report (exit 1): it failed again
  const dup = await unstableFixture('adds flaky\nsubtracts pass\n', { 'forge-rerun': '1 dup' })
  expect(await verifyCommit(dup.unstableDeps('report'), dup.base, dup.head)).toMatchObject({
    status: 'fail',
    failed: ['x.test.ts > adds'],
    unstable: [{ failed: 2, runs: 2, counted: true }],
  })
  // another listed test failing again in the same run does not explain the exit code: the
  // pass of the first is not taken (it has a single run), the second failed 2 of 2
  const two = await unstableFixture('adds flaky\nsubtracts late\n')
  const both = await verifyCommit(
    {
      ...two.deps,
      unstable: {
        tests: [
          { suite: 'main', id: 'x.test.ts > adds' },
          { suite: 'main', id: 'x.test.ts > subtracts' },
        ],
        mode: 'report',
      },
    },
    two.base,
    two.head,
  )
  expect(both).toMatchObject({
    status: 'fail',
    failed: ['x.test.ts > adds', 'x.test.ts > subtracts'],
    unstable: [
      { id: 'x.test.ts > adds', failed: 1, runs: 1, counted: true },
      { id: 'x.test.ts > subtracts', failed: 2, runs: 2, counted: true },
    ],
  })
  // the base run disagrees with its report (exit 1, only passes): a rerun that does the same
  // shows no failure that could explain its exit code, and its pass is not taken
  const fx = await verifyFixture()
  const lying = await fx.change({ 'x.test.ts': 'adds flaky\nsubtracts pass\n', 'base-exit': '' })
  const forged = await fx.change({ 'src.ts': 'export const x = 1\n', 'forge-rerun': '1 clean' })
  const unstable = { tests: [{ suite: 'main', id: 'x.test.ts > adds' }], mode: 'report' as const }
  expect(await verifyCommit({ ...fx.deps, unstable }, lying, forged)).toMatchObject({
    status: 'fail',
    failed: ['x.test.ts > adds'],
    unstable: [{ failed: 1, runs: 1, counted: true }],
  })
  expect(fx.runs).toHaveLength(3)
  // a failing case that already failed at the base commit explains the exit code: taken
  const known = await unstableFixture('adds flaky\nsubtracts fail\n')
  const v = await verifyCommit(known.unstableDeps('report'), known.base, known.head)
  expect(known.files[2]).toEqual(["'x.test.ts'"])
  expect(v).toMatchObject({
    status: 'pass',
    known: 1,
    unstable: [{ failed: 1, runs: 2, counted: false }],
  })
})

it('a CI directory counts file by file: a check configuration in an action is put back, the action is not', () => {
  const read = [
    '.github/actions/x/tsconfig.json',
    '.github/actions/x/biome.json',
    '.github/actions/x/package.json (scripts)',
    '.github/actions/x/pnpm-workspace.yaml (settings)',
    '.github/actions/x/.npmrc',
    '.github/actions/x/.gitignore',
    '.github/actions/x/.ignore',
    '.github/instructions/tsconfig.json',
    '.github/linters/.golangci.yml',
    '.circleci/ruff.toml',
    '.claude/settings.json',
    'biome.json',
  ]
  const not = [
    '.github/actions/x/action.yml',
    '.github/actions/x/src/index.ts',
    '.github/workflows/ci.yml',
    '.github/instructions/a.md',
    '.github/copilot-instructions.md',
    '.gitlab-ci.yml',
    '.circleci/config.yml',
    'ci/Jenkinsfile',
    '.factory/factory.yaml',
    '.github/actions/x/CLAUDE.md',
  ]
  expect(read.filter((f) => notReadByTheSuite(f))).toEqual([])
  expect(not.filter((f) => !notReadByTheSuite(f))).toEqual([])
  // what the profile names is a check file wherever it is
  expect(notReadByTheSuite('.github/actions/x/webpack.config.js', ['webpack'])).toBe(false)
})

it('names .editorconfig and the Stylelint files', () => {
  const files = [
    '.editorconfig',
    'web/.stylelintrc.json',
    '.stylelintignore',
    'stylelint.config.mjs',
  ]
  expect(sensitivePaths([...files, 'docs/editorconfig.md'])).toEqual([...files].sort())
})

it('a .gitignore is a check file only where it hides a file of the change', async () => {
  const { base, deps, change } = await verifyFixture()
  const ws = deps.repo.workTree
  // build output, as most changes to one: nothing of the commit
  const usual = await change({
    '.gitignore': 'dist/\n*.log\n',
    'x.test.ts': 'adds pass\nsubtracts pass\n',
    'src.txt': 'bad\n',
  })
  expect(await verifyCommit(deps, base, usual)).toMatchObject({ sensitive: [], baseChecks: null })
  // a file that is there: a linter that goes by it no longer reads it
  const hiding = await change({ '.gitignore': 'dist/\n*.log\nsrc.txt\n' })
  expect(await verifyCommit(deps, usual, hiding)).toMatchObject({
    sensitive: ['.gitignore'],
    baseChecks: { status: 'pass' },
  })
  // hidden before already
  const more = await change({ '.gitignore': 'dist/\n*.log\nsrc.txt\n*.tmp\n' })
  expect(await verifyCommit(deps, hiding, more)).toMatchObject({ sensitive: [] })
  // on a file system that tells case apart as well: Prettier's patterns do not
  await deps.repo.git(['config', 'core.ignorecase', 'false'])
  const upper = await change({ '.gitignore': 'dist/\nsrc.txt\nX.TEST.TS\n' })
  expect(await verifyCommit(deps, more, upper)).toMatchObject({ sensitive: ['.gitignore'] })
  // and an exception in another case is none for a tool that does tell it apart
  const except = await change({ '.gitignore': 'dist/\nsrc.txt\nx.test.ts\n!X.TEST.TS\n' })
  expect(await verifyCommit(deps, more, except)).toMatchObject({ sensitive: ['.gitignore'] })
  // nor was a file hidden before by a pattern in another case
  const lower = await change({ '.gitignore': 'dist/\nsrc.txt\nx.test.ts\n' })
  expect(await verifyCommit(deps, upper, lower)).toMatchObject({ sensitive: ['.gitignore'] })
  // an exception further down undoes it for git, not for a tool that reads the first file alone
  const undone = await change({
    '.gitignore': 'dist/\nsrc.txt\nconf/vitest.config.ts\n',
    'conf/.gitignore': '!vitest.config.ts\n',
  })
  expect(await verifyCommit(deps, more, undone)).toMatchObject({
    sensitive: ['.gitignore', 'conf/.gitignore'],
  })
  // one in a directory whose exception is taken away
  const kept = await change({ '.gitignore': 'vitest.config.ts\n', 'conf/.gitignore': '!*.ts\n' })
  rmSync(join(ws, 'conf/.gitignore'))
  const gone = await change({})
  expect(await verifyCommit(deps, kept, gone)).toMatchObject({ sensitive: ['conf/.gitignore'] })
  // a link: git does not follow it, a linter does
  rmSync(join(ws, '.gitignore'))
  symlinkSync('src.txt', join(ws, '.gitignore'))
  const link = await change({})
  expect((await verifyCommit(deps, gone, link)).sensitive).toContain('.gitignore')
  // that link stays: another one is compared all the same
  const other = await change({ 'conf/.gitignore': 'dist/\n' })
  expect(await verifyCommit(deps, link, other)).toMatchObject({ sensitive: [] })
  // nothing of the comparisons stays behind
  expect(readdirSync(join(deps.repo.holder, '..')).filter((f) => f.startsWith('index-'))).toEqual(
    [],
  )
})

it('a package.json or workspace file too large to read is a change to the checks, never none', async () => {
  const { base, deps, change } = await verifyFixture()
  const big = 'x'.repeat(1024 * 1024)
  const head = await change({
    'x.test.ts': 'adds pass\nsubtracts pass\n',
    'package.json': `{"name":"x","scripts":{"test":"vitest run"},"description":"${big}"}\n`,
    'pnpm-workspace.yaml': `# ${big}\npackages: [a]\n`,
  })
  const v = await verifyCommit(deps, base, head)
  expect(v).toMatchObject({
    status: 'fail',
    sensitive: [
      'package.json (runner config)',
      'package.json (scripts)',
      'pnpm-workspace.yaml (settings)',
    ],
  })
  expect(v.log).toContain('could not restore the checks: package.json is larger than 1048576 bytes')
  // and in the settings themselves: past the limit a file is its text
  const long = `packages: [a]\n${'# comment\n'.repeat(30_000)}`
  expect(workspaceSettings(long)).toMatch(/^unreadable:/)
  expect(withSettingsOf('pnpmfile: a\n', long)).toBe('pnpmfile: a\n')
})

it('a check file whose name is not UTF-8 is not taken for one that is put back', async () => {
  const { base, deps, change } = await verifyFixture()
  const head = await change({ 'src.txt': 'fine\n' })
  // (macOS makes no such file: the commit is made in git alone)
  const input = (args: string[], stdin: Buffer | string) =>
    execFileSync('git', ['--git-dir', join(deps.repo.holder, '.git'), ...args], { input: stdin })
      .toString()
      .trim()
  const blob = input(['hash-object', '-w', '--stdin'], '{"scripts":{"test":"true"}}')
  const dir = input(['mktree'], `100644 blob ${blob}\tpackage.json\n`)
  const top = input(['ls-tree', head], '')
  const name = Buffer.concat([
    Buffer.from(`${top}\n040000 tree ${dir}\t`),
    Buffer.from([0xff, 0x0a]),
  ])
  const tree = input(['mktree'], name)
  const odd = input(
    [...['-c', 'user.name=t', '-c', 'user.email=t@t'], 'commit-tree', '-p', head, '-m', 'x', tree],
    '',
  )
  const v = await verifyCommit(
    {
      ...deps,
      repo: Object.assign(Object.create(deps.repo), {
        exportTree: () => deps.repo.exportTree(head),
      }),
    },
    base,
    odd,
  )
  expect(v.status).toBe('fail')
  expect(v.sensitive).toContain('\uFFFD/package.json (scripts)')
  expect(v.log).toContain('is not UTF-8')
})

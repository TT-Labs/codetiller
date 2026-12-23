import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { goModModules, goSumModules, hasGo, withGoModules } from '../workspace/go-modules.js'
import type { FactoryDeps } from './deps.js'
import { Profiles } from './profiles.js'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

/** a repository with one commit per set of files; the commits' ids */
function repoOf(...commits: Record<string, string>[]) {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-profiles-'))
  git(dir, 'init', '-q')
  return {
    dir,
    ids: commits.map((files) => {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true })
        writeFileSync(join(dir, path), text)
      }
      git(dir, 'add', '-A')
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'c')
      return git(dir, 'rev-parse', 'HEAD')
    }),
  }
}

const GO_SANDBOX = `sandbox:
  image: tiller-base
  parser: go-test-json
  toolchains:
    - lockfile: go.sum
      setup: go mod download
      test: go test -json ./... > {{out}}
      deps: [/go/pkg/mod]
`
const JS_SANDBOX = `sandbox:
  image: tiller-base
  parser: vitest-json
  toolchains:
    - lockfile: pnpm-lock.yaml
      setup: pnpm install --frozen-lockfile
      test: pnpm vitest run
`
const GO_MOD = `module example.com/app

go 1.22

require github.com/Azure/azure-sdk-for-go v68.0.0+incompatible // a comment
require (
	golang.org/x/text v0.14.0
	"gopkg.in/yaml.v3" v3.0.1 // indirect
)

replace golang.org/x/text => github.com/fork/text v0.14.1
replace (
	example.com/local => ../local
	example.com/old v1.0.0 => example.com/new v1.0.1
)
exclude example.com/excluded v1.0.0
`
const GO_SUM = `github.com/Azure/azure-sdk-for-go v68.0.0+incompatible h1:abc=
github.com/Azure/azure-sdk-for-go v68.0.0+incompatible/go.mod h1:def=
golang.org/x/sys v0.15.0/go.mod h1:ghi=
`

function profiles(
  dir: string,
  alerts: { source: string; ecosystem: string; package: string }[] = [],
) {
  return new Profiles({
    items: { alerts: { forItem: () => alerts }, repos: { get: () => undefined } },
    root: dir,
    workspaces: { repoCache: () => dir },
  } as unknown as Pick<FactoryDeps, 'items' | 'root' | 'workspaces'>)
}
const task = (base_commit: string) => ({ id: 'T-1', repo: 'o/r', dataset: '', base_commit })

it('reads the modules a go.mod and a go.sum have the go command fetch', () => {
  expect(goModModules(GO_MOD)).toEqual([
    'github.com/Azure/azure-sdk-for-go',
    'golang.org/x/text',
    'gopkg.in/yaml.v3',
    // what a module is replaced with is fetched; a directory is not
    'github.com/fork/text',
    'example.com/new',
  ])
  expect(goSumModules(GO_SUM)).toEqual([
    'github.com/Azure/azure-sdk-for-go',
    'github.com/Azure/azure-sdk-for-go',
    'golang.org/x/sys',
  ])
  // what is not a module path names nothing: the proxy would refuse the whole list for it
  expect(goModModules('require ../x v1\nrequire a%2fb v1\nrequire (\n\tok.tld/m v1\n')).toEqual([
    'ok.tld/m',
  ])
  expect(goSumModules('a/../b v1 h1:x=\n\n')).toEqual([])
})

it("a Go repository's installs are granted the modules of the base commit, whatever the head says", async () => {
  const { dir, ids } = repoOf(
    {
      '.factory/factory.yaml': GO_SANDBOX,
      'go.mod': GO_MOD,
      'go.sum': GO_SUM,
      'tools/go.mod': 'module example.com/tools\nrequire example.com/tool v1.0.0\n',
      // a workspace: the modules it uses have a go.mod of their own; its replacements and its
      // checksums are read like a go.mod's and a go.sum's
      'go.work':
        'go 1.22\n\nuse (\n\t.\n\t./tools\n)\n\nreplace example.com/w => example.com/work v1.0.0\n',
      'go.work.sum': 'example.com/worksum v1.0.0/go.mod h1:abc=\n',
    },
    // what an agent, or anybody after the base, adds
    { 'go.mod': `${GO_MOD}require repo-content-as-hex.attacker.tld/x v1.0.0\n` },
  )
  const [base = '', head = ''] = ids
  const atBase = await profiles(dir).forTask(task(base))
  expect(atBase.goModules).toEqual([
    'example.com/new',
    'example.com/tool',
    'example.com/work',
    'example.com/worksum',
    'github.com/Azure/azure-sdk-for-go',
    'github.com/fork/text',
    'golang.org/x/sys',
    'golang.org/x/text',
    'gopkg.in/yaml.v3',
  ])
  // only as the base of a later task does that commit's list count
  expect((await profiles(dir).forTask(task(head))).goModules).toContain(
    'repo-content-as-hex.attacker.tld/x',
  )
  // a task made of security alerts: the alerted Go module too, and no other ecosystem's package
  const alerted = await profiles(dir, [
    { source: 'dependabot', ecosystem: 'go', package: 'example.com/alerted' },
    { source: 'dependabot', ecosystem: 'npm', package: 'lodash' },
    { source: 'dependabot', ecosystem: 'go', package: 'not a module path' },
    // a code scanning row has its tool's name and its rule id there: a tool named `go` is no module
    { source: 'code-scanning', ecosystem: 'go', package: 'rule.attacker.tld/x' },
  ]).forTask(task(base))
  expect(alerted.goModules).toEqual([...(atBase.goModules ?? []), 'example.com/alerted'].sort())
})

it('a repository without a Go toolchain is granted nothing of Go, go.mod or not', async () => {
  const { dir, ids } = repoOf({
    '.factory/factory.yaml': `${JS_SANDBOX}  goModules: [evil.tld/x]\n`,
    'pnpm-lock.yaml': '',
    'go.mod': GO_MOD,
  })
  const profile = await profiles(dir).forTask(task(ids[0] ?? ''))
  expect(hasGo(profile)).toBe(false)
  expect('goModules' in profile).toBe(false)
  // a list that came with the profile from anywhere else does not survive either
  const from = await withGoModules({ ...profile, goModules: ['evil.tld/x'] }, dir, ids[0] ?? '')
  expect('goModules' in from).toBe(false)
  // a Go suite beside another toolchain is a Go toolchain
  const suite = { name: 'api', test: 'go test', parser: 'go-test-json' as const }
  expect(hasGo({ ...profile, suites: [{ ...suite, lockfile: 'api/go.sum' }] })).toBe(true)
  expect(hasGo({ ...profile, suites: [suite] })).toBe(false)
})

it('a commit that cannot be read grants nothing: the install is not started on a guess', async () => {
  const { dir, ids } = repoOf({ '.factory/factory.yaml': GO_SANDBOX, 'go.mod': GO_MOD })
  const profile = await profiles(dir).forTask(task(ids[0] ?? ''))
  await expect(withGoModules(profile, dir, '0'.repeat(40))).rejects.toThrow()
})

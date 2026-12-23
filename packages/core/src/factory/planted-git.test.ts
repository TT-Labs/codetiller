import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { inferFailToPass } from '../evals/dataset/infer.js'
import { TaskSchema } from '../evals/dataset/task.js'
import { validateTask } from '../evals/dataset/validate.js'
import { collectEvidence } from '../evals/improve/collect.js'
import { RepoProfileSchema } from '../profile/profile.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { GitWorkspaces } from '../workspace/git.js'
import { TaskRepo } from './repo.js'
import { preflightFactory } from './test-support.testing.js'

// A repository's config names programs git runs. What is planted here only leaves a marker file.
vi.setConfig({ testTimeout: 30_000 })

const g = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

/** A repo cache of `o/r` with two commits (a.txt and test.txt differ), and the marker's path. */
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tiller-planted-')))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const cache = join(root, 'cache')
  const repo = join(cache, 'repos', 'o__r')
  mkdirSync(repo, { recursive: true })
  g(repo, 'init', '-q')
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n')
  writeFileSync(join(repo, 'a.txt'), 'base\n')
  writeFileSync(join(repo, 'test.txt'), 'old\n')
  writeFileSync(join(repo, 'l'), 'lock\n')
  g(repo, 'add', '-A')
  g(repo, 'commit', '-qm', 'base')
  const base = g(repo, 'rev-parse', 'HEAD')
  writeFileSync(join(repo, 'a.txt'), 'fix!\n')
  writeFileSync(join(repo, 'test.txt'), 'new\n')
  g(repo, 'commit', '-qam', 'fix')
  const fix = g(repo, 'rev-parse', 'HEAD')
  return { root, cache, repo, base, fix, marker: join(root, 'ran-on-host') }
}

/** Ways to have `git` run a program, written as a container that owns `dir` can. */
const PLANTS: Record<string, (dir: string, marker: string) => void> = {
  fsmonitor: (dir, marker) => g(dir, 'config', 'core.fsmonitor', `touch ${marker}; false`),
  filter: (dir, marker) => {
    for (const way of ['clean', 'smudge'])
      g(dir, 'config', `filter.planted.${way}`, `touch ${marker}; cat`)
    writeFileSync(join(dir, '.gitattributes'), '* filter=planted\n')
    // as long as before, and changed since the index was written: git has to read it
    for (const f of ['a.txt', 'x.txt'])
      if (existsSync(join(dir, f)))
        writeFileSync(join(dir, f), readFileSync(join(dir, f), 'utf8').replace(/./g, '#'))
  },
  hooks: (dir, marker) => {
    const hooks = join(dir, '.git', 'planted')
    mkdirSync(hooks, { recursive: true })
    for (const h of ['post-checkout', 'pre-commit', 'post-index-change', 'reference-transaction']) {
      writeFileSync(join(hooks, h), `#!/bin/sh\ntouch ${marker}\n`)
      chmodSync(join(hooks, h), 0o755)
    }
    g(dir, 'config', 'core.hooksPath', hooks)
  },
  'a .git file': (dir, marker) => {
    rmSync(join(dir, 'store'), { recursive: true, force: true })
    renameSync(join(dir, '.git'), join(dir, 'store'))
    writeFileSync(join(dir, '.git'), 'gitdir: store\n')
    g(dir, 'config', 'core.fsmonitor', `touch ${marker}; false`)
    g(dir, 'config', 'core.worktree', dir)
  },
}

const SITES: Record<
  string,
  (w: GitWorkspaces, ws: string, f: ReturnType<typeof fixture>) => Promise<void>
> = {
  switchTo: (w, ws, f) => w.switchTo(ws, f.fix),
  checkoutFiles: (w, ws, f) => w.checkoutFiles(ws, f.fix, ['test.txt']),
  reset: (w, ws) => w.reset(ws, ['/node_modules']),
  applyPatch: (w, ws, f) => {
    const plain = ['--no-ext-diff', '--no-textconv']
    const patch = g(f.repo, 'diff', ...plain, f.base, f.fix, '--', 'test.txt')
    writeFileSync(join(f.root, 'p'), `${patch}\n`)
    return w.applyPatch(ws, join(f.root, 'p'))
  },
}

for (const [site, call] of Object.entries(SITES))
  for (const [plant, write] of Object.entries(PLANTS))
    it(`${site} runs nothing a container planted (${plant})`, async () => {
      const f = fixture()
      const w = new GitWorkspaces(f.cache)
      const ws = await w.create('o/r', f.base, 'x')
      write(ws, f.marker)
      rmSync(f.marker, { force: true })
      await call(w, ws, f)
      expect(existsSync(f.marker)).toBe(false)
      if (site !== 'reset') expect(readFileSync(join(ws, 'test.txt'), 'utf8')).toBe('new\n')
      else expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toBe('base\n')
    })

it('the .git a test sees is as git would have left it, whatever ran before', async () => {
  const f = fixture()
  const w = new GitWorkspaces(f.cache)
  const ws = await w.create('o/r', f.base, 'x')
  expect(g(ws, 'rev-parse', 'HEAD')).toBe(f.base)
  expect(g(ws, 'status', '--porcelain')).toBe('')
  expect(g(ws, 'remote', 'get-url', 'origin')).toBe(f.repo)
  await w.checkoutFiles(ws, f.fix, ['test.txt'])
  expect(g(ws, 'status', '--porcelain')).toBe('M  test.txt')
  // a test commits, and leaves files: ignored ones stay on a switch
  mkdirSync(join(ws, 'node_modules'))
  writeFileSync(join(ws, 'node_modules', 'm'), 'x')
  writeFileSync(join(ws, 'left.txt'), 'x')
  g(ws, 'commit', '-qm', 'by a test')
  await w.switchTo(ws, f.fix)
  expect(g(ws, 'rev-parse', 'HEAD')).toBe(f.fix)
  expect(g(ws, 'status', '--porcelain')).toBe('?? left.txt')
  expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toBe('fix!\n')
  await w.reset(ws, ['/node_modules'])
  expect(g(ws, 'status', '--porcelain')).toBe('')
  expect(existsSync(join(ws, 'node_modules', 'm'))).toBe(true)
  await w.dispose(ws)
  expect(readdirSync(join(f.cache, 'work'))).toEqual([])
})

it('no file of the workspace is a file of the repo cache under another name', async () => {
  const f = fixture()
  const ws = await new GitWorkspaces(f.cache).create('o/r', f.base, 'x')
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
    )
  const objects = files(join(ws, '.git', 'objects'))
  expect(objects.length).toBeGreaterThan(0)
  for (const o of objects) expect(statSync(o).nlink).toBe(1)
})

it('a directory a container turned into a link is not written through', async () => {
  const f = fixture()
  mkdirSync(join(f.repo, 'd'))
  writeFileSync(join(f.repo, 'd', 'f'), 'tracked\n')
  g(f.repo, 'add', '-A')
  g(f.repo, 'commit', '-qm', 'dir')
  const w = new GitWorkspaces(f.cache)
  const ws = await w.create('o/r', g(f.repo, 'rev-parse', 'HEAD'), 'x')
  const outside = join(f.root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'f'), 'the host has it\n')
  rmSync(join(ws, 'd'), { recursive: true })
  symlinkSync(outside, join(ws, 'd'))
  await w.reset(ws, [])
  expect(readFileSync(join(outside, 'f'), 'utf8')).toBe('the host has it\n')
  expect(readFileSync(join(ws, 'd', 'f'), 'utf8')).toBe('tracked\n')
})

/** A sandbox whose every container plants in its workspace, then reports one passing test. */
function planting(plant: (tree: string) => void): Sandbox {
  return {
    exec: async (req) => {
      const at = (c: string) => req.mounts?.find((m) => m.container === c)?.host
      const tree = at('/workspace')
      if (tree) plant(tree)
      const out = at('/tiller-out')
      const test = { ancestorTitles: [], title: 't', status: 'passed' }
      if (out)
        writeFileSync(
          join(out, 'report.json'),
          JSON.stringify({ testResults: [{ name: '/workspace/t', assertionResults: [test] }] }),
        )
      const cold = req.cmd[0] === 'test'
      return { exitCode: cold ? 1 : 0, timedOut: false, stdout: '', stderr: '', duration_s: 0 }
    },
  }
}

for (const [plant, write] of Object.entries(PLANTS)) {
  /** what ran during `call`, with a sandbox that plants each time a container runs */
  const during = async (
    call: (f: ReturnType<typeof fixture>, sandbox: Sandbox) => Promise<unknown>,
  ) => {
    const f = fixture()
    let planted = 0
    const sandbox = planting((tree) => {
      const before = existsSync(f.marker)
      // a tree that has it already keeps it
      if (statSync(join(tree, '.git')).isDirectory()) write(tree, f.marker)
      // planting runs git itself: only what the host runs counts
      if (!before) rmSync(f.marker, { force: true })
      planted++
    })
    await call(f, sandbox)
    expect(planted).toBeGreaterThan(1)
    expect(existsSync(f.marker)).toBe(false)
  }
  const profile = RepoProfileSchema.parse({
    image: 'i',
    toolchains: [{ lockfile: 'l', setup: 's', test: 'T {{out}}' }],
    parser: 'vitest-json',
  })
  const task = (f: ReturnType<typeof fixture>) =>
    TaskSchema.parse({
      id: 'o-r-1',
      repo: 'o/r',
      base_commit: f.base,
      fix_commit: f.fix,
      issue: { title: 't', body: 'b' },
      hidden_tests: ['test.txt'],
      fail_to_pass: ['t > t'],
      pass_to_pass: 'suite',
    })

  it(`validating a dataset task runs nothing planted (${plant})`, () =>
    during((f, sandbox) =>
      validateTask(
        { ...task(f), spec_hash: '' },
        profile,
        { sandbox, workspaces: new GitWorkspaces(f.cache) },
        1,
      ),
    ))

  it(`inferring a dataset task runs nothing planted (${plant})`, () =>
    during((f, sandbox) =>
      inferFailToPass(task(f), profile, { sandbox, workspaces: new GitWorkspaces(f.cache) }, 1),
    ))

  it(`collecting evidence runs nothing planted (${plant})`, () =>
    during(async (f, sandbox) => {
      const artifactsDir = join(f.root, 'artifacts')
      mkdirSync(join(artifactsDir, 'run-1'), { recursive: true })
      writeFileSync(
        join(artifactsDir, 'run-1', 'diff.patch'),
        `${g(f.repo, 'diff', f.base, f.fix, '--', 'a.txt')}\n`,
      )
      const workspaces = new GitWorkspaces(f.cache)
      const deps = { sandbox, workspaces, profile, artifactsDir }
      const e = await collectEvidence({ id: 'run-1', task: { ...task(f), spec_hash: '' } }, deps)
      expect(e.failing_output).toContain('all hidden tests pass')
    }))

  it(`onboarding's second run of a suite runs nothing planted (${plant})`, async () => {
    const run = await preflightFactory('unused')
    onTestFinished(() => rmSync(run.root, { recursive: true, force: true }))
    const remote = join(run.root, 'remote')
    mkdirSync(join(remote, '.factory'), { recursive: true })
    writeFileSync(
      join(remote, '.factory', 'factory.yaml'),
      'sandbox:\n  image: img\n  toolchains:\n    - { lockfile: a.txt, setup: s, test: "T {{out}}", deps: [node_modules] }\n  parser: vitest-json\n',
    )
    g(remote, 'add', '-A')
    g(remote, 'commit', '-qm', 'profile')
    const marker = join(run.root, 'ran-on-host')
    const seen: string[] = []
    const deps = (run.factory as unknown as { deps: { sandbox: Sandbox } }).deps
    deps.sandbox = planting((tree) => {
      const ran = existsSync(marker)
      // the tree as this container gets it, by its own git
      seen.push(
        `${g(tree, 'status', '--porcelain')}|${existsSync(join(tree, 'node_modules', 'm'))}`,
      )
      if (statSync(join(tree, '.git')).isDirectory()) write(tree, marker)
      mkdirSync(join(tree, 'node_modules'), { recursive: true })
      writeFileSync(join(tree, 'node_modules', 'm'), 'x')
      writeFileSync(join(tree, 'stray.txt'), 'x')
      if (!ran) rmSync(marker, { force: true })
    })
    const o = await run.factory.onboard('o/r', { config: 'c' })
    expect(existsSync(marker)).toBe(false)
    expect(o.check).toMatchObject({
      installed: true,
      suites: [{ name: 'main', tests: 1, failing: 0, rerun: { tests: 1, unstable: [] } }],
    })
    // the second run got the tree as checked out, the mountpoint of the dependencies kept
    expect(seen.at(-1)).toMatch(/^(\?\? node_modules\/)?\|true$/)
  })
}

/** every method of a task's repository that has git read the work tree */
const METHODS: Record<string, (r: TaskRepo, f: ReturnType<typeof fixture>) => Promise<unknown>> = {
  commitAll: (r) => r.commitAll('x'),
  commitPaths: (r) => r.commitPaths(['a.txt'], 'x'),
  changes: (r) => r.changes(),
  uncommitted: (r) => r.uncommitted(),
  conflicts: (r) => r.conflicts(),
  restorePaths: (r) => r.restorePaths(['a.txt']),
  merge: async (r, f) => {
    await r.fetch(f.repo, f.fix)
    return r.merge(f.fix, 'merge')
  },
}

for (const [method, call] of Object.entries(METHODS))
  for (const [plant, write] of Object.entries(PLANTS))
    it(`TaskRepo.${method} runs nothing of a repository inside the work tree (${plant})`, async () => {
      const f = fixture()
      const ws = join(f.root, 'ws')
      const repo = new TaskRepo(join(f.root, 'ws.repo'), ws)
      await repo.init(f.repo, f.base, 't')
      const sub = join(ws, 'sub')
      mkdirSync(sub)
      g(sub, 'init', '-q')
      writeFileSync(join(sub, 'x.txt'), 'x\n')
      g(sub, 'add', '-A')
      g(sub, 'commit', '-qm', 's')
      writeFileSync(
        join(ws, '.gitmodules'),
        '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n\tfetchRecurseSubmodules = true\n',
      )
      // recorded by an earlier round, then planted in
      expect(await repo.commitAll('round 1')).toBeDefined()
      write(sub, f.marker)
      rmSync(f.marker, { force: true })
      await call(repo, f)
      expect(existsSync(f.marker)).toBe(false)
    })

/** a task's workspace with a repository `sub` in it, which an earlier round recorded */
async function withSub(f: ReturnType<typeof fixture>) {
  const ws = join(f.root, 'ws')
  const repo = new TaskRepo(join(f.root, 'ws.repo'), ws)
  await repo.init(f.repo, f.base, 't')
  const sub = join(ws, 'sub')
  mkdirSync(sub)
  g(sub, 'init', '-q')
  writeFileSync(join(sub, 'x.txt'), 'x\n')
  g(sub, 'add', '-A')
  g(sub, 'commit', '-qm', 's')
  expect(await repo.commitAll('round 1')).toBeDefined()
  return { ws, repo, sub }
}

for (const [method, call] of Object.entries(METHODS))
  it(`TaskRepo.${method} runs nothing of a repository that was away when it looked`, async () => {
    const f = fixture()
    const { repo, sub } = await withSub(f)
    PLANTS.filter?.(sub, f.marker)
    rmSync(f.marker, { force: true })
    const away = join(f.root, 'away')
    renameSync(sub, away)
    // back right before the first call that reads the work tree
    const git = repo.git.bind(repo)
    repo.git = (args, env) => {
      if (!['ls-files', 'update-index', 'rev-parse'].includes(args[0] as string))
        if (existsSync(away)) renameSync(away, sub)
      return git(args, env)
    }
    await call(repo, f)
    expect(existsSync(sub)).toBe(true)
    expect(existsSync(f.marker)).toBe(false)
  })

it('a merge goes on without a recorded repository that is gone; the next commit removes it', async () => {
  const f = fixture()
  const { repo, sub } = await withSub(f)
  rmSync(sub, { recursive: true })
  await repo.fetch(f.repo, f.fix)
  expect(await repo.merge(f.fix, 'merge')).toHaveProperty('head')
  const next = (await repo.commitAll('remove')) as string
  expect(await repo.paths(next)).not.toContain('sub')
})

/** The configuration of the host's user names programs too, and the attributes when they run. */
function hostConfig(f: ReturnType<typeof fixture>) {
  const ran = (after: string) => `"touch ${f.marker}; ${after}"`
  const file = join(f.root, 'gitconfig')
  writeFileSync(
    file,
    `[filter "host"]\n\tclean = ${ran('cat')}\n\tsmudge = ${ran('cat')}\n` +
      `[merge "host"]\n\tdriver = ${ran('false')}\n` +
      `[diff "host"]\n\ttextconv = ${ran('cat')}\n[diff]\n\texternal = ${ran('true')}\n`,
  )
  rmSync(f.marker, { force: true })
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  return file
}
const BY_HOST = '* filter=host merge=host diff=host\n'
const WHERE = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']

for (const [method, call] of Object.entries({
  ...METHODS,
  exportTree: (r: TaskRepo) => r.exportTree('HEAD'),
  checkoutInto: (r: TaskRepo, f: ReturnType<typeof fixture>) =>
    r.checkoutInto('HEAD', f.root, ['a.txt']),
  diff: (r: TaskRepo) => r.diff('HEAD~1', 'HEAD'),
  'git show': (r: TaskRepo) => r.git(['show', 'HEAD:a.txt']),
}))
  it.each(WHERE)(`TaskRepo.${method} runs no program of the host's own git (%s)`, async (where) => {
    const f = fixture()
    const ws = join(f.root, 'ws')
    const repo = new TaskRepo(join(f.root, 'ws.repo'), ws)
    await repo.init(f.repo, f.base, 't')
    writeFileSync(join(ws, '.gitattributes'), BY_HOST)
    // both sides changed it: a merge asks its driver
    writeFileSync(join(ws, 'a.txt'), 'ours\n')
    await repo.commitAll('round 1')
    if (method !== 'merge') writeFileSync(join(ws, 'a.txt'), 'more\n')
    vi.stubEnv(where, hostConfig(f))
    await call(repo, f)
    expect(existsSync(f.marker)).toBe(false)
  })

for (const [site, call] of Object.entries({
  ...SITES,
  create: (w: GitWorkspaces, _: string, f: ReturnType<typeof fixture>) =>
    w.create('o/r', f.fix, 'y'),
  createIsolated: (w: GitWorkspaces, _: string, f: ReturnType<typeof fixture>) =>
    w.createIsolated('o/r', f.fix, 'y'),
  init: (_: GitWorkspaces, __: string, f: ReturnType<typeof fixture>) =>
    new TaskRepo(join(f.root, 't.repo'), join(f.root, 't')).init(f.repo, f.fix, 't'),
}))
  it.each(WHERE)(`${site} runs no program of the host's own git (%s)`, async (where) => {
    const f = fixture()
    for (const commit of ['base', 'fix'] as const) {
      g(f.repo, 'checkout', '-q', f[commit])
      writeFileSync(join(f.repo, '.gitattributes'), BY_HOST)
      g(f.repo, 'add', '-A')
      g(f.repo, 'commit', '-qm', `${commit} with attributes`)
      f[commit] = g(f.repo, 'rev-parse', 'HEAD')
    }
    const w = new GitWorkspaces(f.cache)
    const ws = await w.create('o/r', f.base, 'x')
    writeFileSync(join(ws, 'a.txt'), 'BASE\n')
    vi.stubEnv(where, hostConfig(f))
    await call(w, ws, f)
    expect(existsSync(f.marker)).toBe(false)
  })

for (const way of ['init.templateDir', 'GIT_TEMPLATE_DIR'])
  it(`a config in the host's template for new repositories is in none of ours (${way})`, async () => {
    const f = fixture()
    g(f.repo, 'checkout', '-q', f.base)
    writeFileSync(join(f.repo, '.gitattributes'), BY_HOST)
    g(f.repo, 'add', '-A')
    g(f.repo, 'commit', '-qm', 'attributes')
    const commit = g(f.repo, 'rev-parse', 'HEAD')
    const template = join(f.root, 'template')
    mkdirSync(template)
    renameSync(hostConfig(f), join(template, 'config'))
    const config = join(f.root, 'host')
    writeFileSync(config, `[init]\n\ttemplateDir = ${template}\n`)
    if (way === 'GIT_TEMPLATE_DIR') vi.stubEnv(way, template)
    else vi.stubEnv('GIT_CONFIG_GLOBAL', config)
    const w = new GitWorkspaces(f.cache)
    await w.create('o/r', commit, 'x')
    expect(existsSync(f.marker), 'create').toBe(false)
    await w.createIsolated('o/r', commit, 'y')
    expect(existsSync(f.marker), 'createIsolated').toBe(false)
    const ws = join(f.root, 'ws')
    const repo = new TaskRepo(join(f.root, 'ws.repo'), ws)
    await repo.init(f.repo, commit, 't')
    expect(existsSync(f.marker), 'init').toBe(false)
    writeFileSync(join(ws, 'a.txt'), 'BASE\n')
    await repo.commitAll('x')
    expect(existsSync(f.marker), 'commitAll').toBe(false)
  })

it("the host's own git configuration still holds between repositories", async () => {
  const f = fixture()
  const repo = new TaskRepo(join(f.root, 'ws.repo'), join(f.root, 'ws'))
  await repo.init(f.repo, f.base, 't')
  const config = join(f.root, 'gitconfig')
  writeFileSync(config, `[url "${f.root}/"]\n\tinsteadOf = "mirror:"\n`)
  vi.stubEnv('GIT_CONFIG_GLOBAL', config)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  await repo.fetch('mirror:cache/repos/o__r', f.fix)
  await repo.push('mirror:cache/repos/o__r', 't')
  expect(g(f.repo, 'rev-parse', 't')).toBe(f.base)
})

it('a repository inside the work tree: recorded when new, its removal committed', async () => {
  const f = fixture()
  const ws = join(f.root, 'ws')
  const repo = new TaskRepo(join(f.root, 'ws.repo'), ws)
  await repo.init(f.repo, f.base, 't')
  const sub = join(ws, 'sub')
  mkdirSync(sub)
  g(sub, 'init', '-q')
  g(sub, 'commit', '-qm', 's', '--allow-empty')
  const first = (await repo.commitAll('add')) as string
  expect(await repo.git(['ls-tree', first, 'sub'])).toContain('160000 commit')
  writeFileSync(join(ws, 'a.txt'), 'more\n')
  const second = (await repo.commitAll('more')) as string
  expect(await repo.git(['ls-tree', second, 'sub'])).toContain('160000 commit')
  expect(await repo.uncommitted()).toEqual({ diff: '', untracked: [] })
  rmSync(sub, { recursive: true })
  const third = (await repo.commitAll('remove')) as string
  expect(await repo.paths(third)).not.toContain('sub')
})

it('a conflict over a repository inside the work tree runs nothing of it, and is told', async () => {
  const f = fixture()
  const ws = join(f.root, 'ws')
  const repo = new TaskRepo(join(f.root, 'ws.repo'), ws)
  await repo.init(f.repo, f.base, 't')
  const sub = join(ws, 'sub')
  mkdirSync(sub)
  g(sub, 'init', '-q')
  writeFileSync(join(sub, 'x.txt'), 'x\n')
  g(sub, 'add', '-A')
  g(sub, 'commit', '-qm', 's')
  await repo.commitAll('ours')
  // the base branch got another commit at the same path
  g(f.repo, 'update-index', '--add', '--cacheinfo', `160000,${f.base},sub`)
  g(f.repo, 'commit', '-qm', 'theirs')
  const theirs = g(f.repo, 'rev-parse', 'HEAD')
  await repo.fetch(f.repo, theirs)
  PLANTS.filter?.(sub, f.marker)
  rmSync(f.marker, { force: true })
  expect(await repo.merge(theirs, 'merge')).toEqual({ conflicts: ['sub'] })
  expect(existsSync(f.marker), 'merge').toBe(false)
  await repo.uncommitted()
  expect(existsSync(f.marker), 'uncommitted').toBe(false)
  expect(await repo.conflicts()).toEqual(['sub'])
  expect(existsSync(f.marker), 'conflicts').toBe(false)
  expect(await repo.commitAll('resolved')).toBeDefined()
  expect(existsSync(f.marker), 'commitAll').toBe(false)
})

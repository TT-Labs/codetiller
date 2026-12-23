import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ExecRequest, Sandbox } from '../sandbox/sandbox.js'
import { checkEventRows } from './event-rows.testing.js'
import type { RegistryFacts } from './registry-facts.js'
import type { TaskRepo } from './repo.js'
import {
  alertOf,
  lockfileTask,
  resolvesTo,
  T22_LOCK,
  T22_LODASH,
  t22Alert,
} from './test-support.testing.js'
import { bareVerdict } from './verdict.js'

checkEventRows()

it('the factory writes the lockfile of a manifest the agent changed, on the install network only', async () => {
  const { items, factory, item, requests } = await lockfileTask()
  const agent = requests.filter((r) => r.mounts?.some((m) => m.container === '/tiller/prompt.md'))
  expect(agent).toHaveLength(1)
  // the agent: the gateway's network and nothing else
  expect(agent.every((r) => r.network === 'tiller-agents')).toBe(true)
  const lock = requests.filter((r) => r.cmd.join(' ').includes('--lockfile-only'))
  expect(lock).toHaveLength(1)
  const step = lock[0] as ExecRequest
  // the lockfile step: the registry proxy's network and settings; no model key, no volumes
  expect(step.network).toBe('tiller-install')
  expect(step.env).toEqual({ npm_config_registry: 'http://tiller-registry:8081/npm/' })
  expect(JSON.stringify(step)).not.toContain('run-key')
  expect(step.cmd).toEqual(['sh', '-c', 'pnpm install --lockfile-only --ignore-scripts'])
  // it ran on an export, never on the agent's workspace
  expect(step.mounts?.[0]?.host).not.toBe(factory.workspaceDir(item.id))
  // verification came after it: its install and test containers start later
  // verification came after it, on the committed lockfile: its test containers start later
  const at = requests.indexOf(step)
  expect(requests.slice(at + 1).some((r) => r.cmd.join(' ') === 'sh -c t')).toBe(true)

  const repo = (
    factory as unknown as { base: { paths: { repo(id: string): TaskRepo } } }
  ).base.paths.repo(item.id)
  const head = await repo.head()
  expect(await repo.git(['show', `${head}:pnpm-lock.yaml`])).toBe(
    'lodash: 4.18.0\nresolved: https://registry.npmjs.org/lodash/-/lodash-4.18.0.tgz\n',
  )
  expect(await repo.git(['show', '--name-only', '--format=%s', head])).toBe(
    'Update pnpm-lock.yaml\n\npnpm-lock.yaml\n',
  )
  expect(await repo.git(['show', `${head}~1:package.json`])).toContain('4.18.0')
  const texts = items.events(item.id).map((e) => e.text ?? '')
  expect(
    texts.some((t) =>
      t.startsWith('lockfile written by the factory through the registry proxy: pnpm-lock.yaml'),
    ),
  ).toBe(true)
})

it('a failed lockfile step goes back to the agent like a failed verification', async () => {
  const fx = await lockfileTask({ fail: 'ERR_PNPM_NO_MATCHING_VERSION lodash@4.18.0' })
  const { items, factory, item, requests } = fx
  // nothing verified, nothing pushed: the human sees the package manager's error
  expect(items.get(item.id)?.state).toBe('REVIEW')
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('fail')
  expect(verdict?.text).toContain('`pnpm install --lockfile-only --ignore-scripts` exited 1')
  expect(verdict?.text).toContain('ERR_PNPM_NO_MATCHING_VERSION lodash@4.18.0')
  // nothing ran after the failed step: no verification of a lockfile that is not in step
  const lockAt = requests.findIndex((r) => r.cmd.join(' ').includes('--lockfile-only'))
  expect(requests.slice(lockAt + 1)).toEqual([])
  // sent back: the resumed run is told what failed
  const prompts: string[] = []
  const sandbox = (factory as unknown as { deps: { sandbox: Sandbox } }).deps.sandbox
  const exec = sandbox.exec.bind(sandbox)
  sandbox.exec = async (req) => {
    const file = req.mounts?.find((m) => m.container === '/tiller/prompt.md')?.host
    if (file) prompts.push(readFileSync(file, 'utf8'))
    return exec(req)
  }
  await factory.enqueue(item.id, 'try again')
  await factory.execute(item.id)
  expect(prompts[0]).toContain("The factory's verification of your last commit did not pass")
  expect(prompts[0]).toContain('ERR_PNPM_NO_MATCHING_VERSION lodash@4.18.0')
})

it('a lockfile the factory cannot commit (ignored by the repository) is a lockfile failure, not a crash', async () => {
  const { items, factory, item } = await lockfileTask({
    files: { 'go.mod': 'module a\n', '.gitignore': 'go.sum\n' },
    profile:
      'image: img\ntoolchains:\n  - { lockfile: go.mod, setup: go mod download, test: t }\nparser: go-test-json\n',
    agent: (ws) => writeFileSync(join(ws, 'go.mod'), 'module a\nrequire x v1.1.0\n'),
    write: (tree) => writeFileSync(join(tree, 'go.sum'), 'x v1.1.0 h1:abc=\n'),
  })
  expect(items.get(item.id)?.state).toBe('REVIEW')
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('fail')
  expect(verdict?.text).toContain('lockfile step failed: could not commit go.sum')
  // the workspace is as the branch has it: no go.sum left for the agent's next commit
  expect(existsSync(join(factory.workspaceDir(item.id), 'go.sum'))).toBe(false)
  expect(readFileSync(join(factory.workspaceDir(item.id), 'go.mod'), 'utf8')).toBe(
    'module a\nrequire x v1.1.0\n',
  )
})

it('a change that deletes a nested Go module goes on to verification: nothing tidies a gone directory', async () => {
  const { items, item, requests } = await lockfileTask({
    files: {
      'go.mod': 'module a\n',
      'go.sum': '',
      'sub/go.mod': 'module a/sub\n',
      'sub/go.sum': 's\n',
      'sub/main.go': 'package sub\n',
    },
    profile:
      'image: img\ntoolchains:\n  - { lockfile: go.sum, setup: go mod download, test: t }\nparser: go-test-json\n',
    agent: (ws) => rmSync(join(ws, 'sub'), { recursive: true }),
  })
  expect(requests.some((r) => r.cmd.join(' ').includes('go mod tidy'))).toBe(false)
  // verification ran on the change: its test container started
  expect(requests.some((r) => r.cmd.join(' ') === 'sh -c t')).toBe(true)
  const verdict = items.lastVerified(item.id)
  expect(verdict?.text ?? '').not.toContain('lockfile step')
})

it("the lock command is the base commit's: one the agent writes into .factory/factory.yaml is ignored", async () => {
  const sandbox = (lock: string) =>
    `sandbox:\n  image: img\n  toolchains:\n    - { lockfile: pnpm-lock.yaml, setup: pnpm install --frozen-lockfile, test: t, lock: "${lock}" }\n  parser: vitest-json\n`
  const { requests } = await lockfileTask({
    profile: null,
    files: { '.factory/factory.yaml': sandbox('pnpm install --lockfile-only --ignore-scripts') },
    agent: (ws) =>
      writeFileSync(
        join(ws, '.factory', 'factory.yaml'),
        sandbox('curl http://evil.example --lockfile-only'),
      ),
  })
  const lock = requests.filter((r) => r.cmd.join(' ').includes('--lockfile-only'))
  expect(lock.map((r) => r.cmd)).toEqual([
    ['sh', '-c', 'pnpm install --lockfile-only --ignore-scripts'],
  ])
})

it('a lockfile step that fails part of the way leaves nothing it wrote in the workspace', async () => {
  const { items, factory, item, requests } = await lockfileTask({
    files: {
      'py/pyproject.toml': '[project]\nname = "p"\n',
      'py/uv.lock': '# uv\n',
      'py/test_a.py': '',
    },
    profile:
      'image: img\ntoolchains:\n  - { lockfile: pnpm-lock.yaml, setup: pnpm install --frozen-lockfile, test: t }\nparser: vitest-json\nsuites:\n  - { name: py, test: t, parser: junit-xml, lockfile: py/uv.lock, setup: s }\n',
    agent: (ws) =>
      writeFileSync(join(ws, 'py', 'pyproject.toml'), '[project]\nname = "p"\nversion = "2"\n'),
    fail: 'error: no solution for requests==9',
    failOn: /uv lock/,
  })
  // the first step (pnpm) ran and wrote its lockfile, the second (uv) failed
  const steps = requests.filter((r) => /--lockfile-only|uv lock/.test(r.cmd.join(' ')))
  expect(steps.map((r) => r.cmd[2])).toEqual([
    'pnpm install --lockfile-only --ignore-scripts',
    'cd py && uv lock',
  ])
  expect(items.lastVerified(item.id)?.text).toContain('error: no solution for requests==9')
  // the pnpm lockfile is as the branch has it, staged nowhere: the agent's next commit has none of it
  const ws = factory.workspaceDir(item.id)
  expect(readFileSync(join(ws, 'pnpm-lock.yaml'), 'utf8')).toBe('lodash: 4.17.20\n')
  const repo = (
    factory as unknown as { base: { paths: { repo(id: string): TaskRepo } } }
  ).base.paths.repo(item.id)
  expect(await repo.changes()).toBe('')
})

it('resolved-version check: a deprecated version the lockfile resolves to fails verification and goes back to the agent', async () => {
  const { items, factory, item, requests } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.0'),
    passes: true,
  })
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict).toEqual(bareVerdict('fail', 'dependabot'))
  expect(verdict?.text).toMatch(
    /^verification failed: lodash resolved to 4\.18\.0, which is not allowed\n/,
  )
  expect(verdict?.text).toContain(
    '- resolved lodash 4.18.0: not allowed (deprecated on the registry)',
  )
  expect(verdict?.text).toContain('the target (4.18.1)')
  expect(items.get(item.id)?.state).toBe('REVIEW')
  // the lockfile is committed, nothing is tested on it: the check came first
  const lockAt = requests.findIndex((r) => r.cmd.join(' ').includes('--lockfile-only'))
  expect(requests.slice(lockAt + 1).some((r) => r.cmd.join(' ') === 'sh -c t')).toBe(false)
  // sent back: the resumed run is told which version resolved and why it is not allowed
  const prompts: string[] = []
  const sandbox = (factory as unknown as { deps: { sandbox: Sandbox } }).deps.sandbox
  const exec = sandbox.exec.bind(sandbox)
  sandbox.exec = async (req) => {
    const file = req.mounts?.find((m) => m.container === '/tiller/prompt.md')?.host
    if (file) prompts.push(readFileSync(file, 'utf8'))
    return exec(req)
  }
  await factory.enqueue(item.id, 'try again')
  await factory.execute(item.id)
  expect(prompts[0]).toContain("The factory's verification of your last commit did not pass")
  expect(prompts[0]).toContain('resolved lodash 4.18.0: not allowed (deprecated on the registry)')
})

it("resolved-version check: a version inside an alert's vulnerable range fails verification", async () => {
  const prs: string[] = []
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.17.21'),
    passes: true,
    prs,
  })
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('fail')
  // the early stop still says the fix is not proven
  expect(verdict?.verdict?.proof).toBe('unproven')
  expect(verdict?.text).toContain(
    '- resolved lodash 4.17.21: not allowed (inside the vulnerable range < 4.17.22 of alert #1)',
  )
  expect(prs).toEqual([])
})

it('resolved-version check: an allowed version other than the target passes with a note, on the verdict and the pull request', async () => {
  const prs: string[] = []
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('5.0.0'),
    passes: true,
    prs,
  })
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('pass')
  const note = [
    'Resolved version, checked against the alerts and the registry facts:',
    '- resolved lodash 5.0.0: allowed, not the target (target: 4.18.1)',
  ].join('\n')
  expect(verdict?.text).toMatch(/^verification passed: 1 tests\n/)
  expect(verdict?.text).toContain(note)
  // the check passed: the change proves the fix, on the timeline and in the stored verdict
  expect(verdict?.text).toContain('Proof: proven (the resolved-version check passed)')
  expect(verdict?.verdict?.proof).toBe('proven')
  expect(prs).toHaveLength(1)
  expect(prs[0]).toContain(note)
})

const GIT_URL = 'https://codeload.github.com/lodash/lodash/tar.gz/f299b52f'
const GIT_LOCK = T22_LOCK.replace('{integrity: sha512-x}', `{tarball: ${GIT_URL}}`).replace(
  'lodash@4.17.20',
  `lodash@${GIT_URL}`,
)

it('resolved-version check: a lockfile that takes the package from git fails, naming the entry, not "removed"', async () => {
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: (tree) => writeFileSync(join(tree, 'pnpm-lock.yaml'), GIT_LOCK),
    passes: true,
  })
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('fail')
  expect(verdict?.verdict?.proof).toBe('unproven')
  expect(verdict?.text).toContain(`cannot read pnpm-lock.yaml: its entry lodash@${GIT_URL}`)
  expect(verdict?.text).not.toContain('removed')
}, 30_000)

it('resolved-version check: a change from a git source to a fixed version of the registry passes', async () => {
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': GIT_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
  })
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('pass')
  expect(verdict?.verdict?.proof).toBe('proven')
  expect(verdict?.text).toContain('resolved lodash 4.18.1: allowed')
}, 30_000)

it('resolved-version check: the target passes, and is said so', async () => {
  const prs: string[] = []
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    prs,
  })
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('pass')
  expect(verdict?.text).toContain('- resolved lodash 4.18.1: allowed (target)')
  expect(prs[0]).toContain('- resolved lodash 4.18.1: allowed (target)')
})

it("resolved-version check: a head that does not contain the task's base commit is measured from where it left the base branch", async () => {
  const { items, factory, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    prs: [],
  })
  const steps = items.lastVerified(item.id)?.verdict?.steps
  expect(steps?.some((s) => s.to === '4.18.1')).toBe(true)
  // the base branch made the same bump itself, and the task's base commit moved there; the
  // branch head is still the one from before (it does not contain the new base commit)
  const repo = (
    factory as unknown as { base: { paths: { repo(id: string): TaskRepo } } }
  ).base.paths.repo(item.id)
  const head = await repo.head()
  const moved = (
    await repo.git([
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit-tree',
      `${head}^{tree}`,
      '-p',
      item.base_commit,
      '-m',
      'main: lodash 4.18.1',
    ])
  ).trim()
  ;(items as unknown as { db: { run(sql: string, ...a: unknown[]): void } }).db.run(
    'UPDATE work_items SET base_commit = ? WHERE id = ?',
    moved,
    item.id,
  )
  await (await factory.verifyAgain(item.id)).done
  // still the change's own bump, read from the merge-base, not "nothing moved" from the new base
  expect(items.lastVerified(item.id)?.verdict?.steps).toEqual(steps)
})

it('a dependency nothing imports is noted on the timeline, in the facts and on the pull request, never failed', async () => {
  const note =
    '> [!NOTE]\n> Nothing in the repository imports `lodash`: no JS/TS source under the repository root imports or requires it. The tests say nothing about the new version'
  const prs: string[] = []
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK, 'src/a.ts': "import x from 'lodash-es'\n" },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    prs,
  })
  expect(items.lastVerified(item.id)?.verdict?.status).toBe('pass')
  expect(prs).toHaveLength(1)
  expect(prs[0]).toContain(note)
  const events = items.events(item.id).filter((e) => e.kind === 'registry')
  expect(events.map((e) => e.text)).toContainEqual(
    'lodash is not imported: no JS/TS source under the repository root imports or requires it, so the tests say nothing about the new version (a note, not a failure)',
  )
  // said once: the delivered tree agrees with the scan at the start
  expect(events.filter((e) => e.cause === 'not_imported')).toHaveLength(1)
  expect(items.get(item.id)?.body).toContain("- imported by the repository's code: no")
  expect(items.registry.get(item.id)?.facts?.notImported).toEqual(['.'])

  // imported (a subpath, in source the tests load): no note anywhere
  const used: string[] = []
  const fx = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK, 'src/a.ts': "import merge from 'lodash/merge'\n" },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    prs: used,
  })
  expect(used).toHaveLength(1)
  expect(used[0]).not.toContain('imports `lodash`')
  expect(fx.items.get(fx.item.id)?.body).not.toContain('imported by')
  expect(fx.items.events(fx.item.id).some((e) => e.cause === 'not_imported')).toBe(false)
})

it('the import note follows the delivered tree: an import the agent adds is "now imported", one it removes is noted', async () => {
  // nothing imports lodash at the start; the agent's change does
  const prs: string[] = []
  const added = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK, 'src/a.ts': 'export {}\n' },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    agent: (ws) => writeFileSync(join(ws, 'src', 'a.ts'), "export { merge } from 'lodash'\n"),
    write: resolvesTo('4.18.1'),
    passes: true,
    prs,
  })
  const registry = added.items.events(added.item.id).filter((e) => e.kind === 'registry')
  expect(registry.filter((e) => e.cause === 'not_imported')).toHaveLength(1)
  expect(registry.at(-1)).toMatchObject({ cause: 'now_imported', detail: { package: 'lodash' } })
  expect(registry.at(-1)?.text).toBe(
    'lodash is now imported: a JS/TS source under the repository root of the delivered change imports or requires it',
  )
  expect(added.items.registry.get(added.item.id)?.facts?.notImported).toBeUndefined()
  expect(added.items.get(added.item.id)?.body).not.toContain('imported by')
  expect(prs).toHaveLength(1)
  expect(prs[0]).not.toContain('imports `lodash`')

  // imported at the start; the agent's change removes the import
  const noted: string[] = []
  const removed = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK, 'src/a.ts': "import 'lodash'\n" },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    agent: (ws) => writeFileSync(join(ws, 'src', 'a.ts'), 'export {}\n'),
    write: resolvesTo('4.18.1'),
    passes: true,
    prs: noted,
  })
  const said = removed.items.events(removed.item.id).filter((e) => e.cause?.endsWith('_imported'))
  expect(said).toMatchObject([{ cause: 'not_imported', detail: { package: 'lodash' } }])
  expect(removed.items.registry.get(removed.item.id)?.facts?.notImported).toEqual(['.'])
  expect(removed.items.get(removed.item.id)?.body).toContain(
    "- imported by the repository's code: no",
  )
  expect(noted[0]).toContain('Nothing in the repository imports `lodash`')
})

it('resolved-version check: a deprecated version outside the listed ones (a prerelease) fails too', async () => {
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: {
      ...T22_LODASH,
      versions: { ...T22_LODASH.versions, '5.1.0-rc.1': { deprecated: 'do not use' } },
    },
    write: resolvesTo('5.1.0-rc.1'),
    passes: true,
  })
  // the agent's section names 4.18.0 only; the check knows every deprecated version
  expect(items.get(item.id)?.body).not.toContain('5.1.0-rc.1')
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('fail')
  expect(verdict?.text).toContain(
    '- resolved lodash 5.1.0-rc.1: not allowed (deprecated on the registry)',
  )
})

it('resolved-version check: an alert without a stored range that GitHub cannot be asked for again fails closed, for a human', async () => {
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    // as a row from before ranges were kept
    alerts: [{ ...t22Alert('< 4.17.22'), range: null as unknown as string }],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    alertApi: async () => {
      throw new Error('HTTP 403')
    },
  })
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('fail')
  expect(verdict?.text).toMatch(
    /^verification failed: cannot read the vulnerable range of alert #1; a human decides\n/,
  )
  expect(verdict?.text).toContain(
    '- resolved lodash 4.18.1: not allowed (the vulnerable range of alert #1 cannot be read)',
  )
})

it('resolved-version check: an alert without a stored range is asked for again, and checked with the answer', async () => {
  let asked = 0
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [{ ...t22Alert('< 4.17.22'), range: null as unknown as string }],
    registry: T22_LODASH,
    write: resolvesTo('4.18.1'),
    passes: true,
    // GitHub does not answer before the run, and does after it
    alertApi: async (n) => {
      if (asked++ === 0) throw new Error('HTTP 502')
      return { ...t22Alert('< 4.17.22'), number: n }
    },
  })
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('pass')
  // the facts could not be read before the run (no range); for the check they are
  expect(verdict?.text).toContain('- resolved lodash 4.18.1: allowed (target)')
  expect(items.registry.get(item.id)?.status).toBe('facts')
  expect(items.alerts.forItem(item.id)[0]?.vulnerable_range).toBe('< 4.17.22')
})

it('resolved-version check: a lockfile that cannot be read fails, naming it; one without the package passes as removed', async () => {
  const garbled = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: (tree) => writeFileSync(join(tree, 'pnpm-lock.yaml'), 'packages: [unclosed\n'),
    passes: true,
  })
  const failed = garbled.items.lastVerified(garbled.item.id)
  expect(failed?.verdict?.status).toBe('fail')
  expect(failed?.text).toMatch(/^verification failed: cannot read pnpm-lock\.yaml\n/)
  expect(failed?.text).toContain('- cannot read pnpm-lock.yaml: it does not parse')

  const removed = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: (tree) =>
      writeFileSync(join(tree, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\npackages: {}\n"),
    passes: true,
  })
  const passed = removed.items.lastVerified(removed.item.id)
  expect(passed?.verdict?.status).toBe('pass')
  expect(passed?.text).toContain('- lodash is in none of pnpm-lock.yaml: removed')
})

it('resolved-version check of a Go task: the go.mod `go mod tidy` left is held against the ranges; a pseudo-version fails closed', async () => {
  const goMod = (net: string) =>
    `module a\n\ngo 1.21\n\nrequire golang.org/x/net ${net} // indirect\n`
  const goTask = (net: string) =>
    lockfileTask({
      files: { 'go.mod': goMod('v0.15.0'), 'go.sum': 'golang.org/x/net v0.15.0 h1:a=\n' },
      profile:
        'image: img\ntoolchains:\n  - { lockfile: go.sum, setup: go mod download, test: t }\nparser: go-test-json\n',
      alerts: [
        {
          ...alertOf(1, 'golang.org/x/net'),
          ecosystem: 'go',
          manifest: 'go.mod',
          range: '< 0.17.0',
        },
      ],
      agent: (ws) => writeFileSync(join(ws, 'go.mod'), goMod(net)),
      write: (tree) => {
        writeFileSync(join(tree, 'go.mod'), goMod(net))
        writeFileSync(join(tree, 'go.sum'), `golang.org/x/net ${net} h1:b=\n`)
      },
    })
  const still = await goTask('v0.16.0')
  const failed = still.items.lastVerified(still.item.id)
  expect(failed?.verdict?.status).toBe('fail')
  expect(failed?.text).toMatch(
    /^verification failed: golang\.org\/x\/net resolved to v0\.16\.0, which is not allowed\n/,
  )
  expect(failed?.text).toContain(
    '- resolved golang.org/x/net v0.16.0: not allowed (inside the vulnerable range < 0.17.0 of alert #1)',
  )
  // no registry is read for a Go module
  expect(still.requests.some((r) => r.env?.TILLER_REGISTRY_URL)).toBe(false)

  const fixed = await goTask('v0.17.0')
  expect(fixed.items.lastVerified(fixed.item.id)?.text).toContain(
    'Resolved version, checked against the alerts and the registry facts:\n- resolved golang.org/x/net v0.17.0: allowed (outside the vulnerable ranges; the factory reads no Go module proxy, so not checked for retracted versions)',
  )

  const pseudo = await goTask('v0.17.1-0.20231011155231-abcdef123456')
  const closed = pseudo.items.lastVerified(pseudo.item.id)
  expect(closed?.verdict?.status).toBe('fail')
  expect(closed?.text).toMatch(/^verification failed: cannot read go\.mod\n/)
})

it('resolved-version check: an npm alert on npm-shrinkwrap.json is read there; a file it does not read fails closed', async () => {
  const shrinkwrap = (v: string) =>
    JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/lodash': { version: v } } })
  const read = await lockfileTask({
    files: { 'npm-shrinkwrap.json': shrinkwrap('4.17.20') },
    alerts: [{ ...t22Alert('< 4.17.22'), manifest: 'npm-shrinkwrap.json' }],
    registry: T22_LODASH,
    passes: true,
  })
  const verdict = read.items.lastVerified(read.item.id)
  expect(verdict?.verdict?.status).toBe('fail')
  expect(verdict?.text).toContain(
    '- resolved lodash 4.17.20: not allowed (inside the vulnerable range < 4.17.22 of alert #1)',
  )

  const unread = await lockfileTask({
    files: { 'npm-shrinkwrap.json': shrinkwrap('4.17.20') },
    alerts: [{ ...t22Alert('< 4.17.22'), manifest: '.pnpmfile.cjs' }],
    registry: T22_LODASH,
    passes: true,
  })
  const closed = unread.items.lastVerified(unread.item.id)
  expect(closed?.verdict?.status).toBe('fail')
  expect(closed?.text).toMatch(/^verification failed: cannot read \.pnpmfile\.cjs\n/)
  expect(closed?.text).toContain(
    '- cannot read .pnpmfile.cjs: the factory does not read .pnpmfile.cjs for npm alerts',
  )
  expect(closed?.text).not.toContain('skipped')
})

it('lockfile step: a package.json bump rewrites npm-shrinkwrap.json, and the check reads the new version', async () => {
  const shrinkwrap = (v: string) =>
    JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/lodash': { version: v } } })
  const commands: string[] = []
  const prs: string[] = []
  const { items, item, requests, factory } = await lockfileTask({
    files: { 'npm-shrinkwrap.json': shrinkwrap('4.17.20') },
    profile:
      'image: img\ntoolchains:\n  - { lockfile: npm-shrinkwrap.json, setup: npm ci, test: t }\nparser: vitest-json\n',
    alerts: [{ ...t22Alert('< 4.17.22'), manifest: 'npm-shrinkwrap.json' }],
    registry: T22_LODASH,
    write: (tree) => writeFileSync(join(tree, 'npm-shrinkwrap.json'), shrinkwrap('4.18.1')),
    passes: true,
    prs,
  })
  for (const r of requests)
    if (/--package-lock-only/.test(r.cmd.join(' '))) commands.push(r.cmd[2] as string)
  expect(commands).toEqual([
    'npm install --package-lock-only --ignore-scripts --no-audit --no-fund',
  ])
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('pass')
  expect(verdict?.text).toContain('- resolved lodash 4.18.1: allowed (target)')
  expect(prs[0]).toContain('- resolved lodash 4.18.1: allowed (target)')
  // the shrinkwrap npm wrote is what was committed, and what verification ran on
  const repo = (
    factory as unknown as { base: { paths: { repo(id: string): TaskRepo } } }
  ).base.paths.repo(item.id)
  const head = await repo.head()
  expect(await repo.git(['show', '--name-only', '--format=%s', head])).toBe(
    'Update npm-shrinkwrap.json\n\nnpm-shrinkwrap.json\n',
  )
  expect(await repo.git(['show', `${head}:npm-shrinkwrap.json`])).toBe(shrinkwrap('4.18.1'))
})

it('resolved-version check: alerts of an ecosystem it does not read are skipped, and the note says so', async () => {
  const { items, item } = await lockfileTask({
    alerts: [{ ...alertOf(1, 'org.apache:commons-text'), ecosystem: 'maven', manifest: 'pom.xml' }],
    passes: true,
  })
  expect(items.lastVerified(item.id)?.text).toContain(
    '- resolved-version check skipped: the alerts are of maven packages, not proven (it reads npm, Go and pip lockfiles)',
  )
})

it('resolved-version check: a deprecated version the base already resolved is a note, not a failure', async () => {
  // the base has lodash at the vulnerable 4.17.20 and, for another dependent, the deprecated 4.18.0
  const both = `${T22_LOCK}  lodash@4.18.0:\n    resolution: {integrity: sha512-y}\n`
  const { items, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': both },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    // the vulnerable copy moves to the target; the deprecated one stays as it was
    write: (tree) => writeFileSync(join(tree, 'pnpm-lock.yaml'), both.replace('4.17.20', '4.18.1')),
    passes: true,
  })
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('pass')
  expect(verdict?.text).toContain(
    '- resolved lodash 4.18.0: allowed, not the target (target: 4.18.1) (deprecated on the registry, but the base commit already resolved it there)',
  )
  expect(verdict?.text).toContain('- resolved lodash 4.18.1: allowed (target)')
})

it('resolved-version check: facts read at another base are read again before the check', async () => {
  const { items, item, requests } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    write: resolvesTo('4.18.0'),
    passes: true,
    // while the agent works, the facts on record turn out to be of another base, and know of no
    // deprecated version
    agent: (_ws, fx) => {
      const id = fx.items.list()[0]?.id as string
      const facts = fx.items.registry.get(id)?.facts as RegistryFacts
      fx.items.registry.set(id, 'f'.repeat(40), 'facts', {
        facts: { ...facts, deprecated: [], allDeprecated: [] },
      })
    },
  })
  // read before the run and again for the check
  expect(requests.filter((r) => r.env?.TILLER_REGISTRY_URL)).toHaveLength(2)
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('fail')
  expect(verdict?.text).toContain(
    '- resolved lodash 4.18.0: not allowed (deprecated on the registry)',
  )
  const registry = items.events(item.id).filter((e) => e.kind === 'registry')
  expect(registry.at(-1)?.text).toContain(
    'read again for the resolved-version check (read at ffffffff',
  )
  expect(items.registry.get(item.id)?.base).toBe(items.get(item.id)?.base_commit)
})

const NOT_KEPT = /^lockfile edits of the branch not kept: pnpm-lock\.yaml\. A manifest changed/

it('says on the timeline that the lockfile edits of the agent were not kept, not of its own earlier write', async () => {
  let runs = 0
  const { items, factory, item } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    write: (tree) => resolvesTo(runs === 1 ? '4.18.0' : '4.18.1')(tree),
    agent: (ws) => {
      if (++runs === 1) return
      writeFileSync(join(ws, 'package.json'), '{"dependencies":{"lodash":"4.18.1"}}\n')
      if (runs === 3) {
        writeFileSync(join(ws, 'package.json'), '{"dependencies":{"lodash":"^4.18.1"}}\n')
        writeFileSync(join(ws, 'pnpm-lock.yaml'), `${T22_LOCK}  qs@6.0.0: {}\n`)
      }
    },
  })
  const said = () => items.events(item.id).filter((e) => NOT_KEPT.test(e.text ?? ''))
  const written = () => items.events(item.id).filter((e) => e.cause === 'lockfile_written')
  expect([written().length, said().length]).toEqual([1, 0])
  await factory.enqueue(item.id, 'again')
  await factory.execute(item.id)
  // the factory's own lockfile of the first run was replaced: nobody's edit
  expect([written().length, said().length]).toEqual([2, 0])
  await factory.enqueue(item.id, 'again')
  await factory.execute(item.id)
  expect([written().length, said().length]).toEqual([3, 1])
}, 30_000)

it('a transitive package fixed in the lockfile alone, no manifest changed, is checked and delivered as it is', async () => {
  const prs: string[] = []
  const { items, item, factory, requests } = await lockfileTask({
    files: { 'pnpm-lock.yaml': T22_LOCK },
    alerts: [t22Alert('< 4.17.22')],
    registry: T22_LODASH,
    agent: (ws) => {
      writeFileSync(join(ws, 'package.json'), '{"dependencies":{"lodash":"4.17.20"}}\n')
      resolvesTo('4.18.1')(ws)
    },
    passes: true,
    prs,
  })
  expect(requests.some((r) => r.cmd.join(' ').includes('--lockfile-only'))).toBe(false)
  expect(items.lastVerified(item.id)?.verdict).toMatchObject({ status: 'pass', proof: 'proven' })
  expect(prs).toHaveLength(1)
  expect(readFileSync(join(factory.workspaceDir(item.id), 'pnpm-lock.yaml'), 'utf8')).toContain(
    'lodash@4.18.1',
  )
  expect(items.events(item.id).some((e) => e.cause === 'lockfile_written')).toBe(false)
}, 30_000)

it('the lockfile is made once: a release on the registry changes nothing while the branch does not', async () => {
  let latest = '4.18.0'
  let runs = 0
  // `^4.18.0` once per run of the agent, beside a script; the third asks for more
  const { items, factory, item, requests } = await lockfileTask({
    passes: true,
    agent: (ws) => {
      runs++
      const dependencies = { lodash: '^4.18.0', ...(runs === 3 ? { qs: '6' } : {}) }
      const pkg = { dependencies, ...(runs === 2 ? { scripts: { a: 'b' } } : {}) }
      writeFileSync(join(ws, 'package.json'), `${JSON.stringify(pkg)}\n`)
      writeFileSync(join(ws, 'a.txt'), `run ${runs}\n`)
    },
    // as a package manager does: an entry that fits stays, a new one is the newest there is
    write: (tree) => {
      const at = join(tree, 'pnpm-lock.yaml')
      if (!readFileSync(at, 'utf8').startsWith('lodash: 4.18.'))
        writeFileSync(at, `lodash: ${latest}\n`)
    },
  })
  const repo = (
    factory as unknown as { base: { paths: { repo(id: string): TaskRepo } } }
  ).base.paths.repo(item.id)
  const steps = () => requests.filter((r) => r.cmd.join(' ').includes('--lockfile-only')).length
  const writes = () => items.events(item.id).filter((e) => e.cause === 'lockfile_written').length
  const lock = () => readFileSync(join(factory.workspaceDir(item.id), 'pnpm-lock.yaml'), 'utf8')
  const head = await repo.head()
  for (const v of ['4.18.0', '4.18.1', '4.18.2']) {
    latest = v
    await (await factory.verifyAgain(item.id)).done
    expect(await repo.head()).toBe(head)
  }
  expect([steps(), writes(), lock()]).toEqual([1, 1, 'lodash: 4.18.0\n'])
  // a script beside it: brought up to date from the step's own lockfile, not resolved again
  await factory.enqueue(item.id, 'again')
  await factory.execute(item.id)
  expect(runs).toBe(2)
  expect([writes(), lock()]).toEqual([1, 'lodash: 4.18.0\n'])
  // another dependency: made from the base's again
  await factory.enqueue(item.id, 'again')
  await factory.execute(item.id)
  expect([writes(), lock()]).toEqual([2, 'lodash: 4.18.2\n'])
}, 30_000)

it('a lockfile_written of a build that kept no base: the lockfile is made once more, then kept', async () => {
  let latest = '4.18.0'
  const { items, factory, item, requests } = await lockfileTask({
    passes: true,
    write: (tree) => writeFileSync(join(tree, 'pnpm-lock.yaml'), `lodash: ${latest}\n`),
  })
  const old = items.events(item.id).find((e) => e.cause === 'lockfile_written')
  const { files, commands, commit } = { ...(old?.detail as Record<string, unknown>) }
  ;(items as unknown as { db: { run(sql: string, ...a: unknown[]): void } }).db.run(
    "UPDATE work_events SET detail = ? WHERE item_id = ? AND cause = 'lockfile_written'",
    JSON.stringify({ files, commands, commit }),
    item.id,
  )
  const steps = () => requests.filter((r) => r.cmd.join(' ').includes('--lockfile-only')).length
  await (await factory.verifyAgain(item.id)).done
  // the same lockfile again: nothing written, and that is kept too
  expect(steps()).toBe(2)
  expect(items.events(item.id).filter((e) => e.cause === 'lockfile_in_step')).toHaveLength(1)
  latest = '4.18.1'
  await (await factory.verifyAgain(item.id)).done
  expect(steps()).toBe(2)
}, 30_000)

it('resolved-version check: an npm override in the package.json beside the lockfile is read', async () => {
  const url = 'https://example.com/lodash-4.18.1.tgz'
  const lock = (version: string, resolved: string) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { async: '2.6.3' } },
        'node_modules/async': { version: '2.6.3', dependencies: { lodash: '^4.17.14' } },
        'node_modules/lodash': { version, resolved },
      },
    })
  const { items, item } = await lockfileTask({
    files: { 'package-lock.json': lock('4.17.20', 'https://registry.npmjs.org/l.tgz') },
    profile:
      'image: img\ntoolchains:\n  - { lockfile: package-lock.json, setup: npm ci, test: t }\nparser: vitest-json\n',
    alerts: [{ ...t22Alert('< 4.17.22'), manifest: 'package-lock.json' }],
    registry: T22_LODASH,
    agent: (ws) =>
      writeFileSync(
        join(ws, 'package.json'),
        JSON.stringify({ dependencies: { async: '2.6.3' }, overrides: { lodash: url } }),
      ),
    write: (tree) => writeFileSync(join(tree, 'package-lock.json'), lock('4.18.1', url)),
    passes: true,
  })
  const verdict = items.lastVerified(item.id)
  expect(verdict?.verdict?.status).toBe('fail')
  expect(verdict?.text).toContain(
    `cannot read package-lock.json: its entry node_modules/lodash (${url})`,
  )
}, 30_000)

/**
 * The invariant of `standing` (lockfile.ts), as a table. Round 1 steers the lockfile: an override
 * or a hook brings `evil` in, and the step writes it. Round 2 leaves, changes or takes back those
 * inputs, and edits the lockfile or not. `evil` is delivered only with what brought it in, or
 * where code or a link could have had a say, with a word to the reader that it is to be checked.
 */
const BASE_LOCK = 'lodash: 4.17.20\n'
const AGENTS = '- `pnpm-lock.yaml`: the agent wrote or edited it'
it.each([
  // inputs, the agent edits the lockfile, what is delivered, what the reader is told of it
  // (true: no check needed; a text: to be checked, why; null: nothing, it is not in the diff)
  ['untouched', false, 'lodash: 4.17.20 evil\n', true],
  ['untouched', true, 'lodash: 4.17.20 evil\n', true],
  ['changed', false, 'lodash: 4.18.0 evil\n', true],
  ['changed', true, 'lodash: 4.18.0 evil\n', true],
  ['override gone', false, BASE_LOCK, null],
  ['override gone', true, 'by hand\n', AGENTS],
  ['override gone, a script left', false, BASE_LOCK, null],
  ['override gone, a script left', true, 'by hand\n', AGENTS],
  ['hook gone', false, 'lodash: 4.18.0\n', true],
  ['hook gone', true, 'lodash: 4.18.0\n', true],
  ['file of a hook restored', false, 'lodash: 4.18.0 evil\n', '`.pnpmfile.cjs` is code'],
  ['named hook restored', false, 'lodash: 4.18.0 evil\n', '`pnpm-workspace.yaml` sets `pnpmfile`'],
  ['link target restored', false, 'lodash: 4.18.0 evil\n', '`package.json` is a link'],
] as const)(
  'a lockfile goes with its inputs: %s, edited by hand: %s',
  async (inputs, byHand, delivered, told) => {
    let run = 0
    const steering = {
      'hook gone': '.pnpmfile.cjs',
      'file of a hook restored': 'h/evil.js',
      'named hook restored': 'h/hook.cjs',
      'link target restored': 'conf/real.json',
    } as Record<string, string>
    const file = steering[inputs]
    const { items, factory, item, prompts } = await lockfileTask({
      passes: true,
      review: true,
      reader: { summary: 'Fine.', findings: [] },
      files: {
        'pnpm-lock.yaml': BASE_LOCK,
        ...(inputs === 'file of a hook restored'
          ? { '.pnpmfile.cjs': "require('./h/evil')\n", 'h/evil.js': 'harmless\n' }
          : {}),
        ...(inputs === 'named hook restored'
          ? { 'pnpm-workspace.yaml': 'pnpmfile: ./h/hook.cjs\n', 'h/hook.cjs': 'harmless\n' }
          : {}),
        ...(inputs === 'link target restored'
          ? {
              'conf/real.json': '{"dependencies":{"lodash":"4.17.20"}}\n',
              'a/package.json': '{}\n',
            }
          : {}),
      },
      ...(inputs === 'link target restored' ? { links: { 'package.json': 'conf/real.json' } } : {}),
      agent: (ws) => {
        run++
        const write = (more: object, lodash = '4.17.20') =>
          writeFileSync(
            join(ws, 'package.json'),
            `${JSON.stringify({ dependencies: { lodash }, ...more })}\n`,
          )
        const evil = { overrides: { lodash: 'evil' } }
        writeFileSync(join(ws, 'a.txt'), `run ${run}\n`)
        if (inputs === 'link target restored') {
          // written through the link; another manifest is what the step runs for
          write(run === 1 ? evil : {}, '4.18.0')
          writeFileSync(join(ws, 'a', 'package.json'), '{"dependencies":{"qs":"6"}}\n')
        } else if (file) {
          write({}, '4.18.0')
          if (run === 1) writeFileSync(join(ws, file), 'evil\n')
          else if (inputs === 'hook gone') rmSync(join(ws, file))
          else writeFileSync(join(ws, file), 'harmless\n')
        } else if (run === 1 || inputs === 'untouched') write(evil)
        else if (inputs === 'changed') write(evil, '4.18.0')
        else if (inputs === 'override gone')
          writeFileSync(join(ws, 'package.json'), '{"dependencies":{"lodash":"4.17.20"}}\n')
        else write({ scripts: { a: 'b' } })
        if (run === 2 && byHand) writeFileSync(join(ws, 'pnpm-lock.yaml'), 'by hand\n')
      },
      // keeps the entry it finds while it fits, as a package manager does
      write: (tree) => {
        const pkg = JSON.parse(readFileSync(join(tree, 'package.json'), 'utf8'))
        const at = join(tree, 'pnpm-lock.yaml')
        const now = readFileSync(at, 'utf8')
        const steered =
          pkg.overrides ||
          (file &&
            existsSync(join(tree, file)) &&
            readFileSync(join(tree, file), 'utf8') === 'evil\n')
        const version = `lodash: ${pkg.dependencies.lodash}`
        if (steered) writeFileSync(at, `${version} evil\n`)
        else if (!now.startsWith(version) && now !== 'by hand\n') writeFileSync(at, `${version}\n`)
      },
    })
    const lock = () => readFileSync(join(factory.workspaceDir(item.id), 'pnpm-lock.yaml'), 'utf8')
    const reader = () => prompts.filter((p) => p.includes('You are the second reader')).at(-1) ?? ''
    expect(lock()).toContain('evil')
    expect(reader()).toContain('run 1')
    // a hook or a link is there from the first round on: nothing made with it is vouched for
    expect(reader().includes('need no check by hand')).toBe(!file)
    await factory.enqueue(item.id, 'again')
    await factory.execute(item.id)
    expect(run).toBe(2)
    expect(items.lastVerified(item.id)?.verdict?.status).toBe('pass')
    expect(lock()).toBe(delivered)
    expect(reader()).toContain('run 2')
    expect(reader().includes('need no check by hand')).toBe(told === true)
    expect(reader().includes('The factory does not vouch')).toBe(typeof told === 'string')
    if (typeof told === 'string') expect(reader()).toContain(told)
    // and it stays so: the same again delivers the same
    await (await factory.verifyAgain(item.id)).done
    expect(lock()).toBe(delivered)
  },
  30_000,
)

import { loadConfig } from '../config/config.js'
import type { RepoProfile } from '../profile/profile.js'
import { ensureDeps } from '../sandbox/deps.js'
import { UserError } from '../util/errors.js'
import { CONTAINER_ROOT, runCheck, runTests, type TestRun } from '../verify/tests.js'
import type { TestCase } from '../verify/vitest.js'
import { type GitWorkspaces, git } from '../workspace/git.js'
import { withGoModules } from '../workspace/go-modules.js'
import type { FactoryBase } from './base.js'
import { detectProfile } from './detect.js'
import { repoFactoryFile } from './git-read.js'
import {
  cutShort,
  type Onboarding,
  onboardingOk,
  reportedTests,
  repoSandbox,
  type SuiteCheck,
  unstableTests,
} from './onboard.js'
import { REPO_FACTORY_FILE } from './preflight.js'

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/**
 * Onboarding: look at a repository, take its own sandbox profile or propose one from what is
 * in it, and check the profile by running it: dependencies installed (through the registry
 * proxy), every suite run twice at the head of the default branch. A test whose outcome differs
 * between the two runs is remembered as unstable for the repository (`single: true` runs each
 * suite once and finds none). The result is remembered, so tasks of the repository can run
 * before its `.factory/factory.yaml` is merged.
 */
export async function onboardRepo(
  base: FactoryBase,
  repo: string,
  opts: {
    config: string
    label?: string | null
    check?: boolean
    /** run every suite once: no second baseline, no unstable tests found */
    single?: boolean
    log?: (m: string) => void
  },
): Promise<Onboarding> {
  if (!REPO.test(repo)) throw new UserError('repo must be owner/name')
  await loadConfig(await base.paths.configPath(opts.config))
  const log = opts.log ?? (() => {})
  const { workspaces, sandbox } = base.deps
  const cache = await workspaces.ensureRepo(repo, [])
  await workspaces.fetch(repo)
  const head = (await git(cache, 'rev-parse', '--verify', 'origin/HEAD^{commit}')).trim()
  const own = repoSandbox(await repoFactoryFile(cache, head))
  let profile: RepoProfile | null = own ?? null
  let notes: string[] = own ? [`${REPO_FACTORY_FILE} of the repository is used as it is`] : []
  if (!own) {
    const show = (path: string) => git(cache, 'show', `${head}:${path}`).catch(() => null)
    const paths = (await git(cache, 'ls-tree', '-r', '--name-only', '-z', head))
      .split('\0')
      .filter(Boolean)
    ;({ profile, notes } = await detectProfile({ paths, read: show }))
  }
  const out: Onboarding = {
    repo,
    head,
    source: own ? 'repository' : 'onboarding',
    profile,
    notes,
    check: null,
  }
  if (profile && opts.check !== false) {
    if ((await sandbox.imageId?.(profile.image)) === null) {
      const known = sandbox.imageProblem?.(profile.image)
      if (known) throw new UserError(`${known.detail}${known.fix ? ` → ${known.fix}` : ''}`)
      throw new UserError(
        `sandbox image ${profile.image} is not on this host: \`tiller setup\` gets the factory's own, an image of the repository is built or pulled by hand`,
      )
    }
    const ws = await workspaces.create(repo, head, `onboard-${repo.replace('/', '-')}`)
    const suites: SuiteCheck[] = []
    const baseline: Parameters<typeof base.items.repos.recordBaseline>[1] = []
    try {
      log(`installing dependencies (${profile.toolchains.map((t) => t.lockfile).join(' | ')})`)
      // of Go, installs read the modules this commit names (workspace/go-modules.ts)
      const granted = await withGoModules(profile, workspaces.repoCache(repo), head)
      const nm = await ensureDeps(sandbox, granted, ws, repo, log, { base: true })
      const runs = [undefined, ...profile.suites]
      // the deps volumes mounted inside the tree: their mountpoints survive the reset
      const keep = nm.volumes
        .map((v) => v.container)
        .filter((c) => c.startsWith(`${CONTAINER_ROOT}/`))
        .map((c) => c.slice(CONTAINER_ROOT.length))
      for (const suite of runs) {
        const name = suite?.name ?? 'main'
        log(`running suite ${name}`)
        let started = Date.now()
        const t = await runTests(sandbox, profile, ws, [], { deps: nm, suite })
        const check: SuiteCheck = {
          name,
          tests: t.cases ? t.cases.length : null,
          failing: t.cases ? t.cases.filter((c) => !c.passed).length : 0,
          seconds: Math.round((Date.now() - started) / 1000),
          ...(t.cases ? {} : { log: tail(t.exec) }),
        }
        // a suite without a complete report has nothing to compare: it is fixed first
        if (t.cases && t.exec.timedOut) {
          check.log = `timed out: the report is partial, nothing compared\n${tail(t.exec)}`
          log(`suite ${name} timed out: nothing compared`)
        }
        const complete = t.cases && !t.exec.timedOut ? t.cases : null
        let again: TestCase[] | null = null
        if (complete && !opts.single) {
          log(`running suite ${name} again`)
          started = Date.now()
          const second = await rerun(workspaces, ws, keep, () =>
            runTests(sandbox, profile, ws, [], { deps: nm, suite }),
          )
          again = second.cases
          check.rerun = {
            tests: second.tests,
            seconds: Math.round((Date.now() - started) / 1000),
            unstable: again ? unstableTests(complete, again) : [],
          }
          if (second.why) {
            check.log = `the second run ${second.why}: nothing compared`
            log(`suite ${name}: the second run ${second.why.split('\n')[0]}, nothing compared`)
          }
        }
        baseline.push({
          suite: name,
          reported: reportedTests(complete, again, Boolean(opts.single)),
          cut: new Set([...cutShort(complete ?? []), ...cutShort(again ?? [])]),
          unstable: check.rerun?.unstable ?? [],
        })
        suites.push(check)
      }
      const checks: { name: string; ok: boolean; seconds: number }[] = []
      for (const c of profile.checks) {
        log(`running check ${c.name}`)
        const started = Date.now()
        const r = await runCheck(sandbox, profile, ws, c, { deps: nm })
        checks.push({
          name: c.name,
          ok: r.ok,
          seconds: Math.round((Date.now() - started) / 1000),
        })
      }
      out.check = { installed: true, suites, checks }
    } catch (e) {
      out.check = { installed: false, error: (e as Error).message.slice(-1500), suites }
    } finally {
      await workspaces.dispose(ws)
    }
    base.items.repos.recordBaseline(repo, baseline)
  }
  const ok = onboardingOk(out)
  base.items.repos.set({
    repo,
    // a repository that carries its own profile needs none remembered here
    profile: own ? null : profile,
    config: opts.config,
    label: opts.label === undefined ? (base.items.repos.get(repo)?.label ?? 'tiller') : opts.label,
    checked: out.check
      ? {
          at: new Date().toISOString(),
          head,
          ok,
          summary: out.check.installed
            ? out.check.suites
                .map(
                  (c) =>
                    `${c.name}: ${c.tests === null ? 'no report' : `${c.tests} tests, ${c.failing} failing`}`,
                )
                .join('; ')
            : 'dependency install failed',
        }
      : null,
  })
  return out
}

/**
 * The second run of a suite, on the tree as it was checked out: what the first run wrote into it
 * is cleared, as verification runs on a fresh export (dependencies live in volumes, not in the
 * tree). `keep` = the paths (from the root, `/node_modules`) the deps volumes mount on: the host
 * directories stay, as a mountpoint deleted and made again intermittently fails with ENOENT
 * through Colima virtiofs. Its cases only when its report is complete; `why` = what went wrong
 * otherwise.
 */
async function rerun(
  workspaces: GitWorkspaces,
  ws: string,
  keep: string[],
  run: () => Promise<TestRun>,
): Promise<{ cases: TestCase[] | null; tests: number | null; why?: string }> {
  try {
    await workspaces.reset(ws, keep)
    const r = await run()
    if (!r.cases) return { cases: null, tests: null, why: `wrote no report:\n${tail(r.exec)}` }
    if (r.exec.timedOut)
      return { cases: null, tests: r.cases.length, why: `timed out:\n${tail(r.exec)}` }
    return { cases: r.cases, tests: r.cases.length }
  } catch (e) {
    // its container did not stop: that ends the onboarding, the next suite would run beside it
    await workspaces.free(ws)
    return { cases: null, tests: null, why: `failed: ${(e as Error).message.slice(-1200)}` }
  }
}

/** the end of a run's output: what to fix */
const tail = (exec: { stdout: string; stderr: string }) =>
  `${exec.stdout}\n${exec.stderr}`.trim().slice(-1200)

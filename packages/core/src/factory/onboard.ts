import { parse, stringify } from 'yaml'
import { type RepoProfile, RepoProfileSchema } from '../profile/profile.js'
import { currentImage, DEFAULT_IMAGE } from '../sandbox/image.js'
import { UserError } from '../util/errors.js'
import type { TestCase } from '../verify/vitest.js'
import { REPO_FACTORY_FILE } from './preflight.js'
import type { TestOutcome } from './registry.js'
import { rejectRepoSecurity } from './security.js'

/**
 * What the factory needs to know about a repository lives in the repository, in
 * `.factory/factory.yaml` → `sandbox:` (image, how dependencies are installed, how tests run).
 * The factory reads it from git at the task's base commit, so an agent cannot change the sandbox
 * it runs in. Until a repository carries the file, the profile proposed at onboarding is used.
 * Every task and every onboarding reads the file here, so a `security:` block in it (autonomy
 * only the factory's operator grants) is refused here too.
 */
export function repoSandbox(file: string | undefined): RepoProfile | undefined {
  if (file === undefined) return undefined
  rejectRepoSecurity(file, REPO_FACTORY_FILE)
  let raw: unknown
  try {
    raw = (parse(file) as { sandbox?: unknown } | null)?.sandbox
  } catch (e) {
    throw new UserError(`${REPO_FACTORY_FILE}: ${(e as Error).message.slice(0, 300)}`)
  }
  if (raw === undefined || raw === null) return undefined
  // no `image:` (or an empty one) = the sandbox image of this factory, whatever release it is
  const withImage =
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    ((raw as { image?: unknown }).image ?? null) === null
      ? { ...raw, image: DEFAULT_IMAGE }
      : raw
  const parsed = RepoProfileSchema.safeParse(withImage)
  if (!parsed.success)
    throw new UserError(
      `${REPO_FACTORY_FILE} sandbox: ${parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')
        .slice(0, 400)}`,
    )
  // a factory image named by an earlier proposal is the image of this release; any other stays
  return { ...parsed.data, image: currentImage(parsed.data.image) }
}

/** where the profile a task runs with came from */
export type ProfileSource = 'repository' | 'onboarding' | 'factory'

/**
 * The `sandbox:` section to commit to the repository: the profile without what is default. The
 * factory's own image is left out, so the repository is not pinned to the release that proposed it.
 */
export function sandboxYaml(profile: RepoProfile): string {
  const { image, suites, checks, sensitive_paths, ...rest } = profile
  const section = {
    ...(currentImage(image) === DEFAULT_IMAGE ? {} : { image }),
    ...rest,
    ...(suites.length ? { suites } : {}),
    ...(checks.length ? { checks } : {}),
    ...(sensitive_paths.length ? { sensitive_paths } : {}),
  }
  return stringify({ sandbox: section }, { lineWidth: 0 })
}

/** One suite of the baseline check at onboarding: does the proposed profile run? */
export interface SuiteCheck {
  name: string
  /** tests the suite reported; null = no report (the command failed, or wrote none) */
  tests: number | null
  failing: number
  seconds: number
  /**
   * the second run at the same commit; absent = run once (`--single-baseline`, the first run
   * wrote no report or timed out)
   */
  rerun?: {
    /** tests it reported; null = no report */
    tests: number | null
    seconds: number
    /** tests whose outcome differs from the first run, with what each run saw */
    unstable: { id: string; outcomes: TestOutcome[] }[]
  }
  /** the end of the output when there was no report: what to fix */
  log?: string
}

/** what a run saw of each test; a test reported more than once failed when one of them did */
function outcomes(cases: TestCase[]): Map<string, TestOutcome> {
  const seen = new Map<string, TestOutcome>()
  for (const c of cases) if (seen.get(c.id) !== 'fail') seen.set(c.id, c.passed ? 'pass' : 'fail')
  return seen
}

/**
 * the ids parsers make up for a failure outside any test: a package that does not compile, a file
 * that does not load. They fail along with whatever test failed in them, so they say nothing of
 * their own about a test being unstable.
 */
const SYNTHETIC = / > \((package|file)\)$/

/** the file or package of a test id: what comes before the first ` > ` */
export const testUnit = (id: string) => id.split(' > ')[0] as string

/**
 * The files and packages a run did not get through: a `(file)` or `(package)` case failed (a file
 * that does not load, a package that does not compile or panicked), or a JUnit case errored
 * outside a test's call (pytest's collection error, which has no synthetic id: its id names the
 * module, alone or after the report's suite name). Their tests are missing from the report
 * without having gone anywhere. Test with {@link isCut}.
 */
export function cutShort(cases: TestCase[]): Set<string> {
  const cut = new Set<string>()
  for (const c of cases) {
    if (c.passed) continue
    if (SYNTHETIC.test(c.id)) cut.add(testUnit(c.id))
    else if (c.errored) {
      // `tests.test_a` alone, or `pytest > tests.test_a`: the id, its unit and its last part
      cut.add(c.id)
      cut.add(testUnit(c.id))
      cut.add(c.id.split(' > ').at(-1) as string)
    }
  }
  return cut
}

/**
 * A module pytest could not collect: a JUnit case that errored with pytest's `collection failure`.
 * By default pytest then stops the session after collecting, so the report holds the errors and
 * no test of any module: what is missing from it says nothing about a test being gone.
 */
export const collectionFailed = (cases: TestCase[]) =>
  cases.some((c) => !c.passed && c.errored && /^collection failure\b/.test(c.message ?? ''))

/**
 * The tests a suite's runs at onboarding reported, when they can tell which tests are gone: every
 * run made wrote a complete report (`complete` = the first, `again` = the second, `single` = only
 * one was made), and pytest collected every module. null = they cannot tell.
 */
export function reportedTests(
  complete: TestCase[] | null,
  again: TestCase[] | null,
  single: boolean,
): Set<string> | null {
  if (!complete || !(single || again)) return null
  if (collectionFailed(complete) || collectionFailed(again ?? [])) return null
  return new Set([...complete, ...(again ?? [])].map((c) => c.id))
}

/**
 * Whether test `id` is in a unit {@link cutShort} found cut: its file or package, or (a module a
 * collection error named) that module or a class in it (`tests.test_a.TestX`).
 */
export function isCut(id: string, cut: ReadonlySet<string> | undefined): boolean {
  if (!cut?.size) return false
  const unit = testUnit(id)
  if (cut.has(unit) || cut.has(id)) return true
  for (let i = unit.lastIndexOf('.'); i > 0; i = unit.lastIndexOf('.', i - 1))
    if (cut.has(unit.slice(0, i))) return true
  return false
}

/**
 * Tests whose outcome differs between two complete runs of the same suite at the same commit:
 * passed in one, failed in the other. A test only one run reported is not compared: it may have
 * been cut off (a panic takes the rest of a Go package with it). Sorted by id.
 */
export function unstableTests(
  first: TestCase[],
  second: TestCase[],
): { id: string; outcomes: TestOutcome[] }[] {
  const a = outcomes(first)
  const b = outcomes(second)
  return [...a]
    .filter(([id, first]) => !SYNTHETIC.test(id) && b.has(id) && b.get(id) !== first)
    .map(([id, first]) => ({ id, outcomes: [first, b.get(id) as TestOutcome] }))
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
}

export interface Onboarding {
  repo: string
  /** commit the repository was looked at */
  head: string
  source: ProfileSource
  profile: RepoProfile | null
  /** what detection found and what a human should check */
  notes: string[]
  /** null = not checked (no profile, or the check was skipped) */
  check: {
    installed: boolean
    error?: string
    suites: SuiteCheck[]
    /** the profile's checks at the default branch: one that fails there is not held against a change */
    checks?: { name: string; ok: boolean; seconds: number }[]
  } | null
}

/** the profile runs: dependencies installed and every suite wrote a report */
export const onboardingOk = (o: Onboarding) =>
  Boolean(
    o.check?.installed && o.check.suites.length && o.check.suites.every((s) => s.tests !== null),
  )

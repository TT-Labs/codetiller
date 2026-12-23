import { z } from 'zod'

/**
 * The sandbox profile of a repository: its image, how dependencies are installed and where they
 * live, how its tests run and report. Read from `.factory/factory.yaml` (factory) or
 * `datasets/<name>/profile.yaml` (benchmarks).
 */

/** package-manager cache volume (keeps reinstalls offline-ish) */
const CacheSchema = z.object({ volume: z.string(), path: z.string() })

/**
 * Where installed dependencies live: paths in the workspace (`node_modules`, `.venv`,
 * `apps/web/node_modules`) or absolute ones (Go's module cache). Each is a volume filled once by
 * `setup` and mounted read-only into agent and test containers.
 */
const DepsSchema = z.array(z.string().min(1)).min(1)

/**
 * The command that brings the lockfile in step with the manifests it was made from (`pnpm install
 * --lockfile-only`, `go mod tidy`, `uv lock`). The factory runs it on the install network after a
 * change to a manifest; absent = derived from the lockfile's name.
 */
const LockSchema = z.string().min(1)

const ToolchainSchema = z.object({
  /** its content keys the dependency volumes: a changed lockfile is a new install */
  lockfile: z.string(),
  setup: z.string(),
  lock: LockSchema.optional(),
  test: z.string(),
  deps: DepsSchema.default(['node_modules']),
  cache: CacheSchema.optional(),
})

export type Toolchain = z.infer<typeof ToolchainSchema>

/** `jest-json` is the format vitest's JSON reporter copies; `junit-xml` is what most other runners can write */
const ParserSchema = z.enum(['vitest-json', 'jest-json', 'go-test-json', 'junit-xml'])
export type Parser = z.infer<typeof ParserSchema>

/**
 * Extra test suite for factory verification (polyglot repos): own command + report format, and
 * its own dependency install when it has a `lockfile` and a `setup` (a Python service next to
 * a JS app).
 */
const SuiteSchema = z.object({
  name: z.string(),
  /** shell command writing its report to {{out}} */
  test: z.string(),
  parser: ParserSchema,
  lockfile: z.string().optional(),
  setup: z.string().optional(),
  lock: LockSchema.optional(),
  deps: DepsSchema.optional(),
  cache: CacheSchema.optional(),
})

export type Suite = z.infer<typeof SuiteSchema>

export const RepoProfileSchema = z.object({
  image: z.string(),
  /** first toolchain whose lockfile exists at the checked-out commit wins */
  toolchains: z.array(ToolchainSchema).min(1),
  build: z.string().optional(),
  lint: z.string().optional(),
  parser: ParserSchema,
  /** run in addition to the toolchain's test command when the factory verifies a commit */
  suites: z
    .array(SuiteSchema)
    .default([])
    // `main` is what verification calls the toolchain's own test command
    .refine((all) => !all.some((x) => x.name === 'main'), {
      message: "a suite cannot be named 'main': that is the toolchain's own test command",
    }),
  /**
   * Commands that must exit 0 for a change to pass verification, beyond the tests: a type check,
   * a linter, a build. What the repository's CI would otherwise be the first to say. One that
   * already fails at the base commit is not held against the change.
   */
  checks: z.array(z.object({ name: z.string().min(1), run: z.string().min(1) })).default([]),
  /** regexes: which test files the test command actually runs (mining filter) */
  test_include: z.string().optional(),
  test_exclude: z.string().optional(),
  /**
   * regexes over changed paths: files of this repo that decide how a change is checked, on top
   * of the built-in list (test config, CI, package scripts). A change to one is flagged for review.
   */
  sensitive_paths: z.array(z.string()).default([]),
})

export type RepoProfile = z.infer<typeof RepoProfileSchema> & {
  /**
   * The Go modules an install of this profile may read through the registry proxy
   * (workspace/go-modules.ts). Not part of the file: the factory sets it from git at the task's
   * base commit, and whatever a file says under this name is dropped when it is read. Absent =
   * nothing of Go is served.
   */
  goModules?: string[]
}

import { parse } from 'yaml'
import { z } from 'zod'
import { UserError } from '../util/errors.js'
import type { FactoryBase } from './base.js'
import { repoFactoryFile } from './git-read.js'
import type { WorkItem } from './model.js'
import { REPO_FACTORY_FILE } from './preflight.js'
import type { UnstableMode } from './verdict.js'

/*
 * Known-unstable tests of a repository (`repo_unstable_tests`, found by onboarding) in a task:
 * what its own `.factory/factory.yaml` says verification does with their failures, and what the
 * agent is told of them.
 */

const VerifySettingsSchema = z
  .object({
    unstable: z.enum(['block', 'report']).optional(),
    unstable_clear_after: z.number().int().positive().optional(),
  })
  .strict()

export interface VerifySettings {
  /**
   * A known-unstable test that failed once and passed when run again: `block` = it still fails
   * verification (named as unstable), `report` = it is reported apart and does not block.
   */
  unstable: UnstableMode
  /**
   * A known-unstable test is taken off the list after this many clean runs: verifications of a
   * task in which it passed at the base commit and with the change.
   */
  unstable_clear_after: number
}

export const VERIFY_DEFAULTS: VerifySettings = { unstable: 'block', unstable_clear_after: 10 }

/** `verify:` of the repository's `.factory/factory.yaml` (read at the task's base commit). */
export function verifySettings(repoFile?: string): VerifySettings {
  if (repoFile === undefined) return VERIFY_DEFAULTS
  try {
    const raw = (parse(repoFile) as { verify?: unknown } | null)?.verify
    const own = VerifySettingsSchema.parse(raw ?? {})
    return { ...VERIFY_DEFAULTS, ...own }
  } catch (e) {
    throw new UserError(
      `${REPO_FACTORY_FILE} verify: ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 300)}`,
    )
  }
}

/**
 * The repository's known-unstable tests for a task's verification, and `verify.unstable` of
 * its `.factory/factory.yaml` at the task's base commit (from git, never the workspace), with
 * `verify.unstable_clear_after` of the same file.
 * undefined = none known. The file is read and checked first: an invalid `verify` section is an
 * error of the verification also when no unstable test is known.
 */
export async function unstableFor(base: FactoryBase, item: WorkItem) {
  const file = await repoFactoryFile(base.paths.repo(item.id), item.base_commit)
  const settings = verifySettings(file)
  const tests = base.items.repos.unstable(item.repo)
  if (!tests.length) return undefined
  return {
    tests: tests.map((t) => ({ suite: t.suite, id: t.test_id })),
    mode: settings.unstable,
    clearAfter: settings.unstable_clear_after,
  }
}

/** how many unstable tests the instructions name; the rest are counted */
const MAX_LISTED = 50

/**
 * The section of a run's instructions that names the repository's known-unstable tests, so a
 * failure of one is not chased. Empty when there are none.
 */
export function unstableSection(tests: { suite: string; test_id: string }[]): string {
  if (!tests.length) return ''
  const name = (t: { suite: string; test_id: string }) =>
    `- ${t.suite === 'main' ? '' : `${t.suite}: `}${t.test_id}`
  return [
    '## Known unstable tests',
    '',
    'These tests of the repository pass in one run and fail in the next with nothing changed. A failure of one of them is not caused by your change: do not chase it, and do not rely on one of them as evidence for your change.',
    '',
    ...tests.slice(0, MAX_LISTED).map(name),
    ...(tests.length > MAX_LISTED ? [`- … ${tests.length - MAX_LISTED} more`] : []),
  ].join('\n')
}

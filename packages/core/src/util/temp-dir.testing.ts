import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, onTestFinished } from 'vitest'

/* For tests: temporary directories that go away with what made them, passed or failed. */

const make = (prefix: string) => mkdtempSync(join(tmpdir(), prefix))
// retried: a process the test ended may still write its last file
const remove = (dir: string) =>
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })

/**
 * A new temporary directory, removed when the test that runs now is finished, after its
 * `afterEach` hooks. For a test, a `beforeEach` and what they call; anywhere else it throws.
 */
export function tempDir(prefix: string): string {
  const dir = make(prefix)
  try {
    onTestFinished(() => remove(dir))
  } catch (e) {
    remove(dir)
    throw e
  }
  return dir
}

/**
 * For `beforeAll`: makes directories that are removed after the last test. Call it at the top of
 * the file or of a `describe`, before its own `afterAll`: those run first.
 */
export function sharedTempDirs(): (prefix: string) => string {
  const dirs: string[] = []
  afterAll(() => {
    for (const dir of dirs.splice(0)) remove(dir)
  })
  return (prefix) => {
    const dir = make(prefix)
    dirs.push(dir)
    return dir
  }
}

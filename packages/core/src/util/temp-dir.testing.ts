import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, onTestFinished } from 'vitest'

/* For tests: temporary directories that go away with what made them, passed or failed. */

const make = (prefix: string) => mkdtempSync(join(tmpdir(), prefix))

/** Every directory under `dir` may be listed and emptied again; links are not followed. */
function unlock(dir: string) {
  chmodSync(dir, 0o700)
  for (const e of readdirSync(dir, { withFileTypes: true }))
    if (e.isDirectory()) unlock(join(dir, e.name))
}

function remove(dir: string) {
  // retried: a process the test ended may still write its last file
  const rm = () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  try {
    rm()
  } catch {
    // a test may leave a directory without write permission: what is in it cannot be removed
    unlock(dir)
    rm()
  }
}

/**
 * A new temporary directory, removed when the test that runs now is finished, after its
 * `afterEach` hooks. For a test, a `beforeEach` and what they call; outside a test it throws.
 * Not for `it.concurrent`: vitest knows one running test, the one started last, so the directory
 * may go with another test, while its own still uses it.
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

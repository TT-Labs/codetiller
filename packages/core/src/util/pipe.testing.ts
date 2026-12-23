import { execFileSync } from 'node:child_process'
import { closeSync, constants, existsSync, openSync, unlinkSync } from 'node:fs'
import { onTestFinished } from 'vitest'

/**
 * A named pipe at `path` that nobody writes to. Code that waits on it makes the test run into its
 * time limit; then the pipe is opened here, which ends the wait, so that no file thread of the
 * process and no child stays stuck. Make the directory (and register its removal) first: cleanups run last to
 * first.
 */
export function pipeAt(path: string) {
  execFileSync('mkfifo', [path])
  onTestFinished(() => {
    if (!existsSync(path)) return
    const fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK)
    // gone before the wait ends: what waited (a git with more calls to follow) must not wait again
    unlinkSync(path)
    closeSync(fd)
  })
}

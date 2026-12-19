import { UserError } from '@codetiller/core'
import type { Command, ParseOptions } from 'commander'

/**
 * Runs the program as every `tiller` command does: a `UserError` is the user's to fix and
 * prints as one line (`error: …`) on stderr with exit code 1; anything else is a bug and keeps
 * its stack.
 */
export async function run(
  program: Command,
  argv?: readonly string[],
  opts?: ParseOptions,
  stderr: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Promise<void> {
  try {
    await program.parseAsync(argv, opts)
  } catch (e) {
    if (!(e instanceof UserError)) throw e
    stderr(`error: ${e.message}`)
    process.exitCode = 1
  }
}

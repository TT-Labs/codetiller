// Workflows on pull_request_target run with a write token even for a pull request from a fork.
// Such a workflow must not fetch or run the pull request's code, must use no secret but
// GITHUB_TOKEN, and must pin every action to a full commit SHA. Prints each offending line and
// exits 1. Comments are not read.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = join(import.meta.dirname, '..', 'workflows')
const rules = [
  [/actions\/checkout/, 'checks out code: the pull request code must not run here'],
  [/github\.event\.pull_request\.head\.(sha|ref)|github\.head_ref/, 'reads the pull request head'],
  [/secrets\.(?!GITHUB_TOKEN\b)\w+/, 'a secret other than GITHUB_TOKEN'],
  [
    /^\s*-?\s*uses:\s*(?!\.\/)\S+@(?![0-9a-f]{40}\s*$)/,
    'an action not pinned to a full commit SHA',
  ],
]
let failed = false
for (const name of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
  const lines = readFileSync(join(dir, name), 'utf8')
    .split('\n')
    .map((l) => l.replace(/(^|\s)#.*$/, ''))
  if (!lines.some((l) => l.includes('pull_request_target'))) continue
  lines.forEach((line, i) => {
    for (const [re, why] of rules)
      if (re.test(line)) {
        console.log(`${name}:${i + 1}: ${line.trim()}  <- ${why}`)
        failed = true
      }
  })
}
process.exit(failed ? 1 : 0)

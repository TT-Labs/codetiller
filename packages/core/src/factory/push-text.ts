/**
 * A push the remote refused, with the remote's reason. git's error message starts with the
 * command line (git dir, work tree, URL, refspec), which is long enough to hide the reason
 * behind any cut; this keeps what the remote said and leaves the command line out.
 */
export class PushRefused extends Error {
  override name = 'PushRefused'
  /** workflow files the forge refused to let this credential create or change */
  readonly workflows: string[]
  /** who the forge says pushed: `a GitHub App`, `an OAuth App`, `a Personal Access Token`, … */
  readonly pusher: string | undefined

  constructor(readonly reason: string) {
    super(reason)
    const refusal = workflowRefusal(reason)
    this.workflows = refusal?.files ?? []
    this.pusher = refusal?.pusher
  }
}

// most of what is worth keeping is in a few lines; a hook that prints a novel is cut at its end
const MAX_REASON = 2000

/**
 * What the remote said, from git's stderr: `remote:` lines, the refused refs with their reason in
 * parentheses, git's own `error:` / `fatal:` lines. Progress (`To <url>`, `hint:`) is left out.
 * Empty stderr gives an empty string.
 */
export function pushReason(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !/^To \S+$/.test(l) && !/^hint:/.test(l))
  const text = lines.join('\n').trim()
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON)}\n…` : text
}

/**
 * GitHub refuses a push that creates or changes a file under `.github/workflows/` from a
 * credential without the Workflows permission (an app) or the `workflow` scope (a token):
 * `! [remote rejected] b -> b (refusing to allow a GitHub App to create or update workflow
 * `.github/workflows/release.yml` without `workflows` permission)`.
 */
export function workflowRefusal(text: string): { pusher: string; files: string[] } | undefined {
  const re = /refusing to allow (an? .+?) to create or update workflow `([^`]+)`/g
  const found = [...text.matchAll(re)]
  if (!found.length) return undefined
  return {
    pusher: found[0]?.[1] ?? 'the credential',
    files: [...new Set(found.map((m) => m[2] ?? ''))].filter(Boolean),
  }
}

/** directory GitHub runs workflows from: a change there runs on its pull request with secrets */
export const WORKFLOWS_DIR = '.github/workflows/'

/**
 * Timeline text for a refused push. A workflow refusal is said in words with what to do next;
 * any other refusal is the remote's reason as it gave it.
 */
export function pushRefusedText(e: PushRefused, taskId: string): string {
  if (!e.workflows.length) return `push refused by the remote:\n${e.reason}`
  const files = e.workflows.map((f) => `\`${f}\``).join(', ')
  const app = /GitHub App/i.test(e.pusher ?? '')
  const who = app ? "the factory's GitHub App" : "the factory's GitHub token"
  const grant = app
    ? 'grant the app the Workflows permission (read and write)'
    : 'give the token the Workflows permission (fine-grained) or the `workflow` scope (classic)'
  return [
    `push refused: the change touches ${files}, and GitHub does not let ${who} create or change workflows.`,
    'This is on purpose: a workflow changed on a branch runs on its pull request with the repository’s secrets before anyone has reviewed it.',
    `Next: apply the change yourself (the patch: \`tiller task diff ${taskId}\`), or ${grant} knowing that it lets every task change what CI runs with those secrets, then \`tiller task verify ${taskId}\` to push again.`,
    `GitHub said:\n${e.reason}`,
  ].join('\n\n')
}

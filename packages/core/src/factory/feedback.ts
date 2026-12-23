import type { PrComment } from './forge.js'

// the command must open the comment: quoting it later in a sentence starts nothing
export const COMMAND = /^\s*\/tiller(?:\s+|$)/i

/**
 * The one GitHub author_association that says "may push to this repo" by itself. MEMBER is any
 * member of the owning organization and COLLABORATOR anyone invited, a read or triage role
 * included: for those the forge asks the permission (`PrComment.mayPush`).
 */
export const OWNER_ASSOCIATION = 'OWNER'

/**
 * A PR comment that starts with `/tiller` and comes from someone who may push is the human
 * queuing a run; returns its message for the agent. Anything else (other comments, the factory's
 * own replies, commands from people who may not push: their text must never reach the agent) is
 * undefined.
 */
export function feedbackMessage(c: PrComment): string | undefined {
  const maintainer = c.association === OWNER_ASSOCIATION || c.mayPush === true
  if (!maintainer || !COMMAND.test(c.body)) return undefined
  const text = c.body.replace(COMMAND, '').trim() || 'Continue where you left off.'
  if (!c.path) return text
  return `On \`${c.path}\`${c.line ? ` line ${c.line}` : ''}:\n\n${text}`
}

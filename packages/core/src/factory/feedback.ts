import type { PrComment } from './forge.js'

// the command must open the comment: quoting it later in a sentence starts nothing
export const COMMAND = /^\s*\/tiller(?:\s+|$)/i

/**
 * The one GitHub author_association that says "may push to this repo" by itself. MEMBER is any
 * member of the owning organization and COLLABORATOR anyone invited, a read or triage role
 * included: for those the forge asks the permission (`PrComment.mayPush`).
 */
export const OWNER_ASSOCIATION = 'OWNER'

/** What follows `/tiller` in a comment by someone who may push; undefined = not such a command. */
function commandText(c: PrComment): string | undefined {
  const maintainer = c.association === OWNER_ASSOCIATION || c.mayPush === true
  if (!maintainer || !COMMAND.test(c.body)) return undefined
  return c.body.replace(COMMAND, '').trim()
}

/**
 * A PR comment that starts with `/tiller` and comes from someone who may push is the human
 * queuing a run; returns its message for the agent. Anything else (other comments, the factory's
 * own replies, commands from people who may not push: their text must never reach the agent) is
 * undefined.
 */
export function feedbackMessage(c: PrComment): string | undefined {
  const command = commandText(c)
  if (command === undefined) return undefined
  const text = command || 'Continue where you left off.'
  if (!c.path) return text
  return `On \`${c.path}\`${c.line ? ` line ${c.line}` : ''}:\n\n${text}`
}

/**
 * `/tiller park` or `/tiller unpark` from someone who may push: the whole command, as `/tiller
 * update` is matched (`/tiller park the old endpoint` is a message for the agent). On a line of the
 * diff too: it is never the agent's.
 */
export function parkingCommand(c: PrComment): 'park' | 'unpark' | undefined {
  const m = /^(un)?park\b[.!]?\s*(—.*)?$/is.exec(commandText(c) ?? '')
  return m ? (m[1] ? 'unpark' : 'park') : undefined
}

/**
 * The comment is `/tiller park` or `/tiller unpark` and nothing else but a signature (`— Jan`, on the
 * same line or the next), whoever wrote it. The signature is one line: what a person writes below it
 * is their word on the pull request, though `parkingCommand` takes the command all the same.
 */
export const isBareParking = (c: PrComment): boolean =>
  /^\s*\/tiller\s+(un)?park\b[.!]?(\s*—[^\n]*)?\s*$/i.test(c.body)

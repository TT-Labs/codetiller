import type { PrComment } from './forge.js'

// the command must open the comment: quoting it later in a sentence starts nothing
export const COMMAND = /^\s*\/tiller(?:\s+|$)/i

/**
 * The one GitHub author_association that says "may push to this repo" by itself. MEMBER is any
 * member of the owning organization and COLLABORATOR anyone invited, a read or triage role
 * included: for those the forge asks the permission (`PrComment.mayPush`).
 */
export const OWNER_ASSOCIATION = 'OWNER'

/** The author may push to the repository: only then is a `/tiller` comment a command. */
export const mayCommand = (c: PrComment): boolean =>
  c.association === OWNER_ASSOCIATION || c.mayPush === true

/**
 * A PR comment that starts with `/tiller` and comes from someone who may push is the human
 * queuing a run; returns its message for the agent. Anything else (other comments, the factory's
 * own replies, commands from people who may not push: their text must never reach the agent) is
 * undefined, and so is one about parking the task ({@link parkingOf}): the factory answers that.
 */
export function feedbackMessage(c: PrComment): string | undefined {
  if (!mayCommand(c) || !COMMAND.test(c.body) || parkingOf(c.body)) return undefined
  const text = c.body.replace(COMMAND, '').trim() || 'Continue where you left off.'
  if (!c.path) return text
  return `On \`${c.path}\`${c.line ? ` line ${c.line}` : ''}:\n\n${text}`
}

/** the first word after `/tiller` is `park` or `unpark`: not `parking`, `park-button`, `park.ts`, `park()` */
const PARKING_WORD = /^(un)?park(?![\p{L}\p{N}_/\\(]|[-.'’:@][\p{L}\p{N}_])/iu
const PARKING_LINE = /^[ \t]*\/tiller (un)?park[ \t]*$/i
/** one line of at most 80 characters, with nothing in it that shows as another line */
const SIGNATURE = /^—[^\r\u2028\u2029]{0,79}$/u
const BLANK = /^[ \t]*$/

/**
 * What a comment says about parking its task, whoever wrote it; the one place that tells. `park` and
 * `unpark`: the first line is exactly the command (any case, spaces around it), and what follows is
 * nothing, or blank lines and one signature line that starts with `—`. `unclear`: it starts like the
 * command and has anything else in it, on that line or below; it switches nothing, is a person's word
 * like any comment, and is no message for the agent either. undefined = it is not about parking.
 */
export function parkingOf(body: string): 'park' | 'unpark' | 'unclear' | undefined {
  if (!COMMAND.test(body) || !PARKING_WORD.test(body.replace(COMMAND, ''))) return undefined
  // GitHub ends lines with CRLF; any other \r stays in its line, where nothing allows it
  const [first = '', ...rest] = body.split(/\r?\n/)
  const command = PARKING_LINE.exec(first)
  const below = rest.filter((line) => !BLANK.test(line))
  if (!command || below.length > 1 || !below.every((line) => SIGNATURE.test(line))) return 'unclear'
  return command[1] ? 'unpark' : 'park'
}

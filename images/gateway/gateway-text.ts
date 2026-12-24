// How the gateway quotes what an agent sent, in reasons and in its log.
import { thrownAs } from './common.ts'
import { REASON_MAX, REASON_TEXT } from './gateway-limits.ts'

const CONTROL = /[\p{Cc}\u2028\u2029]/gu

/** text as a reason carries it: no control characters (it is logged as one line), `max` at most */
export const plain = (text: string, max: number) => {
  const clean = String(text).replace(CONTROL, ' ')
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/**
 * What the agent sent, as a refusal reason quotes it: cut to REASON_TEXT characters, without
 * control characters. Reasons are logged and kept per run: the agent must not choose their size.
 */
export function said(value: unknown) {
  if (typeof value === 'string') return JSON.stringify(plain(value, REASON_TEXT))
  try {
    return plain(JSON.stringify(value), REASON_TEXT)
  } catch {
    return 'a value that cannot be written'
  }
}

/**
 * An exception as the log names it: its kind and where it was thrown. Not its message, which may
 * quote what the agent sent.
 */
export const thrown = (e: unknown) => thrownAs(e, (line) => plain(line, REASON_MAX))

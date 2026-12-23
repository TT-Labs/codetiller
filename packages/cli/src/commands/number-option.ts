import { UserError } from '@codetiller/core'

/**
 * The number an option was given, or a one-line error that says what it must be. `Number('$5')` is
 * NaN, which no comparison is true for: a cap that is NaN is never reached.
 */
export function numberOption(
  flag: string,
  value: string,
  what: string,
  ok: (n: number) => boolean,
): number {
  const n = Number(value)
  if (!value.trim() || !Number.isFinite(n) || !ok(n))
    throw new UserError(`${flag}: not ${what}: ${value}`)
  return n
}

/** US dollars that cap a spend */
export const amountOption = (flag: string, value: string) =>
  numberOption(flag, value, 'an amount above 0', (n) => n > 0)

/** how many of something: at least one */
export const countOption = (flag: string, value: string) =>
  numberOption(flag, value, 'a whole number above 0', (n) => Number.isInteger(n) && n > 0)

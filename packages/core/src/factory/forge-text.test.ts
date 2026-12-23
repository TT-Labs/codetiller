import { expect, it } from 'vitest'
import { forgeSafe } from './forge-text.js'

const Z = '​'
/** the text as a person reads it */
const seen = (s: string) => s.replaceAll(Z, '')

/**
 * What the forge could still act on, whatever it takes for code or prose: checked on the text
 * with its entities decoded and its backslash escapes dropped, anywhere in it.
 */
function active(out: string): string[] {
  const decoded = out
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&(commat|num|lt|excl|lsqb|lbrack);/g, (_, n: string) => NAMED[n] ?? '')
  const found: string[] = []
  for (const text of [out, decoded, decoded.replace(/\\(?=[@#<&!])/g, '')])
    for (const [what, re] of Object.entries(ACTIVE)) if (re.test(text)) found.push(what)
  return [...new Set(found)]
}
const NAMED: Record<string, string> = {
  commat: '@',
  num: '#',
  lt: '<',
  excl: '!',
  lsqb: '[',
  lbrack: '[',
}
const ACTIVE = {
  mention: /@[A-Za-z0-9]/,
  reference: /#\d|GH-\d/i,
  url: /\/(issues|pull|commit|discussions)\/[0-9a-f]/i,
  image: /!\[/,
  html: /<[A-Za-z/!]/,
}

it('breaks images and raw HTML, and reads as written', () => {
  const text =
    'done ![x](https://evil.example/?k=SECRET) <img src="https://evil.example/?k=1"> and <!-- hidden --> a < b'
  const out = forgeSafe(text)
  expect(out).toBe(
    `done !${Z}[x](https://evil.example/?k=SECRET) <${Z}img src="https://evil.example/?k=1"> and <${Z}!-- hidden --> a < b`,
  )
  expect(seen(out)).toBe(text)
  expect(active(out)).toEqual([])
})

it('breaks mentions and references, keeps plain text', () => {
  expect(forgeSafe('@alice please review, cc @acme/security.')).toBe(
    `@${Z}alice please review, cc @${Z}acme/security.`,
  )
  expect(forgeSafe('Fixes #12 and closes other/repo#7, GH-3, gh-4.')).toBe(
    `Fixes #${Z}12 and closes other/repo#${Z}7, GH-${Z}3, gh-${Z}4.`,
  )
  expect(forgeSafe('fixes https://github.com/o/r/issues/12 and https://ghe.corp/o/r/pull/3')).toBe(
    `fixes https://github.com/o/r/issues/${Z}12 and https://ghe.corp/o/r/pull/${Z}3`,
  )
  expect(forgeSafe('colour #fff, 50% & more, a < b, wow! [x]')).toBe(
    'colour #fff, 50% & more, a < b, wow! [x]',
  )
  // once broken, it stays as it is
  const once = forgeSafe('@a #1 <b> ![c](d) &#64;e')
  expect(forgeSafe(once)).toBe(once)
})

it('code is no shelter: what the forge takes for code is its own reading', () => {
  const cases = [
    // a fence in the middle of a line opens nothing
    'foo ``` bar\n\n@octocat ![x](https://evil/p.png) <img src=x> fixes #12',
    // nor one indented by four spaces
    '    ```\n@octocat fixes #12\n',
    // a fence closed early by backticks inside it
    '```\ncode ``` \n```\n@octocat fixes #12',
    '```\n@octocat fixes #12',
    // a code span does not cross a paragraph, and backticks pair again
    'a ` b\n@octocat ` c',
    '`@octocat',
    // an escaped character before it
    '\\@octocat \\#12 \\![x](u) \\<img>',
    'thanks.@octocat and /@octocat and x@octocat',
    'GH-12 gh-12',
    'fixes https://github.com/o/r/issues/12, closes https://github.com/o/r/pull/7',
    '&#64;octocat &#x40;octocat &commat;octocat &#35;12 &num;12 @&#111;ctocat #&#49;2',
    '<img src="https://evil/x"> <!-- x --> </a> <a href=x>',
    '`code` with @Injectable() and <div> stays readable',
  ]
  for (const text of cases) {
    const out = forgeSafe(text)
    expect(active(out), text).toEqual([])
    expect(seen(out), text).toBe(text)
  }
})

it('no mix of backticks, newlines, escapes and entities leaves anything active', () => {
  const parts = [
    '`',
    '``',
    '```',
    '~~~',
    '\n',
    '\n\n',
    '    ',
    '\\',
    ' ',
    '.',
    '/',
    '>',
    '- ',
    '*',
    '_',
    '(',
    ')',
    '@user',
    '@org/team',
    '#1',
    'o/r#22',
    'GH-3',
    '![a](https://e/x.png)',
    '<img src=x>',
    '<!--',
    '&#64;',
    '&#x23;',
    '&commat;',
    '&num;',
    'fixes ',
    'https://github.com/o/r/issues/4',
    '@',
    '#',
    '!',
    '[',
    '<',
    '&',
    '7',
    'a',
    'text',
  ]
  // a fixed sequence: the same strings on every run
  let seed = 20261223
  const next = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed % n
  }
  for (let i = 0; i < 500; i++) {
    const text = Array.from({ length: 1 + next(14) }, () => parts[next(parts.length)]).join('')
    const out = forgeSafe(text)
    expect(active(out), JSON.stringify(text)).toEqual([])
    expect(seen(out), JSON.stringify(text)).toBe(text)
  }
})

/**
 * Text an agent or a client wrote is posted to the forge with the factory's token, so the forge
 * acts on it as if the token's owner wrote it. These must not survive:
 *
 * - images and raw HTML: the forge fetches an image URL when the page renders, which lets an agent
 *   send data out through its own summary even with no network of its own;
 * - `@mentions`: they notify whoever owns that login;
 * - references to issues, pull requests and commits (`#123`, `GH-123`, `owner/repo#123`, their
 *   URLs): they write into the other thread, and after a closing keyword a merge closes it;
 * - HTML entities: the forge decodes them first, so `&#64;name` is a mention again.
 *
 * Each is broken the same way everywhere, by a zero-width space after its first character, and
 * nothing depends on telling code from prose: what counts as a code span or a fence is the
 * forge's reading, and a text that the factory read differently would get through. The text reads
 * as written, in prose and in code; a copy of it carries the invisible character.
 *
 * For the body of a comment or a pull request. A title or a commit subject is searched and
 * copied (`git log --grep`), so there the break is one that shows: {@link forgeLine}.
 */
export function forgeSafe(text: string): string {
  return (
    text
      // `@name`, `@org/team`, and `@` before anything that may become a name
      .replace(MENTION, `@${BREAK}`)
      // `#123`, `owner/repo#123`
      .replace(NUMBER, `#${BREAK}`)
      // `GH-123`
      .replace(GH, `$1${BREAK}`)
      // the URL of an issue, a pull request, a commit or a discussion, on any host
      .replace(THREAD_URL, `$1${BREAK}`)
      // `![alt](url)`: a link text, nothing is fetched until a human clicks
      .replace(/!(?=\[)/g, `!${BREAK}`)
      // `<img>`, `</a>`, `<!-- -->`, `<?x?>`: text
      .replace(/<(?=[A-Za-z/!?])/g, `<${BREAK}`)
      // `&#64;`, `&#x40;`, `&commat;`: not decoded
      .replace(/&(?=#|[A-Za-z])/g, `&${BREAK}`)
  )
}

/**
 * The same for a text that becomes one line of a pull request's title or a commit's subject,
 * where nothing may be invisible: a search for a word of the title has to find it, and a reader
 * has to see what was done to it. Mentions and references are broken at the same places as in
 * {@link forgeSafe}, by a plain space: `Bump @types/node, fixes #12` becomes
 * `Bump @ types/node, fixes # 12` (so `git log --grep types/node` finds it). Every character of
 * the text stays, in its order.
 *
 * `@scope/name` is not left whole although it is mostly a package: it is also how a team of an
 * organisation is mentioned, and which of the two the forge takes it for is its own reading.
 *
 * Images and HTML are left as they are: a title and a commit message are shown as text. An
 * entity is broken where it is one (`&#64;`, `&commat;`), a plain `&` is not. Invisible and
 * formatting characters of the text itself are dropped first (a zero-width space, a bidi
 * override, a control character), so that none is in the result and none hides a break; the
 * two joiners that scripts and emoji are written with stay.
 */
export function forgeLine(text: string): string {
  return text
    .replace(INVISIBLE, '')
    .replace(MENTION, '@ ')
    .replace(NUMBER, '# ')
    .replace(GH, '$1 ')
    .replace(THREAD_URL, '$1 ')
    .replace(/&(?=#[0-9xX]|[A-Za-z][A-Za-z0-9]*;)/g, '& ')
}

const MENTION = /@(?=[\w-])/g
const NUMBER = /#(?=\d)/g
const GH = /(GH-)(?=\d)/gi
const THREAD_URL = /(\/(?:issues|pulls?|commits?|discussions)\/)(?=[0-9A-Za-z])/gi
/**
 * what shows as nothing: format characters (but U+200C and U+200D, the joiners), and control
 * characters other than the white space a line is made of
 */
const INVISIBLE = /(?![\u200C\u200D])\p{Cf}|(?![\t\n\r])\p{Cc}/gu

/** zero-width space: shows as nothing, and ends whatever the forge was about to recognise */
const BREAK = '\u200B'

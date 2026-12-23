/**
 * Text an agent or a client wrote is posted to the forge with the factory's token, so the forge
 * acts on it as if the token's owner wrote it. These must not survive:
 *
 * - images and raw HTML: the forge fetches an image URL when the page renders, which lets an agent
 *   send data out through its own summary even with no network of its own;
 * - `@mentions`: they notify whoever owns that login;
 * - references to issues, pull requests and commits (`#123`, `GH-123`, `owner/repo#123`, their
 *   URLs): they write into the other thread, and after a closing keyword a merge closes it;
 * - HTML entities: the forge decodes them first, so `&#64;name` is a mention again;
 * - fences the forge draws (`mermaid`, `geojson`, `topojson`, `stl`): a diagram can fetch.
 *
 * Each is broken the same way everywhere, by a zero-width space after its first character, and
 * nothing depends on telling code from prose: what counts as a code span or a fence is the
 * forge's reading, and a text that the factory read differently would get through. The text reads
 * as written, in prose and in code; a copy of it carries the invisible character, so a break is
 * made only where the forge's own syntax can begin one of these (each pattern below says by
 * which rule), and where that is not known, it is made.
 *
 * For the body of a comment or a pull request. A title or a commit subject is searched and
 * copied (`git log --grep`), so there the break is one that shows: {@link forgeLine}.
 */
export function forgeSafe(text: string): string {
  return (
    refs(text.replace(CONTROL, ''))
      // `![alt](url)`: a link text, nothing is fetched until a human clicks
      .replace(/!(?=\[)/g, `!${BREAK}`)
      .replace(HTML, `<${BREAK}`)
      .replace(ENTITY, `&${BREAK}`)
      // a fence the forge would draw instead of showing: the word is no longer its language
      .replace(
        DRAWN_FENCE,
        (_, fence: string, word: string) => fence + word[0] + BREAK + word.slice(1),
      )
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
  return (
    text
      .replace(INVISIBLE, '')
      // every one, also inside a word and before a number that goes on in letters: a subject is
      // short, the break shows, and what reads a commit message is not only the forge
      .replace(/@(?=[\w-])/g, '@ ')
      .replace(/#(?=\d)/g, '# ')
      .replace(/(GH-)(?=\d)/gi, '$1 ')
      .replace(THREAD_URL, '$1 ')
      .replace(/&(?=#[0-9xX]|[A-Za-z][A-Za-z0-9]*;)/g, '& ')
      // the commands other trackers read in a commit message (`PROJ-9 #close`, `#time 1h`). A
      // `#` that ends a word (`C#`) is none, nor is a colour (`#fff`, `#c0ffee`)
      .replace(COMMAND, '# ')
  )
}

/** `#word`, but not three, four, six or eight hex digits, which is a colour */
const COMMAND =
  /#(?=[A-Za-z])(?!(?:[0-9A-Fa-f]{3,4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})(?![A-Za-z0-9]))/g

/** Mentions and references of a body, each broken by {@link BREAK} after its first character. */
const refs = (text: string) =>
  text
    .replace(/@(?=[\w-])/g, (at, i: number) => (insideWord(text, i) ? at : `@${BREAK}`))
    .replace(NUMBER, `#${BREAK}`)
    .replace(GH, `$1${BREAK}`)
    .replace(THREAD_URL, `$1${BREAK}`)

/**
 * Is the `@` at `i` inside a word, where it mentions nobody (`user@example.com`,
 * `git@github.com`, `pkg@1.2.3`)? A mention is `@` at the start of a text or after a character
 * that is not a letter, digit or `_` (GitHub's html-pipeline, `MentionFilter`:
 * `(?:^|\W)@((?>[a-z0-9][a-z0-9-]*))`; the code github.com runs today is not public, so this is
 * the nearest source). Narrower than that, on purpose:
 *
 * - `_` before it is no word here: `_a_@name` is emphasis, and the mention then starts a text;
 * - a second `@` of the same word is none either: `a@b.co@name` is an address the forge links,
 *   and the mention starts the text after the link;
 * - only ASCII letters and digits count, and only with the word's start in sight.
 */
function insideWord(text: string, i: number): boolean {
  if (!/[A-Za-z0-9]/.test(text[i - 1] ?? '')) return false
  const from = Math.max(0, i - WORD_MAX)
  const word = /\S*$/.exec(text.slice(from, i))?.[0] ?? ''
  const whole = from === 0 || word.length < i - from
  return whole && !word.includes('@')
}
/** how far back a word's start is looked for: an e-mail address has at most 320 characters */
const WORD_MAX = 320

/**
 * `#123`, `owner/repo#123` (GitHub Docs, "Autolinked references and URLs"). The number ends
 * where the digits end: `#1f2937` (a colour) and `#1st` are no reference, as seen on github.com;
 * the docs do not say it. What comes before `#` is not looked at: in `owner/repo#123` it is a
 * letter.
 */
const NUMBER = /#(?=\d+(?![A-Za-z0-9]))/g
/** `GH-123`, of the same page, ending like {@link NUMBER} */
const GH = /(GH-)(?=\d+(?![A-Za-z0-9]))/gi
const THREAD_URL = /(\/(?:issues|pulls?|commits?|discussions)\/)(?=[0-9A-Za-z])/gi
/**
 * Where raw HTML can start (GFM spec 6.6 "Raw HTML", 4.6 "HTML blocks"): an open tag `<` + ASCII
 * letter, a closing tag `</` + letter, a comment `<!--`, a processing instruction `<?`, a
 * declaration `<!` + letter, `<![CDATA[`. An autolink `<scheme:…>` (6.5) starts with a letter
 * too. `a < b`, `a <= b` and `x <1` start none of these; `<<EOF` does (with a `>` later on the
 * line, `<EOF >` is a tag), and so does `Array<string>`. An e-mail autolink that starts with a
 * digit (`<1@x.y>`) stays: it is a link somebody may click, nothing is fetched.
 */
const HTML = /<(?=[A-Za-z]|\/[A-Za-z]|!--|![A-Za-z]|\?|!\[CDATA\[)/g
/**
 * An entity or numeric character reference (CommonMark 6.2): `&` + name + `;`, `&#` + 1 to 7
 * digits + `;`, `&#x` + 1 to 6 hex digits + `;`. Without the `;` it is text, so `&tab=logs` in a
 * URL and `&mut x` stay. The longest name HTML knows has 31 characters.
 */
const ENTITY = /&(?=[A-Za-z][A-Za-z0-9]{1,31};|#\d{1,7};|#[xX][0-9A-Fa-f]{1,6};)/g
/**
 * A fence whose language the forge draws instead of showing (GitHub Docs, "Creating diagrams":
 * `mermaid`, `geojson`, `topojson`, `stl`): a diagram can name an image or a style sheet, which
 * the reader's browser then fetches. The language is the first word of the info string
 * (CommonMark 4.5; spaces before it are dropped, so the break goes inside the word). Taken
 * wherever backticks or tildes are followed by such a word, not only where a fence may open,
 * and whatever but a letter stands between them (`{mermaid}`, `.mermaid`, `{.mermaid}`), so that
 * nothing rests on which of those the forge reads as the language. Only a run's first backtick
 * is tried, so a long run is read once.
 * Mathematics (`$…$`, a `math` fence) is left: it draws from the text alone, as far as is known.
 */
const DRAWN_FENCE = /((?:(?<!`)`{3,}|(?<!~)~{3,})[^A-Za-z\r\n`~]*)(mermaid|geojson|topojson|stl)/gi
/**
 * Control characters other than tab and the ends of a line: they show as nothing, and a parser
 * may take one for white space (a form feed before a fence's language) where a pattern here does
 * not. Dropped from a body before anything else.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is dropped
const CONTROL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g
/**
 * what shows as nothing: format characters (but U+200C and U+200D, the joiners), and control
 * characters other than the white space a line is made of
 */
const INVISIBLE = /(?![\u200C\u200D])\p{Cf}|(?![\t\n\r])\p{Cc}/gu

/** zero-width space: shows as nothing, and ends whatever the forge was about to recognise */
const BREAK = '\u200B'

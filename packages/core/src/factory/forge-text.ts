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
 */
export function forgeSafe(text: string): string {
  return (
    text
      // `@name`, `@org/team`, and `@` before anything that may become a name
      .replace(/@(?=[\w-])/g, `@${BREAK}`)
      // `#123`, `owner/repo#123`
      .replace(/#(?=\d)/g, `#${BREAK}`)
      // `GH-123`
      .replace(/(GH-)(?=\d)/gi, `$1${BREAK}`)
      // the URL of an issue, a pull request, a commit or a discussion, on any host
      .replace(/(\/(?:issues|pulls?|commits?|discussions)\/)(?=[0-9A-Za-z])/gi, `$1${BREAK}`)
      // `![alt](url)`: a link text, nothing is fetched until a human clicks
      .replace(/!(?=\[)/g, `!${BREAK}`)
      // `<img>`, `</a>`, `<!-- -->`, `<?x?>`: text
      .replace(/<(?=[A-Za-z/!?])/g, `<${BREAK}`)
      // `&#64;`, `&#x40;`, `&commat;`: not decoded
      .replace(/&(?=#|[A-Za-z])/g, `&${BREAK}`)
  )
}

/** zero-width space: shows as nothing, and ends whatever the forge was about to recognise */
const BREAK = '​'

/**
 * Path globs over repository-relative paths (`/`-separated), matched against the whole path:
 * `*` = any characters within one path segment, `?` = one character within a segment, `**` as a
 * whole segment = any number of segments, none included (`src/**` = everything under `src/`,
 * `**\/gateway.ts` = that file in any directory). Everything else is literal. No braces, no
 * character classes, no negation.
 *
 * An entry is read the way a person writing a list of paths means it, so that none silently
 * matches nothing: surrounding whitespace is dropped; a leading `/` or `./` is the repository's
 * root; a trailing `/` = everything below; an entry without `*` or `?` names a file or a directory,
 * the path itself and everything below it (`src/auth` = `src/auth` and `src/auth/**`). An entry
 * that cannot name a path of the repository is refused by {@link globProblem}.
 */
export function globToRegExp(glob: string): RegExp {
  const path = normalise(glob)
  // `s`: a name may hold a newline, and `.` must match it too (a path does not escape a glob)
  if (!/[*?]/.test(path)) return new RegExp(`^${literal(path)}(?:/.*)?$`, 's')
  const segments = (path.endsWith('/') ? `${path}**` : path).split('/')
  let out = ''
  segments.forEach((seg, i) => {
    const last = i === segments.length - 1
    if (seg === '**') {
      // `a/**` = everything below a; `**/b` and `a/**/b` = zero or more directories in between
      out += last ? '.*' : '(?:[^/]*/)*'
      return
    }
    out += seg.replace(/[.+^${}()|[\]\\]|\*+|\?/g, (c) =>
      c === '?' ? '[^/]' : c.startsWith('*') ? '[^/]*' : `\\${c}`,
    )
    if (!last) out += '/'
  })
  return new RegExp(`^${out}$`, 's')
}

const normalise = (glob: string) => glob.trim().replace(/^\.?\/+/, '')

const literal = (path: string) => path.replace(/\/+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Why an entry cannot name a path of the repository, in words; undefined = it can. Refused: an
 * empty entry, a `.` or `..` segment, an empty segment (`a//b`), a backslash (paths are
 * `/`-separated), a character class or braces (not supported, and they would be taken literally).
 */
export function globProblem(glob: string): string | undefined {
  const path = normalise(glob)
  if (!path) return 'is empty'
  if (path.includes('\\')) return 'has a backslash: paths are separated by /'
  if (/[[\]{}]/.test(path)) return 'has [ ] or { }: only *, ** and ? are wildcards'
  const segments = path.replace(/\/$/, '').split('/')
  if (segments.some((s) => s === '.' || s === '..')) return 'has a . or .. segment'
  if (segments.some((s) => s === '')) return 'has an empty segment (//)'
  return undefined
}

/** The paths at least one of `globs` matches, in their order. */
export function matchGlobs(paths: string[], globs: string[]): string[] {
  const res = globs.map(globToRegExp)
  return paths.filter((p) => res.some((r) => r.test(p)))
}

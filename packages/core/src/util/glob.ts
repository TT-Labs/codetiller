/**
 * Path globs over repository-relative paths (`/`-separated), matched against the whole path:
 * `*` = any characters within one path segment, `?` = one character within a segment, `**` as a
 * whole segment = any number of segments, none included (`src/**` = everything under `src/`,
 * `**\/gateway.ts` = that file in any directory); a trailing `/` = everything below (`src/` is
 * `src/**`). Everything else is literal. No braces, no character classes, no negation: a pattern
 * says what it matches and nothing more.
 */
export function globToRegExp(glob: string): RegExp {
  const path = glob.replace(/^\.\//, '')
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
  return new RegExp(`^${out}$`)
}

/** The paths at least one of `globs` matches, in their order. */
export function matchGlobs(paths: string[], globs: string[]): string[] {
  const res = globs.map(globToRegExp)
  return paths.filter((p) => res.some((r) => r.test(p)))
}

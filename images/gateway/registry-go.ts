// The Go module protocol as the registry proxy lets it through: which module a request names, and
// whether it is a request a `go` command makes. A module path is a message to the module's own
// host, so whatever is not plainly one is refused.

const GO_ELEMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/
/** A Go module path as go.mod writes it: elements of plain characters, none that is `.` or `..`. */
export const isGoModulePath = (path: unknown): path is string =>
  typeof path === 'string' &&
  path.length <= 500 &&
  path.split('/').every((e) => GO_ELEMENT.test(e) && !e.endsWith('.'))

/**
 * A path or version as the Go proxy protocol writes it (`!x` for `X`) back to its own spelling;
 * null when it is not such a spelling (an upper-case letter, a `!` before anything else).
 */
export function goUnescape(text: string): string | null {
  if (/[A-Z]/.test(text) || /!(?![a-z])/.test(text)) return null
  return text.replace(/!([a-z])/g, (_, c: string) => c.toUpperCase())
}

/**
 * What a list is compared by: the module without its major version. `example.com/m/v2` is at the
 * host of `example.com/m`, so an upgrade across a major version reaches no new host.
 */
export const goRoot = (module: string): string => module.replace(/\/v[0-9]+$/, '')

// Released versions only: a branch or a commit is a free text sent to the module's host. Of build
// metadata Go itself writes `+incompatible` and nothing else.
const GO_RELEASE = /^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+incompatible)?$/
// what looks like a pseudo-version (a timestamp, then a revision) is one, in Go's own shape:
// vX.0.0-yyyymmddhhmmss-<12 hex>, vX.Y.Z-pre.0.yyyymmddhhmmss-…, vX.Y.Z-0.yyyymmddhhmmss-…
const GO_TIMESTAMP = /(^|[.-])[0-9]{14}-/
const GO_PSEUDO =
  /^v[0-9]+\.[0-9]+\.[0-9]+-(?:(?:[0-9A-Za-z.-]+\.)?0\.)?[0-9]{14}-[0-9a-f]{12}(\+incompatible)?$/
const GO_VERSION_MAX = 128
/** A version (in its own spelling) the proxy passes on: short, released, a pseudo-version only as Go writes it. */
export const isGoVersion = (v: unknown): boolean =>
  typeof v === 'string' &&
  v.length <= GO_VERSION_MAX &&
  GO_RELEASE.test(v) &&
  (!GO_TIMESTAMP.test(v.slice(v.indexOf('-') + 1)) || GO_PSEUDO.test(v))
const GO_SUMDB = '/sumdb/sum.golang.org/'
// a tile of the checksum tree: numbers only, no module in it
const GO_TILE = /^tile\/[0-9]+\/(data|[0-9]+)\/(x[0-9]{3}\/)*[0-9]{3}(\.p\/[0-9]+)?$/

/** Why a request is refused, in words: never empty, so a check of `refused` tells the two apart. */
export interface Refused {
  refused: `${string} ${string}`
}
/** What a request to the Go proxy names: a module, or none (null). */
interface Named {
  module: string | null
  refused?: undefined
}
const NOT_GO: Refused = {
  refused:
    'not a request of the Go module protocol for a module by its released version (list, latest, info, mod, zip)',
}

/**
 * Which module a request to the Go proxy names. `path` is what follows `/go/<grant>`.
 * `{ module }`: that one (null: none, the checksum tree's own files); `{ refused }`: not a request
 * a `go` command makes. Nothing is decoded or normalised on the way upstream, so only paths that
 * need neither pass: no `%`, no query, no `..`, no empty element.
 */
export function goRequest(path: string): Named | Refused {
  if (/[%?#\\]|\/\/|\/\.\.?(\/|$)/.test(path)) return NOT_GO
  const named = (module: string, version: string | undefined): Named | Refused => {
    const m = goUnescape(module)
    if (m === null || !isGoModulePath(m)) return NOT_GO
    // `@latest` and `@v/list` name no version
    if (version !== undefined && !isGoVersion(goUnescape(version))) return NOT_GO
    return { module: m }
  }
  if (path.startsWith(GO_SUMDB)) {
    const rest = path.slice(GO_SUMDB.length)
    if (rest === 'supported' || rest === 'latest' || GO_TILE.test(rest)) return { module: null }
    const [, module, version] = /^lookup\/(.+)@([^@/]+)$/.exec(rest) ?? []
    return module === undefined ? NOT_GO : named(module, version)
  }
  const [, module, version] =
    /^\/(.+)\/@(?:latest|v\/list|v\/([^/]+)\.(?:info|mod|zip))$/.exec(path) ?? []
  return module === undefined ? NOT_GO : named(module, version)
}

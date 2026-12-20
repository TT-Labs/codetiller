import { isGoVersion, isPseudoVersion } from './go-versions.js'

/**
 * The version a go.mod resolves a module to (#84), after the lockfile step (`go mod tidy`). Since
 * Go 1.17 a tidy go.mod requires every module the build uses (module graph pruning), at the
 * version minimal version selection picked, so go.mod alone says it; go.sum lists every version
 * the graph considered, not only the selected one, and says nothing more. Pure.
 */

/** what a lockfile says of a package: its versions ([] = not there), or why it cannot tell */
export type LockReading = { versions: string[] } | { why: string }

interface Replace {
  path: string
  /** the version it replaces; absent = every version */
  version?: string
  /** a module path and version, or a directory */
  to: string[]
}

const DIRECTIVE = /^(\w+)\s*(.*)$/

/** go.mod's lines with comments dropped, a block's lines prefixed with its directive */
export function statements(text: string): [string, string][] {
  const out: [string, string][] = []
  let block: string | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\/\/.*$/, '').trim()
    if (!line) continue
    if (block !== null) {
      if (line === ')') block = null
      else out.push([block, line])
      continue
    }
    const m = DIRECTIVE.exec(line)
    if (!m?.[1]) throw new Error(`not a go.mod line: ${line}`)
    const rest = (m[2] ?? '').trim()
    if (rest === '(') block = m[1]
    else out.push([m[1], rest])
  }
  if (block !== null) throw new Error('unclosed block')
  return out
}

const unquote = (s: string) => s.replace(/^"(.*)"$/, '$1')
export const words = (s: string) => s.split(/\s+/).filter(Boolean).map(unquote)

/** `go 1.21` / `go 1.21.3` at least 1.17 */
function prunes(version: string | undefined): boolean {
  const m = /^(\d+)\.(\d+)/.exec(version ?? '')
  return m ? Number(m[1]) > 1 || (Number(m[1]) === 1 && Number(m[2]) >= 17) : false
}

/**
 * The versions of the module that provides `name` (the module itself, or the required module
 * whose path is the longest prefix of a package path), with a `replace` of it applied. Fails
 * closed: a pseudo-version, a replacement by a directory or another module, a go.mod that does
 * not parse, and a go.mod of a Go before 1.17 that does not list the module (it need not list
 * every module the build uses) each say why the version cannot be told.
 */
export function goModVersions(text: string, name: string): LockReading {
  let lines: [string, string][]
  try {
    lines = statements(text)
  } catch (e) {
    return { why: `it does not parse: ${(e as Error).message.slice(0, 100)}` }
  }
  if (!lines.some(([d]) => d === 'module')) return { why: 'it has no module line' }
  const go = lines.find(([d]) => d === 'go')?.[1]
  const required: [string, string][] = []
  const replaces: Replace[] = []
  for (const [directive, rest] of lines) {
    if (directive === 'require') {
      const [path, version] = words(rest)
      if (!path || !version) return { why: `cannot read the requirement ${rest}` }
      required.push([path, version])
    } else if (directive === 'replace') {
      const [from, to] = rest.split('=>').map((s) => words(s))
      if (!from?.[0] || !to?.[0]) return { why: `cannot read the replacement ${rest}` }
      replaces.push({ path: from[0], version: from[1], to })
    }
  }
  const provides = (path: string) => name === path || name.startsWith(`${path}/`)
  const module = required
    .map(([path]) => path)
    .filter(provides)
    .sort((a, b) => b.length - a.length)[0]
  if (module === undefined)
    return prunes(go)
      ? { versions: [] }
      : {
          why: `it declares ${go ? `go ${go}` : 'no go version'}, before 1.17, and need not list every module the build uses; ${name} is not in it`,
        }
  const versions: string[] = []
  for (const [, version] of required.filter(([path]) => path === module)) {
    const replace: Replace | undefined =
      replaces.find((r) => r.path === module && r.version === version) ??
      replaces.find((r) => r.path === module && r.version === undefined)
    let v: string = version
    if (replace) {
      const to: string = replace.to[0] ?? ''
      const toVersion: string | undefined = replace.to[1]
      if (!toVersion)
        return { why: `it replaces ${module} with the directory ${to}: no release to check` }
      if (to !== module)
        return { why: `it replaces ${module} with another module, ${to} ${toVersion}` }
      v = toVersion
    }
    if (isPseudoVersion(v))
      return {
        why: `it resolves ${module} to the pseudo-version ${v}, a commit and not a release: it cannot be held against the vulnerable ranges`,
      }
    if (!isGoVersion(v) || !v.startsWith('v'))
      return { why: `it resolves ${module} to ${v}, which is not a module version` }
    versions.push(v)
  }
  return { versions: [...new Set(versions)] }
}

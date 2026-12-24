import { basename } from 'node:path'
import type { RepoProfile } from '../profile/profile.js'
import { git } from './git.js'

/**
 * Which Go modules an install may read. The Go module proxy fetches a module it does not know
 * from the module's own host, so a module path an install made up is a message to any host. The
 * registry proxy therefore serves Go by list: the modules a commit people merged already names.
 * The list is read from git, never from a workspace an agent wrote in.
 */

const GO_FILES = ['go.mod', 'go.sum']
// a workspace's file is read as a go.mod (its `replace`; the modules it uses have their own
// go.mod in the tree), the workspace's checksums as a go.sum
const LISTS = [...GO_FILES, 'go.work', 'go.work.sum']
const ELEMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/

/** A module path as the registry proxy accepts it (`isGoModulePath` in images/gateway/registry-go.ts). */
export const isGoModulePath = (path: string) =>
  path.length <= 500 && path.split('/').every((e) => ELEMENT.test(e) && !e.endsWith('.'))

/** A profile has a Go toolchain when an install of it is keyed by a go.mod or go.sum. */
export const hasGo = (profile: Pick<RepoProfile, 'toolchains' | 'suites'>) =>
  [...profile.toolchains, ...profile.suites].some(
    (t) => t.lockfile !== undefined && GO_FILES.includes(basename(t.lockfile)),
  )

const unquote = (s: string) => s.replace(/^"(.*)"$/, '$1')
const words = (s: string) => s.split(/\s+/).filter(Boolean).map(unquote)

/**
 * The modules a go.mod has the `go` command fetch: what it requires and what it replaces a
 * module with (a directory is not fetched). A line that is not understood names no module: a
 * list read short refuses more, never less.
 */
export function goModModules(text: string): string[] {
  const out: string[] = []
  let block: string | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\/\/.*$/, '').trim()
    if (!line) continue
    if (block !== null && line === ')') {
      block = null
      continue
    }
    const [first = '', ...rest] = words(line)
    if (block === null && rest[0] === '(') {
      block = first
      continue
    }
    const directive = block ?? first
    const args = block === null ? rest : [first, ...rest]
    if (directive === 'require' && args[0]) out.push(args[0])
    const to = args[args.indexOf('=>') + 1]
    if (directive === 'replace' && args.includes('=>') && to && !/^[./]/.test(to)) out.push(to)
  }
  return out.filter(isGoModulePath)
}

/** The modules a go.sum has checksums of: the first word of each line. */
export const goSumModules = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => words(l)[0] ?? '')
    .filter((m) => m && isGoModulePath(m))

// a commit's files do not change: read once per commit (the last few, a task asks many times)
const read = new Map<string, Promise<string[]>>()

/** Every module that a go.mod, go.sum, go.work or go.work.sum anywhere in `commit` names, sorted. */
export function goModulesAt(cache: string, commit: string): Promise<string[]> {
  const key = `${cache}\n${commit}`
  const known = read.get(key)
  if (known) return known
  const p = (async () => {
    const paths = (await git(cache, 'ls-tree', '-r', '-z', '--name-only', commit))
      .split('\0')
      .filter((f) => LISTS.includes(basename(f)))
    const found = new Set<string>()
    for (const path of paths) {
      const text = await git(cache, 'show', `${commit}:${path}`)
      const modules = basename(path).endsWith('.sum') ? goSumModules(text) : goModModules(text)
      for (const m of modules) found.add(m)
    }
    return [...found].sort()
  })()
  // by name a commit can move: only a full id is remembered
  if (/^[0-9a-f]{40,64}$/.test(commit)) {
    if (read.size >= 32) read.delete(read.keys().next().value as string)
    read.set(key, p)
    p.catch(() => read.delete(key))
  }
  return p
}

/**
 * `profile` with the Go modules its installs may read: those of `commit` in the repository at
 * `cache`, and `also` (the module of a security alert the task is about). A profile without a Go
 * toolchain gets none, and its installs are served nothing of Go.
 */
export async function withGoModules(
  profile: RepoProfile,
  cache: string,
  commit: string,
  also: string[] = [],
): Promise<RepoProfile> {
  const { goModules: _, ...plain } = profile
  if (!hasGo(profile)) return plain
  const modules = new Set([...(await goModulesAt(cache, commit)), ...also.filter(isGoModulePath)])
  return { ...plain, goModules: [...modules].sort() }
}

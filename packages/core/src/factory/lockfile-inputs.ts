import { basename, dirname, posix } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { globHas } from '../sandbox/deps.js'
import { statements, words } from './resolved-go.js'
import { lockYaml, parseJson } from './resolved-version.js'

/**
 * What a manifest or a settings file may say while the lockfile made from it is still vouched for
 * (`steeredBy` in lockfile.ts). Lists of what is allowed, not of what is dangerous: a package
 * manager has more settings that lead to a file, a cache or a program of the repository than
 * anyone lists. A key that is not here, a file that cannot be read and a format that is not known
 * are said to the second reader, who then checks the lockfile. A key belongs here only when it
 * cannot make the package manager take a package from anywhere but the registry or the remote
 * that the file itself names.
 */

/** null = harmless; else what is wrong, to follow the file's name */
type Reason = string | null
type Check = (value: unknown, key: string) => Reason
type Map = Record<string, unknown>

export interface InputTree {
  lockfile: string
  /** is there a file at this path? */
  has(path: string): boolean
  /** its text; null = none */
  read(path: string): Promise<string | null>
}

const isMap = (v: unknown): v is Map => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The agent may have written it, and it goes into the reader's prompt: one short word. */
const shown = (s: string) => `\`${s.replace(/[^\w@.:/+#=^~*$-]/g, '?').slice(0, 80)}\``

const unknown = (key: string) => `sets ${shown(key)}, which may decide what goes into it`
const elsewhere = (spec: string) => `names ${shown(spec)}, not a registry, a remote or a workspace`
const UNREADABLE = 'cannot be read'

const any: Check = () => null
const when =
  (ok: (value: unknown) => boolean): Check =>
  (v, key) =>
    ok(v) ? null : unknown(key)
/** without a `$`: a variable could stand for anything */
const https = when((v) => typeof v === 'string' && /^https:\/\/[^\s$]+$/.test(v))
/** patterns of workspaces, all of them below the directory */
const inside = when((v) => strings(v).every((g) => !/(^|\/)\.\.(\/|$)|^!?[/~]/.test(g)))
/** where a changed patch counts as an input */
const patches = when((v) =>
  strings(v).every((p) => /^(\.\/)?patches\/[^/]+\.(patch|diff)$/.test(p)),
)

const first = <T>(items: Iterable<T>, check: (item: T) => Reason): Reason => {
  for (const item of items) {
    const reason = check(item)
    if (reason) return reason
  }
  return null
}

/** the first key of `value` that is not on the list, or whose value is not as it should be */
const keys =
  (allowed: Record<string, Check>, prefix = ''): Check =>
  (value, key) =>
    isMap(value)
      ? first(Object.entries(value), ([k, v]) =>
          Object.hasOwn(allowed, k) ? (allowed[k] as Check)(v, prefix + k) : unknown(prefix + k),
        )
      : unknown(key)
/** a map with names of its own, or a list: each value */
const each =
  (check: Check): Check =>
  (value, key) =>
    first(Object.values(Object(value)), (v) => check(v, key))
const all = (check: Check, ...names: string[]) => Object.fromEntries(names.map((n) => [n, check]))

/** every string in a value, however deep */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(strings) : []
}

const REMOTE = /^((git\+)?(https|ssh):\/\/|git@[\w.-]+:)[^$]*$/
const ARCHIVE = /\.(tgz|tar|tar\.gz)$/i

/** Is `path`, seen from `dir`, a workspace of the lockfile's (or its root)? */
type Own = (dir: string, path: string) => boolean

/** The workspaces `globs` name in the lockfile's directory, those with a `manifest` in them. */
function ownOf(tree: InputTree, globs: string[], manifest: string): Own {
  const root = posix.dirname(tree.lockfile)
  return (dir, path) => {
    if (/^[/~]/.test(path)) return false
    const at = posix.join(dir, path).replace(/\/$/, '')
    const rel = posix.relative(root, at)
    if (!tree.has(posix.join(at, manifest)) || rel.startsWith('..')) return false
    return (
      rel === '' ||
      (globs.some((g) => globHas('', g, rel)) &&
        !globs.some((g) => g.startsWith('!') && globHas('', g.slice(1), rel)))
    )
  }
}

/** The specs of JS dependencies: a range, a tag, an alias, a remote, or a workspace. */
const jsSpecs =
  (own: Own, dir: string): Check =>
  (value) =>
    first(strings(value), (spec) => {
      const s = spec.trim()
      const path = /^(?:file|link):(.*)$/.exec(s)?.[1]
      const fine =
        path !== undefined
          ? own(dir, path)
          : REMOTE.test(s) ||
            /^(workspace|catalog):/.test(s) ||
            // the root's own version of a package, in an override
            /^\$(@[\w.-]+\/)?[\w.-]+$/.test(s) ||
            (!ARCHIVE.test(s) &&
              (/^(?!\.)[^:/\\]*$/.test(s) ||
                /^(npm|jsr):(@[\w.~-]+\/)?(?!\.)[^:/\\]*$/.test(s) ||
                /^(github:|gitlab:|bitbucket:)?[\w-][\w.-]*\/[\w.-]+(#.*)?$/.test(s)))
      return fine ? null : elsewhere(s)
    })

/** pnpm's settings that are harmless both in an .npmrc and in a pnpm-workspace.yaml */
const PNPM = all(
  any,
  ...['autoInstallPeers', 'strictPeerDependencies', 'dedupePeerDependents', 'engineStrict'],
  ...['nodeLinker', 'hoist', 'hoistPattern', 'publicHoistPattern', 'shamefullyHoist'],
  ...['saveExact', 'savePrefix', 'saveWorkspaceProtocol', 'resolutionMode'],
  ...['linkWorkspacePackages', 'preferWorkspacePackages', 'resolvePeersFromWorkspaceRoot'],
  ...['minimumReleaseAge', 'minimumReleaseAgeExclude', 'strictDepBuilds'],
)
const NPMRC: Record<string, Check> = {
  ...PNPM,
  ...all(any, 'fund', 'audit', 'loglevel', 'progress', 'updateNotifier', 'ignoreScripts'),
  ...all(any, 'legacyPeerDeps', 'strictPeerDeps', 'alwaysAuth'),
  registry: https,
}

/** pnpm's settings in a pnpm-workspace.yaml or the `pnpm` of a package.json */
const pnpm = (specs: Check): Record<string, Check> => ({
  ...PNPM,
  ...all(any, 'onlyBuiltDependencies', 'ignoredBuiltDependencies', 'neverBuiltDependencies'),
  ...all(any, 'allowBuilds', 'peerDependencyRules', 'allowedDeprecatedVersions'),
  ...all(any, 'minimumReleaseAgeStrict', 'trustPolicy', 'trustPolicyExclude', 'blockExoticSubdeps'),
  ...all(any, 'catalogMode', 'cleanupUnusedCatalogs', 'ignoredOptionalDependencies'),
  ...all(specs, 'catalog', 'catalogs', 'overrides', 'packageExtensions'),
  packages: inside,
  patchedDependencies: patches,
  registries: each(https),
})

const YARN_AUTH = all(any, 'npmAuthToken', 'npmAlwaysAuth')
const yarnBerry = (specs: Check): Record<string, Check> => ({
  ...YARN_AUTH,
  ...all(any, 'nodeLinker', 'nmHoistingLimits', 'nmMode', 'compressionLevel', 'enableScripts'),
  ...all(any, 'enableTelemetry', 'defaultSemverRangePrefix', 'npmMinimalAgeGate'),
  // false = the cache is in the repository
  enableGlobalCache: when((v) => v === true),
  ...all(specs, 'packageExtensions', 'catalog', 'catalogs'),
  npmRegistryServer: https,
  npmScopes: each(keys({ ...YARN_AUTH, npmRegistryServer: https }, 'npmScopes.')),
})

const bunRegistry: Check = (v, key) =>
  isMap(v)
    ? keys({ url: https, ...all(any, 'token', 'username', 'password') }, `${key}.`)(v, key)
    : https(v, key)
const BUNFIG: Record<string, Check> = {
  ...all(any, 'test', 'telemetry', 'logLevel', 'smol'),
  install: keys(
    {
      ...all(any, 'optional', 'dev', 'peer', 'exact', 'saveTextLockfile', 'linker'),
      ...all(any, 'minimumReleaseAge', 'minimumReleaseAgeExcludes'),
      registry: bunRegistry,
      scopes: each(bunRegistry),
    },
    'install.',
  ),
}

/** requirements as Python writes them: `name[extra]>=1; marker`, `name @ https://…` */
const pySpecs: Check = (value) =>
  first(strings(value), (spec) => {
    const url = /^[^@]*@(.*)$/s.exec(spec)?.[1]?.trim()
    return (url === undefined ? !/[/\\]/.test(spec) : REMOTE.test(url)) ? null : elsewhere(spec)
  })

const uv = (own: Own, dir: string, prefix: string): Check => {
  const source = keys(
    {
      ...all(any, 'workspace', 'index', 'rev', 'tag', 'branch', 'subdirectory', 'marker'),
      ...all(any, 'extra', 'group', 'editable', 'package'),
      ...all((v) => (REMOTE.test(String(v)) ? null : elsewhere(String(v))), 'git', 'url'),
      path: (v) => (own(dir, String(v)) ? null : elsewhere(String(v))),
    },
    `${prefix}sources.`,
  )
  return keys(
    {
      ...all(any, 'package', 'managed', 'required-version', 'default-groups', 'exclude-newer'),
      ...all(any, 'resolution', 'prerelease', 'fork-strategy', 'index-strategy', 'conflicts'),
      ...all(any, 'environments', 'required-environments', 'python-preference', 'link-mode'),
      // the module's name and files, for a build: a lock of a project with static metadata has none
      ...all(any, 'compile-bytecode', 'build-backend'),
      ...all(pySpecs, 'dev-dependencies', 'constraint-dependencies', 'override-dependencies'),
      'index-url': https,
      'extra-index-url': each(https),
      index: each(
        keys(
          { ...all(any, 'name', 'default', 'explicit', 'publish-url'), url: https },
          `${prefix}index.`,
        ),
      ),
      workspace: keys({ members: inside, exclude: inside }, `${prefix}workspace.`),
      sources: each((v, key) => (Array.isArray(v) ? each(source)(v, key) : source(v, key))),
    },
    prefix,
  )
}

/** A project whose metadata uv reads as it is written; any other one has its build run. */
function pyproject(text: string, own: Own, dir: string): Reason {
  const { project, tool, ...rest } = parseToml(text) as Map
  const build = rest['build-system']
  if (isMap(build) && build['backend-path'] !== undefined)
    return 'has a build backend of its own (`backend-path`), code that decides what goes into it'
  if (isMap(project)) {
    if (project.dynamic !== undefined && strings(project.dynamic).length)
      return 'has its build work out metadata (`dynamic`), code that decides what goes into it'
  } else if (build !== undefined)
    return 'has a build and no `[project]`: code decides what goes into it'
  const p = isMap(project) ? project : {}
  return (
    pySpecs([p.dependencies, p['optional-dependencies'], rest['dependency-groups']], '') ??
    (isMap(tool) && tool.uv !== undefined ? uv(own, dir, 'tool.uv.')(tool.uv, 'tool.uv') : null)
  )
}

const DEPENDENCIES = [
  ...['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'],
  ...['overrides', 'resolutions', 'catalog', 'catalogs'],
]

function packageJson(text: string, specs: Check): Reason {
  const pkg = parseJson(text)
  if (!isMap(pkg)) return UNREADABLE
  // what no package manager knows is the business of other tools: only its own fields are read
  const { workspaces, packageManager, patchedDependencies } = pkg
  return (
    first(DEPENDENCIES, (field) => specs(pkg[field], field)) ??
    inside(isMap(workspaces) ? workspaces.packages : workspaces, 'workspaces') ??
    (isMap(workspaces) ? specs([workspaces.catalog, workspaces.catalogs], 'workspaces') : null) ??
    patches(patchedDependencies, 'patchedDependencies') ??
    (packageManager === undefined || /^(npm|pnpm|yarn|bun)@\d[\w.+-]*$/.test(String(packageManager))
      ? null
      : unknown('packageManager')) ??
    (pkg.pnpm === undefined ? null : keys(pnpm(specs), 'pnpm.')(pkg.pnpm, 'pnpm'))
  )
}

/** the lines of a settings file that are no comment */
const lines = (text: string, comment = /^\s*([#;]|$)/) =>
  text.split(/[\r\n]+/).filter((l) => !comment.test(l))
const unquote = (s: string) => s.replace(/^"(.*)"$/, '$1')

const npmrc = (text: string): Reason =>
  first(lines(text), (line) => {
    const [, name = '', value = ''] = /^([^=]*)=?(.*)$/.exec(line) ?? []
    const key = name.trim().replace(/\[\]$/, '')
    if (/^\/\/[^\s$]+\/:(_authToken|always-auth)$/.test(key)) return null
    if (/^@[\w.~-]+:registry$/.test(key)) return https(unquote(value.trim()), key)
    const camel = key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
    return Object.hasOwn(NPMRC, camel)
      ? (NPMRC[camel] as Check)(unquote(value.trim()), key)
      : unknown(key)
  })

const yarnClassic = (text: string): Reason =>
  first(lines(text, /^\s*(#|$)/), (line) => {
    // one pair on a line: yarn would read a second one after it
    const m = /^("[^"\\]*"|[\w@:./-]+):? +("[^"\\]*"|[^\s"]+)\s*$/.exec(line)
    if (!m?.[1] || !m[2]) return UNREADABLE
    const key = unquote(m[1])
    if (/^(@[\w.~-]+:)?registry$/.test(key)) return https(unquote(m[2]), key)
    return /^(save-prefix|save-exact|network-timeout|lastUpdateCheck)$/.test(key)
      ? null
      : unknown(key)
  })

const VERSION = /^[\w*][\w.+*-]*$/
/** a tool of mise's registry or of a package registry, not a plugin or a program of the repository */
const TOOL = /^((npm|pipx|cargo|go|aqua|ubi|github|core):)?@?\w[\w./-]*$/
const versions = when((v) => (Array.isArray(v) ? v : [v]).every((x) => VERSION.test(String(x))))
const tool: Check = (v, key) =>
  isMap(v) ? keys({ version: versions }, `${key}.`)(v, key) : versions(v, key)
const MISE: Record<string, Check> = {
  min_version: any,
  // run by name only
  tasks: any,
  tools: (v) =>
    isMap(v)
      ? first(Object.entries(v), ([name, x]) =>
          TOOL.test(name) ? tool(x, `tools.${name}`) : unknown(`tools.${name}`),
        )
      : unknown('tools'),
}

const variables = (text: string): Reason =>
  first(lines(text), (l) => unknown(l.replace(/^\s*(export\s+)?/, '').replace(/\s*[=:].*$/, '')))

const goSpecs = (text: string, allowed: string[], own: (path: string) => boolean): Reason =>
  first(statements(text), ([directive, rest]) => {
    if (!allowed.includes(directive)) return unknown(directive)
    if (directive !== 'replace') return null
    const to = words(rest.split('=>')[1] ?? '')
    // a module and its version; a directory has no version
    return (to.length === 2 && /^\w/.test(to[0] ?? '')) || (to.length === 1 && own(to[0] ?? ''))
      ? null
      : elsewhere(to[0] ?? rest)
  })
const GO_WORK = ['go', 'toolchain', 'use', 'replace']
const GO_MOD = ['module', 'go', 'toolchain', 'require', 'exclude', 'replace', 'retract', 'tool']

/** Files of an install that the factory's own commands do not read when they write a lockfile. */
const NOT_READ =
  /(^|\/)(setup\.cfg|manifest\.in|pip\.conf|poetry\.toml|pipfile|binding\.gyp|go\.(work\.)?sum|\.pnp\.[\w.]+|(pdm|pipfile)\.lock|(requirements|constraints)[^/]*\.(txt|in)|requirements\/[^/]+|patches\/[^/]+|\.yarn\/(patches|sdks)\/.*)$/

/** For each file the lockfile is made from: what in it may bring in more than it says itself. */
export async function inputReader(tree: InputTree): Promise<(path: string) => Promise<Reason>> {
  const { lockfile } = tree
  const kind = basename(lockfile)
  const beside = (name: string) => posix.join(posix.dirname(lockfile), name)
  // a file that cannot be read names no workspace; it is told of when its own turn comes
  const listed = async (path: string, of: (text: string) => unknown) => {
    try {
      return strings(of((await tree.read(path)) ?? ''))
    } catch {
      return []
    }
  }
  const field = (v: unknown, ...path: string[]) =>
    path.reduce((at: unknown, k) => (isMap(at) ? at[k] : undefined), v)
  const python = /^(uv|poetry)\.lock$/.test(kind)
  let globs: string[]
  if (kind === 'pnpm-lock.yaml')
    globs = await listed(beside('pnpm-workspace.yaml'), (t) => field(lockYaml(t)[0], 'packages'))
  else if (python)
    globs = await listed(beside('pyproject.toml'), (t) => {
      const ws = field(parseToml(t), 'tool', 'uv', 'workspace')
      return [field(ws, 'members'), strings(field(ws, 'exclude')).map((g) => `!${g}`)]
    })
  else if (kind === 'go.sum' || kind === 'go.mod')
    // one for the repository, wherever the module is
    globs = await listed('go.work', (t) =>
      statements(t).flatMap(([d, rest]) => (d === 'use' ? words(rest) : [])),
    )
  else
    globs = await listed(beside('package.json'), (t) => {
      const ws = field(parseJson(t), 'workspaces')
      return isMap(ws) ? ws.packages : ws
    })
  const own = ownOf(tree, globs, python ? 'pyproject.toml' : 'package.json')
  const used = new Set(globs.map((d) => posix.normalize(d).replace(/\/$/, '')))

  const read = (path: string, text: string): Reason => {
    const dir = dirname(path)
    const specs = jsSpecs(own, dir)
    const map = (value: unknown, allowed: Record<string, Check>): Reason =>
      value === null || value === undefined
        ? null
        : isMap(value)
          ? keys(allowed)(value, '')
          : UNREADABLE
    const yaml = (allowed: Record<string, Check>): Reason => {
      const docs = lockYaml(text)
      return docs.length > 1 ? UNREADABLE : map(docs[0], allowed)
    }
    const name = basename(path).toLowerCase()
    switch (name) {
      case 'package.json':
        return packageJson(text, specs)
      case 'pnpm-workspace.yaml':
      case 'pnpm-workspace.yml':
        return yaml(pnpm(specs))
      case '.npmrc':
        return npmrc(text)
      case '.yarnrc':
        return yarnClassic(text)
      case '.yarnrc.yml':
      case '.yarnrc.yaml':
        return yaml(yarnBerry(specs))
      case 'bunfig.toml':
      case '.bunfig.toml':
        return map(parseToml(text), BUNFIG)
      case '.corepack.env':
        return variables(text)
      case 'pyproject.toml':
        return pyproject(text, own, dir)
      case 'uv.toml':
        return uv(own, dir, '')(parseToml(text), '')
      case 'go.mod':
      case 'go.work':
        return goSpecs(text, name === 'go.mod' ? GO_MOD : GO_WORK, (to) =>
          /^\.\.?(\/|$)/.test(to) ? used.has(posix.join(dir, to).replace(/\/$/, '')) : false,
        )
      case '.nvmrc':
      case '.node-version':
      case '.python-version':
        return first(lines(text), (l) => {
          const version = name === '.python-version' ? l.trim() : l.trim().replace(/^lts\//, '')
          return VERSION.test(version) ? null : unknown(version)
        })
      case '.tool-versions':
        return first(lines(text), (l) => {
          const [t = '', ...vs] = l.replace(/#.*$/, '').trim().split(/\s+/)
          return TOOL.test(t) ? versions(vs, t) : unknown(t)
        })
    }
    if (name.startsWith('.env')) {
      // Yarn 4 loads .env.yarn, bun the others; npm and pnpm none
      const reader = name.startsWith('.env.yarn') ? 'yarn.lock' : 'bun.lock'
      return kind === reader ? variables(text) : null
    }
    if (/mise/.test(path.toLowerCase()) && name.endsWith('.toml')) return map(parseToml(text), MISE)
    return 'is in a format the factory does not know'
  }

  return async (path) => {
    if (NOT_READ.test(path.toLowerCase())) return null
    try {
      const text = await tree.read(path)
      return text === null ? UNREADABLE : read(path, text)
    } catch {
      return UNREADABLE
    }
  }
}

import { chmod, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { installFile } from '../profile/install-files.js'
import type { RepoProfile } from '../profile/profile.js'
import { type Install, installGrant, installsOf } from '../sandbox/deps.js'
import type { InstallAccess } from '../sandbox/registry.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { stableStringify } from '../util/hash.js'
import { linkFree } from '../util/links.js'
import { isAncestor } from './git-read.js'
import { inputReader } from './lockfile-inputs.js'
import { detailOf, type WorkEvent } from './model.js'
import type { TaskRepo } from './repo.js'
import { parseJson } from './resolved-version.js'
import type { LockfileNote } from './review.js'
import { shellQuote } from './verdict.js'

/**
 * The lockfile step (#84). The agent has no network but the model gateway: it cannot resolve a
 * version or learn its integrity hash, so it edits the manifests only. When a change touches a
 * manifest, the factory runs the repository's own package manager on an export of the change, in
 * a container that reaches only the registry proxy, and takes back the lockfile it wrote.
 *
 * The package manager may run code of the repository (a `.pnpmfile.cjs`, Yarn Berry's `yarnPath`
 * and plugins, a Python sdist's build): the exposure is that of verification's dependency install,
 * the install network and no credentials, and only lockfiles come back out.
 *
 * A package manager keeps the entries of the lockfile it finds as long as they fit the manifests,
 * so the step starts from the lockfile of the base, not from the one the agent may have edited:
 * what comes out is made of the base's lockfile, the manifests and the registry. It is made once:
 * while nothing it is made of changes on the branch it is not resolved again, or a release on the
 * registry would change a branch that nobody touched ({@link startOf}). A `lock` command
 * of the profile's own runs on the change as it is: whether it writes a lockfile anew is not known.
 */

/** files a change to which can leave a lockfile behind */
export const MANIFESTS = ['package.json', 'go.mod', 'pyproject.toml']

const WORKSPACE = '/workspace'
const JS_LOCKFILES = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]
/**
 * npm writes `npm-shrinkwrap.json` instead of `package-lock.json` where there is one, and the
 * resolved-version check reads it first: an npm step takes back both, whichever it was named by.
 */
const NPM_LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json']
const GO_LOCKFILES = ['go.sum', 'go.mod']
const PY_LOCKFILES = ['uv.lock', 'poetry.lock']

const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
const at = (dir: string, file: string) => (dir ? `${dir}/${file}` : file)
/** a directory as a shell word: as it is when it is plain, quoted otherwise (a space, a `;`) */
const word = (dir: string) => (/^[\w./-]+$/.test(dir) ? dir : shellQuote(dir))
const cd = (dir: string) => (dir ? `cd ${word(dir)} && ` : '')
const isGo = (lockfile: string) => GO_LOCKFILES.includes(basename(lockfile))

/** The manifest that a lockfile of this name is made from; undefined = any of them. */
function manifestOf(lockfile: string): string | undefined {
  const name = basename(lockfile)
  if (JS_LOCKFILES.includes(name)) return 'package.json'
  if (isGo(name)) return 'go.mod'
  if (PY_LOCKFILES.includes(name)) return 'pyproject.toml'
  return undefined
}

export type LockCommand = { command: string } | { unsupported: string } | null

/**
 * The command that updates `lockfile` from its manifests, by the lockfile's name: for a profile
 * that names none (a `.factory/factory.yaml` from before there was a `lock`). null = nothing to
 * write (requirements.txt, a pyproject.toml without a lockfile: the manifest is what installs).
 * Go is tidied module by module ({@link updateLockfiles}); this is the command for one module.
 */
export function lockCommand(lockfile: string): LockCommand {
  const dir = dirOf(lockfile)
  const name = basename(lockfile)
  const run = (c: string) => ({ command: `${cd(dir)}${c}` })
  switch (name) {
    case 'pnpm-lock.yaml':
      return run('pnpm install --lockfile-only --ignore-scripts')
    case 'package-lock.json':
    case 'npm-shrinkwrap.json':
      return run('npm install --package-lock-only --ignore-scripts --no-audit --no-fund')
    case 'yarn.lock':
      // berry repos carry .yarnrc.yml and can update the lockfile alone; classic cannot
      return run(
        'if [ -f .yarnrc.yml ]; then yarn install --mode update-lockfile; else yarn install --ignore-scripts --non-interactive; fi',
      )
    case 'bun.lock':
      return run('bun install --lockfile-only')
    case 'bun.lockb':
      return {
        unsupported: `${lockfile}: the factory does not update bun's binary lockfile. Move to the text one (\`bun install --save-text-lockfile\`, bun.lock), or name the command in \`lock\` of its toolchain in .factory/factory.yaml`,
      }
    case 'go.sum':
    case 'go.mod':
      return run('go mod tidy')
    case 'uv.lock':
      return run('uv lock')
    case 'poetry.lock':
      return {
        unsupported: `${lockfile}: the factory does not update Poetry lockfiles. Update ${lockfile} outside the factory, or name the command in \`lock\` of its toolchain in .factory/factory.yaml`,
      }
    case 'requirements.txt':
    case 'pyproject.toml':
    case 'setup.py':
      return null
    default:
      return {
        unsupported: `${lockfile}: no known command updates it. Name one in \`lock\` of its toolchain in .factory/factory.yaml`,
      }
  }
}

/**
 * Does a change to `path` concern the install with this lockfile? Go's module cache serves every
 * module of the repository: a go.mod anywhere concerns it.
 */
function concerns(install: Pick<Install, 'lockfile' | 'lock'>, path: string): boolean {
  const name = basename(path)
  if (!MANIFESTS.includes(name)) return false
  const want = manifestOf(install.lockfile)
  // a lockfile of no known toolchain: only a command the profile names makes it the manifests'
  if (!want && !install.lock) return false
  if (want && want !== name) return false
  if (isGo(install.lockfile)) return true
  const dir = dirOf(install.lockfile)
  return dir === '' || path.startsWith(`${dir}/`)
}

/** A regular file at `path` under `root`, never through a link; null = none there. */
async function readRegular(root: string, path: string): Promise<Buffer | null> {
  if (!(await linkFree(root, path))) return null
  const st = await lstat(join(root, path)).catch(() => null)
  if (!st?.isFile()) return null
  return readFile(join(root, path))
}

/**
 * The proxy's addresses in a lockfile turned back into the registries' own (npm and uv write the
 * URL they fetched from). A binary lockfile is left as it is. A lockfile that still names the
 * proxy afterwards is refused: it would not install anywhere else.
 */
export function unproxy(text: Buffer, access: InstallAccess | undefined): Buffer {
  const upstreams = Object.entries(access?.upstreams ?? {})
  if (!upstreams.length) return text
  const binary = text.includes(0)
  let out = text.toString('latin1')
  if (!binary) for (const [proxied, upstream] of upstreams) out = out.replaceAll(proxied, upstream)
  const hosts = new Set(upstreams.map(([proxied]) => new URL(proxied).host))
  for (const host of hosts)
    if (out.includes(host)) throw new Error(`it names the registry proxy (${host})`)
  return binary ? text : Buffer.from(out, 'latin1')
}

/**
 * uv.lock names each package's index. Through the proxy it is written as the proxy was given
 * (`…/simple/`); the registry's own form is what the lockfile had (`https://pypi.org/simple`),
 * else uv's, without the trailing slash. Otherwise every source line would change.
 */
export function keepIndexForm(text: string, before: string | null): string {
  const REGISTRY = /registry = "([^"]+)"/g
  const known = new Set([...(before ?? '').matchAll(REGISTRY)].map((m) => m[1] as string))
  return text.replace(REGISTRY, (whole, url: string) => {
    if (known.has(url)) return whole
    const other = url.endsWith('/') ? url.slice(0, -1) : `${url}/`
    if (known.has(other)) return `registry = "${other}"`
    return url.endsWith('/') ? `registry = "${url.slice(0, -1)}"` : whole
  })
}

export interface LockfileDeps {
  sandbox: Sandbox
  /** the profile of the task's base: what the agent wrote into `.factory/` decides nothing */
  profile: RepoProfile
  repo: TaskRepo
  /** what the step left on the timeline of the task, oldest first */
  records?: LockfileRecord[]
  log?: (m: string) => void
}

/** An earlier run of the step: the lockfiles that are at `commit` as it makes them from `base`. */
export interface LockfileRecord {
  files?: string[]
  commands: string[]
  commit: string
  derived?: string[]
  base?: string
  /** every file of the steps that ran, made from the base's or not */
  outputs?: string[]
}

export type LockfileResult =
  /** no manifest changed, none with a lockfile to write, or the lockfiles are the step's already */
  | { status: 'none' }
  /** `files`: what changed in the workspace (empty: the lockfile was already in step) */
  | {
      status: 'ok'
      files: string[]
      commands: string[]
      /** the lockfiles made from the base's, written or already so: no entry of the agent's is in them */
      derived: string[]
      /** those of `files` that held something else than the base's lockfile at the head */
      replaced: string[]
      /** every file the steps that ran could write */
      outputs: string[]
    }
  /** `written`: what the step had already changed in the workspace, for the caller to restore */
  | { status: 'fail'; note: string; written?: string[] }

/** one run of a package manager, and the files it may give back */
interface Step {
  command: string
  outputs: string[]
  /** those of `outputs` the command makes from the base's lockfile, put there before it runs */
  derived: string[]
}

const tail = (s: string, n: number) => (s.length > n ? `…${s.slice(-n)}` : s)

/**
 * The steps for the installs whose manifests `changed` touched; a string = why there can be none.
 * `present`: is there anything at this path at the head? A manifest the change deleted or moved away is in
 * `changed` too: no step runs in a directory it left behind.
 */
async function plan(
  installs: Install[],
  changed: string[],
  present: (path: string) => Promise<boolean>,
  log?: (m: string) => void,
): Promise<Step[] | string> {
  const steps: Step[] = []
  for (const install of installs) {
    // a lockfile whose toolchain is not known (Cargo.lock) and no `lock`: none of these
    // manifests is its, so it is left alone rather than failing every delivery that touches one
    if (!install.lock && !manifestOf(install.lockfile) && lockCommand(install.lockfile) !== null) {
      log?.(
        `lockfile: ${install.lockfile} skipped: no known command updates it (name one in \`lock\`)`,
      )
      continue
    }
    const touched = changed.filter((p) => concerns(install, p))
    if (!touched.length) continue
    if (isGo(install.lockfile)) {
      // each module whose go.mod changed is tidied, and gives back its go.mod and go.sum; a
      // module the change removed (its go.mod gone at the head) has nothing left to tidy
      const dirs = new Set<string>()
      for (const p of touched)
        if (await present(p)) dirs.add(dirOf(p))
        else log?.(`lockfile: ${p} is gone at the head: its module is not tidied`)
      if (!dirs.size) continue
      const modules = [...dirs].sort()
      // a `lock` for Go runs once: it is the factory's own command only for the one module
      const own =
        !install.lock || (ownCommand(install) && modules.join() === dirOf(install.lockfile))
      steps.push({
        command: install.lock ?? modules.map((d) => `(${cd(d)}${GO_TIDY})`).join(' && '),
        outputs: modules.flatMap((d) => [at(d, 'go.mod'), at(d, 'go.sum')]),
        // go.mod is the manifest: what it says is the agent's
        derived: own ? modules.map((d) => at(d, 'go.sum')) : [],
      })
      continue
    }
    // the package manager runs next to the lockfile, from the manifest there: a deleted member's
    // manifest still changes it (a workspace), but with that manifest gone there is none to run
    const manifest = manifestOf(install.lockfile)
    if (manifest && !(await present(at(dirOf(install.lockfile), manifest)))) {
      log?.(
        `lockfile: ${install.lockfile} skipped: ${at(dirOf(install.lockfile), manifest)} is gone`,
      )
      continue
    }
    const how: LockCommand = install.lock
      ? { command: install.lock }
      : lockCommand(install.lockfile)
    if (!how) continue
    if ('unsupported' in how) return how.unsupported
    const outputs = NPM_LOCKFILES.includes(basename(install.lockfile))
      ? NPM_LOCKFILES.map((f) => at(dirOf(install.lockfile), f))
      : [install.lockfile]
    steps.push({
      command: how.command,
      outputs,
      derived: ownCommand(install) ? outputs : [],
    })
  }
  return steps
}

const GO_TIDY = 'go mod tidy'

/** Is the install's lockfile written by the factory's own command, one known to write it anew? */
function ownCommand(install: Pick<Install, 'lockfile' | 'lock'>): boolean {
  const how = lockCommand(install.lockfile)
  return !!how && 'command' in how && (!install.lock || install.lock === how.command)
}

const isLockfile = (path: string) =>
  [...JS_LOCKFILES, ...PY_LOCKFILES, 'go.sum'].includes(basename(path))

/** Does the package manager of `install` read `path` when it writes the lockfile? */
function readsFor(install: Pick<Install, 'lockfile' | 'lock'>, path: string): boolean {
  const name = basename(path)
  if (MANIFESTS.includes(name)) return concerns(install, path)
  if (isLockfile(path)) return false
  const file = installFile(path)
  const manifest = manifestOf(install.lockfile)
  const own = manifest === 'package.json' ? 'js' : manifest === 'go.mod' ? 'go' : 'py'
  return !!file && (!file.ecosystem || file.ecosystem === own)
}

/** the fields of a package.json that say which packages a lockfile holds */
const PACKAGE_FIELDS = [
  ...['name', 'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'],
  ...['peerDependenciesMeta', 'dependenciesMeta', 'bundleDependencies', 'bundledDependencies'],
  ...['overrides', 'resolutions', 'pnpm', 'workspaces', 'catalog', 'catalogs', 'packageManager'],
  ...['engines', 'devEngines', 'patchedDependencies', 'trustedDependencies'],
]
const PROJECT_FIELDS = ['name', 'requires-python', 'dependencies', 'optional-dependencies']

const isMap = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const pick = (map: Record<string, unknown>, fields: string[]) =>
  Object.fromEntries(fields.filter((f) => Object.hasOwn(map, f)).map((f) => [f, map[f]]))

/**
 * What of a manifest decides its lockfile, to compare two versions by; the whole text where that
 * cannot be told: a file that does not parse, a key given twice, a pyproject.toml whose
 * dependencies a build backend works out, any other file.
 */
export function dependencyPart(path: string, text: string): string {
  try {
    if (basename(path) === 'package.json') {
      const pkg = parseJson(text)
      if (!isMap(pkg)) return text
      // a workspace package is linked by its version; that of the root is nobody's dependency
      return stableStringify(
        pick(pkg, path === 'package.json' ? PACKAGE_FIELDS : [...PACKAGE_FIELDS, 'version']),
      )
    }
    if (basename(path) === 'pyproject.toml') {
      const { project, tool, ...rest } = parseToml(text)
      if (isMap(project) && project.dynamic !== undefined) return text
      return stableStringify({
        project: pick(isMap(project) ? project : {}, PROJECT_FIELDS),
        tool: pick(isMap(tool) ? tool : {}, ['uv', 'poetry', 'pdm']),
        ...pick(rest, ['dependency-groups', 'build-system']),
      })
    }
  } catch {
    // compared as it is
  }
  return text
}

/** the paths that differ between two commits */
const differing = async (repo: TaskRepo, from: string, to: string) =>
  (await repo.git(['diff', '--name-only', '--no-renames', '-z', from, to]))
    .split('\0')
    .filter(Boolean)

/** Did the change of `paths` from one commit to the other change what decides a lockfile? */
async function decides(repo: TaskRepo, from: string, to: string, paths: string[]) {
  for (const p of paths) {
    if (!MANIFESTS.includes(basename(p))) return true
    const [was, is] = [await regularAt(repo, from, p), await regularAt(repo, to, p)]
    if (was === null || is === null || dependencyPart(p, was) !== dependencyPart(p, is)) return true
  }
  return false
}

/** the newest record that speaks of the lockfile: it replaces every older one */
const newest = (records: LockfileRecord[] | undefined, file: string) =>
  records
    ?.filter((r) => [r.files, r.derived, r.outputs].some((list) => list?.includes(file)))
    .at(-1)

/**
 * Whose is the lockfile at `head`? The invariant of the step and of what the second reader is told:
 *
 *   a lockfile is vouched for only while it is what the step makes of the base's lockfile and of
 *   the inputs AT THIS HEAD: once one of them is changed or taken back, what it brought in must
 *   go as well. The inputs are the files of the list; where a file outside it could have a say
 *   ({@link steeredBy}: code, a link, a setting), the lockfile is kept all the same, but never vouched for.
 *
 * `null`: not the step's (never made by it, edited since, or its newest record says it was not made
 * from the base's). Else the step's, and its inputs since then are the `same`, `edited` in what
 * decides no dependency, or it is `stale`: they changed, or the base did, and it is made again.
 */
async function standing(
  repo: TaskRepo,
  records: LockfileRecord[] | undefined,
  file: string,
  base: string,
  head: string,
): Promise<'same' | 'edited' | 'stale' | null> {
  const r = newest(records, file)
  if (!r?.derived?.includes(file)) return null
  if (!(await isAncestor(repo, r.commit, head).catch(() => false))) return null
  const paths = await differing(repo, r.commit, head)
  if (paths.includes(file)) return null
  if (r.base !== base) return 'stale'
  const inputs = paths.filter((p) => readsFor({ lockfile: file }, p))
  if (!inputs.length) return 'same'
  return (await decides(repo, r.commit, head, inputs)) ? 'stale' : 'edited'
}

/** a file of the install that is code */
const HOOK = /(^|\/)(\.pnpmfile\.[cm]?js|setup\.py|\.yarn\/(plugins|releases)\/.*)$/i
/** what a package manager takes in before the registry, and this step does not look into */
const UNREAD: Record<string, RegExp> = {
  'pnpm-lock.yaml': /(^|\/)package\.(yaml|json5)$/,
  'yarn.lock': /(^|\/)\.yarn\/cache\//,
}

/**
 * Why what the package manager wrote into `lockfile` may come from more than the files that
 * {@link readsFor} knows: a hook runs code, which reads what it likes, a link leads elsewhere, and
 * so may any setting that is not known to be harmless (lockfile-inputs.ts). Not followed: said.
 * null = plain files that name nothing but registries, remotes and the repository's workspaces.
 */
async function steeredBy(
  repo: TaskRepo,
  commit: string,
  tree: { mode: string; path: string }[],
  lockfile: string,
): Promise<string | null> {
  const paths = new Set(tree.map((e) => e.path))
  const check = await inputReader({
    lockfile,
    has: (path) => paths.has(path),
    read: async (path) => (paths.has(path) ? repo.git(['show', `${commit}:${path}`]) : null),
  })
  for (const { mode, path } of tree) {
    if (UNREAD[basename(lockfile)]?.test(path)) return `\`${path}\` may decide what goes into it`
    if (!readsFor({ lockfile }, path)) continue
    if (!mode.startsWith('100')) return `\`${path}\` is a link, not a file`
    if (HOOK.test(path)) return `\`${path}\` is code that decides what goes into it`
    const reason = await check(path)
    if (reason) return `\`${path}\` ${reason}`
  }
  return null
}

/**
 * The lockfiles that differ between `base` and `head`, for the second reader: by whom each was last
 * written, and why it is to be checked (null = vouched for).
 */
export async function lockfileNotes(
  repo: TaskRepo,
  events: WorkEvent[],
  base: string,
  head: string,
): Promise<LockfileNote[]> {
  const writes = events.flatMap((e) => detailOf(e, 'lockfile_written') ?? [])
  const files = (await differing(repo, base, head)).filter(
    (f) => isLockfile(f) || writes.some((w) => w.files.includes(f)),
  )
  if (!files.length) return []
  const tree = (await repo.git(['ls-tree', '-r', '-z', '--full-tree', head]))
    .split('\0')
    .filter(Boolean)
    .map((e) => ({ mode: e.slice(0, 6), path: e.slice(e.indexOf('\t') + 1) }))
  const out: LockfileNote[] = []
  for (const file of files) {
    if (!tree.some((e) => e.path === file)) continue
    const by = writes.filter((w) => w.files.includes(file)).at(-1)
    const still =
      by &&
      (await isAncestor(repo, by.commit, head).catch(() => false)) &&
      !(await differing(repo, by.commit, head)).includes(file)
    if (!still) {
      // a manifest (go.mod) is the agent's anyway
      if (isLockfile(file)) out.push({ file, check: 'the agent wrote or edited it' })
      continue
    }
    const is = await standing(repo, lockfileRecords(events), file, base, head)
    const check =
      is === 'same' || is === 'edited'
        ? await steeredBy(repo, head, tree, file)
        : "it was not made from the base's lockfile alone, so an entry the agent wrote may be in it"
    out.push({ file, by, check })
  }
  return out
}

/** what the step left on a task's timeline, oldest first */
export const lockfileRecords = (events: WorkEvent[]): LockfileRecord[] =>
  events.flatMap((e) => detailOf(e, 'lockfile_written') ?? detailOf(e, 'lockfile_in_step') ?? [])

/** What a step starts from. */
interface Start {
  /** the lockfiles are the step's already: it does not run */
  keep?: true
  /** the base's lockfiles are put back first */
  reset: boolean
  /** what comes out is made from the base's lockfile */
  derived: boolean
}

/**
 * What the step starts from at `head`:
 * - its own earlier result ({@link standing}) made by this command: kept while its inputs are the
 *   same, brought up to date when only a script or the root's version changed;
 * - the base's lockfile, when that result is stale, or when the change since `base` touches what
 *   decides the lockfile;
 * - else the head's as it is: an edit of the lockfile alone, beside a new script, is the change.
 */
async function startOf(deps: LockfileDeps, s: Step, base: string, head: string): Promise<Start> {
  const { repo, records } = deps
  if (!s.derived.length) return { reset: false, derived: false }
  const there: string[] = []
  let untouched = true
  for (const f of s.derived) {
    const now = await regularAt(repo, head, f)
    if (now === null) continue
    there.push(f)
    untouched &&= now === (await baseLockfile(repo, base, head, f))
  }
  const states = new Set<Awaited<ReturnType<typeof standing>>>()
  for (const f of there) states.add(await standing(repo, records, f, base, head))
  if (states.has('stale')) return { reset: true, derived: true }
  const whole = s.derived.every(
    (f) => there.includes(f) || !newest(records, f)?.derived?.includes(f),
  )
  const byThis = there.every((f) => newest(records, f)?.commands.includes(s.command))
  if (there.length && whole && byThis && !states.has(null))
    return states.has('edited')
      ? { reset: false, derived: true }
      : { keep: true, reset: false, derived: true }
  const paths = await differing(repo, base, head)
  // one lockfile stands for all of a step: they are made from the same files
  const inputs = paths.filter((p) => readsFor({ lockfile: s.derived[0] as string }, p))
  if (await decides(repo, base, head, inputs)) return { reset: true, derived: true }
  return { reset: false, derived: untouched }
}

/**
 * Lockfiles of the step's own that are stale and that no step makes again, as no manifest of
 * theirs differs from the base's any more: they go back to what the base has.
 */
async function takeBack(
  deps: LockfileDeps,
  base: string,
  head: string,
  r: LockfileResult,
): Promise<LockfileResult> {
  if (r.status === 'fail') return r
  const none = { files: [], commands: [], derived: [], replaced: [], outputs: [] }
  const ran: Omit<LockfileResult & { status: 'ok' }, 'status'> = r.status === 'ok' ? r : none
  const mine = new Set((deps.records ?? []).flatMap((x) => x.derived ?? []))
  const back: string[] = []
  const files = [...ran.files]
  for (const f of mine) {
    if (ran.outputs.includes(f)) continue
    if ((await standing(deps.repo, deps.records, f, base, head)) !== 'stale') continue
    const text = await baseLockfile(deps.repo, base, head, f)
    if (text === (await regularAt(deps.repo, head, f))) continue
    if (!(await writeInto(deps.repo.workTree, f, text === null ? null : Buffer.from(text), files)))
      return {
        status: 'fail',
        note: `lockfile step refused: ${f} runs through a link in the workspace`,
        written: files,
      }
    back.push(f)
  }
  if (!back.length) return r
  deps.log?.(`lockfile: ${back.join(', ')} put back as the base has it`)
  return {
    ...ran,
    status: 'ok',
    files,
    derived: [...ran.derived, ...back],
    outputs: [...ran.outputs, ...back],
  }
}

/** The text of the regular file `path` at `commit`; null = none there (a link is not one). */
async function regularAt(repo: TaskRepo, commit: string, path: string): Promise<string | null> {
  const entry = await repo.git(['ls-tree', '--full-tree', commit, '--', path], {
    GIT_LITERAL_PATHSPECS: '1',
  })
  return /^100(644|755) blob /.test(entry) ? repo.git(['show', `${commit}:${path}`]) : null
}

/**
 * The lockfile of `base` that `path` at `head` goes back to: the one at that path, the one the
 * change moved there (a renamed directory; package-lock.json made npm-shrinkwrap.json), or the
 * other of npm's two beside it. null = the base had none.
 */
async function baseLockfile(
  repo: TaskRepo,
  base: string,
  head: string,
  path: string,
): Promise<string | null> {
  const same = await regularAt(repo, base, path)
  if (same !== null) return same
  const npm = NPM_LOCKFILES.includes(basename(path))
  const kind = npm ? NPM_LOCKFILES : [basename(path)]
  const renames = (
    await repo.git(['diff', '-M', '--diff-filter=R', '--name-status', '-z', base, head])
  ).split('\0')
  // `R100`, the old path, the new path
  for (let i = 0; i + 2 < renames.length; i += 3) {
    const from = renames[i + 1] as string
    if (renames[i + 2] === path && kind.includes(basename(from))) return regularAt(repo, base, from)
  }
  if (!npm) return null
  const other = NPM_LOCKFILES.find((f) => f !== basename(path)) as string
  return regularAt(repo, base, at(dirOf(path), other))
}

/**
 * Bring the lockfiles of `head` in step with its manifests, for the manifests the change since
 * `base` touched. Runs on an export of `head` with the lockfiles of `base`; what changed is written
 * into the task's work tree (regular files only, never through a link) for the caller to commit.
 * A change that edits a lockfile and no manifest of it has no step: the lockfile stays as it is.
 */
export async function updateLockfiles(
  deps: LockfileDeps,
  base: string,
  head: string,
): Promise<LockfileResult> {
  const changed = (await deps.repo.git(['diff', '--name-only', '-z', base, head]))
    .split('\0')
    .filter((p) => p && MANIFESTS.includes(basename(p)))
  if (!changed.length) return takeBack(deps, base, head, { status: 'none' })
  const tree = await deps.repo.exportTree(head)
  try {
    return await takeBack(deps, base, head, await lockIn(deps, tree, base, head, changed))
  } finally {
    // the container's files may not be the host's to remove: that must not replace the result
    await rm(tree, { recursive: true, force: true }).catch((e: Error) =>
      deps.log?.(`lockfile: could not remove ${tree}: ${e.message}`),
    )
  }
}

async function lockIn(
  deps: LockfileDeps,
  tree: string,
  base: string,
  head: string,
  changed: string[],
): Promise<LockfileResult> {
  let installs: Install[]
  try {
    installs = (await installsOf(deps.profile, tree)).installs
  } catch (e) {
    return { status: 'fail', note: `lockfile step failed: ${(e as Error).message}` }
  }
  // a path through a link counts as there: it is not looked at, and its step is refused below
  const present = async (p: string) =>
    !(await linkFree(tree, p)) || (await lstat(join(tree, p)).catch(() => null)) !== null
  const planned = await plan(installs, changed, present, deps.log)
  if (typeof planned === 'string')
    return { status: 'fail', note: `lockfile step not possible: ${planned}` }
  const steps: (Step & { start: Start })[] = []
  for (const s of planned) {
    const start = await startOf(deps, s, base, head)
    if (start.keep)
      deps.log?.(`lockfile: ${s.derived.join(', ')} kept: nothing it is made of changed`)
    else steps.push({ ...s, start })
  }
  if (!steps.length) return { status: 'none' }
  // the container's user writes the lockfile next to the manifests of an export the host made;
  // nothing is touched through a link the change put on the way
  for (const out of steps.flatMap((s) => s.outputs))
    if (!(await linkFree(tree, out)))
      return { status: 'fail', note: `lockfile step refused: ${out} runs through a link` }
  await chmod(tree, 0o777)
  for (const out of steps.flatMap((s) => s.outputs)) {
    const dir = join(tree, dirOf(out))
    if ((await lstat(dir).catch(() => null))?.isDirectory()) await chmod(dir, 0o777)
    if ((await lstat(join(tree, out)).catch(() => null))?.isFile())
      await chmod(join(tree, out), 0o666)
  }
  const files: string[] = []
  let r: LockfileResult
  try {
    r = await run(deps, tree, base, head, steps, files)
  } catch (e) {
    r = { status: 'fail', note: `lockfile step failed: ${(e as Error).message.slice(0, 500)}` }
  }
  // a failure part of the way: what was written so far goes back with it
  return r.status === 'fail' ? { ...r, written: files } : r
}

/** Run the steps; `files` collects every workspace path touched, as it is touched. */
async function run(
  deps: LockfileDeps,
  tree: string,
  base: string,
  head: string,
  steps: (Step & { start: Start })[],
  files: string[],
): Promise<LockfileResult> {
  // the same way out as the dependency install of verification: the registry proxy alone, and
  // of Go the modules the base commit names (a module the change adds is not served)
  const access = await deps.sandbox.installAccess?.(installGrant(deps.profile))
  try {
    return await runSteps(deps, tree, base, head, steps, files, access)
  } finally {
    // the steps are over: so is what they were granted
    await access?.close?.()
  }
}

/**
 * Put the base's lockfile where the head has `out`, before the step that writes it. A lockfile the
 * base did not have goes away: the package manager makes it from the manifests alone. False = the
 * path runs through a link.
 */
async function putBack(tree: string, out: string, text: string | null): Promise<boolean> {
  if (!(await linkFree(tree, out))) return false
  const target = join(tree, out)
  await rm(target, { recursive: true, force: true })
  // Yarn Berry tells the root of a nested project by its yarn.lock: an empty one is a new one
  const content = text ?? (basename(out) === 'yarn.lock' ? '' : null)
  if (content === null) return true
  await writeFile(target, content)
  // the container's user writes it, whatever the umask here
  await chmod(target, 0o666)
  return true
}

/** The steps of {@link run}, on the install access it got for them. */
async function runSteps(
  deps: LockfileDeps,
  tree: string,
  base: string,
  head: string,
  steps: (Step & { start: Start })[],
  files: string[],
  access: InstallAccess | undefined,
): Promise<LockfileResult> {
  const derived: string[] = []
  const replaced: string[] = []
  for (const s of steps) {
    /** the lockfiles the head has, and the base's for each (null = the base had none) */
    const from = new Map<string, string | null>()
    const edited: string[] = []
    for (const out of s.start.reset ? s.derived : []) {
      const now = await regularAt(deps.repo, head, out)
      // one the change removed is not brought back
      if (now === null) continue
      const text = await baseLockfile(deps.repo, base, head, out)
      from.set(out, text)
      if (text === now) continue
      if (!(await putBack(tree, out, text)))
        return { status: 'fail', note: `lockfile step refused: ${out} runs through a link` }
      edited.push(out)
    }
    deps.log?.(`lockfile: ${s.command}`)
    const res = await deps.sandbox.exec({
      image: deps.profile.image,
      cmd: ['sh', '-c', s.command],
      mounts: [{ host: tree, container: WORKSPACE }],
      workdir: WORKSPACE,
      network: access?.network,
      env: access?.env,
      limits: { timeout_s: 900 },
    })
    if (res.exitCode !== 0 || res.timedOut) {
      const why = res.timedOut ? 'timed out' : `exited ${res.exitCode}`
      const output = tail(`${res.stdout}\n${res.stderr}`.trim(), 3000)
      return {
        status: 'fail',
        note: `lockfile step failed: \`${s.command}\` ${why} on the manifests of the change${edited.length ? ` and ${edited.join(', ')} as the base commit has it` : ''}. Fix the manifest (a version that exists, constraints that fit together); do not write the lockfile by hand.\n\n${output}`,
      }
    }
    for (const out of s.outputs) {
      const raw = await readRegular(tree, out)
      if (raw === null) {
        // left as it is, the change's own lockfile would pass for the package manager's
        if (from.get(out) === null)
          return {
            status: 'fail',
            note: `lockfile step failed: the change adds ${out}, and \`${s.command}\` does not write it. Remove it.`,
          }
        continue
      }
      const before = await deps.repo.git(['show', `${head}:${out}`]).then(
        (t) => t,
        () => null,
      )
      let text: Buffer
      try {
        text = unproxy(raw, access)
      } catch (e) {
        return { status: 'fail', note: `lockfile step failed: ${out}: ${(e as Error).message}` }
      }
      if (basename(out) === 'uv.lock')
        text = Buffer.from(
          keepIndexForm(text.toString('utf8'), from.has(out) ? (from.get(out) ?? null) : before),
        )
      if (s.start.derived && s.derived.includes(out)) derived.push(out)
      if (before !== null && Buffer.from(before).equals(text)) continue
      if (!(await writeInto(deps.repo.workTree, out, text, files)))
        return {
          status: 'fail',
          note: `lockfile step refused: ${out} runs through a link in the workspace`,
        }
      if (edited.includes(out)) replaced.push(out)
    }
  }
  return {
    status: 'ok',
    files,
    commands: steps.map((s) => s.command),
    derived,
    replaced,
    outputs: steps.flatMap((s) => s.outputs),
  }
}

/**
 * Write `path` of the work tree: a link or directory at the path itself is replaced, never written
 * through; a link on the way to it refuses the write (false). `content` null = removed.
 */
async function writeInto(
  root: string,
  path: string,
  content: Buffer | null,
  written: string[],
): Promise<boolean> {
  const dir = dirOf(path)
  if (dir && !(await linkFree(root, dir))) return false
  if (!written.includes(path)) written.push(path)
  const target = join(root, path)
  await rm(target, { recursive: true, force: true })
  if (content === null) return true
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content)
  return true
}

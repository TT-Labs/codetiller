import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, cp, mkdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { UserError } from '../util/errors.js'
import { removeSpecial, specialFiles } from '../util/special.js'

const exec = promisify(execFile)

/**
 * How long a local git call may take. Adding a workspace at its size limit takes minutes; what
 * takes longer waits on something that does not end, and would hold a worker's slot for ever.
 */
export const GIT_TIMEOUT_MS = 10 * 60_000

/**
 * A git call that ran out of its `timeout`, as one line that says so. SIGTERM, not SIGKILL: git
 * then takes its lock files with it, and the next call can go on.
 */
export function timedOut(e: unknown, command: string, timeout: number): unknown {
  const { killed, code } = e as { killed?: boolean; code?: unknown }
  if (!killed || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return e
  return new Error(
    `git ${command} was stopped after ${timeout / 1000} s: something in the workspace keeps it waiting`,
  )
}

/** the git command in `args`, not the options before it (`-c user.name=…`, `--git-dir …`) */
export const commandOf = (args: string[]) =>
  args.find((a, i) => !a.startsWith('-') && !args[i - 1]?.startsWith('-')) ?? ''

export const git = (cwd: string, ...args: string[]) => run(cwd, args, process.env)

async function run(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const timeout = GIT_TIMEOUT_MS
  const maxBuffer = 64 * 1024 * 1024
  const { stdout } = await exec('git', args, { cwd, env, maxBuffer, timeout }).catch((e) => {
    throw timedOut(e, commandOf(args), timeout)
  })
  return stdout
}

/** for git on a tree a container wrote: no hooks, no program that tells what changed */
export const NO_PROGRAMS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']

/**
 * Environment for git on a workspace's files: without the configuration of the host's user and
 * system. A filter, a merge driver or a diff driver defined there is a program, and the
 * `.gitattributes` in the workspace choose the files it runs on, and when. Not for a call to the
 * forge or between local repositories, which may need it (credential helper, proxy,
 * `safe.directory`) and reads no such file.
 */
export const treeEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  // the same configuration, or such a program, by way of the environment
  GIT_CONFIG_COUNT: undefined,
  GIT_CONFIG_PARAMETERS: undefined,
  GIT_EXTERNAL_DIFF: undefined,
  // what a new repository is made from may hold a config as well
  GIT_TEMPLATE_DIR: undefined,
})

/**
 * A clone of a repo cache whose files are checked out later. No template: the host's
 * (`init.templateDir`) may hold a config, which would be the clone's own.
 */
export const LOCAL_CLONE = ['clone', '--quiet', '--local', '--no-checkout', '--template=']

/** What may still write into a directory, in words (`Sandbox.writer`); undefined = nothing. */
export type Writer = (dir: string) => Promise<string | undefined>

/** Refuse to go on while `who`, a container that did not stop, may still write into `what`. */
export function refuseWriter(who: string | undefined, what: string) {
  if (who)
    throw new UserError(
      `${who} may still write into ${what}: nothing is done in it until that has ended. Try again then`,
    )
}

const FORGE = 'https://github.com/'

/**
 * Git environment for a call to the forge. The header is bound to the forge's address: a
 * redirect or a submodule on another host does not get it. It is in the environment, not in
 * argv and not in any stored config.
 */
export function forgeAuth(auth?: string): Record<string, string> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' }
  if (auth) {
    env.GIT_CONFIG_COUNT = '1'
    env.GIT_CONFIG_KEY_0 = `http.${FORGE}.extraHeader`
    env.GIT_CONFIG_VALUE_0 = auth
  }
  return env
}

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  )

/**
 * Tail of the queue of git calls that write into each repo cache, by its path. Two fetches into
 * one cache at once make git refuse the second ref update ("cannot lock ref"), so the calls that
 * clone, fetch or otherwise update refs or objects there run one at a time per repository. Kept
 * per process, not per {@link GitWorkspaces}, so two instances over one cache share it.
 */
const writers = new Map<string, Promise<unknown>>()

/** Run `fn` once every earlier writer of the cache at `dir` has settled. */
function exclusive<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const run = (writers.get(dir) ?? Promise.resolve()).then(fn, fn)
  const tail = run.catch(() => {})
  writers.set(dir, tail)
  tail.then(() => {
    if (writers.get(dir) === tail) writers.delete(dir)
  })
  return run
}

/** git refused a ref or index update because another process holds its lock. */
const lockError = (e: unknown) =>
  /cannot lock ref|Unable to create '.*\.lock'|unable to update local ref/i.test(
    `${(e as { stderr?: string }).stderr ?? ''}\n${(e as Error).message ?? ''}`,
  )

/**
 * The forge turned the credential away (401). git then asks for another one, which it may not; a
 * repository the credential does not reach is a 404 instead (`Repository not found`).
 */
const credentialRefused = (e: unknown) =>
  /could not read (Username|Password) for|Authentication failed for|returned error: 401/i.test(
    `${(e as { stderr?: string }).stderr ?? ''}\n${(e as Error).message ?? ''}`,
  )

/**
 * A fetch into a repo cache. The queue keeps this process's fetches apart; a lock error can still
 * come from a git outside it (a human in the cache, another tiller process), and is retried once.
 */
async function fetchInto(dir: string, args: string[], env: NodeJS.ProcessEnv) {
  const once = () =>
    exec('git', ['fetch', '--quiet', 'origin', ...args], {
      cwd: dir,
      env,
      maxBuffer: 64 * 1024 * 1024,
    })
  try {
    await once()
  } catch (e) {
    if (!lockError(e)) throw e
    await new Promise((r) => setTimeout(r, 500))
    await once()
  }
}

/**
 * Clone cache per repo + one self-contained local clone per workspace
 * (not a worktree: its .git must resolve inside the container).
 *
 * The clone git works from on the host is beside the workspace (`<ws>.repo`), never mounted into a
 * container. The `.git` in the workspace is a copy of it for the repository's own tests: a
 * container can write its config, which names programs to run, so host git never reads it.
 */
export class GitWorkspaces {
  /**
   * `auth`: the factory's own credential for a repository as an HTTP header (`Forge.gitAuth`).
   * Without it git falls back to whatever the machine has configured, which is fine for public
   * repositories and for a developer's laptop, and nothing a server install can rely on.
   * `credential`: what that credential is called and what the operator does when the forge
   * refuses it, for the message that says so.
   * `writer`: of the sandbox whose containers get the workspaces. Without it they are taken to
   * have ended when their `exec` has (docker).
   */
  constructor(
    readonly cacheDir: string,
    private readonly remote: {
      auth?: (repo: string) => Promise<string>
      credential?: { name: string; fix: string }
      writer?: Writer
    } = {},
  ) {}

  /** Environment of a git call that talks to the forge: never a prompt, the header for it only. */
  private async net(repo: string): Promise<NodeJS.ProcessEnv> {
    return { ...process.env, ...forgeAuth(await this.remote.auth?.(repo)) }
  }

  /**
   * A git call to the forge failed. A refused credential is the operator's to replace: one line
   * that names it, for a public repository too, which GitHub does not serve to a bad credential.
   */
  private failed(repo: string, e: unknown): never {
    if (!this.remote.auth || !credentialRefused(e)) throw e
    const { name, fix } = this.remote.credential ?? {
      name: "the factory's credential",
      fix: 'tiller doctor says which one it is',
    }
    throw new UserError(
      `GitHub rejects ${name} (401) for ${repo}: it is invalid, expired or revoked; ${fix}`,
    )
  }

  repoCache(repo: string) {
    return join(this.cacheDir, 'repos', repo.replace('/', '__'))
  }

  async ensureRepo(repo: string, commits: string[]): Promise<string> {
    const dir = this.repoCache(repo)
    return exclusive(dir, () => this.ensureRepoNow(repo, dir, commits))
  }

  private async ensureRepoNow(repo: string, dir: string, commits: string[]): Promise<string> {
    if (!(await exists(dir))) {
      await mkdir(join(this.cacheDir, 'repos'), { recursive: true })
      await exec('git', ['clone', '--quiet', `${FORGE}${repo}.git`, dir], {
        env: await this.net(repo),
      }).catch((e) => this.failed(repo, e))
    }
    for (const c of commits) {
      const ok = await git(dir, 'cat-file', '-e', `${c}^{commit}`).then(
        () => true,
        () => false,
      )
      if (!ok) await fetchInto(dir, [c], await this.net(repo)).catch((e) => this.failed(repo, e))
    }
    return dir
  }

  /** Fetch what the forge has now into the repo's cache (which `ensureRepo` made). */
  async fetch(repo: string) {
    const dir = this.repoCache(repo)
    await exclusive(dir, async () =>
      fetchInto(dir, [], await this.net(repo)).catch((e) => this.failed(repo, e)),
    )
  }

  /**
   * Throws while a container may still write into `ws`. Asked before each call that touches a
   * tree a container may have had, one of an earlier process and of the same name included.
   */
  async free(ws: string) {
    refuseWriter(await this.remote.writer?.(ws), `the workspace ${basename(ws)}`)
  }

  /** Fresh workspace checked out (detached) at `commit`. */
  async create(repo: string, commit: string, name: string): Promise<string> {
    const src = this.repoCache(repo)
    const ws = join(this.cacheDir, 'work', name)
    await this.free(ws)
    await rm(ws, { recursive: true, force: true })
    await mkdir(join(this.cacheDir, 'work'), { recursive: true })
    await rm(this.holder(ws), { recursive: true, force: true })
    await exec('git', [...LOCAL_CLONE, src, this.holder(ws)])
    await mkdir(ws)
    await this.onTree(ws, ['checkout', '--quiet', '--detach', commit])
    return ws
  }

  private holder(ws: string) {
    return `${ws}.repo`
  }

  /**
   * git on the tree of `ws`, from the git dir beside it. What it would wait on in the tree goes
   * first: only for calls that put the tracked files back themselves. The tree's own `.git` is
   * then made anew, as git would have left it.
   */
  private async onTree(ws: string, ...calls: string[][]) {
    await this.free(ws)
    await removeSpecial(ws, await specialFiles(ws))
    const gitDir = join(this.holder(ws), '.git')
    for (const args of calls)
      await run(ws, ['--git-dir', gitDir, '--work-tree', ws, ...NO_PROGRAMS, ...args], treeEnv())
    await rm(join(ws, '.git'), { recursive: true, force: true })
    // a copy, not links: a file of the clone may share its inode with the repo cache, and what a
    // container writes into one name of a file is in all of them
    await cp(gitDir, join(ws, '.git'), {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
    })
  }

  /**
   * Agent workspace: tree at `commit` with NO history — a single fresh commit, no remotes/refs.
   * A plain clone would let the agent `git log --all` / `git show <fix_commit>`. Its `.git` is
   * agent-writable: never run host git in it after an agent ran (use TaskRepo for that).
   */
  async createIsolated(repo: string, commit: string, name: string): Promise<string> {
    const ws = await this.create(repo, commit, name)
    await rm(join(ws, '.git'), { recursive: true, force: true })
    await rm(this.holder(ws), { recursive: true, force: true })
    const env = {
      ...treeEnv(),
      GIT_AUTHOR_NAME: 'tiller',
      GIT_AUTHOR_EMAIL: 'tiller@localhost',
      GIT_COMMITTER_NAME: 'tiller',
      GIT_COMMITTER_EMAIL: 'tiller@localhost',
      GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
    }
    for (const args of [
      ['init', '--quiet', '--initial-branch=main'],
      ['add', '-A'],
      ['commit', '--quiet', '--no-verify', '--no-gpg-sign', '-m', 'base'],
    ]) {
      await exec('git', args, { cwd: ws, env, maxBuffer: 64 * 1024 * 1024 })
    }
    return ws
  }

  /** Overwrite `files` in the workspace with their content at `commit` (hidden test injection). */
  async checkoutFiles(ws: string, commit: string, files: string[]) {
    await this.onTree(ws, ['checkout', '--quiet', commit, '--', ...files])
  }

  /** Switch the whole tree to `commit`, keeping untracked files (node_modules). */
  async switchTo(ws: string, commit: string) {
    await this.onTree(ws, ['checkout', '--quiet', '--force', '--detach', commit])
  }

  /** The tree as it was checked out: tracked files put back, others removed but those of `keep`. */
  async reset(ws: string, keep: string[]) {
    await this.onTree(
      ws,
      ['checkout', '--quiet', '--', '.'],
      ['clean', '-fdxq', ...keep.flatMap((p) => ['-e', p])],
    )
  }

  async applyPatch(ws: string, patchFile: string) {
    await this.onTree(ws, ['apply', '--whitespace=nowarn', patchFile])
  }

  async dispose(ws: string) {
    await this.free(ws)
    await rm(ws, { recursive: true, force: true })
    await rm(this.holder(ws), { recursive: true, force: true })
  }
}

/** Paths a patch touches (new path of renames). */
export function patchFiles(patch: string): string[] {
  const files = new Set<string>()
  for (const l of patch.split('\n')) {
    const m = /^diff --git a\/.* b\/(.*)$/.exec(l)
    if (m?.[1]) files.add(m[1])
  }
  return [...files]
}

export function diffStats(patch: string): { files: number; lines: number } {
  let files = 0
  let lines = 0
  for (const l of patch.split('\n')) {
    if (l.startsWith('diff --git ')) files++
    else if (
      (l.startsWith('+') && !l.startsWith('+++')) ||
      (l.startsWith('-') && !l.startsWith('---'))
    )
      lines++
  }
  return { files, lines }
}

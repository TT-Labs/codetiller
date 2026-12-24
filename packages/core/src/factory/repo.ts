import { execFile } from 'node:child_process'
import { access, copyFile, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { UserError } from '../util/errors.js'
import { linkFree } from '../util/links.js'
import { removeSpecial, specialFiles } from '../util/special.js'
import {
  commandOf,
  forgeAuth,
  GIT_TIMEOUT_MS,
  LOCAL_CLONE,
  NO_PROGRAMS,
  refuseWriter,
  timedOut,
  treeEnv,
} from '../workspace/git.js'
import { PushFailed, pushReason } from './push-text.js'

const exec = promisify(execFile)

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  )

/** how long comparing what two commits ignore may take: patterns and files are the change's */
const IGNORE_TIMEOUT_MS = 60_000
/** the most changed `.gitignore` files that are compared one by one */
const IGNORE_FILES_MAX = 20

/** a git author and committer */
export interface GitIdentity {
  name: string
  email: string
}

/** who the factory commits as when the forge names no one: a personal token, no forge */
export const FACTORY_IDENTITY: GitIdentity = { name: 'tiller', email: 'tiller@localhost' }

const ident = (who: GitIdentity) => ['-c', `user.name=${who.name}`, '-c', `user.email=${who.email}`]
const IDENT = ident(FACTORY_IDENTITY)

/** a diff that no attribute or driver of the work tree shapes; `reading` = all files as text */
const diffFlags = (reading = false) => [
  reading ? '--text' : '--binary',
  '--no-textconv',
  '--no-ext-diff',
]

/** a diff against the work tree that runs no status in a repository inside it (see `stayOut`) */
const NOT_INTO = ['--ignore-submodules=dirty']

/**
 * Trusted host-side git for one work item. The git dir lives in `<holder>/.git`,
 * which is never mounted into a container; the agent-writable workspace is only its work tree.
 * The host must never run git *inside* the workspace: a `.git/config` planted there (fsmonitor,
 * filters, hooks) would execute on the host. A `.git` in the workspace is the agent's scratch repo
 * and is ignored here.
 */
export class TaskRepo {
  private readonly gitDir: string

  constructor(
    readonly holder: string,
    readonly workTree: string,
    /**
     * who the commits are by, asked as each is made: a GitHub App's bot, so the forge ties them to
     * its account (`Paths.repo`); the factory itself in a clone nothing is pushed from
     */
    private readonly author: () => Promise<GitIdentity> = async () => FACTORY_IDENTITY,
    /**
     * `log`: what was taken out of the work tree; `timeout_ms`: of one git call; `writer`: what
     * may still write into the work tree (`Sandbox.writer`)
     */
    private readonly opts: {
      log?: (m: string) => void
      timeout_ms?: number
      writer?: () => Promise<string | undefined>
    } = {},
  ) {
    this.gitDir = join(holder, '.git')
  }

  exists() {
    return exists(this.gitDir)
  }

  /** What may still write into the work tree, in words: a container that did not stop. */
  async writer(): Promise<string | undefined> {
    return this.opts.writer?.()
  }

  /**
   * Refuse to go on while something may still write into the work tree. Asked each time, of the
   * sandbox: a run that gave up on its container, or a worker that was killed, leaves no note.
   */
  async free() {
    refuseWriter(await this.writer(), "the task's workspace")
  }

  /**
   * One git call, stopped when it does not end. A call that reads the work tree (a status, an
   * add, a diff against it) is a method of this class that calls {@link prepare} first.
   */
  git(args: string[], env?: Record<string, string>): Promise<string> {
    return this.run(args, { ...treeEnv(), ...env })
  }

  private async run(
    args: string[],
    env: NodeJS.ProcessEnv,
    timeout = this.opts.timeout_ms ?? GIT_TIMEOUT_MS,
  ): Promise<string> {
    const { stdout } = await exec(
      'git',
      [
        '--git-dir',
        this.gitDir,
        '--work-tree',
        this.workTree,
        // belt and braces: nothing in this git dir is agent-writable, but never run hooks anyway
        ...NO_PROGRAMS,
        ...args,
      ],
      { cwd: this.holder, maxBuffer: 64 * 1024 * 1024, env, timeout },
    ).catch((e) => {
      throw timedOut(e, commandOf(args), timeout)
    })
    return stdout
  }

  /**
   * Before git reads the work tree: nobody else at work in it, nothing in it to wait on, and no
   * other repository to enter.
   */
  private async prepare(gone?: '--skip-worktree') {
    await this.free()
    await this.clearSpecial()
    await this.stayOut(gone)
  }

  /**
   * Keep git out of the repositories inside the work tree. For a directory the index has as a
   * commit (a submodule, a repository an agent made that `add` recorded), git runs a status in it,
   * by that repository's own config: its filters are programs, and they would run on the host.
   * Marked `skip-worktree`, such an entry stays as it is and is not looked into. One whose
   * directory is gone leaves the index here, which commits its removal: left to `add`, a directory
   * back by then would be entered. Before a merge, which refuses an index that is not HEAD's, it
   * is marked as well (`gone`); the next commit has its removal.
   */
  private async stayOut(gone: '--force-remove' | '--skip-worktree' = '--force-remove') {
    const staged = (await this.git(['ls-files', '--stage', '-z'])).split('\0')
    const links = staged
      // of an open conflict there is no single entry to mark
      .filter((e) => /^160000 \w+ 0\t/.test(e))
      .map((e) => e.slice(e.indexOf('\t') + 1))
    const marks: Record<string, string[]> = { '--skip-worktree': [], '--force-remove': [] }
    for (const path of links) {
      const st = await lstat(join(this.workTree, path)).catch(() => null)
      marks[st?.isDirectory() ? '--skip-worktree' : gone]?.push(path)
    }
    for (const [mark, paths] of Object.entries(marks))
      for (let i = 0; i < paths.length; i += 500)
        await this.git(['update-index', mark, '--', ...paths.slice(i, i + 500)])
  }

  /**
   * Take the pipes, sockets and devices out of the work tree before git reads it: git waits for
   * ever on a pipe named `.gitignore` or `.gitattributes`, and commits none of them anyway. One in
   * place of a file of the repository gets the file back, as it was last staged: the commit must
   * not delete it. Only while no container runs on the work tree: the agent's own would go too.
   */
  private async clearSpecial() {
    const special = await specialFiles(this.workTree)
    if (!special.length) return
    const literal = { GIT_LITERAL_PATHSPECS: '1' }
    const names = new Set(special)
    // from the index alone: this reads nothing of the work tree. In parts: a command line has a limit
    const tracked: string[] = []
    for (let i = 0; i < special.length; i += 500) {
      const listed = await this.git(
        ['ls-files', '--stage', '-z', '--', ...special.slice(i, i + 500)],
        literal,
      )
      for (const entry of listed.split('\0').filter(Boolean)) {
        const path = entry.slice(entry.indexOf('\t') + 1)
        // a directory of tracked files with a pipe in its place: those files are gone, as deleted
        if (!names.has(path)) continue
        // an open conflict has no staged version to go back to: said before anything is removed
        if (!/ 0$/.test(entry.slice(0, entry.indexOf('\t'))))
          throw new Error(`${path} has a merge conflict and is a pipe, socket or device now`)
        tracked.push(path)
      }
    }
    await removeSpecial(this.workTree, special)
    for (let i = 0; i < tracked.length; i += 500)
      await this.git(['checkout-index', '-f', '--', ...tracked.slice(i, i + 500)])
    const some = (paths: string[]) =>
      `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}`
    this.opts.log?.(
      `removed what git would wait on from the workspace (pipes, sockets, devices): ${some(special)}${tracked.length ? `; put back as last staged: ${some(tracked)}` : ''}`,
    )
  }

  /**
   * Clone `src` (repo cache), put `branch` at `base` and check it out into a new workspace, which
   * gets a history-less scratch repo for the agent. A workspace that is there already (the layout
   * of builds before the git dir was kept apart) is refused and left as it is.
   */
  async init(src: string, base: string, branch: string) {
    // before anything is removed or cloned: a git dir made here would have the next run take the
    // directory for a workspace of its own
    if (await exists(this.workTree))
      throw new UserError(
        `${this.workTree} is a workspace of an older tiller, which this one does not read: save any changes you need from it, move the directory away and enqueue the task again`,
      )
    await rm(this.holder, { recursive: true, force: true })
    await mkdir(dirname(this.holder), { recursive: true })
    await exec('git', [...LOCAL_CLONE, src, this.holder])
    await this.git(['update-ref', `refs/heads/${branch}`, base])
    await this.git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
    await mkdir(this.workTree, { recursive: true })
    await this.git(['reset', '--quiet', '--hard'])
    // safe to run git in the workspace here only: no agent has touched it yet
    for (const args of [
      ['init', '--quiet', '--initial-branch=main'],
      ['add', '-A'],
      [...IDENT, 'commit', '--quiet', '--no-verify', '--no-gpg-sign', '-m', 'base'],
    ]) {
      await exec('git', args, {
        cwd: this.workTree,
        maxBuffer: 64 * 1024 * 1024,
        env: treeEnv(),
      })
    }
  }

  async head(): Promise<string> {
    return (await this.git(['rev-parse', 'HEAD'])).trim()
  }

  /** A merge is open: it had conflicts, and the next commit concludes it. */
  merging() {
    return exists(join(this.gitDir, 'MERGE_HEAD'))
  }

  /** Paths git still records as unmerged: the conflicts of an open merge not yet committed. */
  async conflicts(): Promise<string[]> {
    await this.prepare()
    const unmerged = await this.git(['diff', ...NOT_INTO, '--name-only', '--diff-filter=U'])
    return unmerged.split('\n').filter(Boolean)
  }

  /** Bring `commit` from another local repository (the repo cache) into this git dir. */
  async fetch(src: string, commit: string) {
    // reads no file of the work tree; the host's `safe.directory` may be what lets it read `src`
    await this.run(['fetch', '--quiet', '--no-recurse-submodules', src, commit], process.env)
  }

  /**
   * Merge `commit` (already fetched) into the branch. Clean: the merge commit. Conflicts: their
   * paths, with the merge left open: the work tree holds the conflict markers for the agent to
   * resolve, and the next {@link commitAll} concludes the merge.
   */
  async merge(
    commit: string,
    message: string,
  ): Promise<{ head: string } | { conflicts: string[] }> {
    const args = ['merge', '--no-ff', '--no-edit', '--no-verify', '--no-gpg-sign', '-m', message]
    const author = await this.author()
    await this.prepare('--skip-worktree')
    try {
      await this.git([...ident(author), ...args, commit])
      return { head: await this.head() }
    } catch (e) {
      const conflicts = await this.conflicts()
      // not a conflict (unrelated histories, a dirty tree): that is an error, not work for the agent
      if (conflicts.length === 0) throw e
      return { conflicts }
    }
  }

  /** Files of `commit` that still carry conflict markers: a merge that was committed unresolved. */
  async markers(commit: string): Promise<string[]> {
    const out = await this.git(['grep', '-l', '-E', '^(<<<<<<<|>>>>>>>)( |$)', commit]).catch(
      () => '', // git grep exits 1 when nothing matches
    )
    return out
      .split('\n')
      .filter(Boolean)
      .map((l) => l.slice(commit.length + 1))
  }

  /** Commit everything in the workspace; returns the new head, or undefined when nothing changed. */
  async commitAll(message: string): Promise<string | undefined> {
    await this.prepare()
    await this.git(['add', '-A'])
    // an open merge is concluded even when the resolution equals what the branch already had
    const changed = (await this.git(['diff', '--cached', '--name-only'])).trim()
    if (!changed && !(await this.merging())) return undefined
    await this.git([
      ...ident(await this.author()),
      'commit',
      '--quiet',
      '--no-verify',
      '--no-gpg-sign',
      '-m',
      message,
    ])
    return this.head()
  }

  /**
   * Commit `paths` of the workspace and nothing else; returns the new head, or undefined when
   * they did not change.
   */
  async commitPaths(paths: string[], message: string): Promise<string | undefined> {
    if (!paths.length) return undefined
    const literal = { GIT_LITERAL_PATHSPECS: '1' }
    await this.prepare()
    await this.git(['add', '-A', '--', ...paths], literal)
    const changed = (
      await this.git(['diff', '--cached', '--name-only', '--', ...paths], literal)
    ).trim()
    if (!changed) return undefined
    await this.git(
      [
        ...ident(await this.author()),
        'commit',
        '--quiet',
        '--no-verify',
        '--no-gpg-sign',
        '-m',
        message,
        '--only',
        '--',
        ...paths,
      ],
      literal,
    )
    return this.head()
  }

  /**
   * Put `paths` of the workspace (and the index) back to what they are at HEAD: a path HEAD does
   * not have is removed. What is in the way (a link) is removed, never followed.
   */
  async restorePaths(paths: string[]) {
    // a path that runs through a link is not the work tree's to touch
    const plain: string[] = []
    for (const p of paths) {
      const dir = dirname(p)
      if (dir === '.' || (await linkFree(this.workTree, dir))) plain.push(p)
    }
    paths = plain
    if (!paths.length) return
    await this.prepare()
    await this.git(['reset', '--quiet', 'HEAD', '--', ...paths], { GIT_LITERAL_PATHSPECS: '1' })
    for (const p of paths) await rm(join(this.workTree, p), { recursive: true, force: true })
    await this.checkoutInto(await this.head(), this.workTree, paths)
  }

  /**
   * Uncommitted workspace changes vs HEAD incl. new files (respects the repo's .gitignore) as a
   * binary-safe patch; `exclude` paths are left out. Stages what it reports.
   */
  async changes(exclude: string[] = []): Promise<string> {
    await this.prepare()
    await this.git(['add', '-A', '--', '.', ...exclude.map((e) => `:(exclude)${e}`)])
    return this.git(['diff', '--cached', '--binary', 'HEAD'])
  }

  /**
   * The diff of `from..to`. As a patch (default): binary-safe, for `git apply`. `reading`: for a
   * reader, every file as text. Either way the work tree's `.gitattributes` (the agent's) and any
   * diff driver cannot change what is shown: no textconv, no external diff, and with `reading` no
   * file is a "binary patch" because an attribute (`-diff`, `binary`) says so.
   */
  diff(from: string, to: string, opts: { reading?: boolean } = {}) {
    return this.git(['diff', ...diffFlags(opts.reading), from, to])
  }

  /**
   * The branch's own change against `base`, from where the two meet (`base...HEAD`): with a
   * merge of a moved base still open, what the base brought is not part of it. For a prompt: no
   * binary patches, and as with {@link diff} no textconv or external diff driver.
   */
  branchDiff(base: string) {
    return this.git(['diff', '--no-textconv', '--no-ext-diff', `${base}...HEAD`])
  }

  /**
   * What the work tree holds that HEAD does not, without staging anything (staging would mark the
   * conflicts of an open merge resolved): the diff of tracked files against HEAD, as
   * {@link branchDiff} shows it, and the new files the repository does not ignore.
   */
  async uncommitted(): Promise<{ diff: string; untracked: string[] }> {
    await this.prepare()
    const diff = await this.git(['diff', ...NOT_INTO, '--no-textconv', '--no-ext-diff', 'HEAD'])
    const others = await this.git(['ls-files', '-z', '--others', '--exclude-standard'])
    return { diff, untracked: others.split('\0').filter(Boolean) }
  }

  /**
   * The diff of `from..to` for a reader (as {@link diff} with `reading`), limited to `paths` (each
   * taken literally, no pathspec magic of its own), or with `exclude` of everything but them.
   */
  diffOf(from: string, to: string, paths: string[], mode: 'only' | 'exclude' = 'only') {
    const magic = mode === 'exclude' ? ':(exclude,literal)' : ':(literal)'
    // the magic must apply whatever the environment says about pathspecs
    return this.git(
      ['diff', ...diffFlags(true), from, to, '--', ...paths.map((p) => `${magic}${p}`)],
      { GIT_LITERAL_PATHSPECS: '0' },
    )
  }

  /**
   * Regular files directly under `dir` at `commit`, read from the git dir: what the repository
   * said there, whatever the agent has since written into the workspace. Symlinks are skipped.
   */
  async files(commit: string, dir: string): Promise<{ path: string; text: string }[]> {
    const listing = await this.git(['ls-tree', commit, `${dir.replace(/\/+$/, '')}/`]).catch(
      () => '',
    )
    const paths = listing
      .split('\n')
      .map((l) => /^(\d+) blob [0-9a-f]+\t(.+)$/.exec(l))
      .filter((m) => m && (m[1] === '100644' || m[1] === '100755'))
      .map((m) => (m as RegExpExecArray)[2] as string)
    return Promise.all(
      paths.map(async (path) => ({ path, text: await this.git(['show', `${commit}:${path}`]) })),
    )
  }

  /** Every tracked path at `commit` (files, links, submodules), read from the git dir. */
  async paths(commit: string): Promise<string[]> {
    const listing = await this.git(['ls-tree', '-r', '-z', '--name-only', '--full-tree', commit])
    return listing.split('\0').filter(Boolean)
  }

  /** Clean tree of `commit` in a fresh sibling dir (verification never sees the live workspace). */
  async exportTree(commit: string): Promise<string> {
    const dir = await mkdtemp(join(dirname(this.holder), 'verify-'))
    const env = { GIT_INDEX_FILE: join(dir, '.tiller-index') }
    try {
      await this.git(['read-tree', commit], env)
      // the export is the work tree of the call: what an agent has in its own (a `.gitattributes`
      // not committed, a pipe of that name) neither shapes the files nor holds the call up
      await this.git(['--work-tree', dir, 'checkout-index', '-a', `--prefix=${dir}/`], env)
    } catch (e) {
      await rm(dir, { recursive: true, force: true })
      throw e
    }
    await rm(env.GIT_INDEX_FILE, { force: true })
    return dir
  }

  /**
   * Write `paths` as they are at `commit` into `dir` (an exported tree), byte for byte and with
   * their mode (the executable bit). The caller checks that the paths stay inside `dir`. Returns the paths written: regular files only, a path the
   * commit does not have or that is a link or a submodule there is left out.
   */
  async checkoutInto(commit: string, dir: string, paths: string[]): Promise<string[]> {
    if (!paths.length) return []
    // paths are names, not patterns; from the top of the tree, whatever the cwd
    const listed = await this.git(['ls-tree', '-z', '--full-tree', commit, '--', ...paths], {
      GIT_LITERAL_PATHSPECS: '1',
    })
    const files = listed
      .split('\0')
      .filter(Boolean)
      .map((entry) => {
        const tab = entry.indexOf('\t')
        return { mode: entry.slice(0, 6), path: entry.slice(tab + 1) }
      })
      .filter((e) => e.mode === '100644' || e.mode === '100755')
      .map((e) => e.path)
    if (!files.length) return []
    // what is in the way (a directory, a link) is replaced, never written through
    for (const f of files) await rm(join(dir, f), { recursive: true, force: true })
    const tmp = await mkdtemp(join(dirname(this.holder), 'index-'))
    const env = { GIT_INDEX_FILE: join(tmp, 'index') }
    try {
      await this.git(['read-tree', commit], env)
      // as in `exportTree`: no attributes but the commit's
      await this.git(
        ['--work-tree', tmp, 'checkout-index', '-f', `--prefix=${dir}/`, '--', ...files],
        env,
      )
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
    return files
  }

  /**
   * The text of the file `path` at `commit`; null = no file there. One of more than `max` bytes is
   * refused, never taken for one that is not there, and a git call that fails throws.
   */
  async fileAt(
    commit: string,
    path: string,
    max: number,
  ): Promise<{ text: string } | { refused: string } | null> {
    const listed = await this.git(['ls-tree', '-l', '-z', '--full-tree', commit, '--', path], {
      GIT_LITERAL_PATHSPECS: '1',
    })
    const [, blob, size] = /^\d+ blob (\w+) +(\d+)\t/.exec(listed) ?? []
    if (!blob) return null
    if (Number(size) > max) return { refused: `larger than ${max} bytes` }
    return { text: await this.git(['cat-file', 'blob', blob]) }
  }

  /**
   * Does `commit` have a file that its `.gitignore` files name and those of `base` do not? A linter
   * that goes by them no longer reads such a file. `changed` = the `.gitignore` files that differ.
   * Compared for all of them together, as git reads them, and for each changed one alone: Prettier
   * reads only the one it starts beside, without the exceptions of those below. Each
   * of these with and without regard to case: Biome and git on Linux tell it apart, Prettier does
   * not. True as well where git cannot tell what a linter sees: a changed one that is a link, which
   * git does not follow and a linter does, or has its name in another case, many at once, and a
   * comparison that fails or takes too long.
   */
  async hidesMore(base: string, commit: string, changed: string[]): Promise<boolean> {
    if (changed.length > IGNORE_FILES_MAX) return true
    // (U+FFFD: a path that is not UTF-8, which would not be found)
    if (changed.some((f) => basename(f) !== '.gitignore' || f.includes('\uFFFD'))) return true
    const tmp = await mkdtemp(join(dirname(this.holder), 'index-'))
    const env = { ...treeEnv(), GIT_INDEX_FILE: join(tmp, 'index') }
    const until = Date.now() + IGNORE_TIMEOUT_MS
    // one limit for all the calls (0 would be none)
    const run = (args: string[]) => this.run(args, env, Math.max(1, until - Date.now()))
    const files = ':(top,glob)**/.gitignore'
    /** the `.gitignore` files of `rev` in a directory of their own; null = a changed one is a link */
    const filesOf = async (rev: string, dir: string) => {
      await mkdir(dir)
      await run(['read-tree', rev])
      const listed = await run(['ls-files', '--stage', '-z', '--', files])
      const link = (e: string) =>
        e.startsWith('120000 ') && changed.includes(e.slice(e.indexOf('\t') + 1))
      if (listed.split('\0').some(link)) return null
      if (listed)
        await run(['-C', dir, '--work-tree', dir, 'checkout', '--quiet', rev, '--', files])
      return dir
    }
    /** the files of the index that the `.gitignore` files in `dir` name, and not the host's own list */
    const hidden = async (dir: string, ignoreCase: boolean) => {
      const out = await run([
        ...['-c', `core.ignorecase=${ignoreCase}`, '-C', dir, '--work-tree', dir],
        ...['ls-files', '--cached', '--ignored', '-z', '--exclude-per-directory=.gitignore'],
      ])
      return out.split('\0').filter(Boolean)
    }
    const more = async (before: string, now: string) => {
      for (const ignoreCase of [true, false]) {
        const names = await hidden(now, ignoreCase)
        if (!names.length) continue
        const known = new Set(await hidden(before, ignoreCase))
        if (names.some((f) => !known.has(f))) return true
      }
      return false
    }
    try {
      const before = await filesOf(base, join(tmp, 'base'))
      const now = before && (await filesOf(commit, join(tmp, 'commit')))
      if (!before || !now) return true
      // the index is the commit's from here on
      if (await more(before, now)) return true
      for (const [i, f] of changed.entries()) {
        const alone = async (from: string, name: string) => {
          const dir = join(tmp, `${name}-${i}`)
          await mkdir(dirname(join(dir, f)), { recursive: true })
          if (await exists(join(from, f))) await copyFile(join(from, f), join(dir, f))
          return dir
        }
        if (await more(await alone(before, 'base'), await alone(now, 'commit'))) return true
      }
      return false
    } catch (e) {
      this.opts.log?.(`could not compare the .gitignore files: ${(e as Error).message}`)
      return true
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }

  /** Remove the git dir and the workspace. */
  async dispose() {
    await this.free()
    await rm(this.workTree, { recursive: true, force: true })
    await rm(this.holder, { recursive: true, force: true })
  }

  /**
   * Push the task branch; `auth` is an HTTP header kept out of argv and of the stored config.
   * A failure throws `PushFailed` with git's output, not git's command line.
   */
  async push(url: string, branch: string, auth?: string) {
    try {
      await this.run(
        [
          'push',
          '--quiet',
          '--no-recurse-submodules',
          url,
          `refs/heads/${branch}:refs/heads/${branch}`,
        ],
        { ...process.env, ...forgeAuth(auth) },
        0, // it reads nothing of the work tree, and a slow network is no hang
      )
    } catch (e) {
      const reason = pushReason(String((e as { stderr?: unknown }).stderr ?? ''))
      if (reason) throw new PushFailed(reason)
      throw e
    }
  }
}

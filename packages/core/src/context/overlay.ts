import { lstat, open, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readInside, readRegular } from '../util/read.js'
import { renderContext, type Skill } from './context.js'

/** the largest context file that is read: far more than a model takes */
const CONTEXT_MAX = 16 * 1024 * 1024

export interface ContextOverlay {
  /** what the agent sees in its context file ('' = no skills and no map, nothing written) */
  rendered: string
  /** put the workspace back exactly as it was before the overlay */
  restore(): Promise<void>
}

/** The trusted git of a workspace that outlives the process (`TaskRepo`). */
export interface OverlayRepo {
  /** where its git dir is: never mounted into a container, removed with the workspace */
  readonly holder: string
  readonly workTree: string
  git(args: string[]): Promise<string>
  /** what may still write into the work tree; undefined = nothing */
  writer(): Promise<string | undefined>
  /** throws while something may */
  free(): Promise<void>
}

/** The repository's own context file as it was before an overlay; both null = there was none. */
interface Original {
  file: string
  /** its bytes, base64 */
  own: string | null
  /** the target, when it was a link */
  link: string | null
  /** the file at HEAD then (`git ls-tree`) */
  committed: string
}

const savedIn = (repo: OverlayRepo) => join(repo.holder, 'context-original.json')

const atHead = (repo: OverlayRepo, file: string) =>
  repo.git(['ls-tree', 'HEAD', '--', `:(top,literal)${file}`])

/** on disk when it returns: what follows relies on it even when the host goes down */
async function writeSynced(path: string, data: string | Buffer, flags: 'w' | 'wx' = 'w') {
  const file = await open(path, flags)
  try {
    await file.writeFile(data)
    await file.sync()
  } finally {
    await file.close()
  }
}

/** a rename in `dir` is on disk when it returns */
async function syncDir(dir: string) {
  const handle = await open(dir, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function putBack(path: string, own: Buffer | null, link: string | null) {
  // whatever the agent left at this path (file, link, directory) goes; never write through it
  await rm(path, { force: true, recursive: true })
  if (link !== null) await symlink(link, path)
  // made anew or not at all: a link that is there again by now is not followed
  else if (own !== null) await writeSynced(path, own, 'wx')
}

/**
 * Take back an overlay whose process was killed before it could: to be called before anything
 * reads or commits a task's work tree. Without it the overlaid file passes for the repository's
 * own, and the factory's skills end up in the pull request. Nothing to do = nothing happens;
 * killed half way, the next call does it again.
 */
export async function restoreContext(repo: OverlayRepo): Promise<void> {
  // here, whether or not there is one to take back: whoever takes the workspace calls this first
  await repo.free()
  const saved = savedIn(repo)
  const text = await readFile(saved, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null
    throw e
  })
  if (text === null) return
  const { file, own, link, committed } = JSON.parse(text) as Original
  // The branch has another version of the file by now (a base was merged): what was saved is the
  // older one. And a workspace that is gone has nothing to put back.
  const there = await lstat(repo.workTree).catch(() => null)
  if (there?.isDirectory() && (await atHead(repo, file)) === committed)
    await putBack(join(repo.workTree, file), own === null ? null : Buffer.from(own, 'base64'), link)
  await rm(saved, { force: true })
}

/**
 * Put the skills (and the repository map, when given) into the harness context file for one agent
 * run, repo's own content first.
 *
 * The file is often a symlink (`CLAUDE.md -> AGENTS.md`). Writing through it would edit the target,
 * which then shows up in the agent's diff, and a link pointing outside the workspace would make the
 * host read or write an arbitrary file. So a link is never followed for writing: it is replaced by a
 * regular file for the run and recreated afterwards; its target is read only when it resolves
 * inside the workspace.
 *
 * `repo`: the workspace is used again after this process. The original is then kept beside the
 * git dir while the overlay is in place, for {@link restoreContext}, which also runs here first.
 */
export async function overlayContext(
  ws: string,
  contextFile: string,
  skills: Skill[],
  repoMap?: string,
  repo?: OverlayRepo,
): Promise<ContextOverlay> {
  if (repo) await restoreContext(repo)
  if (!skills.length && !repoMap) return { rendered: '', restore: async () => {} }
  const path = join(ws, contextFile)
  let stat = await lstat(path).catch(() => null)
  let own: Buffer | null = null
  let link: string | null = null
  if (stat?.isSymbolicLink()) {
    link = await readlink(path)
    const target = await readInside(ws, contextFile, CONTEXT_MAX)
    if ('bytes' in target) own = target.bytes
  } else if (stat?.isFile()) {
    const file = await readRegular(path, CONTEXT_MAX)
    // refused, not passed over: the overlay is written over it, and its content would be lost
    if ('refused' in file) throw new Error(`cannot read ${contextFile}: ${file.refused}`)
    own = file.bytes
  } else if (stat && !stat.isDirectory()) {
    // a pipe an earlier run left: writing to it would wait for a reader for ever
    await rm(path)
    stat = null
  }
  const rendered = renderContext(own?.toString('utf8'), skills, repoMap)
  // (a directory at this path is not an original: the write below fails on it)
  if (repo && (!stat || link !== null || own !== null)) {
    const committed = await atHead(repo, contextFile)
    const original: Original = {
      file: contextFile,
      own: link === null ? (own?.toString('base64') ?? null) : null,
      link,
      committed,
    }
    // whole or not at all: a kill while it is written leaves no half of it to restore from
    const saved = savedIn(repo)
    await writeSynced(`${saved}.tmp`, JSON.stringify(original))
    await rename(`${saved}.tmp`, saved)
    await syncDir(repo.holder)
  }
  if (link !== null) await rm(path)
  await writeFile(path, rendered)
  return {
    rendered,
    restore: async () => {
      // left as it is beside a container that did not stop: the next to take the workspace
      // restores it from the saved copy
      if (await repo?.writer()) return
      await putBack(path, own, link)
      if (repo) await rm(savedIn(repo), { force: true })
    },
  }
}

import { lstat, readdir, unlink } from 'node:fs/promises'
import { join, relative } from 'node:path'

/** directories listed at once: 200,000 entries take about a second, half of what `git status` does */
const AT_ONCE = 8

/** what git makes nothing of either */
const UNREAD = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])

const unseen = (path: string, e: NodeJS.ErrnoException) => {
  const why = e.code === 'ENAMETOOLONG' ? 'its path is too long' : (e.code ?? e.message)
  const name = path.length > 200 ? `${path.slice(0, 200)}… (${path.length} characters)` : path
  return new Error(
    `the workspace cannot be checked for pipes git would wait on, ${why}: ${name || '.'}`,
  )
}

/**
 * The entries under `root` that are no file, directory or link: named pipes, sockets, devices.
 * git keeps none of them, and waits for ever on a pipe where it looks for a `.gitignore`, a
 * `.gitattributes` or the HEAD of a nested repository. Links are not followed. A directory that is
 * gone or closed to us is passed over: git, run by the same user, does not read it either. Any
 * other that cannot be listed is an error. One is a path longer than the system takes: git goes
 * through the tree step by step and gets there.
 */
export async function specialFiles(root: string): Promise<string[]> {
  const found: string[] = []
  const todo = [root]
  const list = async (dir: string) => {
    // the type comes with the listing: no call per entry
    const entries = await readdir(dir, { withFileTypes: true }).catch(
      (e: NodeJS.ErrnoException) => {
        if (UNREAD.has(e.code ?? '')) return []
        throw unseen(relative(root, dir), e)
      },
    )
    for (const e of entries) {
      if (e.isDirectory()) todo.push(join(dir, e.name))
      else if (!e.isFile() && !e.isSymbolicLink()) found.push(relative(root, join(dir, e.name)))
    }
  }
  while (todo.length) await Promise.all(todo.splice(-AT_ONCE).map(list))
  return found.sort()
}

/** Remove `paths` of {@link specialFiles}, each only while it still is one. */
export async function removeSpecial(root: string, paths: string[]): Promise<void> {
  for (const path of paths) {
    const full = join(root, path)
    const st = await lstat(full).catch((e: NodeJS.ErrnoException) => {
      if (UNREAD.has(e.code ?? '')) return null
      throw unseen(path, e)
    })
    if (!st || st.isFile() || st.isDirectory() || st.isSymbolicLink()) continue
    await unlink(full).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return
      throw new Error(
        `the workspace has a pipe, socket or device git would wait on, and it cannot be removed (${e.code}): ${path}`,
      )
    })
  }
}

import { lstat, readdir, unlink } from 'node:fs/promises'
import { join, relative } from 'node:path'

/** directories listed at once: 200,000 entries take about a second, half of what `git status` does */
const AT_ONCE = 8

/**
 * The entries under `root` that are no file, directory or link: named pipes, sockets, devices.
 * git keeps none of them, and waits for ever on a pipe where it looks for a `.gitignore`, a
 * `.gitattributes` or the HEAD of a nested repository. Links are not followed. What cannot be
 * listed is passed over: git cannot read it either.
 */
export async function specialFiles(root: string): Promise<string[]> {
  const found: string[] = []
  const todo = [root]
  const list = async (dir: string) => {
    // the type comes with the listing: no call per entry
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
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
    const st = await lstat(full).catch(() => null)
    if (!st || st.isFile() || st.isDirectory() || st.isSymbolicLink()) continue
    await unlink(full).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return
      throw new Error(
        `the workspace has a pipe, socket or device git would wait on, and it cannot be removed (${e.code}): ${path}`,
      )
    })
  }
}

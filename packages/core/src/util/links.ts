import { lstat } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Is `path` under `root` free of links, its last part included? Parts that do not exist are no
 * link. A link anywhere on the way could lead a read, a write or a chmod out of `root`.
 */
export async function linkFree(root: string, path: string): Promise<boolean> {
  let here = root
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..') return false
    here = join(here, part)
    const st = await lstat(here).catch(() => null)
    if (!st) return true
    if (st.isSymbolicLink()) return false
  }
  return true
}

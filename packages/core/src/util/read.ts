import { constants } from 'node:fs'
import { type FileHandle, open, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'

/**
 * Reading files that code in a sandbox, or an agent's commit, put there. Whoever wrote such a
 * file chose what is at its path: a link (to a file of the factory, to a device), a pipe nobody
 * writes to, a directory, a file of any size. A plain `readFile` follows the link and waits on
 * the pipe for ever, and four such waits take every file thread of the process.
 */

/** `path` opened when it is a regular file itself: no link followed, no pipe waited on. */
export async function openRegular(
  path: string,
): Promise<{ fh: FileHandle; size: number } | { refused: string }> {
  let fh: FileHandle
  try {
    fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { refused: 'missing' }
    return { refused: code === 'ELOOP' ? 'a link' : `not readable (${code})` }
  }
  try {
    const st = await fh.stat()
    if (st.isFile()) return { fh, size: st.size }
  } catch (e) {
    await fh.close()
    throw e
  }
  await fh.close()
  return { refused: 'not a regular file' }
}

/** Fill `buf` from `position` on, as far as the file goes: one read may return less than asked. */
export async function readFully(fh: FileHandle, buf: Buffer, position: number): Promise<Buffer> {
  let done = 0
  while (done < buf.length) {
    const { bytesRead } = await fh.read(buf, done, buf.length - done, position + done)
    if (!bytesRead) break
    done += bytesRead
  }
  return buf.subarray(0, done)
}

export type Read = { bytes: Buffer } | { refused: string }

/**
 * The whole of the regular file at `path`, or why there is none: never a part of a larger one.
 * Only the last part of `path` is checked for a link; see {@link readInside} for a path in a tree.
 */
export async function readRegular(path: string, max: number): Promise<Read> {
  const file = await openRegular(path)
  if ('refused' in file) return file
  const { fh, size } = file
  const tooLarge = { refused: `larger than ${max} bytes` }
  try {
    if (size > max) return tooLarge
    // to the end of the file, not to the size it had when it was opened
    const parts: Buffer[] = []
    let total = 0
    for (let want = size + 1; ; want = 64 * 1024) {
      const part = await readFully(fh, Buffer.alloc(want), total)
      total += part.length
      if (total > max) return tooLarge
      parts.push(part)
      if (part.length < want) break
    }
    return { bytes: parts.length === 1 ? (parts[0] as Buffer) : Buffer.concat(parts, total) }
  } finally {
    await fh.close()
  }
}

/**
 * {@link readRegular} for a path of the tree `root`: links on the way and at its end are followed
 * as long as they stay in the tree, as a tool that runs there would follow them.
 */
export async function readInside(root: string, path: string, max: number): Promise<Read> {
  const base = await realpath(root).catch(() => null)
  const real = await realpath(join(root, path)).catch(() => null)
  if (!base || !real) return { refused: 'missing' }
  if (!real.startsWith(base + sep)) return { refused: 'outside the tree' }
  return readRegular(real, max)
}

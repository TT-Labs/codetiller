import { lstat, opendir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { UserError } from '../util/errors.js'

/**
 * The most a container may hold in the directories of the working dir it can write (its
 * workspace, its agent state, its report), in GB, unless tiller.yaml `factory.workspace_gb` says
 * otherwise. A container that writes without end would otherwise fill the disk the factory's
 * database and every other task live on.
 */
export const WORKSPACE_GB = 10
/** the most files and directories such a container may have there: each takes an inode */
export const WORKSPACE_ENTRIES = 2_000_000
/** how often a running container's directories are measured (ms) */
export const DISK_CHECK_MS = 30_000
const GB = 1024 ** 3

/** tiller.yaml `factory.workspace_gb`: a positive number of GB; absent = `WORKSPACE_GB`. */
export function workspaceGbSetting(raw: unknown): number {
  if (raw === undefined || raw === null) return WORKSPACE_GB
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0)
    throw new UserError(
      `tiller.yaml factory.workspace_gb must be a positive number of GB, not ${JSON.stringify(raw)}`,
    )
  return raw
}

export interface Measured {
  /** bytes on disk of what was walked (blocks, not lengths: a sparse file takes what it takes) */
  bytes: number
  /** files, directories and links walked */
  entries: number
  /** the walk ended early: more than `max.bytes`, or more than `max.entries` */
  over?: 'bytes' | 'entries'
  /** a directory or file that could not be read: what is in it was not counted */
  unreadable?: string
}

/** gone between being listed and being read: a container deletes files while it is measured */
const gone = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT'

/**
 * What `dirs` hold on disk, walked without following a link, until it is known to be more than
 * `max` allows: the walk of a tree that is too large ends where that shows. A file with several
 * names (hard links) is counted once. What cannot be read is not guessed: it is named.
 */
export async function measure(
  dirs: string[],
  max: { bytes: number; entries: number },
): Promise<Measured> {
  const out: Measured = { bytes: 0, entries: 0 }
  /** files with more than one name, by device and inode; not kept without end */
  const linked = new Set<string>()
  const todo = [...dirs]
  const count = async (path: string, isRoot: boolean): Promise<void> => {
    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(path)
    } catch (e) {
      if (!gone(e)) out.unreadable ??= path
      return
    }
    out.entries++
    if (st.isDirectory()) {
      // a root is walked as given; anything below it only when it is a directory itself
      if (!isRoot) todo.push(path)
    } else if (st.nlink > 1) {
      const id = `${st.dev}:${st.ino}`
      if (linked.has(id)) return
      if (linked.size < 1_000_000) linked.add(id)
    }
    // a filesystem that reports no blocks still has the file's length
    out.bytes += st.blocks > 0 ? st.blocks * 512 : st.size
  }
  for (const dir of dirs) await count(dir, true)
  while (todo.length) {
    const dir = todo.pop() as string
    let handle: Awaited<ReturnType<typeof opendir>>
    try {
      handle = await opendir(dir)
    } catch (e) {
      // a file given as a root is no directory: it was counted
      const code = (e as NodeJS.ErrnoException)?.code
      if (!gone(e) && code !== 'ENOTDIR') out.unreadable ??= dir
      continue
    }
    let batch: Promise<void>[] = []
    try {
      for await (const entry of handle) {
        batch.push(count(join(dir, entry.name), false))
        if (batch.length < 64) continue
        await Promise.all(batch)
        batch = []
        if (out.bytes > max.bytes || out.entries > max.entries) break
      }
    } catch (e) {
      if (!gone(e)) out.unreadable ??= dir
    }
    await Promise.all(batch)
    if (out.bytes > max.bytes) return { ...out, over: 'bytes' }
    if (out.entries > max.entries) return { ...out, over: 'entries' }
  }
  return out
}

export interface DiskWatch {
  /** GB the directories may hold together (default WORKSPACE_GB) */
  gb?: number
  entries?: number
  every_ms?: number
}

/**
 * Measure `dirs` every `every_ms` for as long as a container that can write them runs, and call
 * `onOver` once, with the reason, when they hold more than they may. Also when something in them
 * cannot be read at two checks in a row: a directory the factory cannot look into (mode 000) is
 * where a container would otherwise put what must not be counted. Returns how to stop watching.
 */
export function watchDisk(
  dirs: string[],
  onOver: (why: string) => void,
  watch: DiskWatch = {},
): () => void {
  if (!dirs.length) return () => {}
  const gb = watch.gb ?? WORKSPACE_GB
  const entries = watch.entries ?? WORKSPACE_ENTRIES
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  let unreadable = 0
  const check = async () => {
    const m = await measure(dirs, { bytes: gb * GB, entries }).catch(() => undefined)
    if (stopped) return
    unreadable = m?.unreadable ? unreadable + 1 : 0
    const why =
      m?.over === 'bytes'
        ? `its workspace grew past ${gb} GB (factory.workspace_gb)`
        : m?.over === 'entries'
          ? `its workspace grew past ${entries} files and directories`
          : m?.unreadable && unreadable >= 2
            ? `the factory cannot read ${within(dirs, m.unreadable)} in its workspace, so the workspace's size cannot be checked (factory.workspace_gb)`
            : undefined
    if (why) {
      stopped = true
      return onOver(why)
    }
    timer = setTimeout(check, watch.every_ms ?? DISK_CHECK_MS)
  }
  timer = setTimeout(check, watch.every_ms ?? DISK_CHECK_MS)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

/** a path as the container knows it best: below the directory it was given */
function within(dirs: string[], path: string): string {
  const root = dirs.find((d) => path === d || path.startsWith(`${d}/`))
  const rel = root ? relative(root, path) : ''
  return rel ? JSON.stringify(rel.slice(0, 200)) : 'a directory'
}

/** the line a stopped container's error output ends with, and the reason an agent's run is given */
export const stoppedLine = (why: string) => `tiller: the container was stopped: ${why}`

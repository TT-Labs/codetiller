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
/**
 * The most a container may hold in its own filesystem, outside its mounts (`/tmp`, its home,
 * whatever it installs), in GB, unless tiller.yaml `factory.container_gb` says otherwise. On a
 * docker host that is docker's disk, which every container and image shares; on Kubernetes the
 * node's, as the pod's `ephemeral-storage` limit.
 */
export const CONTAINER_GB = 10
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

/** tiller.yaml `factory.container_gb`: a positive number of GB; absent = `CONTAINER_GB`. */
export function containerGbSetting(raw: unknown): number {
  if (raw === undefined || raw === null) return CONTAINER_GB
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0)
    throw new UserError(
      `tiller.yaml factory.container_gb must be a positive number of GB, not ${JSON.stringify(raw)}`,
    )
  return raw
}

/** GB as a Kubernetes quantity (`10Gi`, `512Mi`) */
export const gbQuantity = (gb: number) =>
  Number.isInteger(gb) ? `${gb}Gi` : `${Math.max(1, Math.round(gb * 1024))}Mi`

export interface Measured {
  /** bytes on disk of what was walked (blocks, not lengths: a sparse file takes what it takes) */
  bytes: number
  /** files, directories and links walked */
  entries: number
  /** the walk ended early: more than `max.bytes`, or more than `max.entries` */
  over?: 'bytes' | 'entries'
  /**
   * directories and files the factory may not read (EACCES, EPERM): what is in them was not
   * counted. The first UNREADABLE_KEPT of them.
   */
  unreadable: string[]
  /**
   * the walk itself failed somewhere (the factory out of file handles, an I/O error): it says
   * nothing about what it did not reach. `over` still holds: that much was counted.
   */
  failed?: string
  /** how long the walk took (ms) */
  took_ms: number
}

const UNREADABLE_KEPT = 100
/** files read at once: few, so that the walk leaves the process's file threads to others */
const BATCH = 8
/** the next walk starts no sooner than this many times the last one's duration after it */
const REST = 10

/**
 * What an error of the walk says. `gone`: the entry is not there (any more), or is not what it
 * was when it was listed: a container deletes and replaces files while it is measured, and on a
 * network filesystem a deleted file's handle is stale. `skipped`: a path longer than the system
 * takes; it is not counted, and that alone stops nothing. `denied`: the factory may not look.
 * Anything else is the walk's own failure.
 */
function errorKind(e: unknown): 'gone' | 'skipped' | 'denied' | 'failed' {
  switch ((e as NodeJS.ErrnoException)?.code) {
    case 'ENOENT':
    case 'ESTALE':
    case 'ENOTDIR':
    case 'ELOOP':
      return 'gone'
    case 'ENAMETOOLONG':
      return 'skipped'
    case 'EACCES':
    case 'EPERM':
      return 'denied'
    default:
      return 'failed'
  }
}

/**
 * What `dirs` hold on disk, walked without following a link, until it is known to be more than
 * `max` allows: the walk of a tree that is too large ends where that shows. A file with several
 * names (hard links) is counted once. What may not be read is not guessed: it is named.
 */
export async function measure(
  dirs: string[],
  max: { bytes: number; entries: number },
): Promise<Measured> {
  const started = performance.now()
  const out: Measured = { bytes: 0, entries: 0, unreadable: [], took_ms: 0 }
  const failure = (e: unknown, path: string) => {
    const kind = errorKind(e)
    if (kind === 'denied' && out.unreadable.length < UNREADABLE_KEPT) out.unreadable.push(path)
    if (kind === 'failed') out.failed ??= (e as NodeJS.ErrnoException)?.code ?? String(e)
  }
  /** files with more than one name, by device and inode; not kept without end */
  const linked = new Set<string>()
  const todo = [...dirs]
  const count = async (path: string, isRoot: boolean): Promise<void> => {
    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(path)
    } catch (e) {
      return failure(e, path)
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
  const done = (): Measured => ({
    ...out,
    ...(out.bytes > max.bytes
      ? { over: 'bytes' as const }
      : out.entries > max.entries
        ? { over: 'entries' as const }
        : {}),
    took_ms: performance.now() - started,
  })
  for (const dir of dirs) await count(dir, true)
  while (todo.length) {
    const dir = todo.pop() as string
    let handle: Awaited<ReturnType<typeof opendir>>
    try {
      handle = await opendir(dir)
    } catch (e) {
      // a file given as a root is no directory: it was counted
      failure(e, dir)
      continue
    }
    let batch: Promise<void>[] = []
    try {
      for await (const entry of handle) {
        batch.push(count(join(dir, entry.name), false))
        if (batch.length < BATCH) continue
        await Promise.all(batch)
        batch = []
        if (out.bytes > max.bytes || out.entries > max.entries) break
      }
    } catch (e) {
      failure(e, dir)
    }
    await Promise.all(batch)
    if (out.bytes > max.bytes || out.entries > max.entries) return done()
  }
  return done()
}

export interface DiskWatch {
  /** GB the directories may hold together (default WORKSPACE_GB) */
  gb?: number
  entries?: number
  /** the least time between two walks (default DISK_CHECK_MS); a slow walk is followed by a longer rest */
  every_ms?: number
  /** for tests: the walk */
  measure?: typeof measure
  /** GB the container's own filesystem may hold (default CONTAINER_GB); read where `own` is given */
  container_gb?: number
}

/**
 * What the container has written to its own filesystem so far, in bytes, as its runtime says
 * (docker: `SizeRw`); undefined when it could not be asked (the container is not there yet, or
 * no more): that is no verdict.
 */
export type OwnSize = () => Promise<number | undefined>

/** when the next walk starts after one that took `took_ms`: the walk must stay a small part of the time */
export const nextCheckMs = (every_ms: number, took_ms: number) =>
  Math.max(every_ms, Math.ceil(REST * took_ms))

/**
 * Measure `dirs` for as long as a container that can write them runs, every `every_ms` or less
 * often when the walk is slow, and call `onOver` once, with the reason, when they hold more than
 * they may. Also when the same path in them may not be read at two checks in a row: a directory
 * the factory cannot look into (mode 000) is where a container would otherwise put what must
 * not be counted. A walk that failed for a reason of its own gives no verdict. With `own`, the
 * container's own filesystem is asked for at every check as well, and past `container_gb` the
 * container is stopped the same way. Returns how to stop watching.
 */
export function watchDisk(
  dirs: string[],
  onOver: (why: string) => void,
  watch: DiskWatch = {},
  own?: OwnSize,
): () => void {
  if (!dirs.length && !own) return () => {}
  const containerGb = watch.container_gb ?? CONTAINER_GB
  const gb = watch.gb ?? WORKSPACE_GB
  const entries = watch.entries ?? WORKSPACE_ENTRIES
  const every = watch.every_ms ?? DISK_CHECK_MS
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  /** what could not be read at the check before this one */
  let denied = new Set<string>()
  let checks = 0
  const check = async () => {
    const began = performance.now()
    const m = dirs.length
      ? await (watch.measure ?? measure)(dirs, { bytes: gb * GB, entries }).catch(() => undefined)
      : undefined
    if (stopped) return
    checks++
    // over at the first look, before the container had time to write that much: it began so
    const first =
      checks === 1
        ? ' It was so at the first check: when the checkout alone is that large, the limit is too low for this repository.'
        : ''
    const again = m?.unreadable.find((p) => denied.has(p))
    let why =
      m?.over === 'bytes'
        ? `its workspace holds more than ${gb} GB, the most it may (factory.workspace_gb in tiller.yaml).${first}`
        : m?.over === 'entries'
          ? `its workspace holds more than ${entries} files and directories, the most it may.${first}`
          : again
            ? `the factory cannot read ${within(dirs, again)} in its workspace, so the workspace's size cannot be checked (factory.workspace_gb)`
            : undefined
    if (!why && own) {
      const written = await own().catch(() => undefined)
      if (stopped) return
      if (written !== undefined && written > containerGb * GB)
        why = `its own filesystem (what it wrote outside its workspace, /tmp included) holds more than ${containerGb} GB, the most it may (factory.container_gb in tiller.yaml).`
    }
    if (why) {
      stopped = true
      return onOver(why)
    }
    // a walk that failed saw only part: what it did not name may still be unreadable
    if (m && !m.failed) denied = new Set(m.unreadable)
    timer = setTimeout(check, nextCheckMs(every, m?.took_ms ?? performance.now() - began))
  }
  timer = setTimeout(check, every)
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

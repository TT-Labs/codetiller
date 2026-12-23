import { mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { UserError } from '../util/errors.js'
import type { Sandbox } from './sandbox.js'

/**
 * The dependency volumes of single trees (`tiller-rundeps-…`, see `deps.ts`) are of no use once
 * the change they were installed for is done, and nothing else knows when that is. So: each use
 * of one is written down, and the worker removes those not used for some days.
 *
 * Never the volumes of the repository's own commits (`tiller-deps-…`) or the package caches:
 * only names that begin with `RUN_PREFIX` are looked at.
 */
export const RUN_PREFIX = 'tiller-rundeps-'

/** days without a use after which a run volume is removed, unless tiller.yaml says otherwise */
export const RUN_VOLUME_DAYS = 7
/** how often a worker looks for run volumes to remove */
export const REAP_EVERY_MS = 24 * 3600 * 1000
const DAY_MS = 24 * 3600 * 1000

/** a name that can only be a run volume's, and is safe as a file name */
export const isRunVolume = (name: string) => name.startsWith(RUN_PREFIX) && /^[\w.-]+$/.test(name)

/** tiller.yaml `factory.run_volume_days`: a positive number; absent = `RUN_VOLUME_DAYS`. */
export function runVolumeDaysSetting(raw: unknown): number {
  if (raw === undefined || raw === null) return RUN_VOLUME_DAYS
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1)
    throw new UserError(
      `tiller.yaml factory.run_volume_days must be a number of days, at least 1, not ${JSON.stringify(raw)}`,
    )
  return raw
}

/** The named volumes of a sandbox backend, as far as cleaning them up needs. */
export interface VolumeHost {
  /** names of the volumes that begin with `prefix` */
  volumes(prefix: string): Promise<string[]>
  /** a container has the volume mounted; true also when that cannot be told */
  volumeInUse(name: string): Promise<boolean>
  /** true = it is gone */
  removeVolume(name: string): Promise<boolean>
}

/** where the uses of a sandbox's run volumes are written down: a file per volume, its mtime the last use */
const dirs = new WeakMap<Sandbox, string>()
/** uses in this process, by volume: known at once, before the file is written */
const usedAt = new Map<string, number>()
/** removals under way, by volume: true = removed */
const removing = new Map<string, Promise<boolean>>()
/** volumes this process removed and has not used since */
const gone = new Set<string>()

/** The uses of `sandbox`'s run volumes are written down under `dir` from now on. */
export function recordRunVolumeUse(sandbox: Sandbox, dir: string) {
  dirs.set(sandbox, dir)
}

async function touch(dir: string, name: string, at: number) {
  const file = join(dir, name)
  const when = new Date(at)
  await mkdir(dir, { recursive: true })
  await utimes(file, when, when).catch(async () => {
    await writeFile(file, '')
    await utimes(file, when, when)
  })
}

/**
 * Run volumes `names` are about to be mounted. Resolves once none of them is being removed;
 * true = this process removed one since its last use (what was known of it being complete no
 * longer holds).
 * Never fails: a use that cannot be written down is still a use in this process.
 */
export async function runVolumesUsed(
  sandbox: Sandbox,
  names: string[],
  now = Date.now(),
): Promise<boolean> {
  // first, and in this tick: a removal that has not begun yet sees it (`reapRunVolumes`)
  for (const name of names) usedAt.set(name, now)
  let removed = false
  for (const name of names) {
    await removing.get(name)?.catch(() => false)
    if (gone.delete(name)) removed = true
  }
  const dir = dirs.get(sandbox)
  if (dir)
    for (const name of names) if (isRunVolume(name)) await touch(dir, name, now).catch(() => {})
  return removed
}

/**
 * Remove the run volumes of `host` whose last use is more than `days` ago and that no container
 * has mounted. A volume nothing is written down about (one from before uses were written down,
 * or of another working dir on the same host) counts as used now: it goes after `days` without
 * a use from here. Returns the names removed. Never throws.
 */
export async function reapRunVolumes(o: {
  host: VolumeHost
  /** where the uses are written down (`recordRunVolumeUse`) */
  dir: string
  days?: number
  now?: number
  log?: (m: string) => void
}): Promise<string[]> {
  const now = o.now ?? Date.now()
  const keep = (o.days ?? RUN_VOLUME_DAYS) * DAY_MS
  const lastUse = (name: string) =>
    stat(join(o.dir, name)).then(
      (s) => s.mtimeMs,
      () => undefined,
    )
  const old = (at: number | undefined) => at !== undefined && now - at > keep
  const removed: string[] = []
  let names: string[]
  try {
    names = (await o.host.volumes(RUN_PREFIX)).filter(isRunVolume)
  } catch (e) {
    o.log?.(`run volumes not looked at: ${(e as Error).message}`)
    return removed
  }
  const one = async (name: string): Promise<boolean> => {
    const at = await lastUse(name)
    if (at === undefined) await touch(o.dir, name, now)
    if (!old(at) || !old(usedAt.get(name) ?? at)) return false
    if (await o.host.volumeInUse(name)) return false
    // a use while that was asked (of this process, or another one of this working dir)
    if (!old(await lastUse(name)) || !old(usedAt.get(name) ?? at)) return false
    // from here a use in this process waits for the removal (`runVolumesUsed`)
    if (!(await o.host.removeVolume(name))) return false
    usedAt.delete(name)
    gone.add(name)
    await rm(join(o.dir, name), { force: true })
    return true
  }
  for (const name of names) {
    if (removing.has(name)) continue
    const p = one(name)
    removing.set(name, p)
    try {
      if (await p) removed.push(name)
    } catch (e) {
      o.log?.(`run volume ${name} not removed: ${(e as Error).message}`)
    } finally {
      removing.delete(name)
    }
  }
  // what is written down about volumes that are gone (removed by hand)
  const there = new Set(names)
  for (const file of await readdir(o.dir).catch(() => [] as string[]))
    if (isRunVolume(file) && !there.has(file) && old(await lastUse(file)))
      await rm(join(o.dir, file), { force: true }).catch(() => {})
  if (removed.length)
    o.log?.(
      `removed ${removed.length} dependency volume(s) of single changes not used for ${o.days ?? RUN_VOLUME_DAYS} days`,
    )
  return removed
}

/** where `KubernetesSandbox` keeps named volumes: directories of the claim, under the working dir */
const CLAIM_VOLUMES = '.volumes'

/**
 * The named volumes of a Kubernetes sandbox: directories `.volumes/<name>` of the factory's
 * working dir `home` (the claim), mounted into pods by sub-path. `pods`: the pods of the
 * namespace as the API lists them; null when they cannot be listed (every volume then counts as
 * in use).
 */
export function claimVolumes(o: {
  home: string
  pods: () => Promise<unknown[] | null>
}): VolumeHost {
  const root = join(o.home, CLAIM_VOLUMES)
  type Pod = {
    spec?: Record<string, { volumeMounts?: { subPath?: string }[] }[] | undefined>
  }
  /** a volume being removed: out of the way under a name no pod can mount, then deleted */
  const GOING = '.removing-'
  return {
    async volumes(prefix) {
      const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
      // what an interrupted removal left
      for (const e of entries)
        if (e.name.startsWith(GOING))
          await rm(join(root, e.name), { recursive: true, force: true }).catch(() => {})
      return entries.filter((e) => e.isDirectory() && e.name.startsWith(prefix)).map((e) => e.name)
    },
    async volumeInUse(name) {
      const pods = await o.pods().catch(() => null)
      if (!pods) return true
      const path = `${CLAIM_VOLUMES}/${name}`
      return (pods as Pod[]).some((p) =>
        ['containers', 'initContainers'].some((kind) =>
          (p.spec?.[kind] ?? []).some((c) =>
            (c.volumeMounts ?? []).some(
              (m) => m.subPath === path || m.subPath?.startsWith(`${path}/`),
            ),
          ),
        ),
      )
    },
    async removeVolume(name) {
      if (!isRunVolume(name)) return false
      // renamed first, in one step: a half-deleted directory is never found under the volume's
      // name (its marker would say the install is complete)
      const going = join(root, `${GOING}${name}`)
      try {
        await rm(going, { recursive: true, force: true })
        await rename(join(root, name), going)
      } catch {
        return false
      }
      await rm(going, { recursive: true, force: true }).catch(() => {})
      return true
    },
  }
}

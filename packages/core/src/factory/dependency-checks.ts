import type { FactoryBase } from './base.js'
import type { AlertRow } from './dependabot.js'
import { withRegistryFacts } from './dependabot.js'
import { fileAt, unchangedSince } from './git-read.js'
import {
  lastSaidNotImported,
  notImportedEvent,
  notImportedNote,
  nowImportedEvent,
  scanImports,
} from './import-scan.js'
import { type LockfileResult, lockfileRecords, updateLockfiles } from './lockfile.js'
import { detailOf, type WorkItem, type WorkRun } from './model.js'
import { commitMessage } from './naming.js'
import { blocked, describeFacts, type RegistryFacts, taskRegistryFacts } from './registry-facts.js'
import type { TaskRepo } from './repo.js'
import {
  checkResolved,
  checksResolved,
  coverage,
  type ResolvedCheck,
  skipped,
} from './resolved-check.js'
import { type Ecosystem, readResolvedOf } from './resolved-ecosystems.js'
import { lockfileWrittenEvent } from './review.js'
import { RESOLVED } from './verify-text.js'

/*
 * What delivery checks of a change's dependencies, each a function of the factory's shared parts,
 * the task and its git: the lockfile step before verification, the version the lockfile resolves a
 * security task's package to, and whether anything imports it.
 */

/**
 * The lockfile step: run the repository's package manager on the manifests the change touched
 * (`from..head`, `from` being `Branches.diffBase`), through the registry proxy, and
 * commit the lockfile it wrote onto the task branch. Returns the head to verify, or why the
 * step failed (a verification failure: the agent fixes the manifest, the package manager's
 * error in hand).
 */
export async function lockfiles(
  base: FactoryBase,
  item: WorkItem,
  repo: TaskRepo,
  of: { run?: WorkRun },
  from: string,
  head: string,
  log: (m: string) => void,
): Promise<{ head: string } | { fail: string }> {
  let r: LockfileResult
  const records = lockfileRecords(base.items.events(item.id))
  try {
    const profile = await base.profiles.forTask(item)
    r = await updateLockfiles(
      { sandbox: base.deps.sandbox, profile, repo, records, log },
      from,
      head,
    )
  } catch (e) {
    r = { status: 'fail', note: `lockfile step failed: ${(e as Error).message.slice(0, 500)}` }
  }
  if (r.status === 'none') return { head }
  if (r.status === 'fail') {
    // what the step wrote before it failed must not ride along with the agent's next commit
    if (r.written?.length) await restoreLockfiles(repo, r.written, log)
    log('lockfile step failed')
    return { fail: r.note }
  }
  const ran = r.commands.map((c) => `\`${c}\``).join(', ')
  if (!r.files.length) {
    // kept like a write: the next delivery finds the lockfile made already
    const detail = {
      commands: r.commands,
      commit: head,
      derived: r.derived,
      base: from,
      outputs: r.outputs,
    }
    const text = `lockfile in step with the manifests (${ran})`
    base.items.say(item.id, 'state', { text, cause: 'lockfile_in_step', detail }, of.run?.id)
    return { head }
  }
  let after: string | undefined
  try {
    const naming = await base.naming(item.repo, item.base_commit)
    const subject = `Update ${r.files.join(', ')}`
    after = await repo.commitPaths(r.files, commitMessage(naming, item, subject, of.run?.seq))
  } catch (e) {
    // a lockfile the repository ignores, say: the step's failure, not the delivery's
    const why = String((e as { stderr?: unknown }).stderr || (e as Error).message)
    // nothing of the step stays behind uncommitted for the agent's next commit to take along
    await restoreLockfiles(repo, r.files, log)
    log('lockfile step failed')
    return {
      fail: `lockfile step failed: could not commit ${r.files.join(', ')}: ${why.trim().slice(0, 500)}`,
    }
  }
  if (!after) return { head }
  const lost = await notTheFactorys(base, item, repo, r.replaced, head)
  const wrote = {
    files: r.files,
    commands: r.commands,
    commit: after.slice(0, 8),
    derived: r.derived,
    base: from,
    outputs: r.outputs,
  }
  base.items.say(item.id, 'state', lockfileWrittenEvent(wrote), of.run?.id)
  if (lost.length)
    base.items.event(
      item.id,
      'factory',
      'state',
      `lockfile edits of the branch not kept: ${lost.join(', ')}. A manifest changed, so the factory made the lockfile from the base's (${from.slice(0, 8)}) and the manifests; a version only the lockfile named belongs in the manifest (an override, a resolution, a constraint)`,
      { runId: of.run?.id },
    )
  log(`lockfile: ${r.files.join(', ')} → ${after.slice(0, 8)}`)
  return { head: after }
}

/** Those of `files` that at `head` are not as the factory's lockfile step last committed them. */
async function notTheFactorys(
  base: FactoryBase,
  item: WorkItem,
  repo: TaskRepo,
  files: string[],
  head: string,
): Promise<string[]> {
  if (!files.length) return []
  const writes = base.items.events(item.id).flatMap((e) => detailOf(e, 'lockfile_written') ?? [])
  const out: string[] = []
  for (const f of files) {
    const last = writes.filter((w) => w.files.includes(f)).at(-1)
    // a commit no longer there: whose the file is cannot be told, so it is said
    const same = last && (await unchangedSince(repo, last.commit, head, [f]).catch(() => []))
    if (!same?.length) out.push(f)
  }
  return out
}

/**
 * The resolved-version check of a Dependabot task (#138, #84), after the lockfile step: the
 * version(s) the lockfile(s) at `head` resolve the package to, against the alerts' vulnerable
 * ranges and (npm) the registry facts read at the task's current base. Alerts of an ecosystem
 * or a file the check does not read are skipped. An alert whose
 * range is missing or unreadable is asked of GitHub again first; facts read at another base
 * are read again. The versions the change moved from are read at `from`, where `head` left
 * the base branch (`Branches.diffBase`), as the rest of verification measures it.
 * Undefined = not such a task. A lockfile or range that cannot be read fails the check
 * (`resolved-check.ts`); a crash of the check itself is a failure too, never a pass.
 */
export async function resolvedCheck(
  base: FactoryBase,
  item: WorkItem,
  repo: TaskRepo,
  from: string,
  head: string,
  log: (m: string) => void,
): Promise<ResolvedCheck | undefined> {
  const stored = base.items.alerts.forItem(item.id)
  if (!checksResolved(item.source, stored)) return undefined
  const covered = coverage(stored)
  if ('skip' in covered) {
    const check = skipped(covered.skip)
    log(check.lines.join('; '))
    return check
  }
  let check: ResolvedCheck
  try {
    const alerts = await alertsWithRanges(base, item, covered.ecosystem)
    // only npm has registry facts
    const facts = covered.ecosystem.id === 'npm' ? await factsAtBase(base, item, repo, log) : null
    const manifests = [...new Set(alerts.map((a) => a.manifest))].sort()
    const name = alerts[0]?.package ?? ''
    // null = not there; a file that is there and fails to read is one that cannot be read
    const at = (commit: string) => (path: string) => fileAt(repo, commit, path)
    const eco = covered.ecosystem
    const headReading = await readResolvedOf(eco, at(head), manifests, name)
    // the base as verification measures the change: where `head` left the base branch
    const baseReading = await readResolvedOf(eco, at(from), manifests, name)
    check = checkResolved({ alerts, facts, head: headReading, base: baseReading.found })
    // what the merge decision holds the lockfile changes against
    if (check.status !== 'skipped')
      check.lockfiles = [...new Set([...baseReading.read, ...headReading.read])].sort()
  } catch (e) {
    const why = (e as Error).message.replace(/\s+/g, ' ').slice(0, 300)
    const line = `resolved-version check could not run: ${why}`
    check = {
      status: 'fail',
      lines: [line],
      message: `verification failed: the resolved-version check could not run\n\n${RESOLVED}\n- ${line}`,
    }
  }
  log(`resolved-version check ${check.status}: ${check.lines.join('; ')}`)
  return check
}

/**
 * The task's alerts, each one whose stored range is missing or cannot be read asked of GitHub
 * again (and the answer kept). One that cannot be asked keeps its row as it is: the check
 * then treats it as holding every version.
 */
async function alertsWithRanges(
  base: FactoryBase,
  item: WorkItem,
  ecosystem: Ecosystem,
): Promise<AlertRow[]> {
  const alerts = base.items.alerts.forItem(item.id)
  const api = base.deps.tracker?.dependabot
  const unread = alerts.filter(
    (a) => a.vulnerable_range === null || !ecosystem.rangeReadable(a.vulnerable_range),
  )
  if (!unread.length || !api?.alert) return alerts
  for (const a of unread) {
    try {
      const now = await api.alert(item.repo, a.number)
      base.items.alerts.setRange(item.repo, item.source, now)
    } catch {
      // stays unknown: the check fails closed on it
    }
  }
  return base.items.alerts.forItem(item.id)
}

/**
 * The registry facts read at the task's current base. Facts of another base (the default
 * branch was merged in since), none read yet, or a read that may pass now, are read again as
 * before a run; facts that
 * would let a run start are kept for the next run too.
 */
async function factsAtBase(
  base: FactoryBase,
  item: WorkItem,
  repo: TaskRepo,
  log: (m: string) => void,
): Promise<RegistryFacts | null> {
  const last = base.items.registry.get(item.id)
  // read at this base: used as they are, unless the last read failed in a way that may pass
  if (last?.base === item.base_commit && last.status !== 'retry') return last.facts
  const profile = await base.profiles.forTask(item)
  const result = await taskRegistryFacts(base.deps, item, { repo, image: profile.image, log })
  const was = last
    ? ` (read at ${last.base.slice(0, 8)}, the base is ${item.base_commit.slice(0, 8)} now)`
    : ''
  base.items.event(
    item.id,
    'factory',
    'registry',
    `${describeFacts(result)}\n\nread again for the resolved-version check${was}`,
  )
  if ('facts' in result && !blocked(result.facts).length) {
    // what the run's scan found stays with the facts read again
    const notImported = last?.facts?.notImported
    if (notImported) result.facts = { ...result.facts, notImported }
    base.items.registry.set(item.id, item.base_commit, 'facts', result)
    const body = base.items.get(item.id)?.body ?? item.body
    base.items.setBody(item.id, withRegistryFacts(body, result.facts))
  }
  return 'facts' in result ? result.facts : null
}

/**
 * The import scan of a dependency task on the delivered work tree; its result goes into the
 * registry facts and, when it differs from what the timeline last said, onto the timeline. Returns
 * the pull request's note when nothing imports the package. A scan that could not run is no note
 * and changes nothing.
 */
export async function importsDelivered(
  base: FactoryBase,
  item: WorkItem,
  runId: string | undefined,
) {
  if (item.source !== 'dependabot') return undefined
  const ws = base.paths.workspaceDir(item.id)
  const scan = await scanImports(ws, base.items.alerts.forItem(item.id)).catch(() => null)
  if (!scan) return undefined
  const said = lastSaidNotImported(base.items.events(item.id), scan.package)
  if (!scan.imported && said !== true)
    base.items.say(item.id, 'registry', notImportedEvent(scan), runId)
  else if (scan.imported && said === true)
    base.items.say(item.id, 'registry', nowImportedEvent(scan), runId)
  const last = base.items.registry.get(item.id)
  if (last?.status === 'facts' && last.facts) {
    const { notImported, ...rest } = last.facts
    const facts: RegistryFacts = scan.imported ? rest : { ...rest, notImported: scan.dirs }
    if (JSON.stringify(notImported) !== JSON.stringify(facts.notImported)) {
      base.items.registry.set(item.id, last.base, 'facts', { facts })
      const body = base.items.get(item.id)?.body ?? item.body
      base.items.setBody(item.id, withRegistryFacts(body, facts))
    }
  }
  return scan.imported ? undefined : notImportedNote(scan)
}

/** Lockfiles the step wrote but that were not committed, back to what the branch has. */
async function restoreLockfiles(repo: TaskRepo, paths: string[], log: (m: string) => void) {
  await repo
    .restorePaths(paths)
    .catch((x: Error) => log(`lockfile: could not restore ${paths.join(', ')}: ${x.message}`))
}

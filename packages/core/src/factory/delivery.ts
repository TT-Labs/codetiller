import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentResult } from '../agents/agent.js'
import { configHash } from '../config/config.js'
import { UserError } from '../util/errors.js'
import { runIdFor } from '../util/ids.js'
import {
  confirmedText,
  disabledText,
  enabledAt,
  humanOffText,
  interruptedText,
  unconfirmedOff,
  unsureText,
} from './auto-merge.js'
import { type FactoryBase, PREFLIGHT_RUN, readOnlyLimitsFrom } from './base.js'
import type { AlertRow } from './dependabot.js'
import { withRegistryFacts } from './dependabot.js'
import type { FactoryDeps } from './deps.js'
import type { PrStatus } from './forge.js'
import {
  lastSaidNotImported,
  notImportedNote,
  notImportedText,
  nowImportedText,
  scanImports,
} from './import-scan.js'
import type { WorkItems } from './items.js'
import { spentOver } from './launcher.js'
import { type LockfileResult, updateLockfiles } from './lockfile.js'
import { attemptNote, issueText, prBody } from './messages.js'
import type { WorkEvent, WorkItem, WorkRun } from './model.js'
import { commitMessage, prTitle } from './naming.js'
import { REPO_FACTORY_FILE } from './preflight.js'
import { PushFailed, pushFailedText } from './push-text.js'
import { blocked, describeFacts, type RegistryFacts, registryFacts } from './registry-facts.js'
import type { TaskRepo } from './repo.js'
import {
  checkResolved,
  checksResolved,
  coverage,
  type ResolvedCheck,
  skipped,
} from './resolved-check.js'
import { type Ecosystem, readResolvedOf } from './resolved-ecosystems.js'
import {
  diffForPrompt,
  factorySection,
  findingNumbers,
  findingsAt,
  findingsMessage,
  type LockfileWrite,
  lockfileWritten,
  lockfileWrittenText,
  parseReview,
  parseRoundAnswer,
  pickFindings,
  REVIEW_DEFAULTS,
  type ReviewLevel,
  type ReviewReport,
  type ReviewSettings,
  type ReviewVerdict,
  readerHarness,
  renderReview,
  resolveReview,
  reviewVerdict,
  roundFindings,
  roundReport,
  sendsBack,
  sentFindings,
} from './review.js'
import { verifySettings } from './unstable.js'
import { bareVerdict, proof, type Verdict, type Verification, verdictOf } from './verdict.js'
import { verifyCommit } from './verify.js'
import { RESOLVED, verificationSummary } from './verify-text.js'

/** how the timeline marks a review round sent back to the agent (and how rounds are counted) */
const REVIEW_ROUND = 'second reader'
/** how the timeline marks findings a person sent (not a round: not counted, not capped) */
const SENT_BY_HAND = 'findings of the second reader sent to the agent by hand'

/** After the agent says done: verification on a clean export, the second reader, push and draft PR. */
export class Delivery {
  private readonly deps: FactoryDeps
  private readonly items: WorkItems

  constructor(private readonly base: FactoryBase) {
    this.deps = base.deps
    this.items = base.items
  }

  /**
   * After the agent says done: verify the branch head on a clean export, then push + draft PR.
   * Nothing is pushed unless verification passed; either way a human reviews next. `pushed` = the
   * PR now shows the verified head; `note` = the verification verdict in words (or why there is
   * none), `status` = the verdict itself (`none`: nothing to verify).
   */
  async deliver(
    item: WorkItem,
    /** what is being delivered: an agent run, or a factory update of the branch */
    of: { run?: WorkRun; label: string; dir: string },
    summary: string,
    log: (m: string) => void,
  ): Promise<{
    pushed: boolean
    note: string
    status: Verdict['status'] | 'none'
    reading?: string
    requeued?: boolean
    /** no pull request can be opened, and what to do instead: the task started from another branch */
    refused?: string
  }> {
    const { items, sandbox, forge } = this.deps
    const run = { id: of.run?.id }
    const dir = of.dir
    const repo = this.base.paths.repo(item.id)
    let head = await repo.head()
    if (head === item.base_commit) {
      const note = 'skipped: no changes on the branch'
      items.verified(item.id, note, null, run.id)
      return { pushed: false, note, status: 'none' }
    }
    // a merge committed with its conflict markers is not something to run tests on, let alone push
    const unresolved = await repo.markers(head)
    if (unresolved.length) {
      const note = `verification failed: conflict markers remain in ${unresolved.slice(0, 10).join(', ')}`
      items.verified(item.id, note, bareVerdict('fail', item.source), run.id)
      return { pushed: false, note, status: 'fail' }
    }
    // a manifest the change edited: the factory writes the lockfile, the agent cannot (no network)
    const locked = await this.lockfiles(item, of, head, log)
    if ('fail' in locked) {
      items.verified(item.id, locked.fail, bareVerdict('fail', item.source), run.id)
      return { pushed: false, note: locked.fail, status: 'fail' }
    }
    head = locked.head
    // a dependency task: the version the lockfile resolves the package to must be allowed
    const resolved = await this.resolvedCheck(item, head, log)
    if (resolved?.status === 'fail') {
      const note = resolved.message ?? 'verification failed: resolved version not allowed'
      items.verified(item.id, note, bareVerdict('fail', item.source), run.id)
      return { pushed: false, note, status: 'fail' }
    }
    let v: Verification
    let clearAfter: number | undefined
    try {
      const profile = await this.base.profiles.forTask(item)
      const unstable = await this.unstableFor(item)
      v = await verifyCommit(
        { sandbox, profile, repo, repoName: item.repo, log, ...(unstable ? { unstable } : {}) },
        item.base_commit,
        head,
      )
      clearAfter = unstable?.clearAfter
    } catch (e) {
      const message = `verification error: ${(e as Error).message.slice(0, 500)}`
      items.verified(item.id, message, bareVerdict('error', item.source), run.id)
      return { pushed: false, note: message, status: 'error' }
    }
    if (clearAfter !== undefined) this.countCleanRuns(item, v, clearAfter, log)
    if (resolved)
      v = {
        ...v,
        resolved: resolved.lines,
        ...(resolved.steps ? { steps: resolved.steps } : {}),
        ...(resolved.lockfiles ? { lockfiles: resolved.lockfiles } : {}),
      }
    // a security task: does the change prove its fix (the base run `verifyCommit` made, reused)
    v = { ...v, proof: proof(v, resolved, item.source) }
    await writeFile(join(dir, 'verify.log'), v.log)
    const note = verificationSummary(v, item.source)
    // the commit it speaks of: the merge decision holds it against the pull request's head
    items.verified(item.id, note, { ...verdictOf(v), head }, run.id)
    log(`verification ${v.status}`)
    const status = v.status
    if (status !== 'pass') return { pushed: false, note, status }
    // the tests pass: a second reader says what they cannot. Its word goes to the human with
    // the change, and a reader that fails is a note, not a stop. With `fix: auto` its concerns
    // go back to the agent first, a bounded number of times, before there is a pull request.
    let settings: ReviewSettings = this.deps.review ?? REVIEW_DEFAULTS
    const read = await this.reviewFor(item)
      .then((s) => {
        settings = s
        // a skipped check said nothing about the change: the reader is not told of it
        const checked = resolved && resolved.status !== 'skipped' ? resolved.lines : undefined
        return this.secondRead(item, head, log, s, checked, of.run)
      })
      .catch((e: Error) => {
        const text = `second reader failed: ${e.message.slice(0, 300)}`
        items.event(item.id, 'factory', 'review', text, run.id)
        return { text, verdict: 'error' as const, report: null, run_id: null }
      })
    const rounds = this.reviewRounds(item.id)
    if (
      read?.report &&
      sendsBack(settings, read.verdict, {
        agentRun: Boolean(of.run),
        prOpen: Boolean(items.pulls.pr(item.id)),
        rounds,
      })
    ) {
      const round = { n: rounds + 1, of: settings.max_rounds }
      const findings = findingsAt(read.report, settings.level)
      if (read.run_id) items.pulls.setSent(read.run_id, findingNumbers(read.report, findings))
      items.event(item.id, 'factory', 'message', findingsMessage(findings, { round }))
      const sent = `${sentFindings(findings)} sent to the agent (round ${round.n} of ${round.of})`
      items.event(item.id, 'factory', 'enqueued', `${REVIEW_ROUND}: ${sent}`, run.id)
      log(`second reader: ${sent}`)
      return { pushed: false, note, status, reading: read.text, requeued: true }
    }
    const reading =
      read && rounds > 0
        ? `${read.text}\n\n(${rounds} review round${rounds === 1 ? '' : 's'} with the agent before this pull request)`
        : read?.text
    // what the delivered change imports: the facts, the timeline and the pull request agree
    const importNote = await this.importsDelivered(item, run.id)
    if (!forge) return { pushed: false, note, status, reading }
    // the first PR: the branch it targets must be the one the task started from
    const opening = items.pulls.pr(item.id) ? undefined : await this.base.prTarget(item, repo, head)
    if (opening && 'refused' in opening) {
      items.event(item.id, 'factory', 'pr', `no pull request: ${opening.refused}`, run.id)
      log(`no pull request: ${opening.refused}`)
      return { pushed: false, note, status, reading, refused: opening.refused }
    }
    try {
      await this.autoMergeOff(item, run.id)
      // what tells the factory's own heads on the pull request from anyone else's later; before
      // the push: GitHub shows the new head before git returns, and a sync reading it then must
      // know it (a head recorded but never pushed is still the factory's own commit)
      items.pulls.addPush(item.id, head)
      await repo.push(forge.remoteUrl(item.repo), item.branch, await forge.gitAuth(item.repo))
      const existing = items.pulls.pr(item.id)
      if (existing) {
        items.event(item.id, 'factory', 'pr', `pushed ${of.label} to ${existing.url}`, run.id)
        // a push does not bring the branch the PR targets in: the PR is current only if the
        // task's base is where that branch was last seen (no network here; the next sync looks
        // properly)
        const seen = await this.base
          .branchHead(item.repo, this.base.branchOf(item))
          .catch(() => undefined)
        if (seen === item.base_commit) items.pulls.setState(item.id, 'current')
        return { pushed: true, note, status, reading }
      }
      // the repository's `base` as it is now (or the default branch, where the task started from
      // there): the PR keeps targeting it if `base` changes later
      const target = opening?.target
      const pr = await forge.openDraft({
        repo: item.repo,
        head: item.branch,
        ...(target ? { base: target } : {}),
        title: prTitle(await this.base.naming(item.repo, item.base_commit), item),
        body: prBody(item, summary, v, reading, this.attemptOf(item.id), importNote),
      })
      items.pulls.setPr(item.id, pr, target ?? null)
      items.event(item.id, 'factory', 'pr', `draft PR #${pr.number}: ${pr.url}`, run.id)
      log(`draft PR ${pr.url}`)
      return { pushed: true, note, status, reading }
    } catch (e) {
      // a failed push keeps git's reason whole: it is the part a human needs
      const message =
        e instanceof PushFailed
          ? pushFailedText(e, item.id)
          : `push / PR failed: ${(e as Error).message.slice(0, 500)}`
      items.event(item.id, 'factory', 'pr', message, run.id)
      return { pushed: false, note: `${note}\n\n${message}`, status, reading }
    }
  }

  /**
   * Auto-merge the factory enabled was for the commit it was enabled at (`auto-merge.ts`): before
   * another commit is pushed it is turned off, else GitHub could merge a commit no decision is
   * of. If it cannot be turned off, nothing is pushed. Also when a run is queued or starts on the
   * task (`why`): the run may push a commit, and the head is the agent's again until then.
   */
  async autoMergeOff(
    item: WorkItem,
    runId: string | undefined,
    why = 'a new commit is pushed; the new head is decided anew',
  ) {
    const { forge } = this.deps
    const pr = this.items.pulls.pr(item.id)
    const mine = pr && enabledAt(this.items.events(item.id), pr.number)
    if (!pr || !mine || !forge?.disableAutoMerge) return
    const status = await forge.status(item.repo, pr.number)
    // the factory stopped while asking, and GitHub turned it on: recorded as on before it is off
    if (!mine.confirmed && status.autoMerge === true) {
      this.items.event(item.id, 'factory', 'pr', confirmedText(pr.number, mine.head), runId)
      mine.confirmed = true
    }
    // already off on GitHub: someone turned it off (recorded, never on again for this PR), or the
    // factory stopped while asking (and whether someone turned it off is read from GitHub)
    if (status.autoMerge === false) {
      if (mine.confirmed)
        this.items.event(item.id, 'factory', 'pr', humanOffText(pr.number, mine.head), runId)
      else await this.unconfirmedOff(item, pr.number, mine, status, runId)
      return
    }
    await forge.disableAutoMerge(item.repo, pr.number)
    this.items.event(item.id, 'factory', 'pr', disabledText(pr.number, mine.head, why), runId)
  }

  /**
   * The factory asked for auto-merge at `mine.head`, no answer was recorded, and GitHub shows it
   * off. GitHub's auto-merge events since the `enabling` entry tell what happened
   * (`unconfirmedOff`): a person turned it off (recorded as a switch-off on GitHub: never on again
   * for this pull request), GitHub never turned it on (`auto-merge not confirmed`: decided again),
   * or it cannot be told (the head is left to a human rather than undo someone's switch-off).
   */
  async unconfirmedOff(
    item: WorkItem,
    number: number,
    mine: { head: string; since?: string | undefined },
    status: PrStatus,
    runId?: string,
  ): Promise<'human' | 'retry' | 'unsure'> {
    const { forge } = this.deps
    const events = forge?.autoMergeEvents
      ? await forge.autoMergeEvents(item.repo, number).catch((e: Error) => {
          this.base.log(`${item.id}: auto-merge events of PR #${number} not read: ${e.message}`)
          return undefined
        })
      : undefined
    const v = unconfirmedOff(events, mine.since, status.author)
    const text =
      v.verdict === 'human'
        ? humanOffText(number, mine.head, v.actor)
        : v.verdict === 'unsure'
          ? unsureText(number, mine.head, v.why, status.draft !== false)
          : interruptedText(number, mine.head)
    this.items.event(item.id, 'factory', 'pr', text, runId)
    if (v.verdict !== 'retry') this.base.log(`${item.id}: ${text}`)
    return v.verdict
  }

  /**
   * The lockfile step: run the repository's package manager on the manifests the change touched,
   * through the registry proxy, and commit the lockfile it wrote onto the task branch. Returns
   * the head to verify, or why the step failed (a verification failure: the agent fixes the
   * manifest, the package manager's error in hand).
   */
  private async lockfiles(
    item: WorkItem,
    of: { run?: WorkRun },
    head: string,
    log: (m: string) => void,
  ): Promise<{ head: string } | { fail: string }> {
    const repo = this.base.paths.repo(item.id)
    let r: LockfileResult
    try {
      const profile = await this.base.profiles.forTask(item)
      r = await updateLockfiles(
        { sandbox: this.deps.sandbox, profile, repo, log },
        item.base_commit,
        head,
      )
    } catch (e) {
      r = { status: 'fail', note: `lockfile step failed: ${(e as Error).message.slice(0, 500)}` }
    }
    if (r.status === 'none') return { head }
    if (r.status === 'fail') {
      // what the step wrote before it failed must not ride along with the agent's next commit
      if (r.written?.length) await this.restoreLockfiles(repo, r.written, log)
      log('lockfile step failed')
      return { fail: r.note }
    }
    const ran = r.commands.map((c) => `\`${c}\``).join(', ')
    if (!r.files.length) {
      this.items.event(
        item.id,
        'factory',
        'state',
        `lockfile in step with the manifests (${ran})`,
        of.run?.id,
      )
      return { head }
    }
    let after: string | undefined
    try {
      const naming = await this.base.naming(item.repo, item.base_commit)
      repo.author = await this.base.author()
      const subject = `Update ${r.files.join(', ')}`
      after = await repo.commitPaths(r.files, commitMessage(naming, item, subject, of.run?.seq))
    } catch (e) {
      // a lockfile the repository ignores, say: the step's failure, not the delivery's
      const why = String((e as { stderr?: unknown }).stderr || (e as Error).message)
      // nothing of the step stays behind uncommitted for the agent's next commit to take along
      await this.restoreLockfiles(repo, r.files, log)
      log('lockfile step failed')
      return {
        fail: `lockfile step failed: could not commit ${r.files.join(', ')}: ${why.trim().slice(0, 500)}`,
      }
    }
    if (!after) return { head }
    this.items.event(
      item.id,
      'factory',
      'state',
      lockfileWrittenText({ files: r.files, commands: r.commands, commit: after.slice(0, 8) }),
      of.run?.id,
    )
    log(`lockfile: ${r.files.join(', ')} → ${after.slice(0, 8)}`)
    return { head: after }
  }

  /**
   * The resolved-version check of a Dependabot task (#138, #84), after the lockfile step: the
   * version(s) the lockfile(s) at `head` resolve the package to, against the alerts' vulnerable
   * ranges and (npm) the registry facts read at the task's current base. Alerts of an ecosystem
   * or a file the check does not read are skipped. An alert whose
   * range is missing or unreadable is asked of GitHub again first; facts read at another base
   * are read again. Undefined = not such a task. A lockfile or range that cannot be read fails
   * the check (`resolved-check.ts`); a crash of the check itself is a failure too, never a pass.
   */
  private async resolvedCheck(
    item: WorkItem,
    head: string,
    log: (m: string) => void,
  ): Promise<ResolvedCheck | undefined> {
    const stored = this.items.alerts.forItem(item.id)
    if (!checksResolved(item.source, stored)) return undefined
    const covered = coverage(stored)
    if ('skip' in covered) {
      const check = skipped(covered.skip)
      log(check.lines.join('; '))
      return check
    }
    let check: ResolvedCheck
    try {
      const repo = this.base.paths.repo(item.id)
      const alerts = await this.alertsWithRanges(item, covered.ecosystem)
      // only npm has registry facts
      const facts = covered.ecosystem.id === 'npm' ? await this.factsAtBase(item, repo, log) : null
      const manifests = [...new Set(alerts.map((a) => a.manifest))].sort()
      const name = alerts[0]?.package ?? ''
      // not in the tree = not there; there but `git show` fails = cannot be read
      const at = (commit: string) => async (path: string) => {
        const listed = await repo.git(['ls-tree', '--name-only', commit, '--', path])
        return listed.trim() ? repo.git(['show', `${commit}:${path}`]) : null
      }
      const eco = covered.ecosystem
      const headReading = await readResolvedOf(eco, at(head), manifests, name)
      const baseReading = await readResolvedOf(eco, at(item.base_commit), manifests, name)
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
  private async alertsWithRanges(item: WorkItem, ecosystem: Ecosystem): Promise<AlertRow[]> {
    const alerts = this.items.alerts.forItem(item.id)
    const api = this.deps.tracker?.dependabot
    const unread = alerts.filter(
      (a) => a.vulnerable_range === null || !ecosystem.rangeReadable(a.vulnerable_range),
    )
    if (!unread.length || !api?.alert) return alerts
    for (const a of unread) {
      try {
        const now = await api.alert(item.repo, a.number)
        this.items.alerts.setRange(item.repo, item.source, now)
      } catch {
        // stays unknown: the check fails closed on it
      }
    }
    return this.items.alerts.forItem(item.id)
  }

  /**
   * The registry facts read at the task's current base. Facts of another base (the default
   * branch was merged in since), none read yet, or a read that may pass now, are read again as
   * before a run; facts that
   * would let a run start are kept for the next run too.
   */
  private async factsAtBase(
    item: WorkItem,
    repo: TaskRepo,
    log: (m: string) => void,
  ): Promise<RegistryFacts | null> {
    const last = this.items.registry.get(item.id)
    // read at this base: used as they are, unless the last read failed in a way that may pass
    if (last?.base === item.base_commit && last.status !== 'retry') return last.facts
    const profile = await this.base.profiles.forTask(item)
    const api = this.deps.tracker?.dependabot
    const alert = api?.alert?.bind(api)
    const result = await registryFacts(
      {
        sandbox: this.deps.sandbox,
        image: profile.image,
        read: (path) => repo.git(['show', `${item.base_commit}:${path}`]).catch(() => null),
        alert: alert && ((n) => alert(item.repo, n)),
        refreshed: (a) => this.items.alerts.setRange(item.repo, item.source, a),
        log,
      },
      this.items.alerts.forItem(item.id),
    )
    const was = last
      ? ` (read at ${last.base.slice(0, 8)}, the base is ${item.base_commit.slice(0, 8)} now)`
      : ''
    this.items.event(
      item.id,
      'factory',
      'registry',
      `${describeFacts(result)}\n\nread again for the resolved-version check${was}`,
    )
    if ('facts' in result && !blocked(result.facts).length) {
      // what the run's scan found stays with the facts read again
      const notImported = last?.facts?.notImported
      if (notImported) result.facts = { ...result.facts, notImported }
      this.items.registry.set(item.id, item.base_commit, 'facts', result)
      const body = this.items.get(item.id)?.body ?? item.body
      this.items.setBody(item.id, withRegistryFacts(body, result.facts))
    }
    return 'facts' in result ? result.facts : null
  }

  /**
   * The import scan of a dependency task on the delivered work tree; its result goes into the
   * registry facts and, when it differs from what the timeline last said, onto the timeline. Returns
   * the pull request's note when nothing imports the package. A scan that could not run is no note
   * and changes nothing.
   */
  private async importsDelivered(item: WorkItem, runId: string | undefined) {
    if (item.source !== 'dependabot') return undefined
    const ws = this.base.paths.workspaceDir(item.id)
    const scan = await scanImports(ws, this.items.alerts.forItem(item.id)).catch(() => null)
    if (!scan) return undefined
    const said = lastSaidNotImported(this.items.events(item.id), scan.package)
    if (!scan.imported && said !== true)
      this.items.event(item.id, 'factory', 'registry', notImportedText(scan), runId)
    else if (scan.imported && said === true)
      this.items.event(item.id, 'factory', 'registry', nowImportedText(scan), runId)
    const last = this.items.registry.get(item.id)
    if (last?.status === 'facts' && last.facts) {
      const { notImported, ...rest } = last.facts
      const facts: RegistryFacts = scan.imported ? rest : { ...rest, notImported: scan.dirs }
      if (JSON.stringify(notImported) !== JSON.stringify(facts.notImported)) {
        this.items.registry.set(item.id, last.base, 'facts', { facts })
        const body = this.items.get(item.id)?.body ?? item.body
        this.items.setBody(item.id, withRegistryFacts(body, facts))
      }
    }
    return scan.imported ? undefined : notImportedNote(scan)
  }

  /** Lockfiles the step wrote but that were not committed, back to what the branch has. */
  private async restoreLockfiles(repo: TaskRepo, paths: string[], log: (m: string) => void) {
    await repo
      .restorePaths(paths)
      .catch((x: Error) => log(`lockfile: could not restore ${paths.join(', ')}: ${x.message}`))
  }

  /**
   * Second reader: a read-only agent reads the verified change against the task and
   * says what tests cannot: code that works on the checks instead of the behaviour, and what a
   * maintainer would not merge although the tests pass. Returns its word for the timeline and
   * the PR; undefined when it is off. A head already read is not read again. A run that answered
   * findings sent to the agent from the last reading, on an open pull request, is read as a round
   * (see {@link roundOf}); every other reading reads the whole change.
   */
  private async secondRead(
    item: WorkItem,
    head: string,
    log: (m: string) => void,
    settings: ReviewSettings,
    /** the resolved-version check's result at `head`, when there was one */
    resolved?: string[],
    /** the agent run whose change is read; undefined = a change of the factory's */
    run?: WorkRun,
  ): Promise<
    | { text: string; verdict: ReviewVerdict; report: ReviewReport | null; run_id: string | null }
    | undefined
  > {
    if (!settings.enabled) return undefined
    const { items } = this.deps
    if (!this.deps.env) {
      // switched on but not possible here: said on the timeline and, as the reading, on the PR
      const text = 'second reader skipped: this process has no model credentials to run it'
      items.event(item.id, 'factory', 'review', text)
      log(text)
      return { text, verdict: 'error', report: null, run_id: null }
    }
    const last = items.pulls.review(item.id)
    if (last?.head === head && last.report)
      return {
        text: renderReview(last.report),
        verdict: last.verdict,
        report: last.report,
        run_id: last.run_id,
      }
    const round = await this.roundOf(item, run, head)
    const result = await this.readChange(item, round?.from ?? item.base_commit, head, {
      model: settings.model,
      resolved,
      ...(round ? { round } : {}),
    })
    if (result.retried) {
      items.event(item.id, 'factory', 'review', result.retried.text, result.retried.run_id)
      log(result.retried.text)
    }
    items.pulls.addReview({ item_id: item.id, head, ...result.stored })
    items.event(item.id, 'factory', 'review', result.text, result.stored.run_id)
    log(`second reader${round ? ' (round)' : ''}: ${result.stored.verdict}`)
    return {
      text: result.text,
      verdict: result.stored.verdict,
      report: result.report,
      run_id: result.stored.run_id,
    }
  }

  /**
   * Is the change of `run` read as a round: only what it changed since the last reading, against
   * the findings sent from that reading? Only while a pull request is open (every reading before
   * it reads the whole change), only for an agent run queued by findings sent to it and nothing
   * else (no human message, PR comment, CI failure, base update or retry in between), and only
   * when the last reading recorded what was sent, read a commit before this head and is its
   * ancestor. undefined = read in full.
   */
  private async roundOf(
    item: WorkItem,
    run: WorkRun | undefined,
    head: string,
  ): Promise<{ from: string; previous: ReviewReport; sent: number[] } | undefined> {
    if (!run || !this.items.pulls.pr(item.id)) return undefined
    const previous = this.items.pulls.review(item.id)
    if (!previous?.report || !previous.sent?.length || previous.head === head) return undefined
    if (!answersSentFindings(this.items.events(item.id), run.id)) return undefined
    const repo = this.base.paths.repo(item.id)
    const ancestor = await repo
      .git(['merge-base', '--is-ancestor', previous.head, head])
      .then(() => true)
      .catch(() => false)
    if (!ancestor) return undefined
    return { from: previous.head, previous: previous.report, sent: previous.sent }
  }

  /**
   * The second reader's settings for a task: the repository's `.factory/factory.yaml` at the
   * task's base commit (from git, never the agent's workspace) over tiller.yaml.
   */
  private attemptOf(id: string): string | undefined {
    const { items } = this.base
    const group = items.attempts(id).map((a) => ({
      id: a.item_id,
      position: a.position,
      model: items.model(a.item_id) ?? null,
      pr: items.pulls.pr(a.item_id)?.number ?? null,
    }))
    return attemptNote(id, group)
  }

  /**
   * The repository's known-unstable tests for a task's verification, and `verify.unstable` of
   * its `.factory/factory.yaml` at the task's base commit (from git, never the workspace), with
   * `verify.unstable_clear_after` of the same file.
   * undefined = none known. The file is read and checked first: an invalid `verify` section is an
   * error of the verification also when no unstable test is known.
   */
  private async unstableFor(item: WorkItem) {
    const file = (await this.base.paths.repo(item.id).files(item.base_commit, '.factory')).find(
      (f) => f.path === REPO_FACTORY_FILE,
    )
    const settings = verifySettings(file?.text)
    const tests = this.items.repos.unstable(item.repo)
    if (!tests.length) return undefined
    return {
      tests: tests.map((t) => ({ suite: t.suite, id: t.test_id })),
      mode: settings.unstable,
      clearAfter: settings.unstable_clear_after,
    }
  }

  /**
   * The repository's unstable tests as this verification saw them: one that passed at the base
   * commit and with the change counts a clean run, once per task and base commit (and is taken
   * off the list at `clearAfter`),
   * one that failed and passed when run once more starts counting again.
   */
  private countCleanRuns(
    item: WorkItem,
    v: Verification,
    clearAfter: number,
    log: (m: string) => void,
  ) {
    const differ = (v.unstable ?? []).filter((u) => u.runs === 2 && u.failed === 1)
    const cleared = this.items.repos.recordCleanRuns(
      item.repo,
      { task: item.id, base: item.base_commit },
      { clean: v.clean ?? [], differ },
      clearAfter,
    )
    for (const t of cleared)
      log(
        `verify: ${t.suite === 'main' ? '' : `${t.suite}: `}${t.id} no longer listed as unstable (${clearAfter} clean runs)`,
      )
  }

  private async reviewFor(item: WorkItem): Promise<ReviewSettings> {
    const factory = this.deps.review ?? REVIEW_DEFAULTS
    const repo = this.base.paths.repo(item.id)
    if (!(await repo.exists())) return factory
    const file = (await repo.files(item.base_commit, '.factory')).find(
      (f) => f.path === REPO_FACTORY_FILE,
    )
    return resolveReview(factory, file?.text)
  }

  /**
   * Findings of the task's latest reading a person chose to send to the agent (`which`: by
   * number, concerns first, or `all`, `concerns`, `notes`), as the agent's message and the
   * timeline's line; `Factory.sendReview` queues them. Refused: no findings; `reading` (the run id
   * of the reading the person saw) is not the latest; the reading is of another commit than the
   * branch's `head` (the agent committed after it, and may have worked on them already).
   */
  findingsToSend(
    id: string,
    which: 'all' | ReviewLevel | number[],
    opts: { reading: string; head: string; person?: string },
  ): { message: string; note: string; reading: string; sent: number[] } {
    const reading = this.items.pulls.review(id)
    if (!reading?.report?.findings.length)
      throw new UserError('the second reader has no findings on this task')
    if (opts.reading !== reading.run_id)
      throw new UserError(
        'the second reader has read the change again since: look at its new reading',
      )
    if (reading.head !== opts.head)
      throw new UserError(
        `the second reader read ${reading.head.slice(0, 7)}, the branch is at ${opts.head.slice(0, 7)} since: its findings may be worked on already`,
      )
    const findings = pickFindings(reading.report, which)
    return {
      message: findingsMessage(findings, { person: opts.person }),
      note: `${SENT_BY_HAND}: ${sentFindings(findings)}`,
      reading: reading.run_id,
      sent: findingNumbers(reading.report, findings),
    }
  }

  /** Review rounds that already went back to the agent for this task. */
  reviewRounds(id: string): number {
    return this.items
      .events(id)
      .filter(
        (e) => e.actor === 'factory' && e.kind === 'enqueued' && e.text?.startsWith(REVIEW_ROUND),
      ).length
  }

  /**
   * One reading of `base..head` of a task's repo, on a clean read-only export of `head`. Used
   * after verification, and on its own to try the reader on a change of the past. With `round`,
   * `base` is the head the previous reading read: the reader gets only that round's change and the
   * findings sent from that reading, and says for each whether it is resolved; the report is
   * what stays open ({@link roundReport}).
   */
  async readChange(
    item: WorkItem,
    base: string,
    head: string,
    /**
     * `messages: false`: the task text alone, without what the human said later (for trying the
     * reader on a past state); `model`: read with this model in place of the task's;
     * `resolved`: the resolved-version check's result at `head`
     */
    opts: {
      messages?: boolean
      model?: string
      resolved?: string[]
      round?: { previous: ReviewReport; sent: number[] }
    } = {},
  ) {
    const { round } = opts
    const template = round ? 'review-round.md' : 'review.md'
    this.base.launcher.modelEnv()
    const { items } = this.deps
    const profile = await this.base.profiles.forTask(item)
    // a reader with a model of its own runs with that model's limits
    const config = await this.base.configFor(item, opts.model)
    // ...on that model's harness: an OpenCode task read by an Anthropic model reads on Claude Code
    const harness = readerHarness(opts.model, config.harness, this.deps.localModels)
    const read = { ...config, harness, limits: { ...config.limits, ...PREFLIGHT_RUN } }
    const repo = this.base.paths.repo(item.id)
    const said =
      opts.messages === false
        ? []
        : items
            .events(item.id)
            .filter((e) => e.kind === 'message' && e.actor === 'human')
            .map((e) => e.text ?? '')
    const issue = issueText(item, said)
    const diff = await repo.diff(base, head)
    const factory = factorySection({
      written: await this.lockfilesWritten(item.id, repo, base, head),
      resolved: opts.resolved,
    })
    // `{{from}}` (more than once in the template) before the task and the findings are put in
    const text = (await this.base.paths.prompt(template))
      .replaceAll('{{from}}', () => base.slice(0, 7))
      .replace('{{issue}}', () => issue)
      .replace('{{factory}}', () => factory)
      .replace('{{findings}}', () => (round ? roundFindings(round.previous, round.sent) : ''))
      .replace('{{diff}}', () => diffForPrompt(diff))
    const readOnce = async () => {
      const runId = runIdFor(`${item.id}-review`)
      const dir = await items.store.runDir(runId)
      await writeFile(join(dir, 'diff.patch'), diff)
      const tree = await repo.exportTree(head)
      const { agent, record } = await this.base.launcher.launch(item, {
        id: runId,
        dir,
        kind: 'review',
        seq: null,
        head,
        label: `${item.id} review`,
        config: read,
        limitsFrom: readOnlyLimitsFrom(this.base.limitsFrom(config.model, config)),
        configId: configHash(read, text, ''),
        skills: [],
        image: profile.image,
        workspace: tree,
        template,
        prompt: text,
        context: '',
        resumed: null,
        messages: [],
        cleanup: () => rm(tree, { recursive: true, force: true }),
      })
      await record({ signal: null, commit: null, verification: null })
      return { runId, agent }
    }
    let report: ReviewReport | null = null
    let verdict: ReviewVerdict = 'error'
    let word = ''
    /** why the first report was read once more, and that first reading's run; null = it was not */
    let retried: { text: string; run_id: string } | null = null
    const agents: AgentResult[] = []
    let runId = ''
    // A report that does not parse (cut off, malformed JSON) is a fault of the model's output:
    // the change is read once more before the reading counts as failed.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const run = await readOnce()
      agents.push(run.agent)
      runId = run.runId
      if (run.agent.exit !== 'ok') {
        verdict = 'error'
        word = `second reader failed: agent ${run.agent.exit}`
        break
      }
      try {
        report = round
          ? roundReport(round.previous, round.sent, parseRoundAnswer(run.agent.finalText), base)
          : parseReview(run.agent.finalText)
        verdict = reviewVerdict(report)
        word = renderReview(report)
        break
      } catch (e) {
        verdict = 'error'
        const why = (e as Error).message.replace(/\s+/g, ' ').slice(0, 300)
        word = `second reader failed: ${why}`
        if (attempt === 1)
          retried = {
            text: `second reader's report could not be read: ${why}; reading once more`,
            run_id: runId,
          }
      }
    }
    return {
      text: word,
      report,
      retried,
      stored: {
        run_id: runId,
        verdict,
        report,
        scope: round ? ('round' as const) : ('full' as const),
        ...spentOver(agents),
      },
    }
  }

  /**
   * The lockfiles the factory's lockfile step committed in `base..head`, as the timeline names
   * them: those of an earlier round too (a later step finds the lockfile in step and writes
   * nothing), none of a commit that is no longer on the branch.
   */
  private async lockfilesWritten(
    id: string,
    repo: TaskRepo,
    base: string,
    head: string,
  ): Promise<LockfileWrite[]> {
    const written = this.items
      .events(id)
      .filter((e) => e.actor === 'factory' && e.kind === 'state')
      .flatMap((e) => lockfileWritten(e.text ?? '') ?? [])
    if (!written.length) return []
    const commits = (await repo.git(['rev-list', `${base}..${head}`])).split('\n').filter(Boolean)
    return written.filter((w) => commits.some((c) => c.startsWith(w.commit)))
  }

  /** Tell the PR what a run did. A failed comment is a timeline note, never a failed run. */
  async reply(item: WorkItem, number: number, body: string, runId: string | undefined) {
    try {
      await this.deps.forge?.comment(item.repo, number, body)
    } catch (e) {
      const message = `PR comment failed: ${(e as Error).message.slice(0, 300)}`
      this.items.event(item.id, 'factory', 'pr', message, runId)
    }
  }
}

/**
 * Was the write run `runId` queued by findings sent to the agent (by a person, or by the factory's
 * automatic round) and by nothing else? Between the run before it and this run: at least one
 * `enqueued` entry, each of them findings being sent, and no message to the agent but the findings
 * themselves (one per sending). A run with no `enqueued` entry since the one before (a retry) was
 * not.
 */
export function answersSentFindings(events: WorkEvent[], runId: string): boolean {
  const started = events.find((e) => e.kind === 'run_started' && e.run_id === runId)
  if (!started) return false
  const before = events.findLast((e) => e.kind === 'run_started' && e.id < started.id)
  const between = events.filter((e) => e.id < started.id && (!before || e.id > before.id))
  const queued = between.filter((e) => e.kind === 'enqueued')
  const sent = (e: WorkEvent) =>
    (e.actor === 'human' && Boolean(e.text?.startsWith(SENT_BY_HAND))) ||
    (e.actor === 'factory' && Boolean(e.text?.startsWith(REVIEW_ROUND)))
  const messages = between.filter((e) => e.kind === 'message')
  return queued.length > 0 && queued.every(sent) && messages.length === queued.length
}

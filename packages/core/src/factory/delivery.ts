import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { configHash } from '../config/config.js'
import { runIdFor } from '../util/ids.js'
import { git } from '../workspace/git.js'
import { type FactoryBase, PREFLIGHT_RUN, readOnlyLimitsFrom } from './base.js'
import type { FactoryDeps } from './deps.js'
import type { WorkItems } from './items.js'
import { type LockfileResult, updateLockfiles } from './lockfile.js'
import { attemptNote, issueText, prBody } from './messages.js'
import type { WorkItem, WorkRun } from './model.js'
import { commitMessage, prTitle } from './naming.js'
import { REPO_FACTORY_FILE } from './preflight.js'
import { PushFailed, pushFailedText } from './push-text.js'
import { resolvedAt } from './registry-facts.js'
import type { TaskRepo } from './repo.js'
import { checkResolved, checksResolved, type ResolvedCheck } from './resolved-check.js'
import {
  concernsMessage,
  diffForPrompt,
  parseReview,
  REVIEW_DEFAULTS,
  type ReviewReport,
  type ReviewSettings,
  type ReviewVerdict,
  renderReview,
  resolveReview,
  reviewVerdict,
  sendsBack,
} from './review.js'
import { bareVerdict, type Verdict, type Verification, verdictOf } from './verdict.js'
import { verifyCommit } from './verify.js'
import { verificationSummary } from './verify-text.js'

/** how the timeline marks a review round sent back to the agent (and how rounds are counted) */
const REVIEW_ROUND = 'second reader'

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
      items.verified(item.id, note, bareVerdict('fail'), run.id)
      return { pushed: false, note, status: 'fail' }
    }
    // a manifest the change edited: the factory writes the lockfile, the agent cannot (no network)
    const locked = await this.lockfiles(item, of, head, log)
    if ('fail' in locked) {
      items.verified(item.id, locked.fail, bareVerdict('fail'), run.id)
      return { pushed: false, note: locked.fail, status: 'fail' }
    }
    head = locked.head
    // a dependency task: the version the lockfile resolves the package to must be allowed
    const resolved = await this.resolvedCheck(item, head, log)
    if (resolved?.status === 'fail') {
      const note = resolved.message ?? 'verification failed: resolved version not allowed'
      items.verified(item.id, note, bareVerdict('fail'), run.id)
      return { pushed: false, note, status: 'fail' }
    }
    let v: Verification
    try {
      const profile = await this.base.profiles.forTask(item)
      v = await verifyCommit(
        { sandbox, profile, repo, repoName: item.repo, log },
        item.base_commit,
        head,
      )
    } catch (e) {
      const message = `verification error: ${(e as Error).message.slice(0, 500)}`
      items.verified(item.id, message, bareVerdict('error'), run.id)
      return { pushed: false, note: message, status: 'error' }
    }
    if (resolved) v = { ...v, resolved: resolved.lines }
    await writeFile(join(dir, 'verify.log'), v.log)
    const note = verificationSummary(v)
    items.verified(item.id, note, verdictOf(v), run.id)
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
        return this.secondRead(item, head, log, s)
      })
      .catch((e: Error) => {
        const text = `second reader failed: ${e.message.slice(0, 300)}`
        items.event(item.id, 'factory', 'review', text, run.id)
        return { text, verdict: 'error' as const, report: null }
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
      const round = rounds + 1
      items.event(
        item.id,
        'factory',
        'message',
        concernsMessage(read.report, round, settings.max_rounds),
      )
      items.event(
        item.id,
        'factory',
        'enqueued',
        `${REVIEW_ROUND}: concerns sent to the agent (round ${round} of ${settings.max_rounds})`,
        run.id,
      )
      log(`second reader: concerns sent back (round ${round} of ${settings.max_rounds})`)
      return { pushed: false, note, status, reading: read.text, requeued: true }
    }
    const reading =
      read && rounds > 0
        ? `${read.text}\n\n(${rounds} review round${rounds === 1 ? '' : 's'} with the agent before this pull request)`
        : read?.text
    if (!forge) return { pushed: false, note, status, reading }
    try {
      await repo.push(forge.remoteUrl(item.repo), item.branch, await forge.gitAuth(item.repo))
      const existing = items.pulls.pr(item.id)
      if (existing) {
        items.event(item.id, 'factory', 'pr', `pushed ${of.label} to ${existing.url}`, run.id)
        // a push does not bring the default branch in: the PR is current only if the task's base
        // is where that branch was last seen (no network here; the next sync looks properly)
        const seen = await git(
          this.deps.workspaces.repoCache(item.repo),
          'rev-parse',
          '--verify',
          'origin/HEAD^{commit}',
        ).then(
          (out) => out.trim(),
          () => undefined,
        )
        if (seen === item.base_commit) items.pulls.setState(item.id, 'current')
        return { pushed: true, note, status, reading }
      }
      const pr = await forge.openDraft({
        repo: item.repo,
        head: item.branch,
        title: prTitle(await this.base.naming(item.repo, item.base_commit), item),
        body: prBody(item, summary, v, reading, this.attemptOf(item.id)),
      })
      items.pulls.setPr(item.id, pr)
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
      `lockfile written by the factory through the registry proxy: ${r.files.join(', ')} (${ran}) → ${after.slice(0, 8)}`,
      of.run?.id,
    )
    log(`lockfile: ${r.files.join(', ')} → ${after.slice(0, 8)}`)
    return { head: after }
  }

  /**
   * The resolved-version check of a Dependabot task of npm alerts (#138), after the lockfile
   * step: the version(s) the lockfile(s) at `head` resolve the package to, against the alerts'
   * vulnerable ranges and the registry facts recorded for the task. Undefined = not such a task.
   * Something that goes wrong while reading is a skipped check, never a failed delivery.
   */
  private async resolvedCheck(
    item: WorkItem,
    head: string,
    log: (m: string) => void,
  ): Promise<ResolvedCheck | undefined> {
    const alerts = this.items.alerts.forItem(item.id)
    if (!checksResolved(item.source, alerts)) return undefined
    let check: ResolvedCheck
    try {
      const repo = this.base.paths.repo(item.id)
      const facts = this.items.registry.get(item.id)?.facts ?? null
      const manifests = [...new Set(alerts.map((a) => a.manifest))].sort()
      const found = await resolvedAt(
        (path) => repo.git(['show', `${head}:${path}`]).catch(() => null),
        manifests,
        alerts[0]?.package ?? '',
      )
      check = checkResolved(alerts, facts, found)
    } catch (e) {
      check = {
        status: 'skipped',
        lines: [
          `resolved-version check skipped: ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 300)}`,
        ],
      }
    }
    log(`resolved-version check ${check.status}: ${check.lines.join('; ')}`)
    return check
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
   * the PR; undefined when it is off. A head already read is not read again.
   */
  private async secondRead(
    item: WorkItem,
    head: string,
    log: (m: string) => void,
    settings: ReviewSettings,
  ): Promise<{ text: string; verdict: ReviewVerdict; report: ReviewReport | null } | undefined> {
    const env = this.deps.env
    if (!settings.enabled || !env) return undefined
    const { items } = this.deps
    const last = items.pulls.review(item.id)
    if (last?.head === head && last.report)
      return { text: renderReview(last.report), verdict: last.verdict, report: last.report }
    const result = await this.readChange(item, item.base_commit, head, { model: settings.model })
    items.pulls.addReview({ item_id: item.id, head, ...result.stored })
    items.event(item.id, 'factory', 'review', result.text, result.stored.run_id)
    log(`second reader: ${result.stored.verdict}`)
    return { text: result.text, verdict: result.stored.verdict, report: result.report }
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

  private async reviewFor(item: WorkItem): Promise<ReviewSettings> {
    const factory = this.deps.review ?? REVIEW_DEFAULTS
    const repo = this.base.paths.repo(item.id)
    if (!(await repo.exists())) return factory
    const file = (await repo.files(item.base_commit, '.factory')).find(
      (f) => f.path === REPO_FACTORY_FILE,
    )
    return resolveReview(factory, file?.text)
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
   * after verification, and on its own to try the reader on a change of the past.
   */
  async readChange(
    item: WorkItem,
    base: string,
    head: string,
    /**
     * `messages: false`: the task text alone, without what the human said later (for trying the
     * reader on a past state); `model`: read with this model in place of the task's
     */
    opts: { messages?: boolean; model?: string } = {},
  ) {
    this.base.launcher.modelEnv()
    const { items } = this.deps
    const profile = await this.base.profiles.forTask(item)
    // a reader with a model of its own runs with that model's limits
    const config = await this.base.configFor(item, opts.model)
    const read = { ...config, limits: { ...config.limits, ...PREFLIGHT_RUN } }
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
    const text = (await this.base.paths.prompt('review.md'))
      .replace('{{issue}}', () => issue)
      .replace('{{diff}}', () => diffForPrompt(diff))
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
      limitsFrom: readOnlyLimitsFrom(this.base.limitsFrom(config.model)),
      configId: configHash(read, text, ''),
      skills: [],
      image: profile.image,
      workspace: tree,
      template: 'review.md',
      prompt: text,
      context: '',
      resumed: null,
      messages: [],
      cleanup: () => rm(tree, { recursive: true, force: true }),
    })
    let report: ReviewReport | null = null
    let verdict: ReviewVerdict
    let word: string
    try {
      if (agent.exit !== 'ok') throw new Error(`agent ${agent.exit}`)
      report = parseReview(agent.finalText)
      verdict = reviewVerdict(report)
      word = renderReview(report)
    } catch (e) {
      verdict = 'error'
      word = `second reader failed: ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 300)}`
    }
    await record({ signal: null, commit: null, verification: null })
    return {
      text: word,
      report,
      stored: {
        run_id: runId,
        verdict,
        report,
        cost_usd: agent.cost_usd,
        turns: agent.turns ?? null,
        duration_s: agent.duration_s,
      },
    }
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

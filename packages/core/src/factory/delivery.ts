import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentResult } from '../agents/agent.js'
import { configHash } from '../config/config.js'
import { type DepsMount, ensureDeps } from '../sandbox/deps.js'
import { UserError } from '../util/errors.js'
import { runIdFor } from '../util/ids.js'
import {
  confirmedEvent,
  disabledEvent,
  enabledAt,
  humanOffEvent,
  interruptedEvent,
  unconfirmedOff,
  unsureEvent,
} from './auto-merge.js'
import { type FactoryBase, PREFLIGHT_RUN, readOnlyLimitsFrom } from './base.js'
import type { AlertRow } from './dependabot.js'
import { withRegistryFacts } from './dependabot.js'
import type { FactoryDeps } from './deps.js'
import {
  notRerunText,
  openProven,
  type ProvenRules,
  provenSection,
  provenTests,
  type Rechecked,
  recheckedText,
  recheckProofs,
  refusalText,
  toRecheck,
} from './fix-round.js'
import type { PrStatus } from './forge.js'
import { forgeSafe } from './forge-text.js'
import {
  lastSaidNotImported,
  notImportedEvent,
  notImportedNote,
  nowImportedEvent,
  scanImports,
} from './import-scan.js'
import type { WorkItems } from './items.js'
import { spentOver } from './launcher.js'
import { type LockfileResult, updateLockfiles } from './lockfile.js'
import { readManifest } from './manifest.js'
import { attemptNote, issueText, prBody } from './messages.js'
import type { EventCause, WorkEvent, WorkItem, WorkRun } from './model.js'
import { commitMessage, prTitle } from './naming.js'
import { REPO_FACTORY_FILE } from './preflight.js'
import { type ProofFile, type ProofResult, proveFindings, takeProofFiles } from './proof.js'
import { PushFailed, pushFailedText } from './push-text.js'
import { rateLimited } from './rate-limit.js'
import { blocked, describeFacts, type RegistryFacts, registryFacts } from './registry-facts.js'
import type { TaskRepo } from './repo.js'
import type { RereadCandidate, RereadResult } from './reread.js'
import {
  checkResolved,
  checksResolved,
  coverage,
  type ResolvedCheck,
  skipped,
} from './resolved-check.js'
import { type Ecosystem, readResolvedOf } from './resolved-ecosystems.js'
import {
  afterPrCapPerReading,
  afterPrUnknownCost,
  type Classify,
  classified,
  combinedVerdict,
  deepDiffForPrompt,
  deepMaxDiff,
  deepModel,
  deepPaths,
  deepPathsText,
  diffForPrompt,
  factorySection,
  findingIds,
  findingsMessage,
  guardedPathsJson,
  type LockfileWrite,
  lockfileWritten,
  lockfileWrittenText,
  MAX_DIFF_CHARS,
  operatorReview,
  type ProofMark,
  type ProvenTest,
  parseRefusals,
  parseReview,
  parseRoundAnswer,
  pickFindings,
  placeIds,
  proves,
  provesAfterFix,
  provesEveryHead,
  proveTimeout,
  REVIEW_DEFAULTS,
  type Reader,
  type ReviewFinding,
  type ReviewLevel,
  type ReviewReport,
  type ReviewSettings,
  type ReviewVerdict,
  readerHarness,
  readerName,
  renderReview,
  reopensOnFailedRerun,
  resolveReview,
  reviewVerdict,
  roundCost,
  roundFindings,
  roundReport,
  sendsDeep,
  sentFindings,
  sentFindingsList,
} from './review.js'
import {
  answeredOutcome,
  type Candidate,
  countsNow,
  expectedRoundCost,
  loopSection,
  nextRound,
  parseFindingAnswers,
  raisedIn,
  reopenedText,
  rowsOf,
  stopText,
  toReopen,
} from './review-loop.js'
import { verifySettings } from './unstable.js'
import { bareVerdict, proof, type Verdict, type Verification, verdictOf } from './verdict.js'
import { verifyCommit } from './verify.js'
import { RESOLVED, verificationSummary } from './verify-text.js'

/** how one reading of a change is made: see {@link Delivery.readChange} */
export interface ReadChangeOptions {
  messages?: boolean
  /** only the human messages said before this instant (ISO): the task as a reading of then saw it */
  saidBefore?: string
  /**
   * the second reader: how it tells a concern from a note, and with which prompt; default the
   * task's `review.classify` (the repository's `.factory/factory.yaml` over tiller.yaml)
   */
  classify?: Classify
  model?: string
  resolved?: string[]
  reader?: Reader
  paths?: string[]
  /** the deep reader: `review.deep_max_diff_chars` (default `MAX_DIFF_CHARS`) */
  maxDiff?: number
  /**
   * the second reader only: read as a round, `base` being the head the previous reading read,
   * against the findings (`sent`, their ids) sent from it
   */
  round?: { previous: ReviewReport; sent: number[] }
  /**
   * the reading is recorded on the task: its findings get the task's finding ids
   * (`finding-ids.ts`), which its proofs name them by. Otherwise they are numbered by their place,
   * for that reading alone.
   */
  record?: boolean
  /**
   * the git of the change, when it is not the task's own: a replay's throwaway clone
   * (`followup-replay.ts`), whose heads the task's git does not have
   */
  repo?: TaskRepo
  /**
   * the reader may back its findings with tests (`review.deep_prove`, `review.prove`): it reads on
   * a writable throwaway export of `head`, with a shell and the dependencies mounted read-only,
   * and the factory runs the test files its findings name (`factory/proof.ts`). A round reading
   * never proves.
   */
  prove?: boolean
  /**
   * Is the review loop's budget spent once `extra` more (USD, what this reading has cost so far)
   * is counted ({@link Delivery.budgetCheck})? Asked before a report that does not parse is read
   * once more: when it is, the reading is not tried again. Absent = no cap.
   */
  budgetSpent?: (extra: number) => boolean
  /**
   * `review.after_pr_cap_per_reading`: why `review.after_pr_budget_usd` is spent once `extra` more
   * (USD, what this reading has cost so far; null = a try without a recorded cost, which counts
   * `review.after_pr_unknown_cost_usd`) is counted; undefined = it is not. Asked before a report
   * that does not parse is read once more: when it is spent, the reading is not tried again.
   * Absent = no such check.
   */
  afterPrCap?: (extra: number | null) => string | undefined
}

/** What a proving reading's tests showed, and the files they were (as taken from its export). */
export interface ReadingProofs {
  results: ProofResult[]
  files: ProofFile[]
}

/** What a delivery did: see {@link Delivery.deliver}. */
export interface Delivered {
  pushed: boolean
  note: string
  status: Verdict['status'] | 'none'
  reading?: string
  requeued?: boolean
  /** no pull request can be opened, and what to do instead: the task started from another branch */
  refused?: string
}

/** `{ [key]: value }`, or nothing when the value is undefined */
const optional = <K extends string, V>(key: K, value: V | undefined) =>
  (value === undefined ? {} : { [key]: value }) as { [P in K]?: V }

/** the workspace sentence of a reader's prompt (`{{workspace}}`) */
const READ_ONLY_TREE =
  'The repository with the change applied is in /workspace, read-only. Do not try to change anything.'
const THROWAWAY_TREE =
  'The repository with the change applied is in /workspace: a throwaway copy, yours to write and run tests in (see "Back a finding with a test" below). Nothing you change there reaches the change or its branch.'

/**
 * how the timeline says findings a person sent (not a round: not counted, not capped); the entry
 * carries its cause (`findings_by_hand`), which is what tells it
 */
const SENT_BY_HAND = 'findings of the second reader sent to the agent by hand'
/**
 * the same for the deep reader's findings (`review.deep_send`, cause `deep_findings_by_hand`): not
 * a round of the second reader, so the run that answers them is read in full
 * ({@link answersSentFindings} does not count it)
 */
const DEEP_SENT_BY_HAND = 'findings of the deep reader sent to the agent by hand'

/**
 * The review loop's cap within a round (`review.budget_usd`): is the task's budget spent, so that
 * no deep reading and no second try of a reading that did not parse is made? Only while the loop
 * runs (`fix: auto`) and no pull request is open; `spent` is what the task's readings and round
 * runs cost (`ReviewLoops.spent`), `extra` what a reading under way has cost so far, `rounds`
 * the rounds the task has had. Where no round can start there is no round to cap, and the first
 * readings (the deep reading, a second try) are made as without the loop: at `budget_usd: 0`, and
 * on a task without a round whose budget is below a round's expected cost (`round_cost_usd`,
 * which {@link expectedRoundCost} stays at until a first round ran).
 */
export function budgetSpentWithin(
  settings: Pick<ReviewSettings, 'enabled' | 'fix' | 'budget_usd' | 'round_cost_usd'>,
  at: { prOpen: boolean; spent: number; extra: number; rounds: number },
): boolean {
  if (!settings.enabled || settings.fix !== 'auto' || at.prOpen) return false
  const noRound =
    settings.budget_usd <= 0 || (!at.rounds && settings.budget_usd < roundCost(settings))
  if (noRound) return false
  return at.spent + at.extra >= settings.budget_usd
}

const usd = (n: number) => `$${n.toFixed(2)}`

/**
 * Why a head is not read once the task's pull request is open; undefined = it is read. A clean
 * base update (`baseUpdate`) with `review.skip_base_update_readings` on; or what the task's
 * readings cost since the pull request opened (`spent`) reached `review.after_pr_budget_usd`.
 * The words are the timeline's, the pull request's and the merge decision's: each names the
 * setting.
 */
export function afterPrSkip(
  settings: Pick<ReviewSettings, 'after_pr_budget_usd' | 'skip_base_update_readings'>,
  at: { baseUpdate: boolean; spent: () => number },
): string | undefined {
  if (at.baseUpdate && settings.skip_base_update_readings)
    return 'review.skip_base_update_readings is on, and this head is a clean update from the base branch'
  const cap = settings.after_pr_budget_usd
  const spent = at.spent()
  if (spent < cap) return undefined
  return `review.after_pr_budget_usd (${usd(cap)}) is spent for this task (${usd(spent)} of readings since the pull request opened)`
}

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
    /**
     * what is being delivered: an agent run, or a factory update of the branch; `baseUpdate` = a
     * clean merge of the base branch and nothing else (`review.skip_base_update_readings`)
     */
    of: { run?: WorkRun; label: string; dir: string; baseUpdate?: boolean },
    summary: string,
    log: (m: string) => void,
  ): Promise<Delivered> {
    const d = await this.deliverChange(item, of, summary, log)
    // a review round whose answer did not pass verification ends the loop: a human takes over
    if (of.run && (d.status === 'fail' || d.status === 'error'))
      await this.roundEnded(item, of.run, 'verification_failed', log)
    // an answer that left the branch at the base commit changed nothing the round asked for
    if (of.run && d.status === 'none') await this.roundEnded(item, of.run, 'no_change', log)
    return d
  }

  private async deliverChange(
    item: WorkItem,
    of: { run?: WorkRun; label: string; dir: string; baseUpdate?: boolean },
    summary: string,
    log: (m: string) => void,
  ): Promise<Delivered> {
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
    // what the change is measured from: where `head` left the base branch, as the readings diff
    const from = await this.base.branches
      .diffBase(item, head)
      .catch((e: Error) => ({ why: e.message }))
    if ('why' in from) {
      const note = `verification error: the base of the change cannot be told: ${from.why.trim().slice(0, 300)}`
      items.verified(item.id, note, bareVerdict('error', item.source), run.id)
      return { pushed: false, note, status: 'error' }
    }
    if (from.base === head) {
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
    const locked = await this.lockfiles(item, of, from.base, head, log)
    if ('fail' in locked) {
      items.verified(item.id, locked.fail, bareVerdict('fail', item.source), run.id)
      return { pushed: false, note: locked.fail, status: 'fail' }
    }
    head = locked.head
    // a dependency task: the version the lockfile resolves the package to must be allowed
    const resolved = await this.resolvedCheck(item, from.base, head, log)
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
        from.base,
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
    // the proven findings the agent was sent: their tests run again on this head, whatever its
    // summary says of them. A failure here is a note: the findings stay open (fails closed).
    await this.recheckProven(item, head, of.run ? summary : '', log, run.id, dir).catch(
      (e: Error) => {
        const text = `proven findings not checked again: ${e.message.slice(0, 300)}`
        items.event(item.id, 'factory', 'review', text, run.id)
        log(text)
      },
    )
    // the tests pass: a second reader says what they cannot. Its word goes to the human with
    // the change, and a reader that fails is a note, not a stop. With `fix: auto` its concerns
    // go back to the agent first, a bounded number of times, before there is a pull request.
    let settings: ReviewSettings = this.operatorReviewFor(item)
    const read = await this.reviewFor(item)
      .then((s) => {
        settings = s
        // a skipped check said nothing about the change: the reader is not told of it
        const checked = resolved && resolved.status !== 'skipped' ? resolved.lines : undefined
        return this.secondRead(item, head, log, s, checked, of.run, of.baseUpdate)
      })
      .catch((e: Error) => {
        const text = `second reader failed: ${e.message.slice(0, 300)}`
        this.readerSays(item, 'second', text, run.id)
        return { text, verdict: 'error' as const, report: null, deep: null, verdicts: undefined }
      })
    const rounds = this.reviewRounds(item.id)
    const at = { agentRun: Boolean(of.run), prOpen: Boolean(items.pulls.pr(item.id)), rounds }
    // the round this run answered: what became of each finding sent in it
    const halted = of.run
      ? await this.answerRound(item, of.run, head, summary, settings)
      : undefined
    // the budget spent within the reading (a reading left out): the loop stops at `budget`
    const stopped = halted ?? (read && 'budget' in read && read.budget ? 'budget' : undefined)
    const { findings, deep, send } = this.loop(item, head, settings, read, at, stopped, log)
    if (read && (findings.length || deep.length)) {
      const round = { n: rounds + 1, of: settings.max_rounds }
      // which of the second reading's findings went back (by id): the run that answers them is
      // read against them (a round reading, once the pull request is open)
      const latest = findings.length ? items.pulls.review(item.id) : undefined
      if (latest?.report) items.pulls.setSent(latest.run_id, findingIds(findings))
      // the deep reader's too: a proven one among them is checked again after the run
      const latestDeep = deep.length ? items.pulls.review(item.id, 'deep') : undefined
      if (latestDeep?.report) items.pulls.setSent(latestDeep.run_id, findingIds(deep))
      // a proven finding goes with its test: the fix must make it pass
      const proven = provesAfterFix(settings)
        ? [...this.provenOf(latest, findings), ...this.provenOf(latestDeep, deep)]
        : []
      // the deep reader's findings go the way the second reader's do, after them
      const message = findingsMessage(findings, { round }, deep, proven)
      // the round as data, tied to its `enqueued` entry: its findings by their number in the
      // message, second reader's first. The message is written with the round or not at all: a
      // delivery that died in between and runs again does not send it twice
      const sent = `${sentFindings([...findings, ...deep])} sent to the agent (round ${round.n} of ${round.of})`
      items.store.db.transaction(() => {
        items.event(item.id, 'factory', 'message', message)
        const event = items.event(
          item.id,
          'factory',
          'enqueued',
          `second reader: ${sent}`,
          run.id,
          undefined,
          'review_round',
        )
        items.loops.addRound(item.id, round.n, head, event)
        // numbered as the message numbers them: the second reader's, then the deep reader's
        for (const [i, c] of send.entries())
          items.loops.setFinding(
            item.id,
            c,
            { counts: true, outcome: 'sent', round: round.n, number: i + 1 },
            c.row?.id,
          )
      })()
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
    const opening = items.pulls.pr(item.id)
      ? undefined
      : await this.base.branches.prTarget(item, repo, head)
    if (opening && 'refused' in opening) {
      const text = `no pull request: ${opening.refused}`
      items.say(item.id, 'pr', { text, cause: 'no_pull_request' }, run.id)
      log(text)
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
        const seen = await this.base.branches
          .branchHead(item.repo, this.base.branches.branchOf(item))
          .catch(() => undefined)
        if (seen === item.base_commit) items.pulls.setState(item.id, 'current')
        return { pushed: true, note, status, reading }
      }
      // the repository's `base` as it is now (or the default branch, where the task started from
      // there): the PR keeps targeting it if `base` changes later
      const target = opening?.target
      // proven findings still open whose test ran again: the body's section says them
      const stillOpen = this.openProvenFindings(item.id, head, provenRules(settings)).filter(
        (f) => f.proof.after_fix_head !== null,
      )
      const pr = await forge.openDraft({
        repo: item.repo,
        head: item.branch,
        ...(target ? { base: target } : {}),
        title: prTitle(await this.base.naming(item.repo, item.base_commit), item),
        body: prBody(
          item,
          summary,
          v,
          reading,
          this.attemptOf(item.id),
          importNote,
          provenSection(stillOpen),
          this.loopText(item.id),
        ),
      })
      items.pulls.setPr(item.id, pr, target ?? null)
      // a refusal in the body is said: a later run that repeats it gets no comment
      for (const f of stillOpen)
        if (f.proof.refusal)
          items.pulls.setRefusalSaid(f.proof.run_id, f.proof.finding_id, f.proof.refusal)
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
      this.items.say(item.id, 'pr', confirmedEvent(pr.number, mine.head), runId)
      mine.confirmed = true
    }
    // already off on GitHub: someone turned it off (recorded, never on again for this PR), or the
    // factory stopped while asking (and whether someone turned it off is read from GitHub)
    if (status.autoMerge === false) {
      if (mine.confirmed) this.items.say(item.id, 'pr', humanOffEvent(pr.number, mine.head), runId)
      else await this.unconfirmedOff(item, pr.number, mine, status, runId)
      return
    }
    await forge.disableAutoMerge(item.repo, pr.number)
    this.items.say(item.id, 'pr', disabledEvent(pr.number, mine.head, why), runId)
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
    const said =
      v.verdict === 'human'
        ? humanOffEvent(number, mine.head, v.actor)
        : v.verdict === 'unsure'
          ? unsureEvent(number, mine.head, v.why, status.draft !== false)
          : interruptedEvent(number, mine.head)
    this.items.say(item.id, 'pr', said, runId)
    if (v.verdict !== 'retry') this.base.log(`${item.id}: ${said.text}`)
    return v.verdict
  }

  /**
   * The lockfile step: run the repository's package manager on the manifests the change touched
   * (`base..head`, `base` from {@link Branches.diffBase}), through the registry proxy, and
   * commit the lockfile it wrote onto the task branch. Returns the head to verify, or why the
   * step failed (a verification failure: the agent fixes the manifest, the package manager's
   * error in hand).
   */
  private async lockfiles(
    item: WorkItem,
    of: { run?: WorkRun },
    base: string,
    head: string,
    log: (m: string) => void,
  ): Promise<{ head: string } | { fail: string }> {
    const repo = this.base.paths.repo(item.id)
    let r: LockfileResult
    try {
      const profile = await this.base.profiles.forTask(item)
      r = await updateLockfiles({ sandbox: this.deps.sandbox, profile, repo, log }, base, head)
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
   * are read again. The versions the change moved from are read at `base`, where `head` left
   * the base branch ({@link Branches.diffBase}), as the rest of verification measures it.
   * Undefined = not such a task. A lockfile or range that cannot be read fails the check
   * (`resolved-check.ts`); a crash of the check itself is a failure too, never a pass.
   */
  private async resolvedCheck(
    item: WorkItem,
    base: string,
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
      // the base as verification measures the change: where `head` left the base branch
      const baseReading = await readResolvedOf(eco, at(base), manifests, name)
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
      this.items.say(item.id, 'registry', notImportedEvent(scan), runId)
    else if (scan.imported && said === true)
      this.items.say(item.id, 'registry', nowImportedEvent(scan), runId)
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
   * maintainer would not merge although the tests pass. A change that touches a path of
   * `review.deep` is then read once more by the deep reader, with an adversarial brief: find an
   * input that makes the guard pass wrongly. Returns their word for the timeline and the PR, and
   * the weightier verdict of the two; undefined when the reader is off. A head already read is not
   * read again. A run that answered findings sent to the agent from the last reading, on an open
   * pull request, is read by the second reader as a round (see {@link roundOf}); every other
   * reading, and every deep reading, reads the whole change.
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
    /** the change is a clean update from the base branch alone (`skip_base_update_readings`) */
    baseUpdate?: boolean,
  ): Promise<
    | {
        text: string
        /** the weightier of the two readings: for the PR and the timeline */
        verdict: ReviewVerdict
        report: ReviewReport | null
        deep?: ReviewReport | null
        /** each reader's own verdict, for the review round; absent = the second reader's is `verdict` */
        verdicts?: { second: ReviewVerdict; deep: ReviewVerdict }
        /**
         * the review loop's budget was spent within the reading: the deep reading, or a second
         * try of a report that did not parse, was not made (the loop stops at `budget`)
         */
        budget?: boolean
      }
    | undefined
  > {
    if (!settings.enabled) return undefined
    const both = (
      second: { text: string; verdict: ReviewVerdict; report: ReviewReport | null },
      deep: { text: string; verdict: ReviewVerdict; report: ReviewReport | null },
    ) => ({
      text: `${second.text}\n\n${deep.text}`,
      verdict: combinedVerdict(second.verdict, deep.verdict),
      report: second.report,
      deep: deep.report,
      verdicts: { second: second.verdict, deep: deep.verdict },
    })
    // A deep reading that cannot be made is said and recorded as a failed one, whatever the
    // reason: the guarded paths were not read the way the repository asked. Paths that cannot be
    // listed count as guarded.
    const guarded = await this.guarded(item, head, settings).catch(
      (e: Error) => `deep reader failed: the changed paths could not be read: ${e.message}`,
    )
    if (!this.deps.env) {
      // switched on but not possible here: said on the timeline and, as the reading, on the PR
      const text = 'second reader skipped: this process has no model credentials to run it'
      this.readerSays(item, 'second', text)
      log(text)
      const second = { text, verdict: 'error' as const, report: null }
      if (typeof guarded === 'string')
        return both(second, this.deepFailed(item, head, guarded, log))
      if (!guarded.length) return second
      const skipped = 'deep reader skipped: this process has no model credentials to run it'
      return both(second, this.deepFailed(item, head, skipped, log))
    }
    // after the pull request opened, a setting may leave the head unread (the spend cap, a base
    // update): neither reader reads it and nothing is proven; the tests of findings proven before
    // still ran again (`recheckProven`). The merge decision holds an unread head and names why.
    // The second reader read the head already: only the deep reading is skipped, below.
    const skip = this.readingSkip(item, head, settings, baseUpdate, guarded)
    if (skip?.readers === 'both') {
      const deepToo = typeof guarded === 'string' || guarded.length > 0
      const who = deepToo ? 'second reader and deep reader' : 'second reader'
      const text = this.skipped(item, head, skip, who, log)
      return { text, verdict: 'error', report: null }
    }
    const round = settings.round_reading ? await this.roundOf(item, run, head) : undefined
    const budgetSpent = this.budgetCheck(item, settings, run)
    const afterPrCap = this.afterPrCap(item, settings)
    const second = await this.reading(item, head, log, 'second', {
      model: settings.model,
      classify: settings.classify,
      resolved,
      prove: proves(settings, 'second'),
      ...(round ? { round } : {}),
      ...(budgetSpent ? { budgetSpent } : {}),
      ...(afterPrCap ? { afterPrCap } : {}),
    })
    const budget = second.budget ? { budget: true } : {}
    if (typeof guarded === 'string')
      return { ...both(second, this.deepFailed(item, head, guarded, log)), ...budget }
    if (!guarded.length) return second
    // `review.after_pr_cap_per_reading`: the second reading may have reached the cap; a deep
    // reading of the head made before is reused and costs nothing
    const deepRead = this.items.pulls.review(item.id, 'deep')
    const deepReused = deepRead?.head === head && deepRead.report !== null
    const capReached = skip || deepReused ? undefined : afterPrCap?.(0)
    const capped =
      skip ?? (capReached ? { readers: 'deep' as const, reason: capReached } : undefined)
    if (capped) {
      const text = this.skipped(item, head, capped, 'deep reader', log)
      return both(second, { text, verdict: 'error', report: null })
    }
    // the budget spent (the second reading's cost recorded): no deep reading. Nothing is
    // recorded as read: a missing deep reading of the head holds the merge, and the reading
    // counts as failed, so no finding goes back on it.
    if (budgetSpent?.(0)) {
      const text = `deep reader not run: ${stopText('budget')}`
      this.readerSays(item, 'deep', text)
      log(text)
      return { ...both(second, { text, verdict: 'error', report: null }), budget: true }
    }
    const deep = await this.reading(item, head, log, 'deep', {
      model: deepModel(settings),
      resolved,
      paths: guarded,
      maxDiff: deepMaxDiff(settings),
      prove: proves(settings, 'deep'),
      ...(budgetSpent ? { budgetSpent } : {}),
      ...(afterPrCap ? { afterPrCap } : {}),
    }).catch((e: Error) => this.deepFailed(item, head, `deep reader failed: ${e.message}`, log))
    const spent = second.budget || ('budget' in deep && deep.budget)
    return { ...both(second, deep), ...(spent ? { budget: true } : {}) }
  }

  /**
   * Why `head` is not read while the task's pull request is open; undefined = it is read (or there
   * is no pull request yet). `review.skip_base_update_readings` on and the change a clean base
   * update; or what the task's readings cost since the pull request opened reached
   * `review.after_pr_budget_usd`. A head every reader it needs has read already is not skipped:
   * its readings are reused and cost nothing. `readers`: `deep` when the second reader read the
   * head already, so only the deep reading is left out; else `both`.
   */
  private readingSkip(
    item: WorkItem,
    head: string,
    settings: ReviewSettings,
    baseUpdate: boolean | undefined,
    guarded: string[] | string,
  ): { readers: 'both' | 'deep'; reason: string } | undefined {
    const { pulls } = this.items
    if (!pulls.pr(item.id)) return undefined
    const readAt = (reader: Reader) => {
      const last = pulls.review(item.id, reader)
      return last?.head === head && last.report !== null
    }
    const deepNeeded = typeof guarded === 'string' || guarded.length > 0
    const secondRead = readAt('second')
    if (secondRead && (!deepNeeded || readAt('deep'))) return undefined
    const reason = afterPrSkip(settings, {
      baseUpdate: Boolean(baseUpdate),
      spent: () => pulls.readingCostSincePr(item.id, afterPrUnknownCost(settings)),
    })
    return reason ? { readers: secondRead ? 'deep' : 'both', reason } : undefined
  }

  /**
   * `review.after_pr_cap_per_reading`: the cap checked again before one more reading of a head
   * the pull request is open for (the deep reading after the second reader's, a second try of a
   * report that did not parse). `extra` = what the reading under way has cost so far; null = it
   * ran without a recorded cost (`review.after_pr_unknown_cost_usd`). Gives why the cap is
   * reached, or undefined. undefined in place of the check: the setting off, or no pull request.
   */
  private afterPrCap(
    item: WorkItem,
    settings: ReviewSettings,
  ): ((extra: number | null) => string | undefined) | undefined {
    if (!afterPrCapPerReading(settings) || !this.items.pulls.pr(item.id)) return undefined
    const unknown = afterPrUnknownCost(settings)
    return (extra) =>
      afterPrSkip(settings, {
        baseUpdate: false,
        spent: () => this.items.pulls.readingCostSincePr(item.id, unknown) + (extra ?? unknown),
      })
  }

  /**
   * A skip of {@link readingSkip}, said on the timeline (`<who> skipped: <reason>`, cause
   * `reading_skipped`) and kept as data with its entry (`work_reading_skips`), which the merge
   * decision reads ({@link unreadBy}). Returns the text, for the pull request.
   */
  private skipped(
    item: WorkItem,
    head: string,
    skip: { readers: 'both' | 'deep'; reason: string },
    who: string,
    log: (m: string) => void,
  ): string {
    const { items } = this
    const text = `${who} skipped: ${skip.reason}`
    items.store.db.transaction(() => {
      const event = items.say(item.id, 'review', {
        text,
        cause: 'reading_skipped',
        detail: { reader: skip.readers === 'both' ? 'second' : 'deep' },
      })
      items.pulls.addReadingSkip(item.id, { head, ...skip }, event)
    })()
    log(text)
    return text
  }

  /**
   * Why a reader did not read `head`, when a setting left it unread (`review.after_pr_budget_usd`,
   * `review.skip_base_update_readings`): the reason of its latest skip (`work_reading_skips`),
   * for the merge decision. undefined = no setting left it unread. A reading of the head made
   * after the skip (the cap raised, verified again) is what the decision reads instead: the
   * reason only names why a reading the decision needs is missing.
   */
  unreadBy(item: WorkItem, head: string): string | undefined {
    return this.items.pulls.readingSkip(item.id, head)?.reason
  }

  /** the review loop's cap within a round for `item` ({@link budgetSpentWithin}); undefined = none */
  private budgetCheck(
    item: WorkItem,
    settings: ReviewSettings,
    run: WorkRun | undefined,
  ): ((extra: number) => boolean) | undefined {
    if (!run || !settings.enabled || settings.fix !== 'auto') return undefined
    return (extra) =>
      budgetSpentWithin(settings, {
        prOpen: Boolean(this.items.pulls.pr(item.id)),
        spent: this.items.loops.spent(item.id),
        extra,
        rounds: this.items.loops.rounds(item.id).length,
      })
  }

  /** a reader's word on the timeline (its reading, or why there is none), with whose it is */
  private readerSays(item: WorkItem, reader: Reader, text: string, runId?: string) {
    this.items.event(item.id, 'factory', 'review', text, runId, undefined, undefined, undefined, {
      reader,
    })
  }

  /** The changed paths of the task's change up to `head` that `review.deep` lists. */
  private async guarded(item: WorkItem, head: string, settings: ReviewSettings) {
    if (!settings.deep?.length) return []
    // the change's own paths: from where `head` left the base branch, as the readings diff
    const base = await this.mustReadingBase(item, head)
    return deepPaths(await this.changedPaths(item.id, base, head), settings)
  }

  /**
   * Whether the merge decision needs a deep reading of `head`: the paths of `review.deep` (the
   * repository's `.factory/factory.yaml` at the task's base over tiller.yaml) the change touches,
   * whether or not the reader is switched on, and whether it is (`off`: `review.enabled` false in
   * the resolved settings, so no deep reading of the head will come). Throws when it cannot tell.
   */
  async deepNeeded(item: WorkItem, head: string): Promise<{ paths: string[]; off: boolean }> {
    const settings = await this.reviewFor(item)
    return { paths: await this.guarded(item, head, settings), off: !settings.enabled }
  }

  /** a deep reading that could not be made, recorded as a failed reading of `head` */
  private deepFailed(item: WorkItem, head: string, why: string, log: (m: string) => void) {
    const text = why.replace(/\s+/g, ' ').slice(0, 400)
    const run_id = runIdFor(`${item.id}-deep-review`)
    this.items.pulls.addReview({
      item_id: item.id,
      head,
      reader: 'deep',
      run_id,
      verdict: 'error',
      report: null,
      cost_usd: null,
      turns: null,
      duration_s: null,
    })
    this.readerSays(item, 'deep', text, run_id)
    log(text)
    return { text, verdict: 'error' as const, report: null }
  }

  /** One reader's reading of `base..head`, recorded on the task; a head already read is reused. */
  private async reading(
    item: WorkItem,
    head: string,
    log: (m: string) => void,
    reader: Reader,
    opts: {
      model?: string
      classify?: Classify
      resolved?: string[]
      paths?: string[]
      maxDiff?: number
      prove?: boolean
      /** read as a round: only `from..head`, against the findings sent (see {@link roundOf}) */
      round?: { from: string; previous: ReviewReport; sent: number[] }
      /** the review loop's budget: see {@link ReadChangeOptions.budgetSpent} */
      budgetSpent?: (extra: number) => boolean
      /** `review.after_pr_cap_per_reading`: see {@link ReadChangeOptions.afterPrCap} */
      afterPrCap?: (extra: number | null) => string | undefined
    },
  ): Promise<{
    text: string
    verdict: ReviewVerdict
    report: ReviewReport | null
    /** not read once more after a report that did not parse: the review budget is spent */
    budget?: boolean
  }> {
    const { items } = this.deps
    const what = reader === 'deep' ? `\n\n${deepPathsText(opts.paths ?? [])}` : ''
    const last = items.pulls.review(item.id, reader)
    if (last?.head === head && last.report)
      return {
        text: `${renderReview(last.report, reader, await this.proofMarks(last.run_id))}${what}`,
        verdict: last.verdict,
        report: last.report,
      }
    const base = opts.round?.from ?? (await this.mustReadingBase(item, head))
    const result = await this.readChange(item, base, head, {
      ...opts,
      reader,
      record: true,
    })
    if (result.retried) {
      this.readerSays(item, reader, result.retried.text, result.retried.run_id)
      log(result.retried.text)
    }
    const text = `${result.text}${what}`
    items.pulls.addReview({ item_id: item.id, head, reader, base, ...result.stored })
    for (const p of result.proofs?.results ?? [])
      items.pulls.addProof(result.stored.run_id, item.id, p, {
        content: result.proofs?.files.find((f) => f.path === p.test)?.content ?? '',
      })
    this.readerSays(item, reader, text, result.stored.run_id)
    log(`${readerName(reader)}${opts.round ? ' (round)' : ''}: ${result.stored.verdict}`)
    return {
      text,
      verdict: result.stored.verdict,
      report: result.report,
      ...(result.budget ? { budget: true } : {}),
    }
  }

  /**
   * The proofs of a stored reading as {@link renderReview} shows them; undefined = the reading
   * did not prove (its manifest says it ran as a plain `review`, or there is none).
   */
  private async proofMarks(runId: string): Promise<ProofMark[] | undefined> {
    const kind = await readManifest(join(this.items.store.artifactsDir, runId))
      .then((m) => m.run.kind)
      .catch(() => undefined)
    if (kind !== 'proving-review') return undefined
    return this.items.pulls.proofs(runId).map((p) => ({
      finding_id: p.finding_id,
      state: p.state,
      ...(p.reason ? { reason: p.reason } : {}),
      test: p.test_path,
      test_name: p.test_name,
      detail: p.detail ?? '',
    }))
  }

  /**
   * Is the change of `run` read as a round: only what it changed since the last reading, against
   * the findings sent from that reading? Only while a pull request is open (every reading before
   * it reads the whole change), only for an agent run queued by findings sent to it and nothing
   * else (no human message, PR comment, CI failure, base update, retry or run the rate limit cut
   * off in between: {@link answersSentFindings}), and only
   * when the last reading recorded what was sent, read a commit before this head and is its
   * ancestor, and no head since it was left unread by a setting (`work_reading_skips`). undefined
   * = read in full.
   */
  private async roundOf(
    item: WorkItem,
    run: WorkRun | undefined,
    head: string,
  ): Promise<{ from: string; previous: ReviewReport; sent: number[] } | undefined> {
    if (!run) return undefined
    // before the pull request, only the answer to a round of the review loop
    if (!this.items.pulls.pr(item.id) && !this.items.loops.open(item.id)) return undefined
    const previous = this.items.pulls.review(item.id)
    if (!previous?.report || !previous.sent?.length || previous.head === head) return undefined
    // a head a setting left unread since that reading (a clean base update under
    // `review.skip_base_update_readings`): `previous.head..head` would carry what it merged in
    // as if the round changed it, so the head is read in full
    if (this.items.pulls.unreadSince(item.id, previous.created_at, previous.head).length)
      return undefined
    const cutOff = this.items.cutOffRuns(item.id)
    if (!answersSentFindings(this.items.events(item.id), run.id, cutOff)) return undefined
    const repo = this.base.paths.repo(item.id)
    const ancestor = await repo
      .git(['merge-base', '--is-ancestor', previous.head, head])
      .then(() => true)
      .catch(() => false)
    if (!ancestor) return undefined
    return { from: previous.head, previous: previous.report, sent: previous.sent }
  }

  /** the paths `base..head` changes; a renamed file under both its paths */
  private async changedPaths(id: string, base: string, head: string): Promise<string[]> {
    const out = await this.base.paths
      .repo(id)
      .git(['diff', '--name-only', '--no-renames', '-z', base, head])
    return out.split('\0').filter(Boolean)
  }

  /**
   * What the deep reader would read for `base..head` of a task: the repository's `review.deep`
   * (its `.factory/factory.yaml` at the task's base over tiller.yaml), the changed paths those
   * globs match, all changed paths, and the deep reader's model. For `tiller task review --deep`.
   */
  async deepScope(item: WorkItem, base: string, head: string) {
    const settings = await this.reviewFor(item)
    const changed = await this.changedPaths(item.id, base, head)
    return {
      globs: settings.deep ?? [],
      paths: deepPaths(changed, settings),
      changed,
      model: deepModel(settings),
      maxDiff: deepMaxDiff(settings),
    }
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

  /**
   * The review settings the operator decides for the task's repository: tiller.yaml
   * `factory.review` with `factory.repos.<repo>.review` over it. A repository's own file may only
   * lower them (`reviewFor`).
   */
  private operatorReviewFor(item: WorkItem): ReviewSettings {
    return operatorReview(this.deps.review ?? REVIEW_DEFAULTS, this.deps.repos?.[item.repo]?.review)
  }

  private async reviewFor(item: WorkItem): Promise<ReviewSettings> {
    const factory = this.operatorReviewFor(item)
    const repo = this.base.paths.repo(item.id)
    if (!(await repo.exists())) return factory
    const file = (await repo.files(item.base_commit, '.factory')).find(
      (f) => f.path === REPO_FACTORY_FILE,
    )
    return resolveReview(factory, file?.text)
  }

  /**
   * Findings of the task's latest reading of `reader` (the second reader's unless said) a person
   * chose to send to the agent (`which`: by number, concerns first, or `all`, `concerns`, `notes`),
   * as the agent's message and the timeline's line; `Factory.sendReview` queues them. Refused: the
   * deep reader's with `review.deep_send` off; no findings; `reading` (the run id of the reading
   * the person saw) is not the latest; the reading is of another commit than the branch's `head`
   * (the agent committed after it, and may have worked on them already).
   */
  async findingsToSend(
    id: string,
    which: 'all' | ReviewLevel | number[],
    opts: { reading: string; head: string; person?: string; reader?: Reader },
  ): Promise<{
    message: string
    note: string
    cause: EventCause
    reading: string
    sent: number[]
  }> {
    const reader = opts.reader ?? 'second'
    const name = readerName(reader)
    const item = this.items.get(id)
    const settings = item
      ? await this.reviewFor(item).catch(() => this.operatorReviewFor(item))
      : (this.deps.review ?? REVIEW_DEFAULTS)
    if (reader === 'deep' && !sendsDeep(settings))
      throw new UserError(
        "the deep reader's findings are not sent by hand here (review.deep_send is off)",
      )
    const reading = this.items.pulls.review(id, reader)
    if (!reading?.report?.findings.length)
      throw new UserError(`the ${name} has no findings on this task`)
    if (opts.reading !== reading.run_id)
      throw new UserError(`the ${name} has read the change again since: look at its new reading`)
    if (reading.head !== opts.head)
      throw new UserError(
        `the ${name} read ${reading.head.slice(0, 7)}, the branch is at ${opts.head.slice(0, 7)} since: its findings may be worked on already`,
      )
    const findings = pickFindings(reading.report, which)
    // a proven finding goes with its test, as in the automatic round
    const proven = provesAfterFix(settings) ? this.provenOf(reading, findings) : []
    const from = { person: opts.person }
    return {
      message:
        reader === 'deep'
          ? findingsMessage([], from, findings, proven)
          : findingsMessage(findings, from, [], proven),
      note: `${reader === 'deep' ? DEEP_SENT_BY_HAND : SENT_BY_HAND}: ${sentFindings(findings)}`,
      cause: reader === 'deep' ? 'deep_findings_by_hand' : 'findings_by_hand',
      reading: reading.run_id,
      sent: findingIds(findings),
    }
  }

  /** may a person send the deep reader's findings of `item` by hand (`review.deep_send`)? */
  async deepSendable(item: WorkItem): Promise<boolean> {
    const factory = this.operatorReviewFor(item)
    return sendsDeep(await this.reviewFor(item).catch(() => factory))
  }

  /** which proven findings outlive their reading for `item` ({@link provenRules}) */
  async proofRules(item: WorkItem): Promise<ProvenRules> {
    const factory = this.operatorReviewFor(item)
    return provenRules(await this.reviewFor(item).catch(() => factory))
  }

  /** the commit a reading of `head` diffs against: {@link Branches.diffBase} */
  readingBase(item: WorkItem, head: string): Promise<{ base: string } | { why: string }> {
    return this.base.branches.diffBase(item, head)
  }

  /** {@link readingBase}, or why there is none */
  async mustReadingBase(item: WorkItem, head: string): Promise<string> {
    return this.base.branches.mustDiffBase(item, head, 'a reading')
  }

  /**
   * A recorded reading of the second reader read again (`tiller task review --reread`): the whole
   * change from the base it read against to the head it read, with the task's reader settings of
   * today (`classify` in place of `review.classify` when given) and the human messages said
   * before it. A reading from before its base was kept reads against where its head left the base
   * branch ({@link readingBase}); when that cannot be told either, it is `skipped`, not read.
   * Nothing is recorded on the task. A head that cannot be read any more is an `error` result.
   */
  async reread(c: RereadCandidate, classify?: Classify): Promise<RereadResult> {
    let used: Classify | null = null
    try {
      const settings = await this.reviewFor(c.item)
      used = classify ?? settings.classify
      const told = c.reading.base
        ? { base: c.reading.base }
        : await this.readingBase(c.item, c.reading.head)
      if ('why' in told)
        return {
          candidate: c,
          verdict: 'skipped',
          classify: null,
          run_id: null,
          cost_usd: null,
          text: `the base it read against is not recorded and cannot be told: ${told.why}`,
        }
      const r = await this.readChange(c.item, told.base, c.reading.head, {
        saidBefore: c.reading.created_at,
        model: settings.model,
        classify: used,
      })
      const { verdict, run_id, cost_usd } = r.stored
      return {
        candidate: c,
        verdict,
        classify: used,
        run_id,
        cost_usd,
        text: r.text,
        ...(r.rateLimited ? { rateLimited: r.rateLimited } : {}),
      }
    } catch (e) {
      const why = (e as Error).message.replace(/\s+/g, ' ').slice(0, 300)
      return {
        candidate: c,
        verdict: 'error',
        classify: used,
        run_id: null,
        cost_usd: null,
        text: `could not be read again: ${why}`,
      }
    }
  }

  /**
   * The factory's verification of a replayed follow-up's head (`followup-replay.ts`) in its
   * throwaway clone `repo`: conflict markers, then the suite on a fresh export as `deliver` runs
   * it, with the repository's known-unstable tests. Nothing is recorded on the task: no lockfile is
   * written, no clean run counted, no verdict kept.
   */
  async verifyReplay(
    item: WorkItem,
    repo: TaskRepo,
    base: string,
    head: string,
    log: (m: string) => void,
  ): Promise<{ status: 'pass' | 'fail' | 'error'; note: string }> {
    const unresolved = await repo.markers(head)
    if (unresolved.length)
      return {
        status: 'fail',
        note: `verification failed: conflict markers remain in ${unresolved.slice(0, 10).join(', ')}`,
      }
    try {
      const profile = await this.base.profiles.forTask(item)
      const unstable = await this.unstableFor(item)
      const v = await verifyCommit(
        {
          sandbox: this.deps.sandbox,
          profile,
          repo,
          repoName: item.repo,
          log,
          ...(unstable ? { unstable } : {}),
        },
        base,
        head,
      )
      return { status: v.status, note: verificationSummary(v, item.source) }
    } catch (e) {
      return { status: 'error', note: `verification error: ${(e as Error).message.slice(0, 500)}` }
    }
  }

  /**
   * The second reader on a replayed follow-up's head (`followup-replay.ts`): the whole change from
   * `base`, with the task and what a human said before `saidBefore` (the round's messages with
   * it), with the task's reader settings. Nothing is recorded on the task.
   */
  async readReplay(
    item: WorkItem,
    repo: TaskRepo,
    base: string,
    head: string,
    saidBefore: string,
  ): Promise<{ verdict: ReviewVerdict; cost_usd: number | null; text: string }> {
    const settings = await this.reviewFor(item)
    const r = await this.readChange(item, base, head, {
      saidBefore,
      model: settings.model,
      classify: settings.classify,
      repo,
    })
    return { verdict: r.stored.verdict, cost_usd: r.stored.cost_usd, text: r.text }
  }

  /**
   * The review loop's step at a verified `head` (`review-loop.ts`): which findings go back to the
   * agent as the next round, or why the loop stops. Only with `fix: auto`, for an agent run's
   * change while there is no pull request. A finding counts by `review.counts`; one the agent
   * refused is never sent again; the round limit, the task's budget and a round that changed
   * nothing or failed verification (`halted`, or the last round's state) stop it. Every finding of
   * the readings is kept with what became of it: sent, open (counts, not sent) or a note.
   */
  private loop(
    item: WorkItem,
    head: string,
    settings: ReviewSettings,
    read: Awaited<ReturnType<Delivery['secondRead']>> | { verdict: 'error'; report: null },
    at: { agentRun: boolean; prOpen: boolean; rounds: number },
    halted: 'no_change' | 'budget' | undefined,
    log: (m: string) => void,
  ): { findings: ReviewFinding[]; deep: ReviewFinding[]; send: Candidate[] } {
    const none = { findings: [], deep: [], send: [] }
    if (!read || !settings.enabled || settings.fix !== 'auto' || !at.agentRun || at.prOpen)
      return none
    const { items } = this
    const loops = items.loops
    // what the level would send on the readers' verdicts, whatever the rounds left
    const all = roundFindings({ ...settings, max_rounds: Number.MAX_SAFE_INTEGER }, read, {
      ...at,
      rounds: 0,
    })
    const readings = {
      second: read.report ? items.pulls.review(item.id) : undefined,
      deep: 'deep' in read && read.deep ? items.pulls.review(item.id, 'deep') : undefined,
    }
    // a finding is proven by a proof of its id, whichever reading of the task made it
    const provenIds = new Set(
      items.pulls
        .itemProofs(item.id)
        .filter((p) => p.state === 'proven')
        .map((p) => p.finding_id),
    )
    // the loop's row of each finding of a reading of this head, if any: the row of its id
    const rows = loops.findings(item.id)
    const rowOf = (reader: Reader, f: ReviewFinding) =>
      readings[reader]?.head === head ? rowsOf(rows, [f])[0] : undefined
    const candidate =
      (reader: Reader) =>
      (f: ReviewFinding): Candidate[] => {
        const reading = readings[reader]
        if (!reading?.report || f.id === undefined) return []
        const row = rowOf(reader, f)
        return [
          {
            reader,
            finding: { ...f, id: f.id },
            reading: reading.run_id,
            proven: provenIds.has(f.id),
            ...(row ? { row } : {}),
          },
        ]
      }
    const candidates = [
      ...all.findings.flatMap(candidate('second')),
      ...all.deep.flatMap(candidate('deep')),
    ]
    const last = loops.rounds(item.id).at(-1)
    const stopped =
      halted ??
      (last?.state === 'no_change' || last?.state === 'verification_failed'
        ? last.state
        : undefined)
    const verdicts = 'verdicts' in read ? read.verdicts : undefined
    const next = nextRound({
      settings,
      candidates,
      rounds: at.rounds,
      spent: loops.spent(item.id),
      expected: expectedRoundCost(loops.roundCosts(item.id), roundCost(settings)),
      ...(stopped ? { halted: stopped } : {}),
      readerFailed: (verdicts?.second ?? read.verdict) === 'error' || verdicts?.deep === 'error',
    })
    const send = 'send' in next ? next.send : []
    // every finding of the readings of this head, with what the loop made of it
    for (const reader of ['second', 'deep'] as const) {
      const reading = readings[reader]
      if (!reading?.report || reading.head !== head) continue
      for (const f of reading.report.findings) {
        const id = f.id
        if (id === undefined) continue
        if (send.some((c) => c.reader === reader && c.finding.id === id)) continue
        const c = candidates.find((x) => x.reader === reader && x.finding.id === id)
        const counted = c !== undefined && countsNow(c, settings)
        // a stored open or refused finding keeps its outcome (`setFinding`)
        loops.setFinding(
          item.id,
          { reader, finding: { ...f, id }, reading: reading.run_id },
          counted
            ? {
                counts: true,
                outcome: 'open',
                reason: 'stop' in next ? `not sent: ${stopText(next.stop)}` : null,
              }
            : { counts: false, outcome: 'note' },
          rowOf(reader, f)?.id,
        )
      }
    }
    if ('stop' in next) {
      // said when it stops, not again by each later delivery that finds it stopped
      const stoppedNow = loops.setStop(item.id, head, next.stop)
      if (stoppedNow && (at.rounds || next.stop !== 'no_findings')) {
        const text = `review loop stopped after ${at.rounds} round${at.rounds === 1 ? '' : 's'}: ${stopText(next.stop)}`
        items.event(item.id, 'factory', 'review', text)
        log(text)
      }
      return none
    }
    return {
      findings: send.filter((c) => c.reader === 'second').map((c) => c.finding),
      deep: send.filter((c) => c.reader === 'deep').map((c) => c.finding),
      send,
    }
  }

  /**
   * The run `run` delivered `head` while a round of the review loop was open: it answered that
   * round. Each finding sent in it is refused (the agent's `Refuse finding <n>` line, or its
   * `Refuse test <path>` of a proven one), fixed or open: a proven one by what its test did when it
   * ran again on `head`, any other by whether the reader's reading of `head` still raises it (a
   * finding of the same id). An unproven one the reader no longer raises is fixed
   * only with the test the agent named, a file of `head` the round added or changed; else it is
   * fixed without a test. Returns `no_change` when the round changed nothing: the loop ends there.
   */
  private async answerRound(
    item: WorkItem,
    run: WorkRun,
    head: string,
    summary: string,
    settings: ReviewSettings,
  ): Promise<'no_change' | undefined> {
    const { items } = this
    const round = items.loops.open(item.id)
    if (!round) return undefined
    const state = head === round.head ? 'no_change' : 'answered'
    items.loops.answer(item.id, round.n, run.id, head, state)
    const answers = parseFindingAnswers(summary)
    const testRefusals = parseRefusals(summary)
    const checks = items.pulls.proofChecks(item.id)
    const rechecks = provesAfterFix(settings)
    const repo = this.base.paths.repo(item.id)
    // what the round added or changed (a deleted file is not there at `head`)
    const changed =
      state === 'answered'
        ? new Set(await this.changedPaths(item.id, round.head, head).catch(() => []))
        : new Set<string>()
    const problemOf = async (path: string): Promise<string | undefined> => {
      if (!changed.has(path))
        return `the test the agent named, \`${path}\`, is not added or changed by the round`
      const there = await repo
        .git(['cat-file', '-e', `${head}:${path}`])
        .then(() => true)
        .catch(() => false)
      return there ? undefined : `the test the agent named, \`${path}\`, is not in the head`
    }
    const counted = { fixed: 0, fixed_no_test: 0, refused: 0, open: 0 }
    // a finding's proofs by its id, whichever reading of the task made them
    const allProofs = items.pulls.itemProofs(item.id)
    const headOf = new Map(this.allReadings(item.id).map((r) => [r.run_id, r.head]))
    for (const f of items.loops.sentIn(item.id, round.n)) {
      const proofs = allProofs.filter((p) => p.finding_id === f.finding_id && p.state === 'proven')
      // the one it was sent with (its reading's), else the newest
      const proof = proofs.find((p) => p.run_id === f.reading) ?? proofs.at(-1)
      // passed: every proof of it that ran again on `head` passed, at least one did, and no
      // reading of `head` itself proved it again
      const ran = proofs.flatMap((p) => {
        const c = checks.find(
          (x) => x.run_id === p.run_id && x.finding_id === p.finding_id && x.head === head,
        )
        return c ? [c] : []
      })
      const proofPassed =
        ran.length > 0 &&
        ran.every((c) => c.outcome === 'passed') &&
        !proofs.some((p) => headOf.get(p.run_id) === head)
      const reading = items.pulls.review(item.id, f.reader)
      const now = reading?.head === head ? reading.report : null
      const number = f.number ?? 0
      const refusal =
        answers.refused.get(number) ??
        proofs.map((p) => testRefusals.get(p.test_path)).find((r) => r !== undefined)
      const named = answers.fixed.get(number) ?? null
      // a proven finding is settled by its test where the test ran again (`prove_after_fix`)
      const settledByProof = Boolean(proof && rechecks)
      const o = answeredOutcome({
        ...(refusal ? { refusal } : {}),
        ...(settledByProof ? { proofPassed } : {}),
        ...(now ? { stillRaised: raisedIn(f, now.findings) } : {}),
        ...(settledByProof
          ? {}
          : {
              test: named
                ? { path: named, ...optional('problem', await problemOf(named)) }
                : { path: null },
            }),
      })
      counted[o.outcome]++
      items.loops.setOutcome(f.id, o.outcome, {
        test: o.outcome === 'fixed' ? (named ?? proof?.test_path ?? null) : null,
        reason: o.reason,
      })
    }
    const fixed = counted.fixed + counted.fixed_no_test
    items.event(
      item.id,
      'factory',
      'review',
      `review round ${round.n} answered at ${head.slice(0, 7)}: ${fixed} fixed${counted.fixed_no_test ? ` (${counted.fixed_no_test} without a test)` : ''}, ${counted.refused} refused, ${counted.open} open${state === 'no_change' ? '; the round changed nothing' : ''}`,
      run.id,
    )
    return state === 'no_change' ? 'no_change' : undefined
  }

  /**
   * The answer to an open round of the review loop ended it before it was read: it failed
   * verification (a human takes over, as after any failed verification), or it left the branch
   * at the base commit (`no_change`). The round's findings stay open, and the loop stops for the
   * task.
   */
  private async roundEnded(
    item: WorkItem,
    run: WorkRun,
    why: 'verification_failed' | 'no_change',
    log: (m: string) => void,
  ) {
    const { items } = this
    const round = items.loops.open(item.id)
    if (!round) return
    const head = await this.base.paths
      .repo(item.id)
      .head()
      .catch(() => round.head)
    items.loops.answer(item.id, round.n, run.id, head, why)
    for (const f of items.loops.sentIn(item.id, round.n))
      items.loops.setOutcome(f.id, 'open', {
        reason:
          why === 'no_change'
            ? "the round's answer left no change on the branch"
            : "the round's change failed verification",
      })
    items.loops.setStop(item.id, head, why)
    const text = `review loop stopped after round ${round.n}: ${stopText(why)}${why === 'verification_failed' ? '; a human takes over' : ''}`
    items.event(item.id, 'factory', 'review', text, run.id)
    log(text)
  }

  /** the pull request's section on the review loop; empty when no round ran and nothing counted */
  private loopText(id: string): string {
    const l = this.items.loops.summary(id)
    if (!l || (!l.rounds.length && l.findings.every((f) => f.outcome === 'note'))) return ''
    return loopSection({ ...l, ...(l.stop ? { stop: l.stop } : { stop: undefined }) })
  }

  /** Review rounds that already went back to the agent for this task (`work_review_rounds`). */
  reviewRounds(id: string): number {
    return this.items.loops.rounds(id).length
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
     * `resolved`: the resolved-version check's result at `head`; `reader: 'deep'`: the deep
     * reader's adversarial brief on `paths`, the guarded paths of the change
     */
    opts: ReadChangeOptions = {},
  ) {
    const reader = opts.reader ?? 'second'
    const who = readerName(reader)
    const deep = reader === 'deep'
    // a round reading is the second reader's only, and never proves
    const round = deep ? undefined : opts.round
    const prove = Boolean(opts.prove) && !round
    const say = (m: string) => this.base.log(`${item.id}: ${m}`)
    const timeout_s = proveTimeout(this.operatorReviewFor(item))
    this.base.launcher.modelEnv()
    const { items } = this.deps
    const profile = await this.base.profiles.forTask(item)
    // a reader with a model of its own runs with that model's limits
    const config = await this.base.configFor(item, opts.model)
    // ...on that model's harness: an OpenCode task read by an Anthropic model reads on Claude Code
    const harness = readerHarness(opts.model, config.harness, this.deps.localModels)
    const read = { ...config, harness, limits: { ...config.limits, ...PREFLIGHT_RUN } }
    const repo = opts.repo ?? this.base.paths.repo(item.id)
    const said =
      opts.messages === false
        ? []
        : items
            .events(item.id)
            .filter((e) => e.kind === 'message' && e.actor === 'human')
            .filter((e) => opts.saidBefore === undefined || e.at < opts.saidBefore)
            .map((e) => e.text ?? '')
    const issue = issueText(item, said)
    // as text whatever the agent's .gitattributes say: an attribute must not hide a change
    const diff = await repo.diff(base, head, { reading: true })
    // the deep reader reads the guarded paths' diff first and whole: the rest of the change (a
    // large lockfile) must not push it past the cut. One too large to read whole is not read.
    const guardedDiff =
      deep && opts.paths?.length
        ? deepDiffForPrompt(
            await repo.diffOf(base, head, opts.paths),
            await repo.diffOf(base, head, opts.paths, 'exclude'),
            opts.maxDiff,
          )
        : undefined
    if (guardedDiff && 'tooLarge' in guardedDiff)
      return {
        text: `${who} failed: the diff of the guarded paths is ${guardedDiff.tooLarge} characters, more than the ${opts.maxDiff ?? MAX_DIFF_CHARS} a reading takes whole (review.deep_max_diff_chars); a human reads it`,
        report: null,
        retried: null,
        stored: {
          run_id: runIdFor(`${item.id}-deep-review`),
          verdict: 'error' as ReviewVerdict,
          report: null,
          ...spentOver([]),
        },
        budget: false,
        proofs: undefined as ReadingProofs | undefined,
        rateLimited: undefined as { retryAfterS?: number } | undefined,
      }
    const factory = factorySection({
      written: await this.lockfilesWritten(item.id, repo, base, head),
      resolved: opts.resolved,
    })
    const classify = deep ? undefined : (opts.classify ?? (await this.reviewFor(item)).classify)
    // the failing case is asked for by the prompt: `weight` reads with the prompts of before. A
    // working dir overrides either one by its own name; for `weight`, a working dir's own
    // review.md (or review-round.md) from before the split is still its prompt, unless it has a
    // review-weight.md (review-round-weight.md) as well.
    const stem = round ? 'review-round' : 'review'
    const { name: template, text: prompt } = deep
      ? { name: 'review-deep.md', text: await this.base.paths.prompt('review-deep.md') }
      : classify === 'weight'
        ? await this.base.paths.promptOf([`${stem}-weight.md`, `${stem}.md`])
        : { name: `${stem}.md`, text: await this.base.paths.prompt(`${stem}.md`) }
    const guarded = guardedPathsJson(opts.paths ?? [])
    // one pass: text put in (a path name, the task, the diff) is never read as a placeholder
    const brief = prove
      ? `${(await this.base.paths.prompt('review-prove.md')).replaceAll('{{timeout_s}}', String(timeout_s)).trimEnd()}\n\n`
      : ''
    const values: Record<string, string> = {
      workspace: prove ? THROWAWAY_TREE : READ_ONLY_TREE,
      prove: brief,
      paths: guarded,
      issue,
      factory,
      diff: guardedDiff?.text ?? diffForPrompt(diff),
      from: base.slice(0, 7),
      findings: round ? sentFindingsList(round.previous, round.sent) : '',
    }
    const text = prompt.replace(
      /\{\{(workspace|prove|paths|issue|factory|diff|from|findings)\}\}/g,
      (_, key: string) => values[key] ?? '',
    )
    const readOnce = async () => {
      const runId = runIdFor(`${item.id}-${deep ? 'deep-' : ''}review`)
      const dir = await items.store.runDir(runId)
      await writeFile(join(dir, 'diff.patch'), diff)
      const tree = await repo.exportTree(head)
      // a proving reading: the head's dependencies, installed (or found) on the pristine export
      // before the reader writes anything, mounted read-only as in a write run. A reader without
      // them can still write tests; the factory's own proof run installs them again.
      let nm: DepsMount | undefined
      if (prove)
        nm = await ensureDeps(this.deps.sandbox, profile, tree, item.repo, say, {
          tree: head,
        }).catch((e: Error) => {
          say(`${who}: no dependencies for the reader's tests: ${e.message}`)
          return undefined
        })
      // a proving reading's export is removed by the caller once its test files are taken out
      const { agent, usage, record } = await this.base.launcher
        .launch(item, {
          id: runId,
          dir,
          kind: prove ? 'proving-review' : 'review',
          seq: null,
          head,
          label: `${item.id} ${deep ? 'deep ' : ''}review`,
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
          ...(nm ? { volumes: nm.volumes, tmpfs: nm.scratch } : {}),
          ...(prove ? {} : { cleanup: () => rm(tree, { recursive: true, force: true }) }),
        })
        .catch(async (e: Error) => {
          if (prove) await rm(tree, { recursive: true, force: true })
          throw e
        })
      await record({ signal: null, commit: null, verification: null }).catch(async (e: Error) => {
        if (prove) await rm(tree, { recursive: true, force: true })
        throw e
      })
      return { runId, dir, agent, usage, tree: prove ? tree : undefined }
    }
    let report: ReviewReport | null = null
    let verdict: ReviewVerdict = 'error'
    let word = ''
    /** why the first report was read once more, and that first reading's run; null = it was not */
    let retried: { text: string; run_id: string } | null = null
    /** the model API's rate limit ended the reading (`rateLimited`): how long it asked to wait */
    let limited: { retryAfterS?: number } | undefined
    /** the report did not parse and was not read once more: the review budget is spent */
    let budget = false
    const agents: AgentResult[] = []
    let runId = ''
    let runDir = ''
    /** the test files the reading's findings name, taken out of its export */
    let taken: Awaited<ReturnType<typeof takeProofFiles>> | undefined
    // A report that does not parse (cut off, malformed JSON) is a fault of the model's output:
    // the change is read once more before the reading counts as failed.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const run = await readOnce()
      // a proving reading's export goes whatever happens: only the named test files leave it
      try {
        agents.push(run.agent)
        runId = run.runId
        runDir = run.dir
        if (run.agent.exit !== 'ok') {
          verdict = 'error'
          limited = rateLimited(run.agent, run.usage)
          word = `${who} failed: agent ${run.agent.exit}${limited ? " (the model API's rate limit)" : ''}`
          break
        }
        try {
          report = round
            ? classified(
                roundReport(
                  round.previous,
                  round.sent,
                  parseRoundAnswer(run.agent.finalText),
                  base,
                ),
                classify ?? 'scenario',
              )
            : parseReview(run.agent.finalText, reader, classify)
          verdict = reviewVerdict(report)
          word = renderReview(report, reader)
        } catch (e) {
          verdict = 'error'
          const why = (e as Error).message.replace(/\s+/g, ' ').slice(0, 300)
          word = `${who} failed: ${why}`
          if (attempt === 1 && opts.budgetSpent?.(spentOver(agents).cost_usd ?? 0)) {
            // the budget is spent: not read once more, and the reading stays failed
            budget = true
            word = `${who} failed: ${why}; not read once more: ${stopText('budget')}`
            break
          }
          // `review.after_pr_cap_per_reading`: the cap after the pull request opened, likewise
          const capped = attempt === 1 ? opts.afterPrCap?.(spentOver(agents).cost_usd) : undefined
          if (capped) {
            word = `${who} failed: ${why}; not read once more: ${capped}`
            break
          }
          if (attempt === 1)
            retried = {
              text: `${who}'s report could not be read: ${why}; reading once more`,
              run_id: runId,
            }
          continue
        }
        if (run.tree) taken = await takeProofFiles(run.tree, report.findings)
        break
      } finally {
        if (run.tree) await rm(run.tree, { recursive: true, force: true })
      }
    }
    // ids before anything refers to the findings (their proofs): the task's, for a reading that
    // is recorded; else their places
    if (report)
      report = opts.record
        ? items.findingIds.assign(item.id, reader, runId, report)
        : placeIds(report)
    let proofs: ReadingProofs | undefined
    if (prove && report) {
      proofs = await this.proveReading(item, head, report, taken, {
        profile,
        timeout_s,
        dir: runDir,
        log: say,
      })
      word = renderReview(report, reader, proofs.results)
    }
    return {
      text: word,
      report,
      retried,
      budget,
      proofs,
      rateLimited: limited,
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
   * Run the tests a proving reading's findings name (`taken` out of its export) on a fresh export
   * of `head`, in a fresh container without network or credentials (`proveFindings`), and say per
   * finding that names a test whether it is proven. A proof run that cannot be made leaves each
   * such finding claimed, with the reason; the reading stands either way. The runner's output is
   * kept in the run's directory (`proof.log`).
   */
  private async proveReading(
    item: WorkItem,
    head: string,
    report: ReviewReport,
    taken: { files: ProofFile[]; refused: Map<string, string> } | undefined,
    o: {
      profile: Awaited<ReturnType<FactoryBase['profiles']['forTask']>>
      timeout_s: number
      dir: string
      log: (m: string) => void
    },
  ): Promise<ReadingProofs> {
    const files = taken?.files ?? []
    const proved = await proveFindings(
      {
        sandbox: this.deps.sandbox,
        profile: o.profile,
        repo: this.base.paths.repo(item.id),
        repoName: item.repo,
        timeout_s: o.timeout_s,
        log: o.log,
      },
      head,
      files,
      report.findings,
    ).catch((e: Error) => ({
      log: `the proof run could not be made: ${e.message}\n`,
      results: report.findings.flatMap((f): ProofResult[] =>
        f.test && f.id !== undefined
          ? [
              {
                finding_id: f.id,
                test: f.test,
                test_name: f.test_name ?? null,
                assertion: f.assertion ?? null,
                state: 'claimed',
                reason: 'no_report',
                outcome: 'no_report',
                detail: `the proof run could not be made: ${e.message.slice(0, 300)}`,
              },
            ]
          : [],
      ),
    }))
    // a file refused when it was taken out never ran: say why, whatever else went wrong
    const results = proved.results.map((r): ProofResult => {
      const why = taken?.refused.get(r.test)
      return why
        ? {
            ...r,
            state: 'claimed',
            reason: 'not_run',
            outcome: 'not_run',
            detail: `not taken from the reader's export: ${why}`,
          }
        : r
    })
    if (proved.log && o.dir) await writeFile(join(o.dir, 'proof.log'), proved.log).catch(() => {})
    return { results, files }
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

  /**
   * the proven tests of `findings`, sent from `reading`: a finding's proofs joined by its id over
   * every reading of the task (a proof an earlier reading made counts), the reading's own first,
   * then the newest
   */
  private provenOf(
    reading: { run_id: string; item_id: string; report: ReviewReport | null } | undefined,
    findings: ReviewFinding[],
  ): ProvenTest[] {
    if (!reading?.report || !findings.length) return []
    const all = this.items.pulls.itemProofs(reading.item_id)
    const own = all.filter((p) => p.run_id === reading.run_id)
    const others = all.filter((p) => p.run_id !== reading.run_id).reverse()
    return provenTests([...own, ...others], findings)
  }

  /** every reading of the task, both readers' */
  private allReadings(id: string) {
    return [...this.items.pulls.reviews(id, 'second'), ...this.items.pulls.reviews(id, 'deep')]
  }

  /** the proven findings open at `head` (`fix-round.ts` `openProven`) */
  private openProvenFindings(id: string, head: string, rules: ProvenRules) {
    const { pulls } = this.items
    return openProven(
      this.allReadings(id),
      pulls.itemProofs(id),
      pulls.proofChecks(id),
      head,
      rules,
    )
  }

  /**
   * The titles of the proven findings open at `head`, for the merge decision. With
   * `review.prove_after_fix` off, those a reading of `head` itself proved: only a finding carried
   * past its reading stops counting ({@link provenRules}). Settings that cannot be read count as
   * the factory's.
   */
  async provenOpen(item: WorkItem, head: string): Promise<string[]> {
    const factory = this.operatorReviewFor(item)
    const settings = await this.reviewFor(item).catch(() => factory)
    return this.openProvenFindings(item.id, head, provenRules(settings)).map((f) => f.title)
  }

  /**
   * After the agent answered proven findings (`review.prove_after_fix`), and with
   * `review.prove_every_head` on any proven finding of an earlier head, sent or not: each one's
   * test runs again on `head`, unchanged, as the reader's tests ran (`fix-round.ts`), and what it did is
   * kept for that head (`work_proof_checks`). One that passes closes its finding at `head` only,
   * one that does not keeps it open; every new head runs it again. A test the agent refused
   * (`summary`) goes, with its refusal, to the timeline and, while the pull request is open, to a
   * comment on it, once per finding and reason: none when the pull request was given that refusal
   * already (`refusal_said`: its opening body, or a comment that was posted); before it opens, the
   * pull request's body says it. A run that cannot be made leaves the findings open.
   */
  private async recheckProven(
    item: WorkItem,
    head: string,
    summary: string,
    log: (m: string) => void,
    runId: string | undefined,
    dir: string,
  ) {
    const { items } = this
    // a repository file that cannot be read counts as the operator's settings, as in provenOpen:
    // otherwise its proofs would stay open with nothing that could ever run them again
    const settings = await this.reviewFor(item).catch(() => this.operatorReviewFor(item))
    if (!provesAfterFix(settings)) return
    const checks = toRecheck(
      this.allReadings(item.id),
      items.pulls.itemProofs(item.id),
      items.pulls.proofChecks(item.id),
      head,
      provenRules(settings),
    )
    if (!checks.length) return
    const refusals = parseRefusals(summary)
    let results: Rechecked[]
    try {
      const profile = await this.base.profiles.forTask(item)
      const done = await recheckProofs(
        {
          sandbox: this.deps.sandbox,
          profile,
          repo: this.base.paths.repo(item.id),
          repoName: item.repo,
          timeout_s: proveTimeout(settings),
          log,
        },
        head,
        checks,
        refusals,
      )
      results = done.results
      if (done.log) await writeFile(join(dir, 'proof-after-fix.log'), done.log).catch(() => {})
    } catch (e) {
      const why = `the test run could not be made: ${(e as Error).message.slice(0, 300)}`
      results = checks.map((c) => {
        const refusal = refusals.get(c.proof.test_path)
        return { ...c, outcome: 'no_report' as const, detail: why, ...(refusal ? { refusal } : {}) }
      })
    }
    for (const r of results)
      items.pulls.setProofAfterFix(r.proof.run_id, r.proof.finding_id, r.outcome, {
        head,
        detail: r.detail,
        ...(r.refusal ? { refusal: r.refusal } : {}),
      })
    const text = recheckedText(head, results)
    items.event(item.id, 'factory', 'review', text, runId)
    log(text.split('\n')[0] as string)
    // a re-run that could not be made holds the merge as before, and is said once for the head
    const notRerun = notRerunText(head, results)
    if (notRerun) {
      items.event(item.id, 'factory', 'review', notRerun, runId)
      log(notRerun.split('\n')[0] as string)
    }
    // a finding the loop marked fixed whose test failed here is open again
    // (`review.reopen_on_failed_rerun`); one whose re-run gave no result is not
    const reopened = reopensOnFailedRerun(settings)
      ? toReopen(
          items.loops.findings(item.id),
          results.map((r) => ({ finding_id: r.proof.finding_id, outcome: r.outcome })),
          head,
        )
      : []
    for (const { row, reason } of reopened) {
      items.loops.setOutcome(row.id, 'open', { reason })
      const said = `review loop: "${row.title}" (${readerName(row.reader)}), fixed${row.round ? ` in round ${row.round}` : ''}, is open again: ${reason}`
      items.event(item.id, 'factory', 'review', said, runId)
      log(said)
    }
    // before the pull request opens its body says them; after, each is a comment of its own
    const pr = items.pulls.pr(item.id)
    if (!pr) return
    // a reopened finding: its body's loop section said fixed. Once per finding and head: a test
    // runs once per head, and only a row that was fixed is reopened
    for (const { row, reason } of reopened)
      await this.reply(
        item,
        pr.number,
        `${forgeSafe(reopenedText(row, reason))}\n\n— codetiller · ${item.id}`,
        runId,
      )
    // once per finding and reason: a refusal the pull request was given already (in the body it
    // opened with, or a comment that was posted) is not said again; one that was not, is
    for (const r of results)
      if (
        r.refusal &&
        r.refusal !== r.proof.refusal_said &&
        (await this.reply(
          item,
          pr.number,
          `**Proven test refused.** ${forgeSafe(refusalText(r, r.refusal))}\n\n— codetiller · ${item.id}`,
          runId,
        ))
      )
        items.pulls.setRefusalSaid(r.proof.run_id, r.proof.finding_id, r.refusal)
  }

  /**
   * Tell the PR what a run did. A failed comment is a timeline note, never a failed run. True =
   * the comment was posted.
   */
  async reply(
    item: WorkItem,
    number: number,
    body: string,
    runId: string | undefined,
  ): Promise<boolean> {
    const { forge } = this.deps
    if (!forge) return false
    try {
      await forge.comment(item.repo, number, body)
      return true
    } catch (e) {
      const message = `PR comment failed: ${(e as Error).message.slice(0, 300)}`
      this.items.event(item.id, 'factory', 'pr', message, runId)
      return false
    }
  }
}

/**
 * which proven findings outlive their reading under `settings`: none with `review.prove_after_fix`
 * off, else as `review.prove_every_head` says
 */
export const provenRules = (settings: ReviewSettings): ProvenRules => ({
  afterFix: provesAfterFix(settings),
  everyHead: provesEveryHead(settings),
})

/**
 * Was the write run `runId` queued by findings sent to the agent (by a person, or by the factory's
 * automatic round) and by nothing else? The window is anchored as the run's messages are
 * (`WorkItems.pendingMessageEvents`): after the last write run before it that the model API's
 * rate limit did not cut off (`cutOff`). In it: at least one `enqueued` entry, each of them
 * findings being sent, no message to the agent but the findings themselves (one per sending),
 * and no other run start: a run cut off in between left its own messages (a `/tiller` comment)
 * or an open merge (an update from the base branch) for this run to carry, so it is not a round.
 * A run with no `enqueued` entry since the one before (a retry) is not either.
 */
export function answersSentFindings(
  events: WorkEvent[],
  runId: string,
  cutOff: ReadonlySet<string> = new Set(),
): boolean {
  const started = events.find((e) => e.kind === 'run_started' && e.run_id === runId)
  if (!started) return false
  const before = events.findLast(
    (e) => e.kind === 'run_started' && e.id < started.id && !cutOff.has(e.run_id ?? ''),
  )
  const between = events.filter((e) => e.id < started.id && (!before || e.id > before.id))
  if (between.some((e) => e.kind === 'run_started')) return false
  const queued = between.filter((e) => e.kind === 'enqueued')
  const sent = (e: WorkEvent) =>
    (e.actor === 'human' && e.cause === 'findings_by_hand') ||
    (e.actor === 'factory' && e.cause === 'review_round')
  const messages = between.filter((e) => e.kind === 'message')
  return queued.length > 0 && queued.every(sent) && messages.length === queued.length
}

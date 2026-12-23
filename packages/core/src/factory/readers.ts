import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { keyRefusedText } from '../agents/agent.js'
import { configHash } from '../config/config.js'
import { type DepsMount, ensureDeps } from '../sandbox/deps.js'
import { runIdFor } from '../util/ids.js'
import { type FactoryBase, PREFLIGHT_RUN, readOnlyLimitsFrom } from './base.js'
import type { FactoryDeps } from './deps.js'
import {
  notRerunText,
  openProven,
  type ProvenRules,
  provenTests,
  type Rechecked,
  recheckedText,
  recheckProofs,
  refusalText,
  toRecheck,
} from './fix-round.js'
import { forgeSafe } from './forge-text.js'
import { hasCommit, isAncestor, repoFactoryFile, unchangedSince } from './git-read.js'
import type { WorkItems } from './items.js'
import { spentOver } from './launcher.js'
import { lockfileRecords, vouchedFor } from './lockfile.js'
import { readManifest } from './manifest.js'
import { issueText } from './messages.js'
import { detailOf, type WorkEvent, type WorkItem, type WorkRun } from './model.js'
import { replyOnPr } from './pr-reply.js'
import { type ProofFile, type ProofResult, proveFindings, takeProofFiles } from './proof.js'
import { readTwice } from './read-twice.js'
import type { TaskRepo } from './repo.js'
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
  guardedPathsJson,
  type LockfileWrite,
  MAX_DIFF_CHARS,
  operatorReview,
  type ProofMark,
  type ProvenTest,
  parseRefusals,
  parseReview,
  parseRoundAnswer,
  placeIds,
  proves,
  provesAfterFix,
  provesEveryHead,
  proveTimeout,
  REVIEW_DEFAULTS,
  type Reader,
  type ReviewFinding,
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
  roundReport,
  sendsDeep,
  sentFindingsList,
} from './review.js'
import { expectedRoundCost, reopenedText, stopText, toReopen } from './review-loop.js'

/** how one reading of a change is made: see {@link Readers.readChange} */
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
   * is counted ({@link Readers.budgetCheck})? Asked before a report that does not parse is read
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

/** the workspace sentence of a reader's prompt (`{{workspace}}`) */
const READ_ONLY_TREE =
  'The repository with the change applied is in /workspace, read-only. Do not try to change anything.'
const THROWAWAY_TREE =
  'The repository with the change applied is in /workspace: a throwaway copy, yours to write and run tests in (see "Back a finding with a test" below). Nothing you change there reaches the change or its branch.'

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

/** own prompts that were said not to be read ({@link Readers.warnUnreadPrompt}): once a process */
const unreadTold = new Set<string>()

/**
 * The readers of a verified change: the second reader, the deep reader of the paths `review.deep`
 * lists, the tests that prove their findings, and the proven findings still open at a head. What
 * goes back to the agent of what they say is the review loop's (`loop-step.ts`).
 */
export class Readers {
  private readonly deps: FactoryDeps
  private readonly items: WorkItems

  constructor(private readonly base: FactoryBase) {
    this.deps = base.deps
    this.items = base.items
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
  async secondRead(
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
  readerSays(item: WorkItem, reader: Reader, text: string, runId?: string) {
    this.items.event(item.id, 'factory', 'review', text, {
      runId,
      detail: { reader },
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
    // a branch made again from a new base: its repository no longer has the commit read last.
    // Any other failure to tell is an error of the reading, not a "no"
    if (!(await hasCommit(repo, previous.head))) return undefined
    if (!(await isAncestor(repo, previous.head, head))) return undefined
    return { from: previous.head, previous: previous.report, sent: previous.sent }
  }

  /** the paths `base..head` changes; a renamed file under both its paths */
  async changedPaths(id: string, base: string, head: string): Promise<string[]> {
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
   * The review settings the operator decides for the task's repository: tiller.yaml
   * `factory.review` with `factory.repos.<repo>.review` over it. A repository's own file may only
   * lower them (`reviewFor`).
   */
  operatorReviewFor(item: WorkItem): ReviewSettings {
    return operatorReview(this.deps.review ?? REVIEW_DEFAULTS, this.deps.repos?.[item.repo]?.review)
  }

  /**
   * The second reader's settings for a task: the repository's `.factory/factory.yaml` at the
   * task's base commit (from git, never the agent's workspace) over tiller.yaml.
   */
  async reviewFor(item: WorkItem): Promise<ReviewSettings> {
    const factory = this.operatorReviewFor(item)
    const repo = this.base.paths.repo(item.id)
    if (!(await repo.exists())) return factory
    return resolveReview(factory, await repoFactoryFile(repo, item.base_commit))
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
   * With `review.classify: weight`, the working dir's own `name` (`review.md`, `review-round.md`)
   * is not read. One without a `weightName` next to it may be from before the two were apart and
   * meant for these readings: said once, with the copy to make.
   */
  private async warnUnreadPrompt(name: string, weightName: string) {
    const own = await this.base.paths.ownPrompt(name)
    if (!own || unreadTold.has(own) || (await this.base.paths.ownPrompt(weightName))) return
    unreadTold.add(own)
    this.base.log(
      `warning: ${own} is not read with review.classify: weight, which reads ${weightName}: to keep your prompt for it, copy ${name} to ${weightName} in the same directory`,
    )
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
    // the failing case is asked for by the prompt: `weight` reads with prompts of its own
    const stem = round ? 'review-round' : 'review'
    const template = deep
      ? 'review-deep.md'
      : classify === 'weight'
        ? `${stem}-weight.md`
        : `${stem}.md`
    if (classify === 'weight') await this.warnUnreadPrompt(`${stem}.md`, template)
    const prompt = await this.base.paths.prompt(template)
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
    /** why the first report was read once more, and that first reading's run; null = it was not */
    let retried = null as { text: string; run_id: string } | null
    /** the report did not parse and was not read once more: the review budget is spent */
    let budget = false
    /** the test files the reading's findings name, taken out of its export */
    let taken: Awaited<ReturnType<typeof takeProofFiles>> | undefined
    const reading = await readTwice({
      read: readOnce,
      parse: ({ agent }) => {
        const report = round
          ? classified(
              roundReport(round.previous, round.sent, parseRoundAnswer(agent.finalText), base),
              classify ?? 'scenario',
            )
          : parseReview(agent.finalText, reader, classify)
        return { report, verdict: reviewVerdict(report), word: renderReview(report, reader) }
      },
      failure: ({ agent }, limited) =>
        agent.key_refused
          ? keyRefusedText(agent.key_refused)
          : `agent ${agent.exit}${limited ? " (the model API's rate limit)" : ''}`,
      again: (why, run) => {
        retried = {
          text: `${who}'s report could not be read: ${why}; reading once more`,
          run_id: run.runId,
        }
      },
      notAgain: (cost_usd) => {
        // the budget is spent: not read once more, and the reading stays failed
        budget = opts.budgetSpent?.(cost_usd ?? 0) ?? false
        // `review.after_pr_cap_per_reading`: the cap after the pull request opened, likewise
        return budget ? stopText('budget') : opts.afterPrCap?.(cost_usd)
      },
      // a proving reading's export goes whatever happens: only the named test files leave it
      settle: async ({ tree }, read) => {
        if (!tree) return
        try {
          if (read) taken = await takeProofFiles(tree, read.report.findings)
        } finally {
          await rm(tree, { recursive: true, force: true })
        }
      },
      now: () => this.base.rateLimits.now(),
    })
    const { agents, limited } = reading
    const { runId, dir: runDir } = reading.run
    const verdict: ReviewVerdict = reading.report?.verdict ?? 'error'
    let report: ReviewReport | null = reading.report?.report ?? null
    let word = reading.report?.word ?? `${who} failed: ${reading.failed}`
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
   * nothing), none of a commit that is no longer on the branch, no file that changed after it (a
   * later write names it again; an edit of the agent's is not the factory's), none that is as the
   * base has it. `derived`: those vouched for at this head (`vouchedFor`), whatever was then.
   */
  private async lockfilesWritten(
    id: string,
    repo: TaskRepo,
    base: string,
    head: string,
  ): Promise<LockfileWrite[]> {
    const written = this.items.events(id).flatMap((e) => detailOf(e, 'lockfile_written') ?? [])
    if (!written.length) return []
    const records = lockfileRecords(this.items.events(id))
    const commits = (await repo.git(['rev-list', `${base}..${head}`])).split('\n').filter(Boolean)
    const out: LockfileWrite[] = []
    for (const w of written) {
      if (!commits.some((c) => c.startsWith(w.commit))) continue
      const still = await unchangedSince(repo, w.commit, head, w.files)
      const asBase = await unchangedSince(repo, base, head, still)
      const files = still.filter((f) => !asBase.includes(f))
      if (files.length)
        out.push({ ...w, files, derived: await vouchedFor(repo, records, files, base, head) })
    }
    return out
  }

  /**
   * the proven tests of `findings`, sent from `reading`: a finding's proofs joined by its id over
   * every reading of the task (a proof an earlier reading made counts), the reading's own first,
   * then the newest
   */
  provenOf(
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
  allReadings(id: string) {
    return [...this.items.pulls.reviews(id, 'second'), ...this.items.pulls.reviews(id, 'deep')]
  }

  /** the proven findings open at `head` (`fix-round.ts` `openProven`) */
  openProvenFindings(id: string, head: string, rules: ProvenRules) {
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
  async recheckProven(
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
    items.event(item.id, 'factory', 'review', text, { runId })
    log(text.split('\n')[0] as string)
    // a re-run that could not be made holds the merge as before, and is said once for the head
    const notRerun = notRerunText(head, results)
    if (notRerun) {
      items.event(item.id, 'factory', 'review', notRerun, { runId })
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
      items.event(item.id, 'factory', 'review', said, { runId })
      log(said)
    }
    // before the pull request opens its body says them; after, each is a comment of its own
    const pr = items.pulls.pr(item.id)
    if (!pr) return
    // a reopened finding: its body's loop section said fixed. Once per finding and head: a test
    // runs once per head, and only a row that was fixed is reopened
    for (const { row, reason } of reopened)
      await replyOnPr(
        this.base,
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
        (await replyOnPr(
          this.base,
          item,
          pr.number,
          `**Proven test refused.** ${forgeSafe(refusalText(r, r.refusal))}\n\n— codetiller · ${item.id}`,
          runId,
        ))
      )
        items.pulls.setRefusalSaid(r.proof.run_id, r.proof.finding_id, r.refusal)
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

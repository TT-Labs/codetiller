import { withoutKeyReason } from '../agents/agent.js'
import type { CiCheck } from './forge.js'
import { forgeSafe } from './forge-text.js'
import type { WorkItem } from './model.js'
import type { Verification } from './verdict.js'
import { verificationSummary } from './verify-text.js'

/**
 * Normalized task context for the agent: text only, never tracker credentials. `messages` are a
 * human's; `fromFactory` what the factory decided or found on its own, under a heading of its own,
 * so the agent is not told a human said it.
 */
export function issueText(
  item: WorkItem,
  messages: string[],
  questions: string[] = [],
  fromFactory: string[] = [],
  /** the approach a person approved (or wrote) before the first run; under its own heading */
  approach?: string,
): string {
  // what the preflight asked, so the human's answers below make sense to the implementing agent
  const asked = questions.length
    ? `\n\n## Questions raised before the run\n\n${questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}`
    : ''
  // its own headings go one level down, under the section's
  const approved = approach?.trim()
    ? `\n\n## Approved approach\n\nA person approved this approach before the run. Follow it; if the code shows it cannot work, say so instead of doing something else.\n\n${approach.trim().replace(/^(#{1,5})(?=[ \t])/gm, '#$1')}`
    : ''
  const extra = messages.length
    ? `\n\n## Additional instructions from the human\n\n${messages.join('\n\n')}`
    : ''
  const factory = fromFactory.length ? `\n\n## From the factory\n\n${fromFactory.join('\n\n')}` : ''
  return `# ${item.title}\n\n${item.body}${asked}${approved}${factory}${extra}`
}

/** What the agent is told when the repository's CI failed on the commit it delivered. */
export function ciMessage(head: string, logs: { check: CiCheck; log: string | null }[]): string {
  return [
    `CI failed on the pull request for the commit you delivered (${head.slice(0, 7)}). The factory's own verification passed on it, so the failing checks run something verification does not (for example lint, a type check, a build). Failing checks: ${logs.map((l) => l.check.name).join(', ')}.`,
    ...logs.map(({ check, log }) =>
      log
        ? `### ${check.name}: the end of its log\n\n\`\`\`\n${log.slice(-6000)}\n\`\`\``
        : `### ${check.name}\n\nIts log is not available here${check.url ? ` (${check.url})` : ''}. Work out from the repository's CI configuration what this check runs.`,
    ),
    'Fix what the checks complain about. Run the same commands yourself where the sandbox allows it (it has no network), then finish as usual.',
  ].join('\n\n')
}

/** Why a head is not verified: `files` still carry conflict markers (`TaskRepo.markers`). */
export const markersRemain = (files: string[]) =>
  `verification failed: conflict markers remain in ${files.slice(0, 10).join(', ')}`

/** the branch an update merged, in words: `branch` undefined = the default branch */
const merged = (branch: string | undefined) =>
  branch ? `the base branch \`${branch}\`` : 'the default branch'

/** What the agent is told when the factory's merge of the task's branch left conflicts. */
export function conflictMessage(base: string, files: string[], branch?: string): string {
  const what = merged(branch)
  return [
    `${cap(what)} moved while this task was open. The factory merged it (${base.slice(0, 8)}) into your branch and these files have conflicts:`,
    files.map((f) => `- ${f}`).join('\n'),
    `The files contain conflict markers (\`<<<<<<<\`, \`=======\`, \`>>>>>>>\`). Resolve every one so that both your change and what ${what} changed keep working, then run the checks.`,
    `The git repository in /workspace is a scratch copy and does not show this merge: work on the files, do not use git to resolve it. Other files changed too, because ${what} moved; that is expected.`,
  ].join('\n\n')
}

/**
 * What every run is told while a merge from the base branch is open, whether or not the message
 * of the update that opened it is still pending (a restarted worker, an update cut short).
 */
export function openMergeMessage(files: string[]): string {
  return [
    'A merge of the base branch into your branch is still open. Git still records these files as conflicting:',
    files.map((f) => `- ${f}`).join('\n'),
    'Look for conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) in them and resolve every one that is left, so that both your change and what the base branch changed keep working, then run the checks. Your commit concludes the merge: a marker left in a file ends up in it.',
    'The git repository in /workspace is a scratch copy and does not show this merge: work on the files, do not use git to resolve it.',
  ].join('\n\n')
}

/** What the agent is told when the task's branch merged without conflicts but the tests now fail. */
export function brokenMergeMessage(base: string, verdict: string, branch?: string): string {
  const what = merged(branch)
  return [
    `${cap(what)} moved while this task was open. The factory merged it (${base.slice(0, 8)}) into your branch. There were no textual conflicts, but verification of the merged result fails:`,
    verdict,
    `Make your change work on top of the new ${what.slice('the '.length)} (the code around it changed), then run the checks. The git repository in /workspace is a scratch copy and does not show this merge.`,
  ].join('\n\n')
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** The factory's checks as a PR section: the verification verdict and, if there is one, the second reader's word. */
export function checks(d: { note: string; reading?: string }): string {
  // test names, paths and the reader's text all come from agents: neutralized like their other text
  return [
    `## Verification\n\n${forgeSafe(d.note)}`,
    ...(d.reading ? [`## Second reader\n\n${forgeSafe(withoutKeyReason(d.reading))}`] : []),
  ].join('\n\n')
}

/** what the body of every pull request the factory opens for a task says: tells its own again */
export const openedFor = (id: string) => `Opened by codetiller for ${id};`

export function prBody(
  item: WorkItem,
  summary: string,
  v: Verification,
  reading?: string,
  attempt?: string,
  /** factory notes on what the tests cannot say (a dependency nothing imports) */
  note?: string,
  /**
   * proven findings still open after a review round, with the agent's refusals and their tests
   * (`fix-round.ts` `provenSection`): rounds before the pull request; later ones are comments
   */
  proven?: string,
  /**
   * the review loop's rounds and findings with their outcomes (`review-loop.ts` `loopSection`),
   * open and refused first: what the person has to decide
   */
  loop?: string,
): string {
  return [
    ...(attempt ? [attempt] : []),
    forgeSafe(summary) || '(agent gave no summary)',
    checks({ note: verificationSummary(v, item.source), reading }),
    // the reader's test and the agent's reason are agents' text: neutralized like the rest
    ...(proven ? [forgeSafe(proven)] : []),
    // the readers' titles and the agent's refusals are agents' text: neutralized like the rest
    ...(loop ? [forgeSafe(loop)] : []),
    // what the verdict is worth: the suite ran the agent's own code and tests
    "Verification ran the repository's tests on this change in a sandbox, against the tests that passed before it. It says the tests still run and pass, not that the change is right: the diff is what you review.",
    ...(note ? [note] : []),
    `${openedFor(item.id)} merge is a human decision.${issueRef(item)}`,
  ].join('\n\n')
}

/**
 * For a pull request of one of several attempts: which one it is, on which model, and the others,
 * so whoever reviews compares them and picks one.
 */
export function attemptNote(
  id: string,
  group: { id: string; position: number; model: string | null; pr: number | null }[],
): string | undefined {
  if (group.length < 2) return undefined
  const me = group.find((a) => a.id === id)
  if (!me) return undefined
  const model = (m: string | null) => m ?? 'the default model'
  const others = group
    .filter((a) => a.id !== id)
    .map((a) => `${a.id} on ${model(a.model)}${a.pr ? ` (#${a.pr})` : ''}`)
  return `> [!NOTE]\n> Attempt ${me.position} of ${group.length}, on ${model(me.model)}. The others: ${others.join(', ')}. Compare them and pick one with \`tiller task pick <id>\`; merge only that one.`
}

/** `Closes #N` for an issue of the same repo (GitHub links and closes it on merge), else a link. */
export function issueRef(item: Pick<WorkItem, 'repo' | 'external_url'>): string {
  if (!item.external_url) return ''
  const own = item.external_url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)$/)
  return own && own[1] === item.repo ? `\n\nCloses #${own[2]}` : `\n\nTask: ${item.external_url}`
}

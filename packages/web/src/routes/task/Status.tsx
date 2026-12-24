import { clsx } from 'clsx'
import { type ReactNode, useState } from 'react'
import {
  type TaskDetail,
  useEnqueue,
  useFixCi,
  useParkTask,
  useSendReview,
  useSetExperiment,
  useUnparkTask,
  useUpdateTask,
  useVerifyAgain,
} from '../../api'
import { Markdown } from '../../components/Markdown'
import { Badge, type Tone } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Card, ExternalA } from '../../components/ui/layout'
import { ErrorBox } from '../../components/ui/states'
import { duration, usd, when } from '../../format'
import { verdictOf } from './Preflight'

// keyed by string: a state added on the server renders as plain text
const CI: Record<string, { label: string; tone: Tone }> = {
  passed: { label: 'passed', tone: 'success' },
  failed: { label: 'failed', tone: 'danger' },
  pending: { label: 'running', tone: 'neutral' },
  none: { label: 'no checks', tone: 'neutral' },
}

// keyed by string: a verdict added on the server renders as plain text
const READER: Record<string, { label: string; tone: Tone }> = {
  ok: { label: 'no concerns', tone: 'success' },
  notes: { label: 'notes', tone: 'neutral' },
  concerns: { label: 'concerns', tone: 'warning' },
  error: { label: 'failed', tone: 'neutral' },
}

const VERIFICATION: Record<string, { label: string; tone: Tone }> = {
  pass: { label: 'passed', tone: 'success' },
  fail: { label: 'failed', tone: 'danger' },
  error: { label: 'no report', tone: 'danger' },
  none: { label: 'not run', tone: 'neutral' },
}

/** The branch the task's pull request targets, in words: the one recorded when it opened. */
function targetWords(data: TaskDetail): string {
  return data.prTarget ? `the base branch ${data.prTarget}` : 'the default branch'
}

/**
 * In PREFLIGHT, the step is the approach rather than the assessment: the assessment is over (or
 * off) and an approach was asked for. One the repository's paths call for shows once written.
 */
const writingApproach = (data: TaskDetail) =>
  (data.preflight ? data.preflight.verdict !== 'rate_limited' : !data.preflightLimits) &&
  // written again after a failed one: still `failed` until the new text is in
  (data.approach?.state === 'requested' || data.approach?.state === 'failed')

/** Why a part is held when the part before it was cancelled and not replaced, and what releases it. */
const cancelledBefore = (id: string) =>
  `${id}, the part before it, was cancelled and not replaced: it starts when a person starts it without waiting, or when ${id} is replaced (split, or another attempt of it picked).`

/** What the task is waiting for, in one sentence: the question every visit starts with. */
function waitingFor(data: TaskDetail): string {
  const { item, pr, preflight, verification, runs } = data
  switch (item.state) {
    case 'IMPORTED':
      if (data.order?.waitsFor?.state === 'CANCELLED')
        return `Not started. ${cancelledBefore(data.order.waitsFor.id)}`
      if (data.order?.waitsFor)
        return `Not started. It builds on ${data.order.waitsFor.id}, the part before it: enqueue it now and it starts when that one is merged.`
      if (data.hold) return `Not started. Enqueued now, it ${data.hold.text}.`
      return 'Not started. Enqueue a run to start the agent.'
    case 'QUEUED':
      if (data.order?.waitsFor?.state === 'CANCELLED')
        return `Queued, held. ${cancelledBefore(data.order.waitsFor.id)}`
      if (data.order?.waitsFor)
        return `Queued. Starts when ${data.order.waitsFor.id}, the part before it, is merged.`
      if (data.hold) return `Queued. It ${data.hold.text}.`
      return data.canRun
        ? 'Queued: waiting for the worker to pick it up.'
        : 'Queued, but no worker can run it: the model key is missing.'
    case 'PREFLIGHT':
      // the approach is written after the preflight (or without one): same state, other step
      return writingApproach(data)
        ? 'A read-only agent is writing the approach; the first run waits until you approve it.'
        : 'A read-only agent is assessing the task before the first run.'
    case 'RUNNING':
      return `The agent is working (run ${runs.length}).`
    case 'WAITING_FOR_HUMAN':
      if (runs.length === 0 && data.approach?.state === 'waiting')
        return 'Stopped before the first run: the approach waits for you. Approve it, or correct it; the run follows the approved text.'
      if (runs.length === 0 && data.approach?.state === 'failed')
        return 'Stopped before the first run: the approach could not be written. Have it written again, write it yourself, or cancel.'
      if (runs.length === 0 && preflight)
        return preflight.verdict === 'too_large'
          ? 'Stopped before the first run: the preflight estimates it is too large for one run. Split it, run it as one task, or cancel.'
          : preflight.verdict === 'unclear'
            ? data.preflightRecommends
              ? 'Stopped before the first run: the preflight has questions, each with a recommendation. Accept the recommendations or answer them to start.'
              : 'Stopped before the first run: the preflight has questions. Answer them to start.'
            : 'Stopped before the first run: the preflight failed. Run without it, or cancel.'
      return 'The agent asked a question and waits for your answer.'
    case 'PR_OPEN':
      if (data.prState?.sync === 'conflict')
        return `The pull request conflicts with ${targetWords(data)}. Update the task: the agent resolves the conflicts and the result is verified again.`
      return 'Verified changes are on the pull request. Review it there; merging completes the task.'
    case 'REVIEW':
      return pr
        ? 'The agent is done, but its last changes were not pushed to the pull request: verification did not pass.'
        : verification?.status === 'pass'
          ? 'The agent is done and verification passed. Review the changes, then accept or request changes.'
          : 'The agent is done. Review the changes, then accept or request changes.'
    case 'FAILED':
      return 'The last run failed. Retry, or cancel.'
    case 'COMPLETED':
      return pr ? 'Completed: the pull request was merged or the task was accepted.' : 'Completed.'
    case 'CANCELLED':
      return 'Cancelled.'
    default:
      return `State: ${String(item.state).toLowerCase().replaceAll('_', ' ')}.`
  }
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="font-medium text-fg-subtle text-xs">{label}</dt>
      <dd className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-13 text-fg">
        {children}
      </dd>
    </div>
  )
}

/**
 * The review surface: what the task waits for, the evidence (verification, PR, preflight) and the
 * agent's latest word, before any scrolling. The timeline below is the record, not the answer.
 */
// keyed by string: a state added on the server renders as plain text
const PR_SYNC: Record<string, { label: (target: string) => string; tone: Tone }> = {
  behind: { label: (target) => `behind ${target}`, tone: 'warning' },
  conflict: { label: (target) => `conflicts with ${target}`, tone: 'danger' },
}
const MODEL_SOURCE: Record<string, string> = {
  task: 'chosen for this task',
  default: 'factory default',
  config: 'from the agent config',
}
// states in which the branch can be verified again without an agent run
const VERIFIABLE = ['REVIEW', 'PR_OPEN', 'FAILED']

/**
 * The change fails with the checks as they were before it: tests are named, or that run gave no
 * report. A verdict from before that was recorded says it only by naming no other failure.
 */
const failsOldChecks = (v: NonNullable<TaskDetail['verification']>) =>
  v.status === 'fail' &&
  (v.baseChecks.length > 0 ||
    v.baseChecksUnread === true ||
    (v.sensitive.length > 0 && !v.failing.length && !v.removed.length && !v.checks.length))

/**
 * The resolved-version check of a dependency task, as the verification note lists it under this
 * heading (core's `RESOLVED` in verify-text.ts): one line per resolved version, or why it was
 * skipped.
 */
const RESOLVED = 'Resolved version, checked against the alerts and the registry facts:'

/** a line of the check that fails it: a version not allowed, a range or lockfile not read */
const FAILS_CHECK =
  /: not allowed \(|^cannot read |every version counts as vulnerable$|^no lockfile at the new head|^resolved-version check could not run/

/** the lines under the resolved-version heading of a verification note */
export function resolvedLines(text: string): string[] {
  const lines = text.split('\n')
  const at = lines.indexOf(RESOLVED)
  if (at < 0) return []
  const out: string[] = []
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith('- ')) break
    out.push(line.slice(2))
  }
  return out
}

/** how many names of one list are shown; the rest is a count */
const SHOWN = 25

/** tests or files named by the verification, under what they mean */
function Named({
  title,
  tone,
  items,
  more = 0,
  children,
}: {
  title: string
  tone: 'danger' | 'warning'
  items: string[]
  /** names the list itself leaves out */
  more?: number
  children?: ReactNode
}) {
  if (!items.length) return null
  const hidden = Math.max(0, items.length - SHOWN) + more
  return (
    <div className="border-line border-t px-4 py-3">
      <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span
          className={clsx(
            'font-medium text-xs',
            tone === 'danger' ? 'text-danger' : 'text-warning',
          )}
        >
          {title}
        </span>
        {children}
      </div>
      <ul className="space-y-0.5 font-mono text-fg-muted text-xs">
        {items.slice(0, SHOWN).map((f) => (
          <li key={f} className="break-all">
            {f}
          </li>
        ))}
        {hidden ? <li>… {hidden} more</li> : null}
      </ul>
    </div>
  )
}

// states from which a run can be queued (core's QUEUEABLE)
const QUEUEABLE = ['IMPORTED', 'WAITING_FOR_HUMAN', 'REVIEW', 'PR_OPEN', 'FAILED']

type StoredReading = NonNullable<TaskDetail['review']>
type Finding = NonNullable<StoredReading['report']>['findings'][number]
type Proof = StoredReading['proofs'][number]

// a finding about the checks is never a mere note, whatever the reader called it
const blocks = (f: Finding) => f.weight === 'change' || f.kind === 'verification'

// keyed by string: an outcome added on the server renders as plain text
const OUTCOME: Record<string, string> = {
  passed: 'passed',
  failed: 'failed',
  errored: 'errored outside the test',
  no_report: 'no report',
  not_run: 'not run',
}
const outcome = (o: string) => OUTCOME[o] ?? o

/**
 * A finding's proof, when any of the reading's findings has one: proven or claimed, the test,
 * what it did on the branch (and at which head) and after the fix round. A proven finding still
 * open is marked.
 */
function FindingProof({ proof }: { proof: Proof | undefined }) {
  if (!proof)
    return (
      <p className="mt-0.5 text-fg-muted text-xs">
        <Badge>claimed</Badge> no test: a claim in words
      </p>
    )
  const proven = proof.state === 'proven'
  const fixed = proven && !proof.open && proof.result_after_fix === 'passed'
  return (
    <div className="mt-0.5 text-fg-muted text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge
          tone={proven ? 'accent' : 'neutral'}
          title={
            proven
              ? 'the reader wrote a test that failed on the branch for the reason it gave'
              : "the reader's test did not show the failure it named"
          }
        >
          {proven ? 'proven' : 'claimed'}
        </Badge>
        {proof.open ? (
          <Badge
            tone="danger"
            title="its test has not passed on the branch's head: it holds the merge decision back"
          >
            still open
          </Badge>
        ) : fixed ? (
          <Badge tone="success">fixed</Badge>
        ) : null}
        <span className="break-all font-mono">
          {proof.test_path}
          {proof.test_name ? ` › ${proof.test_name}` : ''}
        </span>
      </div>
      <p>
        On the branch at {proof.head.slice(0, 7)}: {outcome(proof.result_on_branch)}
        {proof.reason ? ` (${proof.reason.replace(/_/g, ' ')})` : ''}
        {proof.detail ? `: ${proof.detail}` : ''}
      </p>
      <p>
        After the fix:{' '}
        {proof.result_after_fix
          ? `${outcome(proof.result_after_fix)}${proof.after_fix_head ? ` at ${proof.after_fix_head.slice(0, 7)}` : ''}`
          : 'not run yet'}
      </p>
      {proof.refusal ? <p>Refused by the agent: {proof.refusal}</p> : null}
    </div>
  )
}

/**
 * The proofs of the reading's finding of id `id`, from whichever reading of the task made them
 * (newest first), each with the head it was made at; nothing when no finding has a proof
 */
function ProofOf({ proofs, id }: { proofs: Proof[]; id: number | undefined }) {
  if (!proofs.length) return null
  const mine = id === undefined ? [] : proofs.filter((p) => p.finding_id === id)
  if (!mine.length) return <FindingProof proof={undefined} />
  return (
    <>
      {mine.map((p) => (
        <FindingProof key={p.run_id} proof={p} />
      ))}
    </>
  )
}

const DEEP_HINT =
  'the change touches a path of review.deep: a read-only agent looked for inputs that get past its guards'

/** a reader's findings, those that ask for a change first; nothing without any */
function Findings({
  label,
  hint,
  reading,
}: {
  label: string
  hint: string
  reading: StoredReading | null
}) {
  const findings = reading?.report?.findings ?? []
  const proofs = reading?.proofs ?? []
  if (!findings.length) return null
  return (
    <div className="border-line border-t px-4 py-3">
      <div className="mb-1.5 flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium text-fg text-xs">{label}</span>
        <span className="text-fg-subtle text-xs">{hint}</span>
      </div>
      <ul className="space-y-1.5">
        {[...findings.filter(blocks), ...findings.filter((f) => !blocks(f))].map((f) => (
          <li key={`${f.file}:${f.line ?? ''}:${f.title}`} className="text-13 leading-relaxed">
            <Badge tone={blocks(f) ? 'warning' : 'neutral'}>{blocks(f) ? f.kind : 'note'}</Badge>{' '}
            <span className="font-medium text-fg">{f.title}</span>
            {f.file ? (
              <span className="ml-1.5 break-all font-mono text-fg-subtle text-xs">
                {f.file}
                {f.line ? `:${f.line}` : ''}
              </span>
            ) : null}
            {f.detail ? <p className="text-fg-muted">{f.detail}</p> : null}
            {f.scenario ? <p className="text-fg-muted">Failing case: {f.scenario}</p> : null}
            <ProofOf proofs={proofs} id={f.id} />
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * A reader's findings (the second reader's, or the deep reader's with `review.deep_send`),
 * concerns first, each with a box: the ones ticked go to the agent as its next message, in one
 * action. All are ticked at first. Numbered as the server takes them.
 */
function ReaderFindings({
  taskId,
  reader = 'second',
  label = 'Second reader',
  hint = 'a read-only agent read the verified change; its word is advice, not a check',
  reading,
  findings,
  proofs,
  canSend,
}: {
  taskId: string
  /** whose findings: the server sends that reader's latest reading */
  reader?: 'second' | 'deep'
  label?: string
  hint?: string
  /** the reading's run id: the server refuses a send when the change was read again since */
  reading: string
  findings: Finding[]
  /** the reading's proofs; empty = it proved nothing */
  proofs: Proof[]
  canSend: boolean
}) {
  const send = useSendReview(taskId)
  const ordered = [...findings.filter(blocks), ...findings.filter((f) => !blocks(f))]
  // unticked numbers (1-based): a new reading starts with all of its findings ticked
  const [off, setOff] = useState<{ reading: string; numbers: number[] }>({ reading, numbers: [] })
  const unticked = off.reading === reading ? off.numbers : []
  const picked = ordered.map((_, i) => i + 1).filter((n) => !unticked.includes(n))
  const toggle = (n: number) =>
    setOff({
      reading,
      numbers: unticked.includes(n) ? unticked.filter((x) => x !== n) : [...unticked, n],
    })
  return (
    <div className="border-line border-t px-4 py-3">
      <div className="mb-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-medium text-fg text-xs">{label}</span>
        <span className="text-fg-subtle text-xs">{hint}</span>
        {canSend ? (
          <Button
            className="h-7 px-2"
            disabled={send.isPending || !picked.length}
            title="The ticked findings become the agent's next message and a run is queued. Recorded under your name; not counted as a review round."
            onClick={() =>
              send.mutate({
                reading,
                findings: picked,
                ...(reader === 'deep' ? { reader } : {}),
              })
            }
          >
            {send.isPending
              ? 'Sending…'
              : `Send ${picked.length === ordered.length ? 'all' : picked.length} to the agent`}
          </Button>
        ) : null}
      </div>
      <ul className="space-y-1.5">
        {ordered.map((f, i) => {
          const n = i + 1
          const body = (
            <>
              <Badge tone={blocks(f) ? 'warning' : 'neutral'}>{blocks(f) ? f.kind : 'note'}</Badge>{' '}
              <span className="font-medium text-fg">{f.title}</span>
              {f.file ? (
                <span className="ml-1.5 break-all font-mono text-fg-subtle text-xs">
                  {f.file}
                  {f.line ? `:${f.line}` : ''}
                </span>
              ) : null}
              {f.detail ? <p className="text-fg-muted">{f.detail}</p> : null}
              {f.scenario ? <p className="text-fg-muted">Failing case: {f.scenario}</p> : null}
              <ProofOf proofs={proofs} id={f.id} />
            </>
          )
          return (
            <li
              key={`${n}:${f.file}:${f.line ?? ''}:${f.title}`}
              className="text-13 leading-relaxed"
            >
              {canSend ? (
                <label className="flex cursor-pointer gap-2">
                  <input
                    type="checkbox"
                    className="mt-1 shrink-0"
                    checked={!unticked.includes(n)}
                    onChange={() => toggle(n)}
                  />
                  <span className="min-w-0">{body}</span>
                </label>
              ) : (
                body
              )}
            </li>
          )
        })}
      </ul>
      {send.error ? (
        <div className="mt-2">
          <ErrorBox error={send.error} />
        </div>
      ) : null}
    </div>
  )
}

type Loop = NonNullable<TaskDetail['reviewLoop']>

// keyed by string: an outcome or stop added on the server renders as plain text
const LOOP_OUTCOME: Record<string, { label: string; tone: Tone }> = {
  open: { label: 'open', tone: 'danger' },
  refused: { label: 'refused', tone: 'warning' },
  sent: { label: 'sent, not answered', tone: 'neutral' },
  fixed_no_test: { label: 'fixed (no test)', tone: 'warning' },
  fixed: { label: 'fixed', tone: 'success' },
}
const LOOP_STOP: Record<string, string> = {
  no_findings: 'no finding that counts is left',
  max_rounds: 'the round limit was reached',
  budget: "the task's review budget is spent",
  no_change: 'the last round changed nothing',
  verification_failed: "the last round's change failed verification",
  reader_failed: 'a reader failed',
}

/**
 * The review loop before the pull request: rounds and what they cost, why it stopped, each finding
 * that counted with its outcome (open and refused first, as the server orders them: they are the
 * person's to decide), then the notes that did not start a round.
 */
export function ReviewLoop({ loop }: { loop: Loop }) {
  const counted = loop.findings.filter((f) => f.outcome !== 'note')
  const notes = loop.findings.filter((f) => f.outcome === 'note')
  const n = loop.rounds.length
  return (
    <div className="border-line border-t px-4 py-3">
      <div className="mb-1.5 flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium text-fg text-xs">Review rounds</span>
        <span className="text-fg-subtle text-xs tabular-nums">
          {n === 1 ? '1 round' : `${n} rounds`} with the agent · {usd(loop.cost_usd)} for readings
          and round runs
          {loop.stop ? ` · stopped: ${LOOP_STOP[loop.stop.stop] ?? loop.stop.stop}` : ''}
        </span>
      </div>
      {n ? (
        <ul className="mb-1.5 text-fg-muted text-xs tabular-nums">
          {loop.rounds.map((r) => (
            <li key={r.n}>
              Round {r.n}: {r.head.slice(0, 7)} →{' '}
              {r.answer_head ? r.answer_head.slice(0, 7) : 'not answered'} (
              {r.state.replace('_', ' ')}) · run {usd(r.run_cost_usd)} · readings{' '}
              {usd(r.readings_cost_usd)}
            </li>
          ))}
        </ul>
      ) : null}
      <ul className="space-y-1.5">
        {counted.map((f) => {
          const o = LOOP_OUTCOME[f.outcome] ?? { label: f.outcome, tone: 'neutral' as Tone }
          return (
            <li key={f.id} className="text-13 leading-relaxed">
              <Badge tone={o.tone}>{o.label}</Badge>{' '}
              <span className="font-medium text-fg">{f.title}</span>
              <span className="ml-1.5 text-fg-subtle text-xs">
                {f.reader === 'deep' ? 'deep reader' : 'second reader'}
                {f.file ? ` · ${f.file}${f.line ? `:${f.line}` : ''}` : ''}
              </span>
              {f.scenario ? <p className="text-fg-muted">Failing case: {f.scenario}</p> : null}
              {f.outcome === 'fixed_no_test' ? (
                <p className="text-fg-muted">
                  Round {f.round}: {f.reason ?? 'no test'}
                </p>
              ) : f.outcome === 'fixed' ? (
                <p className="text-fg-muted">
                  Round {f.round}: {f.test ? `test ${f.test}` : 'no test named'}
                </p>
              ) : f.reason ? (
                <p className="text-fg-muted">
                  {f.outcome === 'refused' ? 'The agent: ' : ''}
                  {f.reason}
                </p>
              ) : null}
            </li>
          )
        })}
      </ul>
      {notes.length ? (
        <>
          <p className="mt-2 mb-1 text-fg-subtle text-xs">
            Notes that did not start a round (no failing case, no proof)
          </p>
          <ul className="space-y-1">
            {notes.map((f) => (
              <li key={f.id} className="text-13 text-fg-muted">
                <Badge>{f.tag}</Badge> {f.title}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  )
}

/** a reader's latest reading: its verdict, and how many findings ask for a change */
function Reading({ label, reading }: { label: string; reading: StoredReading }) {
  const findings = reading.report?.findings ?? []
  const blocking = findings.filter(blocks)
  const notes = findings.length - blocking.length
  return (
    <Fact label={label}>
      <Badge tone={READER[reading.verdict]?.tone ?? 'neutral'}>
        {READER[reading.verdict]?.label ?? reading.verdict}
      </Badge>
      {findings.length ? (
        <span className="text-fg-muted tabular-nums">
          {blocking.length} to change · {notes === 1 ? '1 note' : `${notes} notes`}
        </span>
      ) : null}
    </Fact>
  )
}

/**
 * Parked or not, and the switch. A parked task holds no other task back; unparking brings the base
 * branch in, or says when and how to. What either answered stays under it until the next click.
 */
function Parking({ data }: { data: TaskDetail }) {
  const park = useParkTask(data.item.id)
  const unpark = useUnparkTask(data.item.id)
  const { parked } = data
  if (!parked && !data.parkable && !unpark.data) return null
  const busy = park.isPending || unpark.isPending
  const said = park.data?.warning ?? unpark.data?.text
  const error = park.error ?? unpark.error
  return (
    <div className="border-line border-t px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-13">
        {parked ? (
          <>
            <Badge tone="warning">parked</Badge>
            <span className="text-fg-muted">
              since {when(parked.at)} {parked.by}: overlapping tasks do not wait for it, and the
              factory keeps its auto-merge off.
            </span>
            <Button
              className="h-7 px-2"
              disabled={busy}
              title="Take the task up again: the base branch is merged in and the result verified, as Update does. Conflicts go to the agent."
              onClick={() => {
                park.reset()
                unpark.mutate()
              }}
            >
              {unpark.isPending ? 'Unparking…' : 'Unpark'}
            </Button>
          </>
        ) : data.parkable ? (
          <>
            <Button
              className="h-7 px-2"
              disabled={busy}
              title="For work that waits on purpose, for a release say: tasks that change the same files no longer wait for this one, and the factory keeps its auto-merge off. You can still merge it on GitHub."
              onClick={() => {
                unpark.reset()
                park.mutate()
              }}
            >
              {park.isPending ? 'Parking…' : 'Park'}
            </Button>
            <span className="text-fg-subtle">
              A parked task holds no other task back while its pull request waits.
            </span>
          </>
        ) : null}
      </div>
      {said ? <p className="mt-2 text-13 text-fg-muted">{said}.</p> : null}
      {error ? <ErrorBox error={error} className="mt-2" /> : null}
    </div>
  )
}

// a branch exists, no run is in flight and none waits for an answer (core's UPDATABLE)
const UPDATABLE = ['REVIEW', 'PR_OPEN', 'FAILED']

export function StatusBlock({ data }: { data: TaskDetail }) {
  const { runs, pr, verification, preflight } = data
  const update = useUpdateTask(data.item.id)
  const stale = pr && data.prState ? PR_SYNC[data.prState.sync] : undefined
  const cost =
    runs.reduce((s, r) => s + (r.cost_usd ?? 0), 0) +
    (preflight?.cost_usd ?? 0) +
    (data.approach?.cost_usd ?? 0) +
    (data.reviewCost ?? 0)
  const reading = data.review
  const findings = reading?.report?.findings ?? []
  const time = runs.reduce((s, r) => s + (r.duration_s ?? 0), 0)
  const messages = data.events.filter((e) => e.kind === 'message').length
  const last = runs.at(-1)
  // the agent's latest word: a summary when it finished, its question when it waits
  const latest = data.events.findLast((e) => e.kind === 'summary' || e.kind === 'question')
  const v = VERIFICATION[verification?.status ?? 'none'] ?? VERIFICATION.none
  const verify = useVerifyAgain(data.item.id)
  const experiment = useSetExperiment(data.item.id)
  const fixCi = useFixCi(data.item.id)
  const startNow = useEnqueue(data.item.id)
  // queued behind work its files overlap with, or (queued or not yet) behind a cancelled part
  // before it: a person may send it out of order
  const held =
    (data.item.state === 'QUEUED' && data.hold?.waits) ||
    (['IMPORTED', 'QUEUED'].includes(data.item.state) &&
      data.order?.waitsFor?.state === 'CANCELLED')
  const ci = pr ? data.ci : null
  // first line is the verdict in words; the lists under it come from the stored verdict
  const verdictLine = (verification?.text ?? '').split('\n')[0]
  const resolved = resolvedLines(verification?.text ?? '')
  const canVerify = VERIFIABLE.includes(data.item.state)
  return (
    <Card>
      <div className="px-4 pt-4 pb-3">
        <p className="max-w-prose font-medium text-fg leading-relaxed">{waitingFor(data)}</p>
        {held ? (
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <Button
              className="h-7 px-2"
              disabled={startNow.isPending}
              title="Start without waiting: the task and the work it waits for may then meet as a moved base, or a conflict."
              onClick={() => startNow.mutate({ message: '', outOfOrder: true })}
            >
              {startNow.isPending ? 'Starting…' : 'Start without waiting'}
            </Button>
            {startNow.error ? <ErrorBox error={startNow.error} className="w-full" /> : null}
          </div>
        ) : null}
      </div>
      <Parking data={data} />
      <dl className="grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-x-6 gap-y-3 border-line border-t px-4 py-3">
        <Fact label="Verification">
          {v ? <Badge tone={v.tone}>{v.label}</Badge> : null}
          {verification?.sensitive.length ? <Badge tone="warning">checks changed</Badge> : null}
          {verification ? (
            <span className="text-fg-muted">
              {verdictLine?.replace(/^verification (passed|failed|error): /, '')}
            </span>
          ) : null}
          {verification && canVerify ? (
            <Button
              className="h-7 px-2"
              disabled={verify.isPending}
              title="Run the suite on the branch again, without an agent run; a branch that passes is pushed."
              onClick={() => verify.mutate({})}
            >
              {verify.isPending ? 'Verifying…' : 'Verify again'}
            </Button>
          ) : null}
        </Fact>
        <Fact label="Pull request">
          {pr ? (
            <ExternalA href={pr.url}>#{pr.number}</ExternalA>
          ) : (
            <span className="text-fg-subtle">none</span>
          )}
          {stale ? <Badge tone={stale.tone}>{stale.label(targetWords(data))}</Badge> : null}
          {stale && UPDATABLE.includes(data.item.state) ? (
            <Button
              className="h-7 px-2"
              disabled={update.isPending}
              title={`Merge ${targetWords(data)} into the task. No conflicts: verified and pushed without an agent run. Conflicts: the agent resolves them in its next run.`}
              onClick={() => update.mutate()}
            >
              {update.isPending ? 'Updating…' : 'Update'}
            </Button>
          ) : null}
          {stale && data.item.state === 'WAITING_FOR_HUMAN' ? (
            <span className="text-fg-muted">answer first, then update</span>
          ) : null}
        </Fact>
        {ci ? (
          <Fact label="CI of the repository">
            <Badge tone={CI[ci.state]?.tone ?? 'neutral'}>{CI[ci.state]?.label ?? ci.state}</Badge>
            {ci.failing.length ? (
              <span className="text-fg-muted">{ci.failing.map((c) => c.name).join(', ')}</span>
            ) : null}
            {ci.state === 'failed' && ['PR_OPEN', 'REVIEW'].includes(data.item.state) ? (
              <Button
                className="h-7 px-2"
                disabled={fixCi.isPending || ci.sent_head === ci.head}
                title="The failing checks and the end of their logs become the agent's next message. Verification passed on this commit: CI checks something it does not."
                onClick={() => fixCi.mutate()}
              >
                {ci.sent_head === ci.head ? 'Sent to the agent' : 'Send to the agent'}
              </Button>
            ) : null}
          </Fact>
        ) : null}
        {data.review ? <Reading label="Second reader" reading={data.review} /> : null}
        {data.deepReview ? <Reading label="Deep reader" reading={data.deepReview} /> : null}
        {preflight ? (
          <Fact label="Preflight">
            <Badge tone={verdictOf(preflight.verdict).tone}>
              {verdictOf(preflight.verdict).label}
            </Badge>
            {preflight.report ? (
              <span className="text-fg-muted tabular-nums">
                {preflight.report.files.length} files · {preflight.report.concepts.length} concepts
              </span>
            ) : null}
          </Fact>
        ) : null}
        <Fact label="Last run changed">
          {last ? (
            <span className="tabular-nums">
              {last.diff_files ?? 0} files · {last.diff_lines ?? 0} lines
            </span>
          ) : (
            <span className="text-fg-subtle">no run yet</span>
          )}
        </Fact>
        {data.model ? (
          <Fact label="Model of the next run">
            <span className="break-all">{data.model.model}</span>
            <span className="text-fg-muted">
              {MODEL_SOURCE[data.model.source] ?? data.model.source}
            </span>
          </Fact>
        ) : null}
        <Fact label="Metrics">
          <span className={data.experiment ? 'text-warning' : undefined}>
            {data.experiment ? 'experiment: left out' : 'counted'}
          </span>
          <Button
            className="h-7 px-2"
            disabled={experiment.isPending}
            title="An experiment is a task run to try the factory itself. It is left out of the Metrics page."
            onClick={() => experiment.mutate(!data.experiment)}
          >
            {data.experiment ? 'Count it' : 'Mark as experiment'}
          </Button>
        </Fact>
        <Fact label="Effort">
          <span className="tabular-nums">
            {runs.length} {runs.length === 1 ? 'run' : 'runs'} · {usd(cost)} · {duration(time)}
          </span>
          <span className="text-fg-muted tabular-nums">
            · {messages} human {messages === 1 ? 'message' : 'messages'}
          </span>
        </Fact>
      </dl>
      {update.error ? (
        <div className="border-line border-t px-4 py-3">
          <ErrorBox error={update.error} />
        </div>
      ) : null}
      {fixCi.error ? (
        <div className="border-line border-t px-4 py-3">
          <ErrorBox error={fixCi.error} />
        </div>
      ) : null}
      {verify.error ? (
        <div className="border-line border-t px-4 py-3">
          <ErrorBox error={verify.error} />
        </div>
      ) : null}
      {experiment.error ? (
        <div className="border-line border-t px-4 py-3">
          <ErrorBox error={experiment.error} />
        </div>
      ) : null}
      <Named
        title="Newly failing tests"
        tone="danger"
        items={verification?.failing ?? []}
        more={verification?.more.failing}
      />
      <Named
        title="Tests that no longer run (they passed before this change)"
        tone="danger"
        items={verification?.removed ?? []}
        more={verification?.more.removed}
      >
        {canVerify ? (
          <Button
            className="h-7 px-2"
            disabled={verify.isPending}
            title="Your call, not the agent's: these tests may go. The branch is verified again and pushed when it passes."
            onClick={() => {
              if (confirm('Accept that these tests no longer run and verify the branch again?'))
                verify.mutate({ acceptRemoved: true })
            }}
          >
            Accept removed tests
          </Button>
        ) : null}
      </Named>
      <Named
        title="No longer run, not counted as a failure (replaced in the same file, or accepted)"
        tone="warning"
        items={verification?.gone ?? []}
        more={verification?.more.gone}
      />
      <Named
        title="Failed checks (type check, lint, build: they passed before this change)"
        tone="danger"
        items={verification?.checks ?? []}
        more={verification?.more.checks}
      />
      <Named
        title="Fails with the checks as they were before this change"
        tone="danger"
        items={verification?.baseChecks ?? []}
        more={verification?.more.baseChecks}
      />
      <Named
        title="This change modifies how it is checked"
        tone="warning"
        items={verification?.sensitive ?? []}
        more={verification?.more.sensitive}
      >
        {canVerify && verification && failsOldChecks(verification) ? (
          <Button
            className="h-7 px-2"
            disabled={verify.isPending}
            title="Your call, not the agent's: the changed configuration of the tests and checks is right. The branch is verified again with it alone and pushed when it passes."
            onClick={() => {
              if (confirm('Accept these changed check files and verify the branch again?'))
                verify.mutate({ acceptChecks: true })
            }}
          >
            Accept changed checks
          </Button>
        ) : null}
      </Named>
      {resolved.length ? (
        <div className="border-line border-t px-4 py-3">
          <div className="mb-1 font-medium text-fg-subtle text-xs">Resolved version</div>
          <ul className="space-y-0.5 font-mono text-xs">
            {resolved.map((l) => (
              <li
                key={l}
                className={
                  FAILS_CHECK.test(l)
                    ? 'text-danger'
                    : /not the target/.test(l)
                      ? 'text-warning'
                      : 'text-fg-muted'
                }
              >
                {l}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {reading?.report && findings.length ? (
        <ReaderFindings
          taskId={data.item.id}
          reading={reading.run_id}
          findings={findings}
          proofs={reading.proofs ?? []}
          canSend={QUEUEABLE.includes(data.item.state)}
        />
      ) : null}
      {data.reviewLoop ? <ReviewLoop loop={data.reviewLoop} /> : null}
      {data.deepSend && data.deepReview?.report?.findings.length ? (
        <ReaderFindings
          taskId={data.item.id}
          reader="deep"
          label="Deep reader"
          hint={DEEP_HINT}
          reading={data.deepReview.run_id}
          findings={data.deepReview.report.findings}
          proofs={data.deepReview.proofs ?? []}
          canSend={QUEUEABLE.includes(data.item.state)}
        />
      ) : (
        <Findings label="Deep reader" hint={DEEP_HINT} reading={data.deepReview} />
      )}
      {latest?.text ? (
        <div className="border-line border-t px-4 py-3">
          <div className="mb-1.5 flex items-baseline gap-2">
            <span className="font-semibold text-11 text-fg-muted uppercase tracking-wider">
              {latest.kind === 'question' ? 'The agent asks' : 'Latest from the agent'}
            </span>
            <span className="text-fg-subtle text-xs tabular-nums">{when(latest.at)}</span>
          </div>
          <Markdown>{latest.text}</Markdown>
        </div>
      ) : null}
    </Card>
  )
}

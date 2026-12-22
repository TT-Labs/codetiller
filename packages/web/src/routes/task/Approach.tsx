import { clsx } from 'clsx'
import { type FormEvent, useId, useState } from 'react'
import { type TaskDetail, type TaskEvent, useSettleApproach } from '../../api'
import { Markdown } from '../../components/Markdown'
import { Badge, type Tone } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Textarea } from '../../components/ui/form'
import { ChevronRight } from '../../components/ui/icons'
import { ErrorBox } from '../../components/ui/states'
import { usd } from '../../format'
import { Conversation } from './Preflight'

/**
 * The approach's gate (`factory.approach`): before the first run the task waits for a person.
 * Shown while it waits: the approach as the agent wrote it, with Approve; or a correction (the
 * agent's text to edit, or none when its run failed) approved as written. Either queues the task.
 */
export function ApproachGate({ data }: { data: TaskDetail }) {
  const { item, approach } = data
  const settle = useSettleApproach(item.id)
  const written = approach?.text ?? ''
  const [correcting, setCorrecting] = useState(false)
  // seeded when Correct it is clicked, from the text then: the page may have been open while the
  // approach was written (or written again after a failure)
  const [text, setText] = useState('')
  const labelId = useId()
  const atGate =
    item.state === 'WAITING_FOR_HUMAN' &&
    data.runs.length === 0 &&
    (approach?.state === 'waiting' || approach?.state === 'failed')
  if (!approach || !atGate) return null
  const failed = approach.state === 'failed'
  // the agent's run failed: there is nothing to approve, only a text of the person's own
  const editing = correcting || failed
  const unchanged = text.trim() === written.trim()
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (text.trim()) settle.mutate({ text })
  }
  return (
    <section
      aria-label="Approach"
      className="overflow-hidden rounded-lg border border-warning-line bg-surface shadow-xs"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-line border-b px-4 py-2.5">
        <span aria-hidden="true" className="size-2 rounded-full bg-warning" />
        <span className="font-semibold text-fg text-sm">
          {failed ? 'The approach could not be written' : 'Approve the approach'}
        </span>
        <Badge tone="warning">{failed ? 'failed' : 'waits for you'}</Badge>
        {approach.cost_usd !== null ? (
          <span className="text-fg-muted text-xs tabular-nums">
            {usd(approach.cost_usd)} · read-only
          </span>
        ) : null}
      </div>
      {failed ? (
        <p className="px-4 pt-3 text-13 text-fg-muted">
          Write it again from the box below, or write it yourself: your text is the approved
          approach and the first run follows it.
        </p>
      ) : (
        <div className="px-4 py-3">
          <p className="mb-2 text-13 text-fg-muted">
            The first run waits until you approve how the agent will do this task, or correct it.
          </p>
          <Markdown className="max-w-prose">{written}</Markdown>
        </div>
      )}
      {editing ? (
        <form onSubmit={submit} className="space-y-2 px-4 py-3">
          <label htmlFor={labelId} className="font-semibold text-11 text-fg-subtle uppercase">
            {failed ? 'Your approach' : 'Corrected approach'}
          </label>
          <Textarea
            id={labelId}
            rows={12}
            className="font-mono text-13"
            value={text}
            placeholder={'## Rule\n\n…\n\n## Leaves out\n\n…\n\n## Tests\n\n…'}
            onChange={(e) => setText(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              variant="primary"
              disabled={settle.isPending || !text.trim() || (!failed && unchanged)}
            >
              Approve corrected text
            </Button>
            {failed ? null : (
              <Button
                disabled={settle.isPending}
                onClick={() => {
                  setCorrecting(false)
                  setText('')
                }}
              >
                Discard correction
              </Button>
            )}
          </div>
        </form>
      ) : null}
      {failed || editing ? null : (
        <div className="flex flex-wrap items-center gap-3 px-4 pb-3">
          <Button variant="primary" disabled={settle.isPending} onClick={() => settle.mutate({})}>
            Approve
          </Button>
          <Button
            disabled={settle.isPending}
            onClick={() => {
              setText(written)
              setCorrecting(true)
            }}
          >
            Correct it
          </Button>
        </div>
      )}
      {settle.error ? (
        <div className="px-4 pb-3">
          <ErrorBox error={settle.error} />
        </div>
      ) : null}
    </section>
  )
}

/** what an `approach` entry of the factory says, by how its text starts */
const STEP: { start: string; label: string; tone: Exclude<Tone, 'danger'> }[] = [
  { start: 'Approach written', label: 'written', tone: 'accent' },
  { start: 'Approach failed', label: 'failed', tone: 'warning' },
  { start: 'Approach could not be read', label: 'asked again', tone: 'neutral' },
  { start: 'asked for an approach', label: 'asked for', tone: 'neutral' },
  { start: 'approach approved', label: 'approved', tone: 'success' },
  { start: 'approach corrected', label: 'corrected', tone: 'success' },
]

/** how an `approach` entry reads, from the start of its text; undefined = none of the known */
export const approachStep = (text: string | null) =>
  STEP.find((s) => (text ?? '').startsWith(s.start))

/**
 * The factory's entry without its closing `Next: …` paragraph: it names the `tiller task approach`
 * commands, and on the page the approach card's buttons do that. Only that closing paragraph is
 * dropped; a `Next:` of the agent's own text stays.
 */
export const withoutCliNext = (text: string) => {
  const at = text.lastIndexOf('\n\nNext: ')
  return at >= 0 && text.slice(at).includes('tiller task approach') ? text.slice(0, at) : text
}

/**
 * An `approach` entry on the timeline. The factory's (the agent's run): its text, and the run's
 * conversation behind a toggle, as the preflight's card has it. A person's (asked for, approved,
 * corrected with their text): who, and what.
 */
export function ApproachEntry({ e, taskId, time }: { e: TaskEvent; taskId: string; time: string }) {
  const [showRun, setShowRun] = useState(false)
  const step = approachStep(e.text)
  const text = e.actor === 'factory' ? withoutCliNext(e.text ?? '') : (e.text ?? '')
  const who =
    e.actor === 'factory' ? null : `${e.person ?? 'you'}${e.via === 'mcp' ? ' via MCP' : ''}`
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface shadow-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-line border-b px-4 py-2.5">
        <span className="font-semibold text-fg text-sm">Approach</span>
        {step ? <Badge tone={step.tone}>{step.label}</Badge> : null}
        {who ? <span className="text-fg-muted text-xs">by {who}</span> : null}
        <span className="ml-auto text-fg-subtle text-xs tabular-nums">{time}</span>
      </div>
      {text ? (
        <div className="px-4 py-3">
          <Markdown className="max-w-prose">{text}</Markdown>
        </div>
      ) : null}
      {e.run_id ? (
        <div className="border-line border-t">
          <button
            type="button"
            onClick={() => setShowRun(!showRun)}
            aria-expanded={showRun}
            className="flex w-full items-center gap-1.5 px-4 py-2 text-left text-fg-muted text-xs transition-colors hover:bg-hover hover:text-fg"
          >
            <ChevronRight
              className={clsx('size-3.5 shrink-0 transition-transform', showRun && 'rotate-90')}
            />
            Approach conversation
          </button>
          {showRun ? <Conversation taskId={taskId} runId={e.run_id} /> : null}
        </div>
      ) : null}
    </div>
  )
}

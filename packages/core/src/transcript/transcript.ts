import type { Config } from '../config/config.js'

type Harness = Config['harness']

/**
 * Harness-agnostic conversation model for viewers (dashboard, reports, improve evidence).
 * Each harness adapter maps its raw transcript to these events; consumers never parse raw formats.
 */
export type TranscriptEvent =
  | { kind: 'init'; model?: string; tools: string[]; cwd?: string; session_id?: string }
  | { kind: 'text'; role: 'assistant' | 'user'; text: string }
  | { kind: 'thinking'; text: string }
  | {
      kind: 'tool_call'
      id: string
      name: string
      input: unknown
      /** where the call stood when it was logged (OpenCode: `completed`, `error`, ...) */
      status?: string
    }
  | { kind: 'tool_result'; id: string; output: string; is_error: boolean }
  | {
      kind: 'result'
      ok: boolean
      text?: string
      cost_usd?: number
      turns?: number
      duration_ms?: number
      usage?: Record<string, unknown>
    }

export type TranscriptParser = (raw: string) => TranscriptEvent[]

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** The JSON objects of a JSONL transcript; any other line (noise, `null`, a bare value) is skipped. */
const jsonLines = (raw: string) =>
  raw.split('\n').flatMap((line) => {
    try {
      const v: unknown = line.trim() ? JSON.parse(line) : null
      return isObject(v) ? [v] : []
    } catch {
      return [] // non-JSON noise from the container
    }
  })

type Block = { type: string; [k: string]: unknown }

/** the content blocks of a message: a string is one text block; anything but objects is dropped */
const blocksOf = (content: unknown): Block[] =>
  typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : Array.isArray(content)
      ? (content.filter(isObject) as Block[])
      : []

const resultText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : blocksOf(content)
        .map((c) => (c.type === 'text' ? String(c.text) : `[${c.type}]`))
        .join('\n')

/** Claude Code `--output-format stream-json --verbose`. Progress/heartbeat events are dropped. */
export const parseClaudeCodeTranscript: TranscriptParser = (raw) => {
  const out: TranscriptEvent[] = []
  for (const ev of jsonLines(raw)) {
    if (ev.type === 'system' && ev.subtype === 'init') {
      out.push({
        kind: 'init',
        model: ev.model as string | undefined,
        tools: Array.isArray(ev.tools) ? ev.tools.map(String) : [],
        cwd: ev.cwd as string | undefined,
        session_id: ev.session_id as string | undefined,
      })
    } else if (ev.type === 'assistant' || ev.type === 'user') {
      const blocks = blocksOf(isObject(ev.message) ? ev.message.content : undefined)
      for (const b of blocks) {
        if (b.type === 'text' && String(b.text).trim())
          out.push({ kind: 'text', role: ev.type, text: String(b.text) })
        else if (b.type === 'thinking' && String(b.thinking ?? '').trim())
          out.push({ kind: 'thinking', text: String(b.thinking) })
        else if (b.type === 'tool_use')
          out.push({ kind: 'tool_call', id: String(b.id), name: String(b.name), input: b.input })
        else if (b.type === 'tool_result')
          out.push({
            kind: 'tool_result',
            id: String(b.tool_use_id),
            output: resultText(b.content),
            is_error: b.is_error === true,
          })
      }
    } else if (ev.type === 'result') {
      out.push({
        kind: 'result',
        ok: ev.is_error !== true && ev.subtype === 'success',
        text: ev.result as string | undefined,
        cost_usd: ev.total_cost_usd as number | undefined,
        turns: ev.num_turns as number | undefined,
        duration_ms: ev.duration_ms as number | undefined,
        usage: isObject(ev.usage) ? ev.usage : undefined,
      })
    }
  }
  return out
}

/**
 * OpenCode `run --format json`: `text` parts are the assistant's text, a `tool_use` part is a
 * finished call with its input, status and output in one. The last `step_finish` ending on `stop`
 * is the end of the run.
 */
export const parseOpenCodeTranscript: TranscriptParser = (raw) => {
  const out: TranscriptEvent[] = []
  let turns = 0
  const usage = { input_tokens: 0, output_tokens: 0 }
  let reason: unknown
  let text: string | undefined
  for (const ev of jsonLines(raw)) {
    const part = isObject(ev.part) ? ev.part : {}
    if (ev.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      out.push({ kind: 'text', role: 'assistant', text: part.text })
      text = part.text
    } else if (ev.type === 'tool_use') {
      const state = isObject(part.state) ? part.state : {}
      const id = String(part.id ?? part.callID ?? part.partID ?? '')
      out.push({
        kind: 'tool_call',
        id,
        name: String(part.tool),
        input: state.input,
        ...(typeof state.status === 'string' ? { status: state.status } : {}),
      })
      const output = state.output ?? state.error
      if (output !== undefined)
        out.push({
          kind: 'tool_result',
          id,
          output: typeof output === 'string' ? output : JSON.stringify(output),
          is_error: state.status === 'error',
        })
    } else if (ev.type === 'step_finish') {
      turns++
      reason = part.reason
      const tokens = isObject(part.tokens) ? part.tokens : {}
      usage.input_tokens += typeof tokens.input === 'number' ? tokens.input : 0
      usage.output_tokens += typeof tokens.output === 'number' ? tokens.output : 0
    }
  }
  if (reason === 'stop') out.push({ kind: 'result', ok: true, text, turns, usage })
  return out
}

const parsers: Partial<Record<Harness, TranscriptParser>> = {
  'claude-code': parseClaudeCodeTranscript,
  opencode: parseOpenCodeTranscript,
}

export function parseTranscript(harness: Harness, raw: string): TranscriptEvent[] {
  const p = parsers[harness]
  if (!p) throw new Error(`no transcript parser for harness ${harness}`)
  return p(raw)
}

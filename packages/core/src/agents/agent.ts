import type { Config } from '../config/config.js'
import type { Sandbox } from '../sandbox/sandbox.js'

export type AgentExit = 'ok' | 'error' | 'timeout' | 'budget'

/** the factory's model keys, by the variable each is set in */
export type ModelKey = 'ANTHROPIC_API_KEY' | 'OPENAI_API_KEY'

export interface AgentResult {
  exit: AgentExit
  cost_usd: number | null
  /**
   * `gateway` = counted by the model gateway from the API's answers; `reported` = the agent's own
   * figure (a run without a gateway); `budget` = the gateway's count was lost, the run is charged
   * its whole budget
   */
  cost_source: 'reported' | 'computed' | 'gateway' | 'budget'
  /** what the agent itself reported, kept when the gateway's count or the budget replaced it */
  agent_cost_usd?: number | null
  input_tokens?: number
  output_tokens?: number
  turns?: number
  duration_s: number
  /** the harness CLI's version as the container reported it (`<cli> --version`); absent = unknown */
  harness_version?: string
  transcript: string // raw JSONL
  finalText?: string // agent's final message
  stderr?: string
  /**
   * the limit that ended the run; its exit stays `error`. `max_turns`: its turn limit
   * (`limits.max_turns`). `stopped: <why>`: the sandbox stopped its container, for the reason
   * given (its workspace holds more than `factory.workspace_gb`).
   */
  limit?: 'max_turns' | `stopped: ${string}`
  /**
   * Claude Code's result event said `is_error`: its `finalText` is then Claude Code's own error
   * message (`API Error: …`), not the agent's prose. Set by the Claude Code adapter only.
   */
  result_is_error?: true
  /** the key the model API refused (401), when the run ended on that; exit stays `error` */
  key_refused?: ModelKey
  session_id?: string // harness session, for resuming later (factory)
  /** the harness said the session it was to resume is not there: resuming it again fails the same */
  session_lost?: true
}

export interface AgentRunInput {
  sandbox: Sandbox
  image: string
  workspace: string // host path, mounted at /workspace
  promptFile: string // host path, mounted read-only at /tiller/prompt.md
  setup?: string // repo setup (deps install) before the agent starts
  volumes?: { name: string; container: string; readonly?: boolean }[]
  tmpfs?: string[]
  config: Config
  env: Record<string, string>
  /** docker network for the agent container (the model gateway's internal network); default: bridge */
  network?: string
  /** no route to the internet: set up the tools so they fail or work at once instead of waiting */
  offline?: boolean
  /** host dir persisted across runs of one work item (harness config + sessions) */
  stateDir?: string
  /** assessment run: workspace mounted read-only, no editing tools */
  readOnly?: boolean
  /**
   * the workspace is a change under review, written by another agent: the harness loads nothing
   * the tree configures (settings and their hooks, MCP servers, skills, commands, context files)
   */
  untrustedTree?: boolean
  /** continue this harness session instead of starting fresh */
  resumeSession?: string
  /** live transcript chunks (dashboard follows a running agent) */
  onStdout?: (chunk: string) => void
}

/** Harness-specific headless invocation + result parsing. */
export interface AgentAdapter {
  readonly harness: Config['harness']
  /**
   * Why no run of this harness can start; undefined = it runs. Checked before model access is
   * opened, so the run stops with this and not with what the gateway makes of the model.
   */
  readonly notRunnable?: string
  /**
   * Why a run of this harness cannot start without the model gateway; undefined = it can run with
   * direct model access too. Checked before model access is opened, like `notRunnable`.
   */
  readonly needsGateway?: string
  run(input: AgentRunInput): Promise<AgentResult>
}

/**
 * The last lines a failed agent left on stderr (`agent.stderr.log`), for the task timeline: the
 * cause of an `error` exit (`No space left on device`, a container that did not start) is
 * there, not in the transcript. Empty when there is none.
 */
export function stderrTail(stderr: string | undefined, lines = 6, max = 800): string {
  const text = (stderr ?? '')
    // terminal colours and other control characters say nothing on a timeline
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .slice(-lines)
    .join('\n')
  return text.length > max ? `…${text.slice(-max)}` : text
}

/** how a run that ended on a rejected model key reads on the timeline; doctor checks only one */
export const keyRefusedText = (key: ModelKey) =>
  key === 'OPENAI_API_KEY'
    ? "OpenAI refused the factory's OPENAI_API_KEY (401): it is invalid, expired or revoked; replace it at the model gateway"
    : "the model API refused the factory's key (401): it is invalid, expired or revoked; replace it (tiller doctor checks it)"

/**
 * The same where anyone may read it, in a comment or the body of a pull request: whose key, and
 * what is wrong with it, is the operator's to know.
 */
export const KEY_REFUSED_PUBLIC =
  "the factory's access to the model API is not working; its operator sees why on the task's timeline"

/** a text of the timeline as it may go to the forge: without what it says of a rejected key */
export const withoutKeyReason = (text: string): string =>
  (['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'] as const).reduce(
    (t, key) => t.replaceAll(keyRefusedText(key), KEY_REFUSED_PUBLIC),
    text,
  )

/**
 * Which of its limits ended a run, with the value, or the rejected model key: the timeline says
 * so in place of `agent error`. Undefined when neither did.
 */
export function limitHit(
  agent: Pick<AgentResult, 'exit' | 'limit' | 'key_refused'>,
  limits: Config['limits'],
  origin?: LimitOrigin,
): string | undefined {
  if (agent.key_refused) return keyRefusedText(agent.key_refused)
  // not a limit of the agent config: the sandbox's own, said in its words
  if (agent.limit?.startsWith('stopped: '))
    return `the run's container was stopped: ${agent.limit.slice('stopped: '.length)}`
  const name = (k: keyof Config['limits']) =>
    origin?.from?.[k] === 'daily'
      ? 'what was left today of security.max_cost_usd_per_day'
      : origin?.from?.[k] === 'model' && origin.model
        ? `factory.model_limits.${origin.model}.${k}`
        : `limits.${k}`
  if (agent.exit === 'budget')
    return `the run spent its budget of $${limits.budget_usd.toFixed(2)} (${name('budget_usd')})`
  if (agent.exit === 'timeout')
    return `the run hit its time limit of ${limits.timeout_s} s (${name('timeout_s')})`
  if (agent.limit === 'max_turns')
    return `the run hit its turn limit of ${limits.max_turns} turns (${name('max_turns')})`
  return undefined
}

/**
 * Where a run's limits came from, so a limit that ended it is named by the setting it was read
 * from: `model` = tiller.yaml `factory.model_limits.<model>`, anything else = the agent config.
 */
export interface LimitOrigin {
  from?: Partial<Record<keyof Config['limits'], string>>
  model?: string
}

/**
 * How a failed agent run reads on the timeline: the limit that ended it, else its exit and, for
 * an error, what stderr ends with.
 */
export function agentFailure(
  agent: Pick<AgentResult, 'exit' | 'stderr' | 'limit' | 'key_refused'>,
  limits: Config['limits'],
  origin?: LimitOrigin,
): string {
  const limit = limitHit(agent, limits, origin)
  if (limit) return limit
  const tail = agent.exit === 'error' ? stderrTail(agent.stderr) : ''
  return tail ? `agent ${agent.exit}; agent.stderr.log ends with:\n${tail}` : `agent ${agent.exit}`
}

/** Marks the line the version probe writes to stderr, so it is told apart from the agent's own. */
const VERSION_MARK = 'tiller-harness-version:'

/**
 * Shell line run before the agent: what `<cli> --version` prints, marked, on stderr. On stderr
 * because stdout is the transcript. A CLI that cannot say leaves the line empty; the run goes on.
 */
export function versionProbe(cli: string): string {
  return `printf '${VERSION_MARK} %s\\n' "$(${cli} --version 2>/dev/null | head -n 1)" >&2`
}

/**
 * The version the probe wrote, and stderr without its line. The version is the first token that
 * looks like one (`2.1.325 (Claude Code)`, `codex-cli 0.177.4`, `opencode v2.2.5` → the number).
 */
export function takeHarnessVersion(stderr: string): { version?: string; stderr: string } {
  const lines = stderr.split('\n')
  const at = lines.findIndex((l) => l.startsWith(VERSION_MARK))
  if (at < 0) return { stderr }
  const printed = (lines[at] as string).slice(VERSION_MARK.length)
  lines.splice(at, 1)
  const version = /(?:^|\s)v?(\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?)(?=\s|$)/.exec(printed)?.[1]
  return { ...(version ? { version } : {}), stderr: lines.join('\n') }
}

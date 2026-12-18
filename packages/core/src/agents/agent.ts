import type { Config } from '../config/config.js'
import type { Sandbox } from '../sandbox/sandbox.js'

export type AgentExit = 'ok' | 'error' | 'timeout' | 'budget'

export interface AgentResult {
  exit: AgentExit
  cost_usd: number | null
  /** `gateway` = counted by the model gateway from the API's answers; `reported` = the agent's own figure */
  cost_source: 'reported' | 'computed' | 'gateway'
  /** what the agent itself reported, kept when the gateway's count replaced it */
  agent_cost_usd?: number | null
  input_tokens?: number
  output_tokens?: number
  turns?: number
  duration_s: number
  harness_version?: string
  transcript: string // raw JSONL
  finalText?: string // agent's final message
  stderr?: string
  session_id?: string // harness session, for resuming later (factory)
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

/** How a failed agent run reads on the timeline: its exit, and for an error what stderr ends with. */
export function agentFailure(agent: Pick<AgentResult, 'exit' | 'stderr'>): string {
  const tail = agent.exit === 'error' ? stderrTail(agent.stderr) : ''
  return tail ? `agent ${agent.exit}; agent.stderr.log ends with:\n${tail}` : `agent ${agent.exit}`
}

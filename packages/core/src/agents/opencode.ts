import { MODEL_API_ENV } from '../sandbox/gateway.js'
import type { ModelApi } from '../sandbox/model-api.js'
import type { ExecRequest } from '../sandbox/sandbox.js'
import { UserError } from '../util/errors.js'
import type { AgentAdapter, AgentExit, AgentResult, AgentRunInput } from './agent.js'
import { OFFLINE_PRELUDE } from './claude-code.js'

/** What a run on an `opencode` config stops with when there is no model gateway to route it. */
export const OPENCODE_NEEDS_GATEWAY =
  'the opencode harness runs through the model gateway only: run it with the gateway, or the task with a claude-code config'

/** where the per-task state dir is mounted; XDG dirs (config, sessions) live under it */
const STATE_DIR = '/tiller/opencode'
/** without a state dir (evals, one-off runs) the same layout in the container's scratch space */
const SCRATCH_DIR = '/tmp/tiller-opencode'

/** `--session` ids as OpenCode writes them (`sessionID` of its JSON events) */
const SESSION_ID = /^ses_[A-Za-z0-9]+$/

/** marks the line of stderr that carries `opencode --version` */
const VERSION_MARK = 'tiller-harness-version:'

/**
 * Env of every OpenCode run (all known to 2.2.5). No model list, update or free-model lookups:
 * the container has no route out and the gateway is the only provider. No project config: the
 * repository being worked on must not re-allow tools, add MCP servers or replace the provider.
 * With it off, 2.2.5 also reads no `AGENTS.md` and no skills (`.opencode/`, `.claude/`,
 * `.agents/`) from the tree: the context file reaches a run through `instructions`
 * ({@link openCodeConfig}).
 */
export const OPENCODE_ENV = {
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_FREE_MODELS: '1',
  OPENCODE_DISABLE_PROJECT_CONFIG: '1',
} as const

/**
 * Added for a run on a tree another agent wrote (a reader's): nothing of Claude Code's layout
 * (`.claude/` skills, `CLAUDE.md`) either. Project config off already keeps the tree's out in
 * 2.2.5; this does not rest on that.
 */
export const OPENCODE_UNTRUSTED_ENV = { OPENCODE_DISABLE_CLAUDE_CODE: '1' } as const

/** where the workspace's context file is in the container */
const CONTEXT_FILE = '/workspace/AGENTS.md'

/** `opencode --version` prints `opencode v2.2.5`: the version alone, or undefined. */
export function openCodeVersion(out: string | undefined): string | undefined {
  return /v?(\d+\.\d+\.\d+[\w.-]*)/.exec(out ?? '')?.[1]
}

/** One line of `opencode run --format json`. */
interface OpenCodeEvent {
  type: 'step_start' | 'text' | 'tool_use' | 'step_finish' | string
  sessionID?: string
  part?: {
    text?: string
    tool?: string
    id?: string
    callID?: string
    reason?: string
    tokens?: { input?: number; output?: number }
    state?: { status?: string; input?: unknown; output?: unknown; error?: unknown }
  }
}

export interface OpenCodeSummary {
  session_id?: string
  /** `step_finish` events: one per model call */
  turns: number
  input_tokens: number
  output_tokens: number
  /** the text parts after the last tool call: the agent's final message */
  finalText?: string
  /** `reason` of the last `step_finish`; `stop` = the agent ended on its own */
  lastReason?: string
}

/** One JSON object per line; anything else is noise from the container. */
export function openCodeEvents(raw: string): OpenCodeEvent[] {
  return raw.split('\n').flatMap((line) => {
    if (!line.trim()) return []
    try {
      const ev = JSON.parse(line) as unknown
      return ev && typeof ev === 'object' && 'type' in ev ? [ev as OpenCodeEvent] : []
    } catch {
      return []
    }
  })
}

/** Parse `opencode run --format json` output into what a run result needs. */
export function parseOpenCodeStream(raw: string): OpenCodeSummary {
  const out: OpenCodeSummary = { turns: 0, input_tokens: 0, output_tokens: 0 }
  let tail: string[] = []
  for (const ev of openCodeEvents(raw)) {
    if (ev.sessionID) out.session_id ??= ev.sessionID
    if (ev.type === 'step_finish') {
      out.turns++
      out.input_tokens += ev.part?.tokens?.input ?? 0
      out.output_tokens += ev.part?.tokens?.output ?? 0
      out.lastReason = ev.part?.reason
    } else if (ev.type === 'tool_use') tail = []
    else if (ev.type === 'text' && typeof ev.part?.text === 'string') tail.push(ev.part.text)
  }
  const text = tail.filter((t) => t.trim()).join('\n\n')
  if (text) out.finalText = text
  return out
}

/** `ok` only when the process exited cleanly and the agent's last step ended on its own. */
export function openCodeExit(
  res: { exitCode: number | null; timedOut: boolean; stopped?: string },
  summary: Pick<OpenCodeSummary, 'lastReason'>,
): AgentExit {
  if (res.stopped) return 'error'
  if (res.timedOut) return 'timeout'
  return res.exitCode === 0 && summary.lastReason === 'stop' ? 'ok' : 'error'
}

/** Tools denied by the config file: no web lookups ever, no edits and no shell when read-only. */
export const openCodeDenied = (readOnly?: boolean) =>
  readOnly ? ['webfetch', 'edit', 'bash'] : ['webfetch']

/**
 * The gateway's route of each model API and OpenCode's client for it, all built into 2.2.5. Under
 * a provider name of our own: with its built-in `openai` and `anthropic` it asks a second, smaller
 * model for the session's title, and `openai` tries a websocket first; the gateway refuses both.
 */
const ROUTES: Record<ModelApi, { npm: string; path: string }> = {
  local: { npm: '@ai-sdk/openai-compatible', path: '/local/v1' },
  openai: { npm: '@ai-sdk/openai', path: '/openai/v1' },
  anthropic: { npm: '@ai-sdk/anthropic', path: '/v1' },
}

/**
 * `opencode.json`: one provider, `tiller`, that is the gateway's route of the run's model.
 * The key is a reference to the env var, so the run token never lands in the file (or the
 * state dir it is in). `contextFile`: read as instructions (the repository's `AGENTS.md` with the
 * factory's skills); project config is off, so OpenCode does not find it by itself. A file that
 * is not there is skipped.
 */
export function openCodeConfig(opts: {
  /** the gateway's address */
  gateway: string
  api: ModelApi
  model: string
  readOnly?: boolean
  contextFile?: string
}) {
  const route = ROUTES[opts.api]
  return {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
    ...(opts.contextFile ? { instructions: [opts.contextFile] } : {}),
    provider: {
      tiller: {
        npm: route.npm,
        name: 'tiller gateway',
        options: {
          baseURL: `${opts.gateway.replace(/\/+$/, '')}${route.path}`,
          apiKey: '{env:TILLER_RUN_TOKEN}',
        },
        models: { [opts.model]: { name: opts.model } },
      },
    },
    permission: Object.fromEntries(openCodeDenied(opts.readOnly).map((t) => [t, 'deny'])),
  }
}

/** POSIX single quotes: the value reaches the command as it is. */
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export class OpenCodeAdapter implements AgentAdapter {
  readonly harness = 'opencode' as const
  /** the config written for it names the gateway's routes; direct access has no such thing */
  readonly needsGateway = OPENCODE_NEEDS_GATEWAY

  /** The container an agent runs in; public so tests (and audits) see exactly what runs. */
  request(input: AgentRunInput): ExecRequest {
    const { image, workspace, promptFile, setup, volumes, tmpfs, config, env } = input
    const { stateDir, resumeSession, onStdout, readOnly, network, untrustedTree } = input
    if (resumeSession && !SESSION_ID.test(resumeSession))
      throw new Error(`bad session id ${resumeSession}`)
    const gatewayBase = env.ANTHROPIC_BASE_URL
    const token = env.ANTHROPIC_API_KEY
    if (!gatewayBase || !token) throw new UserError(OPENCODE_NEEDS_GATEWAY)

    const root = stateDir ? STATE_DIR : SCRATCH_DIR
    const xdg = {
      XDG_CONFIG_HOME: `${root}/config`,
      XDG_DATA_HOME: `${root}/data`,
      XDG_STATE_HOME: `${root}/state`,
      XDG_CACHE_HOME: `${root}/cache`,
    }
    const file = JSON.stringify(
      openCodeConfig({
        gateway: gatewayBase,
        api: (env[MODEL_API_ENV] ?? 'anthropic') as ModelApi,
        model: config.model,
        readOnly,
        // a reader gets none of the tree it reads as instructions
        ...(untrustedTree ? {} : { contextFile: CONTEXT_FILE }),
      }),
      null,
      2,
    )
    const opencode = [
      'opencode run --standalone --auto --format json',
      `-m ${quote(`tiller/${config.model}`)}`,
      ...(resumeSession ? [`--session ${resumeSession}`] : []),
      '"$(cat /tiller/prompt.md)"',
    ].join(' ')
    const steps = [
      ...(input.offline ? [OFFLINE_PRELUDE] : []),
      ...(setup ? [`${setup} >/dev/null 2>&1`] : []),
      // written on every run: the gateway address and the model may differ from the last one
      'mkdir -p "$XDG_CONFIG_HOME/opencode" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"',
      `cat > "$XDG_CONFIG_HOME/opencode/opencode.json" <<'TILLER_OPENCODE_JSON'\n${file}\nTILLER_OPENCODE_JSON`,
      `echo "${VERSION_MARK} $(opencode --version 2>/dev/null)" >&2`,
      opencode,
    ]
    // the run token under its own name only
    const {
      ANTHROPIC_BASE_URL: _base,
      ANTHROPIC_API_KEY: _key,
      [MODEL_API_ENV]: _api,
      ...rest
    } = env
    return {
      image,
      cmd: ['sh', '-c', steps.join('\n')],
      mounts: [
        { host: workspace, container: '/workspace', readonly: readOnly },
        { host: promptFile, container: '/tiller/prompt.md', readonly: true },
        // sessions live in $XDG_DATA_HOME: persisted per work item so `--session` works next run
        ...(stateDir ? [{ host: stateDir, container: STATE_DIR }] : []),
      ],
      volumes,
      tmpfs,
      workdir: '/workspace',
      env: {
        ...rest,
        ...xdg,
        ...OPENCODE_ENV,
        ...(untrustedTree ? OPENCODE_UNTRUSTED_ENV : {}),
        TILLER_RUN_TOKEN: token,
      },
      network,
      // OpenCode has no turn limit of its own: the time limit is what stops a run
      limits: { timeout_s: config.limits.timeout_s },
      onStdout,
    }
  }

  async run(input: AgentRunInput): Promise<AgentResult> {
    const res = await input.sandbox.exec(this.request(input))
    const s = parseOpenCodeStream(res.stdout)
    const version = openCodeVersion(
      res.stderr
        .split('\n')
        .find((l) => l.startsWith(VERSION_MARK))
        ?.slice(VERSION_MARK.length),
    )
    return {
      exit: openCodeExit(res, s),
      // OpenCode has no prices of the model; the gateway's count replaces this
      cost_usd: 0,
      cost_source: 'reported',
      input_tokens: s.input_tokens,
      output_tokens: s.output_tokens,
      turns: s.turns,
      duration_s: res.duration_s,
      ...(version ? { harness_version: version } : {}),
      transcript: res.stdout,
      finalText: s.finalText,
      stderr: res.stderr,
      ...(res.stopped ? { limit: `stopped: ${res.stopped}` as const } : {}),
      session_id: s.session_id,
    }
  }
}

import type { ExecRequest } from '../sandbox/sandbox.js'
import {
  type AgentAdapter,
  type AgentResult,
  type AgentRunInput,
  takeHarnessVersion,
  versionProbe,
} from './agent.js'

interface ResultEvent {
  type: 'result'
  result?: string
  is_error?: boolean
  subtype?: string
  total_cost_usd?: number
  num_turns?: number
  usage?: { input_tokens?: number; output_tokens?: number }
  session_id?: string
}

/** Parse Claude Code stream-json transcript; final `result` event carries cost/turns. */
export function parseClaudeStream(transcript: string): ResultEvent | undefined {
  const lines = transcript.trim().split('\n').reverse()
  for (const line of lines) {
    try {
      const ev = JSON.parse(line) as { type?: string }
      if (ev.type === 'result') return ev as ResultEvent
    } catch {
      // non-JSON noise
    }
  }
  return undefined
}

const SESSION_ID = /^[A-Za-z0-9-]+$/

/**
 * The session of a run: what its `result` event says, else its `init` event, the first thing
 * Claude Code writes. A run that was stopped (its time limit, a container that ended) has no
 * `result`, but its session is in the state dir up to where it stopped, prompt included, and
 * `--resume` goes on from there (checked with a killed CLI, 2.1.352). An id `--resume` would not
 * be given is none.
 */
export function claudeSession(transcript: string, result?: ResultEvent): string | undefined {
  let id: unknown = result?.session_id
  if (id === undefined)
    for (const line of transcript.split('\n')) {
      if (!line.includes('"init"')) continue
      try {
        const ev = JSON.parse(line) as { type?: string; subtype?: string; session_id?: unknown }
        if (ev.type !== 'system' || ev.subtype !== 'init') continue
        id = ev.session_id
        break
      } catch {
        // non-JSON noise
      }
    }
  return typeof id === 'string' && SESSION_ID.test(id) ? id : undefined
}

/**
 * `--resume` of a session that is not in the state dir: an error result before the first turn,
 * under the id that was asked for, and no `init` event (checked with 2.1.352). A session that
 * started and failed at once (no model API) has its `init`.
 */
const sessionLost = (transcript: string, result?: ResultEvent) =>
  result?.is_error === true && result.num_turns === 0 && !claudeSession(transcript)

const STATE_DIR = '/tiller/claude'

/**
 * Flags of a run on a tree another agent wrote (a reader's). Without them Claude Code loads the
 * tree's `.claude/settings.json` and `.claude/settings.local.json` (hooks: commands run in this
 * container on every prompt and tool call, able to block reads or add context), `.mcp.json`,
 * `.claude/` skills, agents, commands and rules, and `CLAUDE.md`, `.claude/CLAUDE.md` and
 * `CLAUDE.local.md`: the change under review would steer its own reading. `user` keeps the
 * settings of the config dir, which the tree cannot reach; `--strict-mcp-config` leaves only MCP
 * servers named on the command line (none).
 * Checked against the pinned 2.1.325 (images/base) with each of these planted and the requests to
 * the model API recorded: all of them run or reach the model without the flags, none with them.
 * A `.env` or `bunfig.toml` in the tree is not read either way. Not checked by running: a
 * `CLAUDE.md` in a subdirectory, which loads only when the agent reads there.
 */
export const NO_PROJECT_CONFIG = '--setting-sources user --strict-mcp-config'

/**
 * Shell lines run before the agent in a container without internet. pnpm otherwise tries to fetch
 * the version a repo pins and to check the lockfile against the registry, and waits 70 s per call
 * before giving up (measured: vanilla zod runs 50 % slower). A wrapper earlier in PATH passes the
 * two settings that stop both; they are honoured as flags, not as environment variables. Done at
 * start instead of in the image so every image gets it, and the dependency install (which has
 * the network and should use the pinned version) does not.
 */
export const OFFLINE_PRELUDE = [
  'tiller_pnpm=$(command -v pnpm || true)',
  'if [ -n "$tiller_pnpm" ]; then',
  '  mkdir -p /tmp/tiller-bin',
  `  printf '#!/bin/sh\\nexec %s --pm-on-fail=ignore --config.verify-deps-before-run=false "$@"\\n' "$tiller_pnpm" > /tmp/tiller-bin/pnpm`,
  '  chmod +x /tmp/tiller-bin/pnpm',
  '  export PATH=/tmp/tiller-bin:$PATH',
  'fi',
].join('\n')

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly harness = 'claude-code' as const

  /**
   * The container an agent runs in. Public so the sandbox audit can run its probes in exactly
   * this configuration (same mounts, env, network, limits) with a different command.
   */
  request(input: AgentRunInput): ExecRequest {
    const { image, workspace, promptFile, setup, volumes, tmpfs, config, env } = input
    const { stateDir, resumeSession, onStdout, readOnly, network, untrustedTree } = input
    if (resumeSession && !SESSION_ID.test(resumeSession))
      throw new Error(`bad session id ${resumeSession}`)
    const claude = [
      'claude -p "$(cat /tiller/prompt.md)"',
      '--output-format stream-json --verbose',
      `--model ${config.model}`,
      `--max-turns ${config.limits.max_turns}`,
      '--dangerously-skip-permissions',
      // no web lookups: the fix is public on GitHub (benchmark leak). The network itself is
      // closed by the model gateway; this keeps the agent from trying.
      `--disallowedTools WebFetch WebSearch${readOnly ? ' Edit Write NotebookEdit' : ''}`,
      ...(untrustedTree ? [NO_PROJECT_CONFIG] : []),
      ...(resumeSession ? [`--resume ${resumeSession}`] : []),
    ].join(' ')
    const steps = [
      ...(input.offline ? [OFFLINE_PRELUDE] : []),
      ...(setup ? [`${setup} >/dev/null 2>&1`] : []),
      // the version of the CLI that runs: the image may have been rebuilt or replaced
      versionProbe('claude'),
      claude,
    ]
    const script = steps.join('\n')
    return {
      image,
      cmd: ['sh', '-c', script],
      mounts: [
        { host: workspace, container: '/workspace', readonly: readOnly },
        { host: promptFile, container: '/tiller/prompt.md', readonly: true },
        // sessions live in the config dir: persisted per work item so `--resume` works next run
        ...(stateDir ? [{ host: stateDir, container: STATE_DIR }] : []),
      ],
      volumes,
      tmpfs,
      workdir: '/workspace',
      env: stateDir ? { ...env, CLAUDE_CONFIG_DIR: STATE_DIR } : env,
      network,
      limits: { timeout_s: config.limits.timeout_s },
      onStdout,
    }
  }

  async run(input: AgentRunInput): Promise<AgentResult> {
    const res = await input.sandbox.exec(this.request(input))
    const ev = parseClaudeStream(res.stdout)
    const { version, stderr } = takeHarnessVersion(res.stderr)
    const lost = Boolean(input.resumeSession) && sessionLost(res.stdout, ev)
    const exit = res.stopped
      ? 'error'
      : res.timedOut
        ? 'timeout'
        : ev?.subtype === 'error_max_budget_usd'
          ? 'budget'
          : !ev || ev.is_error || res.exitCode !== 0
            ? 'error'
            : 'ok'
    return {
      exit,
      cost_usd: ev?.total_cost_usd ?? null,
      cost_source: 'reported',
      input_tokens: ev?.usage?.input_tokens,
      output_tokens: ev?.usage?.output_tokens,
      turns: ev?.num_turns,
      duration_s: res.duration_s,
      ...(version ? { harness_version: version } : {}),
      transcript: res.stdout,
      finalText: ev?.result,
      stderr,
      ...(res.stopped
        ? { limit: `stopped: ${res.stopped}` as const }
        : exit === 'error' && ev?.subtype === 'error_max_turns'
          ? { limit: 'max_turns' as const }
          : {}),
      ...(ev?.is_error ? { result_is_error: true as const } : {}),
      ...(lost ? { session_lost: true as const } : { session_id: claudeSession(res.stdout, ev) }),
    }
  }
}

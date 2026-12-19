import { UserError } from '../util/errors.js'
import type { AgentAdapter, AgentResult, AgentRunInput } from './agent.js'

/** What a run on a `codex` config stops with until the adapter, the gateway route and prices exist. */
export const CODEX_NOT_RUNNABLE =
  'the codex harness is not runnable yet (no adapter): run the task with a claude-code config'

/**
 * Not built yet: codex exec --json; cost = tokens × price table. A config with `harness: codex`
 * loads and its models can be offered, but a run on it stops before model access is opened.
 * Its harness version comes as Claude Code's does: `versionProbe('codex')` in the script before the
 * agent, `takeHarnessVersion` on the container's stderr (the CLI is in codetiller-base).
 */
export class CodexAdapter implements AgentAdapter {
  readonly harness = 'codex' as const
  readonly notRunnable = CODEX_NOT_RUNNABLE

  run(_input: AgentRunInput): Promise<AgentResult> {
    throw new UserError(CODEX_NOT_RUNNABLE)
  }
}

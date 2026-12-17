import type { AgentAdapter, AgentResult, AgentRunInput } from './agent.js'

/**
 * Not built yet: codex exec --json; cost = tokens × price table. A config with `harness: codex`
 * loads and its models can be offered, but a run on it stops here.
 */
export class CodexAdapter implements AgentAdapter {
  readonly harness = 'codex' as const

  run(_input: AgentRunInput): Promise<AgentResult> {
    throw new Error(
      'the codex harness is not runnable yet (no adapter): run the task with a claude-code config',
    )
  }
}

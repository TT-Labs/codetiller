import type { Config } from '../config/config.js'
import type { AgentAdapter } from './agent.js'
import { ClaudeCodeAdapter } from './claude-code.js'
import { CodexAdapter } from './codex.js'
import { OpenCodeAdapter } from './opencode.js'

export * from './agent.js'
export { ClaudeCodeAdapter, parseClaudeStream } from './claude-code.js'
export { CodexAdapter } from './codex.js'
export { OpenCodeAdapter, parseOpenCodeStream } from './opencode.js'

export function adapterFor(harness: Config['harness']): AgentAdapter {
  switch (harness) {
    case 'claude-code':
      return new ClaudeCodeAdapter()
    case 'opencode':
      return new OpenCodeAdapter()
    case 'codex':
      return new CodexAdapter()
  }
}

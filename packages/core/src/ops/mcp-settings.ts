import type { Db } from '../store/db.js'

/**
 * Calls of an MCP client (another agent driving the factory) to the factory's API: tiller.yaml
 * `server.mcp`. Such a client signs in with the API token and marks each call with the header
 * {@link MCP_HEADER}; calls without it are not affected by any of this.
 */
export interface McpSettings {
  /** false = every call with the marker is refused */
  enabled: boolean
  /** what such a client may do: `read` (GET), `write` (the writes of {@link MCP_WRITES}) */
  tools: McpTool[]
  /** writes per token and UTC day; the next one is refused */
  write_calls_per_day: number
  /**
   * What `create_task` (`POST /api/tasks` through MCP) does: `issue` opens an issue with the
   * repository's label in its tracker and imports it; `local` makes a task with no issue; `off`
   * refuses it and the client does not offer the tool.
   */
  create_task: McpCreateTask
}

export const MCP_CREATE_TASK = ['issue', 'local', 'off'] as const
export type McpCreateTask = (typeof MCP_CREATE_TASK)[number]

export const MCP_TOOLS = ['read', 'write'] as const
export type McpTool = (typeof MCP_TOOLS)[number]

/** the marker an MCP client sends with every call: `x-tiller-via: mcp` */
export const MCP_HEADER = 'x-tiller-via'
export const MCP_MARK = 'mcp'

export const DEFAULT_MCP: McpSettings = {
  enabled: false,
  tools: ['read'],
  write_calls_per_day: 50,
  create_task: 'issue',
}

/**
 * The writes an MCP client may make (with `write` in `tools`): create a task, enqueue or cancel
 * one, import issues, sync pull requests. Every other write (verify with accepted removals,
 * complete, settings, update, park, unpark, review/send, split, attempts, pick, experiment, model)
 * stays a human's: parking a task lifts the overlap wait of others, as `outOfOrder` does. `path` is the request path under the API's `/api`.
 */
export function mcpWriteAllowed(method: string, path: string): boolean {
  if (method !== 'POST') return false
  return /^\/api\/tasks(\/(import|sync|[A-Za-z0-9][A-Za-z0-9._-]{0,200}\/(enqueue|cancel)))?$/.test(
    path,
  )
}

/** tiller.yaml `server.mcp`; absent = the defaults (off). A value that cannot be read is an error. */
export function mcpSettings(raw: unknown): McpSettings {
  if (raw === undefined || raw === null) return { ...DEFAULT_MCP, tools: [...DEFAULT_MCP.tools] }
  const where = 'server.mcp'
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(
      `${where} must be a map with enabled, tools, write_calls_per_day and create_task`,
    )
  const {
    enabled = DEFAULT_MCP.enabled,
    tools = DEFAULT_MCP.tools,
    write_calls_per_day = DEFAULT_MCP.write_calls_per_day,
    create_task = DEFAULT_MCP.create_task,
    ...rest
  } = raw as Record<string, unknown>
  const unknown = Object.keys(rest)
  if (unknown.length) throw new Error(`${where}: unknown key ${unknown.join(', ')}`)
  if (typeof enabled !== 'boolean') throw new Error(`${where}.enabled must be true or false`)
  if (
    !Array.isArray(tools) ||
    !tools.every((t): t is McpTool => (MCP_TOOLS as readonly unknown[]).includes(t))
  )
    throw new Error(`${where}.tools must be a list of ${MCP_TOOLS.join(', ')}, e.g. [read]`)
  if (
    typeof write_calls_per_day !== 'number' ||
    !Number.isInteger(write_calls_per_day) ||
    write_calls_per_day < 1
  )
    throw new Error(`${where}.write_calls_per_day must be a positive integer, e.g. 50`)
  if (!(MCP_CREATE_TASK as readonly unknown[]).includes(create_task))
    throw new Error(`${where}.create_task must be one of ${MCP_CREATE_TASK.join(', ')}, e.g. issue`)
  return {
    enabled,
    tools: [...new Set(tools)],
    write_calls_per_day,
    create_task: create_task as McpCreateTask,
  }
}

/** the UTC day of a timestamp, `YYYY-MM-DD` */
export const utcDay = (at: string) => at.slice(0, 10)

/**
 * Writes of MCP clients per token and UTC day (`mcp_writes`). `token` = a digest of the token,
 * never the token.
 */
export class McpWrites {
  constructor(private readonly db: Db) {}

  /**
   * Counts one write of `token` today unless it has made `limit` already: true = counted (the
   * write may go on), false = the day's writes are used up. One statement: two calls at once
   * cannot both take the last one.
   */
  take(token: string, limit: number): boolean {
    if (limit < 1) return false
    return (
      this.db.run(
        `INSERT INTO mcp_writes (token, day, count) VALUES (?, ?, 1)
         ON CONFLICT (token, day) DO UPDATE SET count = count + 1 WHERE count < ?`,
        token,
        utcDay(this.db.now()),
        limit,
      ) === 1
    )
  }

  /** the writes `token` made today */
  today(token: string): number {
    return (
      this.db.one<{ count: number }>(
        'SELECT count FROM mcp_writes WHERE token = ? AND day = ?',
        token,
        utcDay(this.db.now()),
      )?.count ?? 0
    )
  }
}

import { join } from 'node:path'
import {
  type Factory,
  loadSplit,
  loadTask,
  type McpSettings,
  type ProxyAuth,
  type Store,
  type Task,
  UserError,
} from '@codetiller/core'
import type { Context } from 'hono'

/** Everything a route needs; built once per server. */
export interface ServerContext {
  store: Store
  /** working dir holding datasets/ and artifacts/ (tiller.yaml dir) */
  root: string
  /** factory (tasks); absent = read-only eval dashboard */
  factory?: Factory
  /**
   * Every API call must carry this (header `x-tiller-token`). The API can queue paid runs and
   * serves repository code and transcripts; anything on the host, and containers on docker's
   * default network, can reach its port. Absent = no check (tests).
   */
  token?: string
  /**
   * Sign-in through an authenticating reverse proxy (tiller.yaml `server.auth.proxy`): its
   * header names the person, believed from `trusted` addresses only. Absent = token only.
   */
  proxy?: ProxyAuth
  /** `Host` values the server answers to (`127.0.0.1:<port>`, `localhost:<port>`); absent = any */
  hosts?: string[]
  /**
   * What a call marked `x-tiller-via: mcp` (an MCP client) may do (tiller.yaml `server.mcp`).
   * Absent = the defaults: off, every such call is refused. Calls without the marker are not
   * affected.
   */
  mcp?: McpSettings
}

/** What the sign-in middleware (`signIn`) and the MCP gate (`mcpGate`) leave for the routes. */
export type ApiEnv = {
  Variables: {
    /** the person the proxy named; undefined = not known (the token, no sign-in) */
    person: string | undefined
    /** how the caller got in: proxy header, API token, or no sign-in configured */
    via: 'proxy' | 'token' | 'open'
    /** the call came through an MCP client (header `x-tiller-via: mcp`) and the gate let it in */
    mcp: boolean
  }
}

// ids come from URLs and become file paths: allow only what tiller generates
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/
export const isSafeId = (id: string) => SAFE_ID.test(id) && !id.includes('..')

export const datasetDir = (ctx: ServerContext, dataset: string) =>
  join(ctx.root, 'datasets', dataset)

export async function readTask(
  ctx: ServerContext,
  dataset: string,
  taskId: string,
): Promise<Task | undefined> {
  if (!isSafeId(dataset) || !isSafeId(taskId)) return undefined
  return loadTask(join(datasetDir(ctx, dataset), 'tasks', `${taskId}.yaml`)).catch(() => undefined)
}

export async function splitIds(ctx: ServerContext, dataset: string, split: string) {
  if (split === 'all' || !isSafeId(dataset)) return undefined
  const s = await loadSplit(datasetDir(ctx, dataset))
  return new Set(split === 'train' ? (s?.train ?? []) : (s?.holdout ?? []))
}

/**
 * A failed mutation: 400 with the message when the caller can put it right (`UserError`: bad
 * input, a task in the wrong state), 500 for anything else, which is also logged.
 */
export function failed(c: Context, e: unknown) {
  const error = e instanceof Error ? e.message : String(e)
  if (e instanceof UserError) return c.json({ ok: false as const, error }, 400)
  console.error(e)
  return c.json({ ok: false as const, error }, 500)
}

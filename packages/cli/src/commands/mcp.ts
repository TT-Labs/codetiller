import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { UserError } from '@codetiller/core'
import type { Command } from 'commander'
import { allowedTools, toolsFor } from '../mcp/tools.js'

/** where `tiller mcp` finds the factory unless told: `tiller ui` on this machine */
export const DEFAULT_MCP_URL = 'http://127.0.0.1:4317'

/**
 * The API token of `tiller mcp`: `TILLER_TOKEN`, else the file `tiller ui` keeps it in. Never
 * made here: a client must not get a token the server does not know.
 */
export function mcpToken(file: string, env = process.env): string {
  const fromEnv = env.TILLER_TOKEN?.trim()
  if (fromEnv) return fromEnv
  try {
    const token = readFileSync(resolve(file), 'utf8').trim()
    if (token) return token
  } catch {}
  throw new UserError(
    `no API token: ${resolve(file)} is missing or empty. Run \`tiller mcp\` in the working dir of \`tiller ui\`, pass --token-file, or set TILLER_TOKEN`,
  )
}

/** `tiller mcp`: an MCP server on stdio whose tools call the factory's API. */
export function register(program: Command) {
  program
    .command('mcp')
    .description(
      'MCP server on stdio for another agent: its tools call the API of a running `tiller ui` (tiller.yaml server.mcp decides what they may do)',
    )
    .option('--url <url>', 'where `tiller ui` answers', DEFAULT_MCP_URL)
    .option(
      '--token-file <path>',
      'file holding the API token; TILLER_TOKEN wins over it',
      '.cache/ui-token',
    )
    .action(async (opts: { url: string; tokenFile: string }) => {
      try {
        new URL(opts.url)
      } catch {
        throw new UserError(`--url must be a URL like ${DEFAULT_MCP_URL}`)
      }
      const target = { url: opts.url, token: mcpToken(opts.tokenFile) }
      const { tools: allowed, createTask } = await allowedTools(target).catch((e: Error) => {
        throw new UserError(`tiller mcp: ${e.message}`)
      })
      const tools = toolsFor(allowed, createTask)
      if (!tools.length)
        throw new UserError(
          'tiller mcp: the factory allows no MCP tools (tiller.yaml server.mcp.tools)',
        )
      // the SDK is loaded only here: no other command needs it
      const { serveStdio } = await import('../mcp/serve.js')
      process.stderr.write(
        `tiller mcp: ${opts.url}, tools ${allowed.join(', ')}${allowed.includes('write') ? `, create_task ${createTask}` : ''}\n`,
      )
      await serveStdio(target, tools)
    })
}

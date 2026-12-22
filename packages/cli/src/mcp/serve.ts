import { factoryVersion } from '@codetiller/core'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { type ApiTarget, INSTRUCTIONS, runTool, type ToolDef } from './tools.js'

/**
 * The MCP server of `tiller mcp` on stdin/stdout: tools only, those of `tools`. Every call is
 * one HTTP call to the factory at `target`. stdout is the protocol's: nothing else writes there.
 */
export async function serveStdio(target: ApiTarget, tools: readonly ToolDef[]): Promise<void> {
  const server = new Server(
    { name: 'codetiller', version: factoryVersion() },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async (req) =>
    runTool(tools, target, req.params.name, req.params.arguments),
  )
  await server.connect(new StdioServerTransport())
}

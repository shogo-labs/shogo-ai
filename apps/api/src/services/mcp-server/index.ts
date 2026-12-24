// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The Shogo MCP server: eleven tools an outside client (Claude Code, Cursor,
 * Claude Desktop, VS Code) calls to work a Shogo workspace.
 *
 * One `McpServer` is built per HTTP request and runs stateless, so any API
 * replica can answer any call with no sticky session. Every tool acts as the
 * API key's user inside the key's workspace and calls the same service function
 * the app's HTTP route calls, with that function's own access checks — nothing
 * about membership, private channels or board permissions is re-implemented
 * here. No tool is added to Shogo's own agents: this list is only what an
 * external client sees.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerAgentTools } from './agents'
import { registerCardTools } from './cards'
import { registerChatTools } from './chat'
import { registerProjectTools } from './projects'
import type { McpContext } from './shared'

export type { McpContext } from './shared'

/** The tool names v1 exposes, in the order the docs list them. */
export const MCP_TOOL_NAMES = [
  'list_projects',
  'ask_agent',
  'get_agent_reply',
  'list_channels',
  'read_channel',
  'post_message',
  'search_messages',
  'list_cards',
  'get_card',
  'create_card',
  'update_card',
] as const

export function createMcpServer(ctx: McpContext): McpServer {
  const server = new McpServer({ name: 'shogo', version: '1.0.0' })
  registerProjectTools(server, ctx)
  registerAgentTools(server, ctx)
  registerChatTools(server, ctx)
  registerCardTools(server, ctx)
  return server
}

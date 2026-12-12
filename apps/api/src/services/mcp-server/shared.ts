// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Shapes every MCP tool answers with.
 *
 * A tool result is compact JSON text: a client's model reads it, so there is no
 * envelope beyond what the call needs, and no internal id that the next call
 * does not take. A failure is an MCP *tool* error (`isError: true`) carrying the
 * service's own code and message — the same pair the HTTP route would answer —
 * so a client can tell "you may not" from "that does not exist" without parsing
 * prose, and a tool never throws a 500 through the transport.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Context } from 'hono'
import { ConversationError } from '../conversation.service'

/** Who a tool call acts as: the API key's user, inside the key's workspace. */
export interface McpContext {
  /** The MCP request's context — agent calls relay through it (tunnel, origin). */
  c: Context
  userId: string
  workspaceId: string
  apiKeyKind: string
}

/** `ask_agent` waits this long for a reply unless the caller says otherwise. */
export const DEFAULT_ASK_TIMEOUT_MS = 5 * 60_000
/** The ceiling `ask_agent` allows, matching `project_call`'s own cap. */
export const MAX_ASK_TIMEOUT_MS = 20 * 60_000

/** An error a tool raises on purpose, with the code a client should branch on. */
export class McpToolError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message)
    this.name = 'McpToolError'
  }
}

export function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

export function errorResult(code: string, message: string): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: { code, message } }) }],
    isError: true,
  }
}

/** Map a thrown value onto the service's code/message, never a stack trace. */
export function failureResult(err: unknown): CallToolResult {
  if (err instanceof McpToolError) return errorResult(err.code, err.message)
  if (err instanceof ConversationError) return errorResult(err.code, err.message)
  const message = err instanceof Error ? err.message : String(err)
  console.warn('[McpServer] tool failed:', message)
  return errorResult('internal_error', message)
}

/** Run a tool body and turn whatever it throws into a tool error. */
export async function runTool(work: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return jsonResult(await work())
  } catch (err) {
    return failureResult(err)
  }
}

/** A non-2xx answer from the agent-call path, as a tool error. */
export function outcomeError(outcome: { status: number; body: any }): McpToolError {
  const raw = outcome.body?.error
  const code = typeof raw === 'object' && raw ? raw.code : undefined
  const message =
    (typeof raw === 'string' ? raw : raw?.message) ?? `Agent call failed (HTTP ${outcome.status})`
  return new McpToolError(code ?? 'agent_call_failed', message)
}

/** `timeout_ms` from a caller, clamped to what the agent call path accepts. */
export function clampTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return DEFAULT_ASK_TIMEOUT_MS
  return Math.min(Math.max(Math.round(value), 10_000), MAX_ASK_TIMEOUT_MS)
}

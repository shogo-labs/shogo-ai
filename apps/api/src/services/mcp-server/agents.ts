// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `ask_agent` and `get_agent_reply`: drive a Shogo agent from an outside editor.
 *
 * A project agent is called through `callProjectAgentAsChat` — the same function
 * the app's project chat and `project_call` use — so the turn is recorded as an
 * ordinary project chat (`chatSessionId`), streams into the app, and needs
 * `project:update` on the target, exactly as chatting with it there does.
 *
 * With `wait: false` the call is handed to this workspace's own tracked-call
 * path, so the client polls it with a `runId` and the record survives this API
 * pod. A call with no `project` goes to the workspace agent instead, which has
 * no project chat to follow, so it always waits.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { waitForAgentCall } from '../../lib/agent-call-store'
import { loadAccess } from '../../lib/authz'
import { prisma } from '../../lib/prisma'
import { REQUESTER_TICKET_HEADER, requesterTicketHeader, workspaceTicketKey } from '../../lib/requester-ticket'
import { callProjectAgentAsChat } from '../agent-call.service'
import { ConversationError } from '../conversation.service'
import { listVisibleProjects, resolveProjectRef } from './projects'
import {
  clampTimeout,
  McpToolError,
  outcomeError,
  runTool,
  type McpContext,
} from './shared'

/** Longest a `get_agent_reply` poll holds the request open (matches the route). */
const MAX_POLL_MS = 90_000
const DEFAULT_POLL_MS = 60_000

/**
 * One turn on the **workspace** agent, waited for. There is no project chat to
 * follow for this one, so it is a plain pipeline call to the workspace runtime
 * through the same helper the app's workspace routes use: it injects the
 * workspace runtime token, names the runtime (SHO-699), re-resolves on a
 * misroute and retries while the runtime is still being assigned. No attached
 * projects are passed — this call carries no project context, exactly like the
 * workspace agent-proxy route. It does carry the key user's requester ticket,
 * so the turn runs as that person (their abilities, their integrations) rather
 * than unattended.
 */
async function callWorkspaceAgent(
  ctx: McpContext,
  message: string,
  timeoutMs: number,
): Promise<{ reply: string; sessionId: string | null }> {
  const { fetchFromWorkspaceRuntime } = await import('../../lib/chat-runtime-fetch')
  const res = await fetchFromWorkspaceRuntime(ctx.workspaceId, [], '/agent/pipeline/call', {
    method: 'POST',
    body: JSON.stringify({ message, wait: true }),
    headers: requesterTicketHeader(workspaceTicketKey(ctx.workspaceId), ctx.userId, { kind: 'chat' }),
    signal: AbortSignal.timeout(timeoutMs + 5_000),
  })
  const body = (await res.json().catch(() => null)) as
    | { reply?: unknown; sessionId?: unknown; error?: { code?: string; message?: string } | string }
    | null
  if (!res.ok) {
    const raw = body?.error
    throw new McpToolError(
      (typeof raw === 'object' && raw?.code) || 'agent_call_failed',
      (typeof raw === 'string' ? raw : raw?.message) ?? `The workspace agent failed (HTTP ${res.status})`,
    )
  }
  return {
    reply: typeof body?.reply === 'string' ? body.reply : '',
    sessionId: typeof body?.sessionId === 'string' ? body.sessionId : null,
  }
}

export function registerAgentTools(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    'ask_agent',
    {
      title: 'Ask an agent',
      description:
        'Send a message to a project agent (`project`: id or name from list_projects) or, with no project, to the workspace agent. Waits for the reply by default (up to 20 minutes). With `wait: false` it returns a `run_id` for get_agent_reply. The call appears in the agent\'s chat in Shogo.',
      inputSchema: {
        message: z.string().min(1).describe('What to ask the agent'),
        project: z
          .string()
          .optional()
          .describe('Project id or exact name from list_projects. Omit to ask the workspace agent.'),
        wait: z
          .boolean()
          .optional()
          .describe('Wait for the reply (default true). false returns a run_id straight away.'),
        timeout_ms: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('How long to wait for the reply, in ms (default 300000, max 1200000).'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) =>
      runTool(async () => {
        const message = args.message
        const wait = args.wait !== false
        const timeoutMs = clampTimeout(args.timeout_ms)

        if (!args.project) {
          if (!wait) {
            throw new McpToolError(
              'wait_required',
              'The workspace agent cannot be asked in the background: it has no project chat to follow. Pass wait: true or name a `project`.',
            )
          }
          const result = await callWorkspaceAgent(ctx, message, timeoutMs)
          return { reply: result.reply, chat_session_id: result.sessionId, project: null }
        }

        const project = await resolveProjectRef(ctx, args.project)
        const access = await loadAccess(
          { userId: ctx.userId, via: 'apiKey', workspaceId: ctx.workspaceId },
          { projectId: project.id },
        )
        if (!access.permissions.has('project:update')) {
          throw new ConversationError(404, 'not_found', `Project "${args.project}" not found in this workspace`)
        }

        const outcome = await callProjectAgentAsChat(ctx.c, project.id, ctx.workspaceId, {
          message,
          wait,
          timeoutMs,
          track: !wait,
          requesterTicket: requesterTicketHeader(project.id, ctx.userId, { kind: 'chat' })[
            REQUESTER_TICKET_HEADER
          ],
        })
        if (outcome.status < 200 || outcome.status >= 300) throw outcomeError(outcome)

        if (!wait) {
          return {
            status: 'running',
            run_id: outcome.body?.runId ?? null,
            chat_session_id: outcome.body?.chatSessionId ?? null,
            project: project.name,
          }
        }
        return {
          reply: typeof outcome.body?.reply === 'string' ? outcome.body.reply : '',
          chat_session_id: outcome.body?.chatSessionId ?? null,
          project: project.name,
        }
      }),
  )

  server.registerTool(
    'get_agent_reply',
    {
      title: 'Get an agent reply',
      description:
        'Poll a call started with ask_agent `wait: false`. Returns the reply once it lands, or `running` if it is still going.',
      inputSchema: {
        run_id: z.string().min(1).describe('The run_id ask_agent returned.'),
        wait_ms: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe('How long to long-poll for the reply, in ms (default 60000, max 90000).'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const projects = await listVisibleProjects(ctx)
        const row = await prisma.agentCall.findFirst({
          where: { runId: args.run_id, projectId: { in: projects.map((p) => p.id) } },
          select: { projectId: true },
        })
        if (!row) {
          throw new McpToolError('agent_call_unknown', `No tracked call ${args.run_id} in this workspace.`)
        }
        const requested = typeof args.wait_ms === 'number' ? args.wait_ms : DEFAULT_POLL_MS
        const record = await waitForAgentCall(row.projectId, args.run_id, Math.min(requested, MAX_POLL_MS), {
          signal: ctx.c.req.raw.signal,
        })
        if (!record) {
          throw new McpToolError('agent_call_unknown', `No tracked call ${args.run_id} in this workspace.`)
        }
        return {
          status: record.status,
          reply: record.reply ?? null,
          error: record.error ?? null,
          chat_session_id: record.chatSessionId ?? null,
        }
      }),
  )
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Work boards over MCP: list, read, create and update cards.
 *
 * Everything is the work-board service the app calls, with its own access
 * checks: `listWorkItems` only returns cards on boards the reader can see, and
 * every write goes through `assertUserCanWork` first, so a workspace viewer or a
 * person outside a card's private channel gets the same refusal the HTTP route
 * gives. Delete and archive are deliberately not exposed.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { normalizeAgentRef } from '../work-board-defaults'
import {
  assertUserCanWork,
  commentWorkItem,
  createWorkItem,
  getItemRow,
  getWorkItemDetail,
  itemUrl,
  listBoards,
  listWorkItems,
  moveWorkItem,
  resolveBoard,
  updateWorkItem,
} from '../work-boards.service'
import { ConversationError } from '../conversation.service'
import { resolveChannel } from './channels'
import { listVisibleProjects, resolveProjectRef } from './projects'
import { McpToolError, runTool, type McpContext } from './shared'

const COLUMN_CATEGORIES = ['backlog', 'active', 'waiting', 'review', 'done', 'dismissed'] as const
const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'] as const

/**
 * The board a card belongs to, only if this member can see it. Read through
 * `listBoards` (the viewer's own list), so a card in a private channel the
 * reader is not in answers "not found" rather than leaking its title.
 */
async function visibleItem(ctx: McpContext, ref: string) {
  const item = await getItemRow(ctx.workspaceId, ref)
  const boards = await listBoards(
    item.workspaceId,
    { kind: 'user', userId: ctx.userId },
    { conversationId: item.board.conversationId, includeArchived: true },
  )
  if (!boards.some((b) => b.id === item.boardId)) {
    throw new ConversationError(404, 'not_found', `Card "${ref}" not found`)
  }
  return item
}

/** An agent assignee: "workspace", or a project id / name from list_projects. */
async function resolveAssignee(ctx: McpContext, value: string): Promise<string | null> {
  const wanted = value.trim()
  if (wanted === 'none') return null
  if (wanted === 'workspace' || wanted === 'ws') return 'workspace'
  const project = await resolveProjectRef(ctx, wanted)
  return `project:${project.id}`
}

function cardSummary(item: any, projectNames: Map<string, string>) {
  const agentRef = normalizeAgentRef(item.assigneeAgentRef) ?? null
  return {
    key: item.key,
    title: item.title,
    board: item.board?.name ?? null,
    column: item.column?.name ?? null,
    column_category: item.column?.category ?? null,
    priority: item.priority,
    assignee: agentRef
      ? agentRef === 'workspace'
        ? { kind: 'agent', name: 'workspace agent' }
        : { kind: 'agent', name: projectNames.get(agentRef.slice('project:'.length)) ?? agentRef }
      : null,
    due_at: item.dueAt ?? null,
    updated_at: item.lastActivityAt,
    url: itemUrl(item),
  }
}

async function projectNameMap(ctx: McpContext): Promise<Map<string, string>> {
  const projects = await listVisibleProjects(ctx)
  return new Map(projects.map((p) => [p.id, p.name]))
}

export function registerCardTools(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    'list_cards',
    {
      title: 'List cards',
      description:
        'Open cards on the boards this member can see, filtered by board, channel, column category, assignee or text.',
      inputSchema: {
        board: z.string().optional().describe('Board id, slug or name.'),
        channel: z.string().optional().describe('Only boards in this channel (id, name or slug).'),
        column: z
          .enum(COLUMN_CATEGORIES)
          .optional()
          .describe('Column category to include: backlog, active, waiting, review, done, dismissed.'),
        assignee: z.string().optional().describe('"me", "none", or an agent project id / name.'),
        q: z.string().optional().describe('Text to match in the title or card key.'),
        include_closed: z.boolean().optional().describe('Include done and dismissed cards (default false).'),
        limit: z.number().int().min(1).max(500).optional().describe('Max cards (default 50).'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const conversationId = args.channel ? (await resolveChannel(ctx, args.channel)).id : undefined
        const assignee = args.assignee?.trim()
        let assigneeAgentRef: string | undefined
        if (assignee && assignee !== 'me' && assignee !== 'none') {
          assigneeAgentRef = (await resolveAssignee(ctx, assignee)) ?? undefined
        }
        const result = await listWorkItems(
          ctx.workspaceId,
          { kind: 'user', userId: ctx.userId },
          {
            boardId: args.board,
            conversationId,
            categories: args.column ? [args.column] : undefined,
            assigneeUserId: assignee === 'me' ? ctx.userId : undefined,
            assigneeAgentRef,
            unassigned: assignee === 'none' ? true : undefined,
            q: args.q,
            includeClosed: args.include_closed === true,
            limit: args.limit ?? 50,
          },
        )
        const projectNames = await projectNameMap(ctx)
        return {
          cards: result.items.map((item: any) => cardSummary(item, projectNames)),
          boards: result.boards.map((b: any) => ({ id: b.id, name: b.name, slug: b.slug })),
        }
      }),
  )

  server.registerTool(
    'get_card',
    {
      title: 'Get a card',
      description:
        'One card in full: its fields, column, assignee, links, history summary, recent thread messages and events.',
      inputSchema: {
        card: z.string().min(1).describe('Card key (e.g. "SHO-42") or id.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const item = await visibleItem(ctx, args.card)
        const detail = await getWorkItemDetail(item, { kind: 'user', userId: ctx.userId })
        return {
          card: detail.item.key,
          title: detail.item.title,
          description: detail.item.description,
          board: detail.board.name,
          column: detail.column.name,
          column_category: detail.column.category,
          priority: detail.item.priority,
          assignee: detail.item.assigneeAgentRef ?? detail.item.assigneeUserId ?? null,
          fields: detail.item.fields ?? {},
          due_at: detail.item.dueAt ?? null,
          history_summary: detail.item.historySummary ?? null,
          url: detail.url,
          links: (detail.links ?? []).map((l: any) => ({ kind: l.kind, ref: l.refId, reason: l.reason ?? null })),
          recent_messages: (detail.recentMessages ?? []).map((m: any) => ({
            id: m.id,
            author: m.author?.name ?? m.authorAgent?.name ?? 'Someone',
            text: m.text,
            created_at: m.createdAt,
          })),
          events: (detail.events ?? []).slice(-10).map((e: any) => ({
            type: e.type,
            actor: e.actorAgentRef ?? e.actorUserId ?? null,
            at: e.createdAt,
          })),
        }
      }),
  )

  server.registerTool(
    'create_card',
    {
      title: 'Create a card',
      description:
        'Create a card on a board: title, description, priority, fields and an optional agent assignee (assigning an agent starts it on the card).',
      inputSchema: {
        board: z.string().min(1).describe('Board id, slug or name.'),
        title: z.string().min(1).describe('Card title.'),
        description: z.string().optional().describe('Card body (markdown).'),
        column: z.string().optional().describe('Column name or id (default: the board\'s first column).'),
        priority: z.enum(PRIORITIES).optional(),
        fields: z.record(z.string(), z.unknown()).optional().describe('Board-defined field values.'),
        assignee: z
          .string()
          .optional()
          .describe('Agent assignee: a project id / name from list_projects, or "workspace".'),
        channel: z.string().optional().describe('Channel to resolve a bare board name in.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) =>
      runTool(async () => {
        const conversationId = args.channel ? (await resolveChannel(ctx, args.channel)).id : undefined
        const board = await resolveBoard(ctx.workspaceId, args.board, conversationId)
        await assertUserCanWork(board, ctx.userId)
        const assigneeAgentRef = args.assignee ? await resolveAssignee(ctx, args.assignee) : undefined
        const item = await createWorkItem(
          board,
          {
            title: args.title,
            description: args.description,
            column: args.column,
            priority: args.priority,
            fields: args.fields,
            ...(assigneeAgentRef !== undefined ? { assigneeAgentRef } : {}),
            source: 'api',
          },
          { userId: ctx.userId },
        )
        return { card: cardSummary({ ...item, board: item.board ?? board }, await projectNameMap(ctx)) }
      }),
  )

  server.registerTool(
    'update_card',
    {
      title: 'Update a card',
      description:
        'Change a card\'s title, description, priority, fields or agent assignee; move it to a column; or comment in its thread. Combine them in one call.',
      inputSchema: {
        card: z.string().min(1).describe('Card key (e.g. "SHO-42") or id.'),
        title: z.string().optional(),
        description: z.string().optional(),
        priority: z.enum(PRIORITIES).optional(),
        fields: z.record(z.string(), z.unknown()).optional().describe('Field values to merge in.'),
        assignee: z
          .string()
          .optional()
          .describe('Agent assignee: a project id / name, "workspace", or "none" to unassign.'),
        column: z.string().optional().describe('Move the card to this column (name or id).'),
        comment: z.string().optional().describe('Add this text to the card\'s thread as a comment.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) =>
      runTool(async () => {
        let item = await visibleItem(ctx, args.card)
        await assertUserCanWork(item.board, ctx.userId)
        const actor = { userId: ctx.userId }
        // Every step starts from the row `getItemRow` returns: the serialize*
        // shapes the services hand back are what the app's list needs, and a
        // move needs the board's own workspace to compare against.
        const fresh = () => getItemRow(ctx.workspaceId, item.key ?? args.card)

        const patch: Record<string, unknown> = {}
        if (args.title !== undefined) patch.title = args.title
        if (args.description !== undefined) patch.description = args.description
        if (args.priority !== undefined) patch.priority = args.priority
        if (args.fields !== undefined) patch.fields = args.fields
        if (args.assignee !== undefined) patch.assigneeAgentRef = await resolveAssignee(ctx, args.assignee)
        if (Object.keys(patch).length) {
          await updateWorkItem(item, patch, actor)
          item = await fresh()
        }

        let warnings: string[] = []
        if (args.column !== undefined) {
          const moved = await moveWorkItem(item, { column: args.column }, actor)
          warnings = moved.warnings ?? []
          item = await fresh()
        }

        let commented = false
        if (args.comment !== undefined && args.comment.trim()) {
          await commentWorkItem(item, args.comment, actor)
          commented = true
        }
        if (!Object.keys(patch).length && args.column === undefined && !commented) {
          throw new McpToolError('nothing_to_do', 'Pass at least one of: title, description, priority, fields, assignee, column, comment.')
        }
        return {
          card: cardSummary(item, await projectNameMap(ctx)),
          commented,
          ...(warnings.length ? { warnings } : {}),
        }
      }),

  )
}

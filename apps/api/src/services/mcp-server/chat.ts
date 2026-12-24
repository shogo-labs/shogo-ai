// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Team chat over MCP: list channels, read a channel or thread, post, search.
 *
 * Every call goes through the conversation service the app's own routes call —
 * `listConversationsForUser`, `requirePost`, `postMessage`, `listMessages`,
 * `searchMessages` — so membership, private channels, `@mention` resolution and
 * agent wakes behave exactly as they do in the app (SHO-69: those live at the
 * insert point, never in a caller). A channel is resolved over the reader's own
 * list, so another workspace's channel is simply not found.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { afterMessagePosted } from '../conversation-pipeline'
import { searchMessages } from '../conversation-search'
import {
  joinConversation,
  listConversationsForUser,
  listMessages,
  postMessage,
  requirePost,
} from '../conversation.service'
import { channelSummary, resolveChannel } from './channels'
import { runTool, type McpContext } from './shared'

export function registerChatTools(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    'list_channels',
    {
      title: 'List channels',
      description:
        'The team-chat channels this workspace member can see (#general, DMs, group DMs), newest activity first.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () =>
      runTool(async () => {
        const conversations = await listConversationsForUser(ctx.workspaceId, ctx.userId)
        return { channels: conversations.map(channelSummary) }
      }),
  )

  server.registerTool(
    'read_channel',
    {
      title: 'Read a channel',
      description:
        'Recent messages in a channel, or one thread when `thread_id` is given. Use the ids it returns for post_message.',
      inputSchema: {
        channel: z.string().min(1).describe('Channel id, name or slug (e.g. "general" or "#general").'),
        thread_id: z.string().optional().describe('Read one thread: the root message id.'),
        limit: z.number().int().min(1).max(200).optional().describe('How many messages (default 50).'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const conversation = await resolveChannel(ctx, args.channel)
        const page = await listMessages(conversation.id, ctx.userId, {
          limit: args.limit ?? 50,
          threadRootId: args.thread_id,
        })
        const messages = (page.messages ?? []).map((m: any) => ({
          id: m.id,
          thread_id: m.threadRootId ?? null,
          author: m.author?.name ?? m.authorAgent?.name ?? (m.authorType === 'system' ? 'Shogo' : 'Someone'),
          author_type: m.authorType,
          text: m.text,
          created_at: m.createdAt,
        }))
        return {
          channel: channelSummary(conversation),
          ...(args.thread_id && 'root' in page && page.root
            ? {
                thread_root: {
                  id: (page.root as any).id,
                  text: (page.root as any).text,
                  created_at: (page.root as any).createdAt,
                },
              }
            : {}),
          messages,
          has_more: !!page.hasMore,
        }
      }),
  )

  server.registerTool(
    'post_message',
    {
      title: 'Post a message',
      description:
        'Post in a channel, or reply in a thread with `thread_id`, as the key\'s user. Mentioning an agent (@Name) wakes it, exactly as in the app.',
      inputSchema: {
        channel: z.string().min(1).describe('Channel id, name or slug.'),
        text: z.string().min(1).describe('Message text. `@AgentName` wakes that agent.'),
        thread_id: z.string().optional().describe('Reply in this thread: the root message id.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) =>
      runTool(async () => {
        const conversation = await resolveChannel(ctx, args.channel)
        const threadRootId = args.thread_id ?? null
        const access = await requirePost(conversation.id, ctx.userId, { threadReply: !!threadRootId })
        // Same as the app's POST: an open channel joins on first post.
        if (!access.membership && (conversation.kind === 'public' || conversation.kind === 'activity')) {
          await joinConversation(conversation.id, ctx.userId)
        }
        const result = await postMessage({
          conversationId: conversation.id,
          text: args.text,
          authorType: 'user',
          authorUserId: ctx.userId,
          threadRootId,
        })
        // Awaited, unlike the route's fire-and-forget: an MCP caller is told the
        // message landed only once any mentioned agent's run has been started.
        await afterMessagePosted(result, { actorUserId: ctx.userId, origin: 'app' })
        return {
          id: result.message.id,
          channel: channelSummary(conversation),
          thread_id: result.message.threadRootId ?? null,
          created_at: result.message.createdAt,
          ...(result.mentionWarnings?.length ? { mention_warnings: result.mentionWarnings } : {}),
        }
      }),
  )

  server.registerTool(
    'search_messages',
    {
      title: 'Search messages',
      description:
        'Search team-chat messages this member can see, across visible channels and threads.',
      inputSchema: {
        query: z.string().min(1).describe('Words to look for (supports from:, in:, has: filters).'),
        limit: z.number().int().min(1).max(50).optional().describe('How many results (default 20).'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const search = await searchMessages(ctx.workspaceId, ctx.userId, args.query, {
          limit: args.limit ?? 20,
        })
        return {
          results: search.results.map((entry) => ({
            channel: entry.conversation?.name ?? entry.conversation?.slug ?? entry.conversation?.id ?? null,
            channel_id: entry.conversation?.id ?? null,
            message_id: entry.message.id,
            thread_id: entry.message.threadRootId ?? null,
            author:
              entry.message.author?.name ??
              entry.message.authorAgent?.name ??
              (entry.message.authorType === 'system' ? 'Shogo' : 'Someone'),
            text: entry.message.text,
            created_at: entry.message.createdAt,
          })),
          has_more: search.hasMore,
        }
      }),
  )
}

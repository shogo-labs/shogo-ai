// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Channel lookup shared by the chat and card tools.
 *
 * A channel is resolved over the reader's own list (`listConversationsForUser`),
 * so a private channel they are not in, or a channel in another workspace, is a
 * 404 — the same answer the app gives.
 */

import { ConversationError, getConversationForUser, listConversationsForUser } from '../conversation.service'
import type { McpContext } from './shared'

/** One channel as a caller needs it to pick one. */
export function channelSummary(row: any) {
  return {
    id: row.id,
    name: row.name ?? null,
    slug: row.slug ?? null,
    kind: row.kind,
    topic: row.topic ?? null,
    unread_count: row.unreadCount ?? 0,
    last_message_at: row.lastMessageAt ?? null,
  }
}

/** A channel by id, name or slug — `#general` and `general` both work. */
export async function resolveChannel(ctx: McpContext, ref: string) {
  const conversations = await listConversationsForUser(ctx.workspaceId, ctx.userId)
  const wanted = ref.trim().replace(/^#/, '')
  const lower = wanted.toLowerCase()
  const hit =
    conversations.find((c: any) => c.id === wanted) ??
    conversations.find((c: any) => typeof c.name === 'string' && c.name.toLowerCase() === lower) ??
    conversations.find((c: any) => typeof c.slug === 'string' && c.slug.toLowerCase() === lower)
  if (!hit) throw new ConversationError(404, 'not_found', `Channel "${ref}" not found in this workspace`)
  // Read through the service the read itself uses, so a channel that changed
  // hands between the two reads still answers the same way.
  const conversation = await getConversationForUser(hit.id, ctx.userId)
  if (conversation.workspaceId !== ctx.workspaceId) {
    throw new ConversationError(404, 'not_found', `Channel "${ref}" not found in this workspace`)
  }
  return conversation
}

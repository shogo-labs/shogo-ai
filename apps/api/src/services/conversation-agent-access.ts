// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * What an agent may see and post in: the one rule every agent surface asks
 * (channel read/post, search, the channel doc, attachments, members and files).
 *
 * - `public` and `activity` are open to every agent in the workspace.
 * - `private` and agent DMs (`dm` with an `a:` key) admit an agent member row.
 * - A people DM — `dm`/`group_dm` between people — has no agent member (and
 *   never gets one, or mobile would treat it as an agent DM). An agent may see
 *   it only once it has been let in, and then forever (SHO-673):
 *     1. a person who is a member of that DM tagged it (`@agent`) — deleting
 *        the message keeps its mention row, so the grant outlives it; or
 *     2. the agent has already posted in it — its own earlier reply keeps the
 *        access an edit of the tag would otherwise drop.
 *   A tag an *agent* wrote grants nothing, so one agent cannot pull another
 *   into a DM.
 */

import { prisma } from '../lib/prisma'

const db = prisma as any

/** `a:` marks a DM between one person and one agent; `u:` a person's own scratchpad. */
const AGENT_DM_PREFIX = 'a:'

export interface AgentConversationRef {
  id: string
  kind: string
  dmKey?: string | null
}

export function isAgentDm(conversation: { kind: string; dmKey?: string | null }): boolean {
  return conversation.kind === 'dm' && typeof conversation.dmKey === 'string' && conversation.dmKey.startsWith(AGENT_DM_PREFIX)
}

/** A `dm`/`group_dm` between people, the only kind a tag can open to an agent. */
export function isPeopleDm(conversation: { kind: string; dmKey?: string | null }): boolean {
  return (conversation.kind === 'dm' || conversation.kind === 'group_dm') && !isAgentDm(conversation)
}

/** Prisma filter for a people DM, at the conversation level. */
function peopleDmWhere() {
  return {
    kind: { in: ['dm', 'group_dm'] },
    OR: [{ dmKey: null }, { dmKey: { not: { startsWith: AGENT_DM_PREFIX } } }],
  }
}

function pairKey(conversationId: string, userId: string) {
  return `${conversationId}\u0000${userId}`
}

/**
 * People DMs of `workspaceId` this agent was let into: a person member's tag
 * (deleted and edited-away tags included, since the mention row is the record)
 * or a message of its own. Ids only, for list queries that already narrow to
 * the workspace.
 */
export async function agentPeopleDmIds(workspaceId: string, projectId: string | null): Promise<string[]> {
  const dm = peopleDmWhere()
  const [tagged, posted] = await Promise.all([
    db.conversationMention.findMany({
      where: {
        targetType: 'agent',
        projectId,
        message: { workspaceId, conversation: dm, authorType: 'user', authorUserId: { not: null } },
      },
      select: { message: { select: { conversationId: true, authorUserId: true } } },
    }),
    db.conversationMessage.findMany({
      where: { workspaceId, conversation: dm, authorType: 'agent' },
      select: { conversationId: true, authorAgentRef: true },
    }),
  ])

  const granted = new Set<string>()
  for (const row of posted) {
    if ((row.authorAgentRef?.projectId ?? null) === projectId) granted.add(row.conversationId)
  }
  const taggedIds = [...new Set(tagged.map((t: any) => t.message.conversationId))]
  if (taggedIds.length) {
    // Only a tag written by somebody actually in the DM counts.
    const members = await db.conversationMember.findMany({
      where: { conversationId: { in: taggedIds }, memberType: 'user', userId: { not: null } },
      select: { conversationId: true, userId: true },
    })
    const inDm = new Set(members.map((m: any) => pairKey(m.conversationId, m.userId)))
    for (const t of tagged) {
      if (inDm.has(pairKey(t.message.conversationId, t.message.authorUserId))) granted.add(t.message.conversationId)
    }
  }
  return [...granted]
}

async function grantedInPeopleDm(conversationId: string, projectId: string | null): Promise<boolean> {
  const tagged = await db.conversationMention.findFirst({
    where: {
      targetType: 'agent',
      projectId,
      message: { conversationId, authorType: 'user', authorUserId: { not: null } },
    },
    select: { message: { select: { authorUserId: true } } },
  })
  if (tagged?.message?.authorUserId) {
    const author = await db.conversationMember.findFirst({
      where: { conversationId, memberType: 'user', userId: tagged.message.authorUserId },
      select: { id: true },
    })
    if (author) return true
  }
  const own = await db.conversationMessage.findMany({
    where: { conversationId, authorType: 'agent' },
    select: { authorAgentRef: true },
  })
  return own.some((m: any) => (m.authorAgentRef?.projectId ?? null) === projectId)
}

/** Whether an agent may read and post in a conversation. `projectId` null is the workspace agent. */
export async function agentCanSeeConversation(
  conversation: string | AgentConversationRef,
  projectId: string | null,
): Promise<boolean> {
  const ref: AgentConversationRef | null = typeof conversation === 'string'
    ? await db.conversation.findUnique({ where: { id: conversation }, select: { id: true, kind: true, dmKey: true } })
    : conversation
  if (!ref) return false
  if (ref.kind === 'public' || ref.kind === 'activity') return true
  if (isPeopleDm(ref)) return grantedInPeopleDm(ref.id, projectId)
  return !!(await db.conversationMember.findFirst({
    where: { conversationId: ref.id, memberType: 'agent', projectId },
    select: { id: true },
  }))
}

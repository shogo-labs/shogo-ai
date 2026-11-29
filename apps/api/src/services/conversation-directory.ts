// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Who can be tagged in a workspace's team chat: people, agents and groups,
 * each with the mention token that tags them. Backs the agents' directory
 * tool and plain `@Name` resolution in agent posts.
 */

import { prisma } from '../lib/prisma'
import { loadAccess } from '../lib/authz'
import { agentIconUrl, ConversationError, storedAgentBuddyLook } from './conversation.service'
import { serializeSettings, getSettingsRow, timeInZone, toStatus, type UserStatus } from './chat-settings'
import { publishConversationEvent } from '../lib/conversation-bus'
import { loadLearnProfile, type LearnProfileSummary } from './learn-profile.service'
import { resolveAgentRunModelLabel } from './agent-run-model.service'
import { buddyLookWire, parseBuddyLook, type BuddyLookWire } from '../../../../packages/shared-app/src/buddy-look'
import {
  agentMentionToken,
  ambiguousMentionsIn,
  buildMentionLookupIndex,
  collapseRepeatedMentions,
  groupMentionToken,
  resolveFriendlyMentionsWith,
  userMentionToken,
  type AmbiguousMention,
  type MentionDirectoryEntry,
} from './conversation-mentions'

const db = prisma as any

export interface TeamDirectory {
  people: Array<{ userId: string; name: string | null; email: string; tag: string }>
  agents: Array<{ projectId: string | null; name: string; role: string | null; tag: string }>
  groups: Array<{ groupId: string; handle: string; name: string; tag: string }>
}

/**
 * Restricted projects are left out (other than `viewerProjectId`, the asking
 * agent's own): the directory is shared with every agent in the workspace.
 */
export async function loadTeamDirectory(workspaceId: string, viewerProjectId: string | null = null): Promise<TeamDirectory> {
  const visible: Record<string, unknown>[] = [{ visibility: 'workspace' }]
  if (viewerProjectId) visible.push({ id: viewerProjectId })
  const [members, projects, groups, profile] = await Promise.all([
    db.member.findMany({
      where: { workspaceId, projectId: null },
      distinct: ['userId'],
      select: { userId: true, user: { select: { name: true, email: true } } },
    }),
    db.project.findMany({
      where: { workspaceId, status: { not: 'archived' }, OR: visible },
      select: { id: true, name: true, description: true },
      orderBy: { createdAt: 'asc' },
    }),
    db.userGroup.findMany({ where: { workspaceId }, select: { id: true, handle: true, name: true } }),
    db.workspaceAgentProfile.findUnique({ where: { workspaceId }, select: { name: true } }).catch(() => null),
  ])
  return {
    people: members
      .filter((m: any) => m.user?.email)
      .map((m: any) => ({ userId: m.userId, name: m.user.name ?? null, email: m.user.email, tag: userMentionToken(m.userId) })),
    agents: [
      { projectId: null, name: profile?.name || 'Shogo', role: 'Workspace agent', tag: agentMentionToken(null) },
      ...projects.map((p: any) => ({ projectId: p.id, name: p.name, role: p.description ?? null, tag: agentMentionToken(p.id) })),
    ],
    groups: groups.map((g: any) => ({ groupId: g.id, handle: g.handle, name: g.name, tag: groupMentionToken(g.id) })),
  }
}

/** "Issue Pipeline — Analyst" also answers to "Analyst". */
function shortAgentName(name: string): string | null {
  const parts = name.split(/\s+[—–:|/-]\s+/)
  return parts.length > 1 ? parts[parts.length - 1] : null
}

export function directoryEntries(directory: TeamDirectory): MentionDirectoryEntry[] {
  const entries: MentionDirectoryEntry[] = []
  for (const p of directory.people) {
    const first = p.name?.trim().split(/\s+/)[0]
    entries.push({ token: p.tag, names: [p.name ?? '', p.email, first && first !== p.name ? first : ''] })
  }
  for (const a of directory.agents) {
    const short = shortAgentName(a.name)
    entries.push({ token: a.tag, names: [a.name, short ?? ''] })
  }
  for (const g of directory.groups) entries.push({ token: g.tag, names: [g.handle, g.name] })
  return entries
}

export interface ResolvedMentions {
  /** `text` with plain `@Name`s turned into tokens. */
  text: string
  /** Names left as written because more than one person or agent answers to them. */
  ambiguous: AmbiguousMention[]
}

/**
 * Resolve plain `@Name`, `@email` and `@group-handle` in `text` to mention
 * tokens, and fold a mention repeated in parentheses into one. The names that
 * could not be resolved because they are ambiguous come back with the text so
 * the caller can say why nothing was tagged.
 */
export async function resolveFriendlyMentions(
  workspaceId: string,
  text: string,
  viewerProjectId: string | null = null,
): Promise<ResolvedMentions> {
  if (!text.includes('@')) return { text, ambiguous: [] }
  const index = buildMentionLookupIndex(directoryEntries(await loadTeamDirectory(workspaceId, viewerProjectId)))
  return {
    text: collapseRepeatedMentions(resolveFriendlyMentionsWith(text, index.lookup), index.lookup),
    ambiguous: ambiguousMentionsIn(text, index),
  }
}

/** `mention_warnings` lines for tool results: one per name that could not be resolved. */
export function mentionWarnings(ambiguous: AmbiguousMention[]): string[] {
  return ambiguous.map((a) => `@${a.name} matches ${a.count} people or agents — use the tag from team_directory`)
}


export interface AgentCard {
  projectId: string | null
  name: string
  iconUrl: string | null
  /** The look saved on the agent; null means it shows the one generated from its id. */
  buddyLook: BuddyLookWire | null
  /** The viewer may change this agent's look: its project's creator or a workspace owner/admin. */
  canEdit: boolean
  /** What the agent is for: a project's description, or the workspace agent's tagline. */
  role: string | null
  /**
   * The model the agent runs with, named the way the app names models (`Auto`,
   * `Claude Sonnet 4.6`) — never a raw id. Resolved server-side because the
   * app's own lookup only knows the cached, workspace-scoped model snapshot.
   */
  model: { id: string; label: string }
  owner: { id: string; name: string } | null
  /** Channels the viewer can see this agent in. */
  channels: Array<{
    conversationId: string
    kind: string
    name: string | null
    slug: string | null
    agentTrigger: string
    muted: boolean
  }>
}

/** Profile card for an agent: who it is, who owns it, and where it works. */
export async function loadAgentCard(workspaceId: string, projectId: string | null, viewerId: string): Promise<AgentCard | null> {
  let name: string
  let role: string | null
  let owner: AgentCard['owner'] = null
  let buddyLook: BuddyLookWire | null = null
  let canEdit: boolean
  if (projectId) {
    const project = await db.project.findFirst({
      where: { id: projectId, workspaceId },
      select: { name: true, description: true, createdBy: true, buddyLook: true },
    })
    if (!project) return null
    const access = await loadAccess({ userId: viewerId, via: 'session' }, { projectId })
    if (!access.permissions.has('project:read')) return null
    buddyLook = storedAgentBuddyLook(project.buddyLook)
    canEdit = access.permissions.has('project.settings:manage') || (!!project.createdBy && project.createdBy === viewerId)
    name = project.name
    role = project.description ?? null
    if (project.createdBy) {
      const user = await db.user.findUnique({ where: { id: project.createdBy }, select: { id: true, name: true, email: true } }).catch(() => null)
      if (user) owner = { id: user.id, name: user.name || user.email }
    }
  } else {
    canEdit = (await loadAccess({ userId: viewerId, via: 'session' }, { workspaceId })).permissions.has('workspace.settings:manage')
    const profile = await db.workspaceAgentProfile.findUnique({ where: { workspaceId }, select: { name: true, tagline: true, buddyLook: true } }).catch(() => null)
    buddyLook = storedAgentBuddyLook(profile?.buddyLook)
    name = profile?.name || 'Shogo'
    role = profile?.tagline || 'Workspace agent'
  }
  const rows = await db.conversationMember.findMany({
    where: {
      memberType: 'agent',
      projectId,
      conversation: { workspaceId, archivedAt: null, kind: { in: ['public', 'private'] } },
    },
    select: {
      agentTrigger: true,
      agentMuted: true,
      conversation: {
        select: {
          id: true, kind: true, name: true, slug: true,
          members: { where: { userId: viewerId }, select: { id: true } },
        },
      },
    },
  })
  const channels = rows
    .filter((r: any) => r.conversation.kind === 'public' || r.conversation.members.length > 0)
    .map((r: any) => ({
      conversationId: r.conversation.id,
      kind: r.conversation.kind,
      name: r.conversation.name,
      slug: r.conversation.slug,
      agentTrigger: r.agentTrigger,
      muted: !!r.agentMuted,
    }))
  const model = await resolveAgentRunModelLabel(projectId, workspaceId)
  return { projectId, name, iconUrl: await agentIconUrl(workspaceId, projectId), buddyLook, canEdit, role, model, owner, channels }
}

export interface UserCard {
  id: string
  /** Never empty: falls back to the local part of the email. */
  name: string
  email: string
  /** Email local part — the exact token search's `in:@` / `from:@` resolves. */
  handle: string
  image: string | null
  role: string
  isSelf: boolean
  /** Null when the person has not set one; the local time is then unknown too. */
  timezone: string | null
  /** `HH:MM` on their clock, computed server-side. */
  localTime: string | null
  localTimeLabel: string | null
  status: UserStatus | null
  /** Their Shogo Learn level and badges; null until they start learning. */
  learn: LearnProfileSummary | null
}

/**
 * Profile card for a person in a workspace: who they are, their local time,
 * and their status.
 *
 * Scoped to the workspace: a user who is not a member here gets null, so one
 * workspace's member list can never be used to read another's emails. Callers
 * must resolve the id from their own session, never from a client-supplied
 * workspace.
 */
export async function loadUserCard(workspaceId: string, userId: string, viewerId: string): Promise<UserCard | null> {
  const member = await db.member.findFirst({
    where: { workspaceId, projectId: null, userId },
    select: { role: true, user: { select: { id: true, name: true, email: true, image: true } } },
  })
  const user = member?.user
  if (!user?.email) return null
  const now = new Date()
  const row = await getSettingsRow(workspaceId, userId)
  const timezone = serializeSettings(row, now).timezone
  const localTime = timeInZone(now, timezone)
  return {
    id: user.id,
    name: user.name?.trim() || user.email.split('@')[0]!,
    email: user.email,
    handle: user.email.split('@')[0]!.toLowerCase(),
    image: user.image ?? null,
    role: member.role,
    isSelf: user.id === viewerId,
    timezone,
    localTime,
    localTimeLabel: localTime ? `${localTime} local time` : null,
    status: toStatus(row, now),
    learn: await loadLearnProfile(user.id, { tz: timezone }).catch(() => null),
  }
}

/** `ws` for the workspace agent; a project id, optionally written as the mention key `p:<id>`. */
export function agentKeyToProjectId(key: string): string | null {
  const trimmed = key.trim()
  if (trimmed === 'ws') return null
  return trimmed.startsWith('p:') ? trimmed.slice(2) : trimmed
}

/**
 * Save an agent's buddy look (`null` goes back to the look generated from its
 * id). Project agents are editable by the project's creator and workspace
 * owners/admins; the workspace agent only by owners/admins.
 */
export async function setAgentBuddyLook(
  workspaceId: string,
  userId: string,
  key: string,
  look: unknown,
): Promise<{ projectId: string | null; buddyLook: BuddyLookWire | null }> {
  const projectId = agentKeyToProjectId(key)
  let next: BuddyLookWire | null = null
  if (look !== null && look !== undefined) {
    const parsed = parseBuddyLook(look)
    if (!parsed.ok) throw new ConversationError(400, 'invalid_look', parsed.error)
    next = buddyLookWire(parsed.look.preset)
  }
  const principal = { userId, via: 'session' as const }
  // Store the id alone; the accessory fields are derived on read, so a later
  // preset can gain them without a migration.
  const data = { buddyLook: next ? JSON.stringify({ preset: next.preset }) : null }
  if (projectId) {
    const project = await db.project.findFirst({ where: { id: projectId, workspaceId }, select: { createdBy: true } })
    const access = project ? await loadAccess(principal, { projectId }) : null
    if (!project || !access?.permissions.has('project:read')) throw new ConversationError(404, 'not_found', 'Agent not found')
    if (!access.permissions.has('project.settings:manage') && !(project.createdBy && project.createdBy === userId)) {
      throw new ConversationError(403, 'forbidden', 'Only the project owner and workspace admins can change an agent\'s look')
    }
    await db.project.update({ where: { id: projectId }, data })
  } else {
    const access = await loadAccess(principal, { workspaceId })
    if (!access.permissions.has('workspace.settings:manage')) throw new ConversationError(403, 'forbidden', 'Only workspace admins can change the workspace agent\'s look')
    await db.workspaceAgentProfile.upsert({
      where: { workspaceId },
      create: { workspaceId, ...data },
      update: data,
    })
  }
  publishConversationEvent(workspaceId, { type: 'agent.updated', projectId } as any)
  return { projectId, buddyLook: next }
}

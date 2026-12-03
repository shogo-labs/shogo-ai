// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Workspace channels: conversations (public/private channels, DMs, group
 * DMs, the #activity feed), members (people and agents), messages, threads,
 * reactions, and read state. Every mutation publishes a realtime event on the
 * conversation bus.
 */

import { prisma } from '../lib/prisma'
import { accessibleProjectsWhere, loadAccess as loadAuthzAccess } from '../lib/authz'
import { publishConversationEvent } from '../lib/conversation-bus'
import { routeToHomeRegion } from '../lib/home-region-route'
import { RAW_REGION_ID } from '../lib/region'
import { deleteConversationFile, previewForAttachments } from '../lib/conversation-files'
import { flattenMarkdownBlocks, loadNamesForTexts, parseMentions, renderMentionsAsText, type AgentTarget, type ParsedMention } from './conversation-mentions'
import { addedMembersNoticeText, leftMembersNoticeText, membershipChannelLabel, removedMembersNoticeText } from './conversation-membership-notice'
import { assertNativeChat } from './chat-mode'
import type { AgentChain } from './conversation-agent-chain'
import { publicBlocks } from './conversation-message-kind'
import { publicPreview } from './conversation-file-preview'
import { buddyLookWire, normalizeBuddyLook, type BuddyLookWire } from '../../../../packages/shared-app/src/buddy-look'
import { normalizeCapabilitySettings } from '@shogo/shared-runtime/capability-settings'
import { parseProjectSettings } from '../lib/project-settings'
import { unreadInboxSnapshot } from './chat-inbox'
import { cancelDelayedPushes } from './push-delay-queue'

const db = prisma as any

/** A stored look (JSON text) read leniently; null when nothing usable is saved. */
export function storedAgentBuddyLook(raw: string | null | undefined): BuddyLookWire | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? buddyLookWire(normalizeBuddyLook(value)) : null
  } catch {
    return null
  }
}

export const MAX_MESSAGE_CHARS = 40_000
export const MAX_GROUP_DM_PARTICIPANTS = 9
export const DEFAULT_CHANNEL_SLUG = 'general'
export const ACTIVITY_CHANNEL_SLUG = 'activity'

export type ConversationKind = 'public' | 'private' | 'dm' | 'group_dm' | 'activity'
export type WorkspaceRole = 'owner' | 'admin' | 'member' | 'viewer'

export class ConversationError extends Error {
  constructor(
    public status: 400 | 403 | 404 | 409 | 502 | 503,
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message)
  }
}

/**
 * The home region's half of a forwarded `postMessage` (`POST
 * /api/internal/conversations/post-message`). Mirrors `MAIL_FORWARD_PATH`.
 */
export const POST_MESSAGE_FORWARD_PATH = '/api/internal/conversations/post-message'

const notFound = () => new ConversationError(404, 'not_found', 'Conversation not found')

// ─── Access ──────────────────────────────────────────────────────────────────

export async function getWorkspaceRole(workspaceId: string, userId: string): Promise<WorkspaceRole | null> {
  const member = await db.member.findFirst({
    where: { workspaceId, userId, projectId: null },
    select: { role: true },
  })
  return (member?.role as WorkspaceRole) ?? null
}

/**
 * Whether this workspace is hosted on a paired desktop (SHO-285). Its default
 * channels are seeded by the desktop and arrive with the sync; seeding them here
 * too would mint a second #general under another id.
 */
async function isHostedWorkspace(workspaceId: string): Promise<boolean> {
  const workspace = await db.workspace.findUnique({
    where: { id: workspaceId },
    select: { hostInstanceId: true },
  })
  return !!workspace?.hostInstanceId
}

export interface ConversationAccess {
  conversation: any
  role: WorkspaceRole
  membership: any | null
}

export function isOpenKind(kind: string): boolean {
  return kind === 'public' || kind === 'activity'
}

export function canRead(access: Pick<ConversationAccess, 'conversation' | 'membership'>): boolean {
  return isOpenKind(access.conversation.kind) || !!access.membership
}

/** #activity only takes system posts at the top level; people discuss items in threads. */
export function canPost(access: ConversationAccess, opts: { threadReply?: boolean } = {}): boolean {
  if (!canRead(access)) return false
  if (access.role === 'viewer') return false
  if (access.conversation.archivedAt) return false
  return access.conversation.kind !== 'activity' || !!opts.threadReply
}

export function canManage(access: ConversationAccess): boolean {
  if (access.role === 'owner' || access.role === 'admin') return true
  return access.membership?.role === 'owner'
}

export async function loadAccess(conversationId: string, userId: string): Promise<ConversationAccess> {
  const conversation = await db.conversation.findUnique({ where: { id: conversationId } })
  if (!conversation) throw notFound()
  const role = await getWorkspaceRole(conversation.workspaceId, userId)
  if (!role) throw notFound()
  await assertNativeChat(conversation.workspaceId)
  const membership = await db.conversationMember.findFirst({
    where: { conversationId, userId },
  })
  const access = { conversation, role, membership }
  if (!canRead(access)) throw notFound()
  return access
}

export async function requirePost(
  conversationId: string,
  userId: string,
  opts: { threadReply?: boolean } = {},
): Promise<ConversationAccess> {
  const access = await loadAccess(conversationId, userId)
  if (!canPost(access, opts)) {
    throw new ConversationError(403, 'forbidden', access.conversation.archivedAt
      ? 'This conversation is archived'
      : 'You cannot post in this conversation')
  }
  return access
}

export async function requireManage(conversationId: string, userId: string): Promise<ConversationAccess> {
  const access = await loadAccess(conversationId, userId)
  if (!canManage(access)) throw new ConversationError(403, 'forbidden', 'Only channel owners and workspace admins can do that')
  return access
}

/** User ids that may receive events for a conversation; null means every workspace member. */
export async function conversationAudience(conversation: { id: string; kind: string }): Promise<string[] | null> {
  if (isOpenKind(conversation.kind)) return null
  const members = await db.conversationMember.findMany({
    where: { conversationId: conversation.id, memberType: 'user' },
    select: { userId: true },
  })
  return members.map((m: any) => m.userId).filter(Boolean)
}

/**
 * People allowed to see one `#activity` line about a private conversation
 * (`blocks.visibleTo`); null when the line is open to the whole workspace.
 */
export function messageVisibleTo(row: { blocks?: unknown } | null | undefined): string[] | null {
  const list = (row?.blocks as { visibleTo?: unknown } | null | undefined)?.visibleTo
  return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : null
}

export function canSeeMessage(row: { blocks?: unknown }, userId: string): boolean {
  const visibleTo = messageVisibleTo(row)
  return !visibleTo || visibleTo.includes(userId)
}

async function publish(conversation: { id: string; kind: string; workspaceId: string }, event: Record<string, unknown>, row?: { blocks?: unknown }) {
  const audience = messageVisibleTo(row) ?? (await conversationAudience(conversation))
  publishConversationEvent(conversation.workspaceId, { conversationId: conversation.id, ...event } as any, audience)
}

// ─── Serialization ───────────────────────────────────────────────────────────

const USER_SELECT = { id: true, name: true, email: true, image: true }

export const MESSAGE_INCLUDE = {
  authorUser: { select: USER_SELECT },
  reactions: { select: { emoji: true, userId: true } },
  attachments: {
    select: {
      id: true, name: true, mimeType: true, size: true, width: true, height: true,
      durationMs: true, peaks: true, storageKey: true, previewData: true,
    },
  },
  pin: { select: { pinnedById: true, createdAt: true } },
}

export type AttachmentUrlBuilder = (attachment: { id: string; storageKey: string }) => string
let attachmentUrl: AttachmentUrlBuilder = (a) => `/api/conversation-files/${a.id}`
export function setAttachmentUrlBuilder(builder: AttachmentUrlBuilder): void {
  attachmentUrl = builder
}

export function summarizeReactions(reactions: { emoji: string; userId: string }[] = []) {
  const byEmoji = new Map<string, string[]>()
  for (const r of reactions) {
    const users = byEmoji.get(r.emoji) ?? []
    users.push(r.userId)
    byEmoji.set(r.emoji, users)
  }
  return Array.from(byEmoji, ([emoji, userIds]) => ({ emoji, count: userIds.length, userIds }))
}

export function serializeMessage(row: any) {
  const deleted = !!row.deletedAt
  return {
    id: row.id,
    conversationId: row.conversationId,
    workspaceId: row.workspaceId,
    seq: row.seq,
    threadRootId: row.threadRootId ?? null,
    replyCount: row.replyCount ?? 0,
    lastReplyAt: row.lastReplyAt ?? null,
    alsoSentToChannel: !!row.alsoSentToChannel,
    authorType: row.authorType,
    author: row.authorType === 'user' && row.authorUser
      ? { id: row.authorUser.id, name: row.authorUser.name || row.authorUser.email, image: row.authorUser.image ?? null }
      : row.authorType === 'user' && row.blocks?.externalAuthor
        ? {
            id: `ext:${row.blocks.externalAuthor.provider}:${row.blocks.externalAuthor.id}`,
            name: row.blocks.externalAuthor.name || 'Someone',
            image: null,
          }
        : null,
    authorUserId: row.authorUserId ?? null,
    authorAgent: row.authorAgentRef ?? null,
    text: deleted ? '' : row.text,
    blocks: deleted ? null : publicBlocks(row.blocks) ?? null,
    clientMsgId: row.clientMsgId ?? null,
    agentSessionId: row.agentSessionId ?? null,
    agentStatus: row.agentStatus ?? null,
    reactions: deleted ? [] : summarizeReactions(row.reactions),
    attachments: deleted
      ? []
      : (row.attachments ?? []).map((a: any) => ({
          id: a.id, name: a.name, mimeType: a.mimeType, size: a.size,
          width: a.width ?? null, height: a.height ?? null, url: attachmentUrl(a),
          durationMs: a.durationMs ?? null, peaks: a.peaks ?? null,
          preview: publicPreview(a.previewData),
        })),
    pinned: !deleted && row.pin ? { byId: row.pin.pinnedById, at: row.pin.createdAt } : null,
    editedAt: row.editedAt ?? null,
    deletedAt: row.deletedAt ?? null,
    createdAt: row.createdAt,
    // Sent so a device that keeps this page can seed its own change cursor
    // instead of asking for the newest page again on the next open (SHO-260).
    updatedAt: row.updatedAt ?? row.createdAt,
  }
}

export type SerializedMessage = ReturnType<typeof serializeMessage>

/**
 * Announce message rows a machine sync just wrote (SHO-486).
 *
 * A hosted workspace is written by both sides. The cloud's own `postMessage`
 * publishes to the conversation bus, but everything the desktop writes arrives
 * as synced rows — and the sync used to land them silently, so a reply posted or
 * run on the desktop only appeared to a cloud client after a refresh. This
 * republishes exactly what `postMessage` would have, from rows that are already
 * final: no seq allocation, no mentions, no wakes, no hooks.
 *
 * `created` are messages this side had never seen; `updated` are messages whose
 * row (or reactions, or a thread root's counters) changed under them.
 */
export async function announceSyncedMessages(
  writes: { created?: Iterable<string>; updated?: Iterable<string> },
): Promise<number> {
  const createdIds = [...new Set(writes.created ?? [])]
  const created = new Set(createdIds)
  const updatedIds = [...new Set(writes.updated ?? [])].filter((id) => !created.has(id))
  const ids = [...createdIds, ...updatedIds]
  if (!ids.length) return 0

  const rows = await db.conversationMessage.findMany({ where: { id: { in: ids } }, include: MESSAGE_INCLUDE })
  if (!rows.length) return 0
  const conversationIds = [...new Set(rows.map((row: any) => String(row.conversationId)))]
  const conversations = new Map<string, { id: string; kind: string; workspaceId: string }>(
    (
      (await db.conversation.findMany({
        where: { id: { in: conversationIds } },
        select: { id: true, kind: true, workspaceId: true },
      })) as Array<{ id: string; kind: string; workspaceId: string }>
    ).map((conversation) => [conversation.id, conversation]),
  )

  let published = 0
  for (const row of rows) {
    const conversation = conversations.get(String(row.conversationId))
    if (!conversation) continue
    await publish(conversation, { type: created.has(row.id) ? 'message.created' : 'message.updated', message: serializeMessage(row) }, row)
    published++
  }
  return published
}

/**
 * Re-send a message after something it carries was filled in later. Used when a
 * shared file's text extraction finishes after the message went out: the first
 * `message.created` had no preview, so the client receives it here and patches
 * the attachment in place.
 */
export async function refreshAttachmentPreview(messageId: string): Promise<void> {
  const row = await db.conversationMessage.findUnique({ where: { id: messageId }, include: MESSAGE_INCLUDE })
  if (!row) return
  const conversation = await db.conversation.findUnique({
    where: { id: row.conversationId },
    select: { id: true, kind: true, workspaceId: true },
  })
  if (!conversation) return
  await publish(conversation, { type: 'message.updated', message: serializeMessage(row) })
}

export function serializeConversation(row: any, extra: Record<string, unknown> = {}) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    kind: row.kind as ConversationKind,
    name: row.name ?? null,
    slug: row.slug ?? null,
    topic: row.topic ?? null,
    lastSeq: row.lastSeq,
    lastMessageAt: row.lastMessageAt ?? null,
    archivedAt: row.archivedAt ?? null,
    createdById: row.createdById ?? null,
    createdAt: row.createdAt,
    ...extra,
  }
}

// ─── Conversations ───────────────────────────────────────────────────────────

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80)
}

/** Idempotently create #general and #activity for a workspace. */
export async function ensureDefaultConversations(workspaceId: string, creatorUserId?: string | null) {
  const defaults = [
    { slug: DEFAULT_CHANNEL_SLUG, name: 'general', kind: 'public', topic: 'Team-wide conversation' },
    { slug: ACTIVITY_CHANNEL_SLUG, name: 'activity', kind: 'activity', topic: 'What agents and teammates are doing across the workspace' },
  ]
  const result: any[] = []
  for (const d of defaults) {
    const existing = await db.conversation.findFirst({ where: { workspaceId, slug: d.slug } })
    if (existing) {
      result.push(existing)
      continue
    }
    try {
      result.push(await db.conversation.create({
        data: { workspaceId, ...d, createdById: creatorUserId ?? null },
      }))
    } catch {
      const raced = await db.conversation.findFirst({ where: { workspaceId, slug: d.slug } })
      if (raced) result.push(raced)
    }
  }
  return result
}

/** Everyone in the workspace is in #general. */
async function ensureGeneralMembership(general: any, userId: string) {
  if (!(await getWorkspaceRole(general.workspaceId, userId))) return null
  try {
    return await db.conversationMember.create({
      data: { conversationId: general.id, memberType: 'user', userId, lastReadSeq: general.lastSeq, lastReadAt: new Date() },
    })
  } catch {
    return db.conversationMember.findFirst({ where: { conversationId: general.id, userId } })
  }
}

export async function getActivityConversation(workspaceId: string) {
  const [, activity] = await ensureDefaultConversations(workspaceId)
  return activity
}

/**
 * Validates `notifyConversationId` for schedules and tasks. `undefined`
 * means "unchanged", null/'' clears it. The conversation must belong to the
 * workspace, accept posts, and be readable by the user who configured it.
 */
export async function resolveNotifyConversation(
  workspaceId: string,
  value: unknown,
  userId: string,
): Promise<string | null | undefined> {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  if (typeof value !== 'string') throw new ConversationError(400, 'invalid_field', 'notifyConversationId must be a string or null')
  const invalid = () => new ConversationError(400, 'invalid_notify_conversation', 'Choose a channel or DM in this workspace that you can post to')
  const bySlug = await db.conversation.findFirst({
    where: { workspaceId, slug: value.replace(/^#/, '').toLowerCase() },
    select: { id: true },
  })
  let access: ConversationAccess
  try {
    access = await loadAccess(bySlug?.id ?? value, userId)
  } catch {
    throw invalid()
  }
  const { conversation } = access
  if (conversation.workspaceId !== workspaceId || conversation.kind === 'activity' || conversation.archivedAt) throw invalid()
  return conversation.id
}

/**
 * Validates `notifyThreadRootId`: a top-level message in the notify channel.
 * `undefined` means "unchanged", null/'' clears it.
 */
export async function resolveNotifyThread(
  conversationId: string | null | undefined,
  value: unknown,
): Promise<string | null | undefined> {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  if (typeof value !== 'string') throw new ConversationError(400, 'invalid_field', 'notifyThreadRootId must be a string or null')
  const root = conversationId
    ? await db.conversationMessage.findFirst({
        where: { id: value, conversationId, threadRootId: null, deletedAt: null },
        select: { id: true },
      })
    : null
  if (!root) {
    throw new ConversationError(400, 'invalid_notify_thread', 'Choose the first message of a thread in the channel that receives results')
  }
  return root.id
}

/** Display name for an agent: the project's name, or the workspace agent's profile name. */
export async function agentDisplayName(workspaceId: string, projectId: string | null): Promise<string> {
  if (projectId) {
    const project = await db.project.findUnique({ where: { id: projectId }, select: { name: true } })
    return project?.name ?? 'Agent'
  }
  const profile = await db.workspaceAgentProfile.findUnique({ where: { workspaceId }, select: { name: true } }).catch(() => null)
  return profile?.name || 'Shogo'
}

/** Avatar for an agent: the workspace agent's profile image, or the project's thumbnail. */
export async function agentIconUrl(workspaceId: string, projectId: string | null): Promise<string | null> {
  if (projectId) {
    const project = await db.project.findUnique({ where: { id: projectId }, select: { thumbnailUrl: true } }).catch(() => null)
    return project?.thumbnailUrl ?? null
  }
  const profile = await db.workspaceAgentProfile.findUnique({ where: { workspaceId }, select: { avatarUrl: true } }).catch(() => null)
  return profile?.avatarUrl ?? null
}

async function uniqueSlug(workspaceId: string, base: string): Promise<string> {
  const root = base || 'channel'
  for (let i = 0; i < 50; i++) {
    const slug = i === 0 ? root : `${root}-${i + 1}`
    const clash = await db.conversation.findFirst({ where: { workspaceId, slug }, select: { id: true } })
    if (!clash) return slug
  }
  return `${root}-${crypto.randomUUID().slice(0, 6)}`
}

async function participantNames(workspaceId: string, conversationIds: string[], viewerId: string) {
  if (!conversationIds.length) return { byConversation: new Map<string, any[]>(), orphanedDirectIds: new Set<string>() }
  const rows = await db.conversationMember.findMany({
    where: { conversationId: { in: conversationIds } },
    include: { user: { select: USER_SELECT } },
  })
  const projectIds = rows.filter((r: any) => r.memberType === 'agent' && r.projectId).map((r: any) => r.projectId)
  const projects = projectIds.length
    ? await db.project.findMany({ where: { id: { in: projectIds } }, select: { id: true, name: true } })
    : []
  const projectNames = new Map<string, string>(projects.map((p: any) => [p.id, p.name]))
  // Conversations whose agent belongs to a project that no longer exists.
  const orphanedDirectIds = new Set<string>(
    rows
      .filter((r: any) => r.memberType === 'agent' && r.projectId && !projectNames.has(r.projectId))
      .map((r: any) => r.conversationId),
  )
  const workspaceAgentName = rows.some((r: any) => r.memberType === 'agent' && !r.projectId)
    ? await agentDisplayName(workspaceId, null)
    : null
  const byConversation = new Map<string, any[]>()
  for (const r of rows) {
    const list = byConversation.get(r.conversationId) ?? []
    list.push(r.memberType === 'agent'
      ? { type: 'agent', projectId: r.projectId ?? null, name: r.projectId ? projectNames.get(r.projectId) ?? 'Agent' : workspaceAgentName }
      : {
          type: 'user',
          id: r.user?.id ?? r.userId,
          name: r.user?.name || r.user?.email || 'Unknown',
          image: r.user?.image ?? null,
          ...(r.userId === viewerId ? { self: true } : {}),
        })
    byConversation.set(r.conversationId, list)
  }
  // You are not one of the people in your own direct message — except in a
  // note-to-self, where you are the only one and the row still needs a name
  // and a face. Drop the viewer only when someone else is left to name it.
  for (const [conversationId, list] of byConversation) {
    if (list.length < 2) continue
    const others = list.filter((p: any) => !(p.type === 'user' && p.self))
    if (others.length) byConversation.set(conversationId, others)
  }
  return { byConversation, orphanedDirectIds }
}

export interface ListConversationsOptions {
  /**
   * Catch-up instead of a full list: only the conversations the reader can see
   * that changed at or after this instant, plus their own membership rows. The
   * client merges them into what it already has.
   */
  since?: Date
}

export async function listConversationsForUser(
  workspaceId: string,
  userId: string,
  options: ListConversationsOptions = {},
) {
  const loadMemberships = () =>
    db.conversationMember.findMany({ where: { userId, conversation: { workspaceId } } })
  const loadConversations = () =>
    db.conversation.findMany({
      where: {
        workspaceId,
        OR: [
          { kind: { in: ['public', 'activity'] } },
          { id: { in: memberships.map((m: any) => m.conversationId) } },
        ],
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'asc' }],
    })

  let memberships = await loadMemberships()
  let conversations = await loadConversations()
  const general = conversations.find(
    (c: any) => c.kind === 'public' && c.slug === DEFAULT_CHANNEL_SLUG,
  )
  // #general, #activity, the note-to-self DM and joining #general are set-up
  // writes, not list reads: a steady-state call does the two reads above and
  // nothing else. Only a workspace or account that is genuinely missing one of
  // them pays for the write (and re-reads, so the new row is in the result).
  const needsSetup =
    !general ||
    !conversations.some((c: any) => c.kind === 'activity') ||
    !conversations.some((c: any) => c.dmKey === `u:${userId}`) ||
    !memberships.some((m: any) => m.conversationId === general.id)
  // A hosted workspace's #general/#activity are the desktop's (SHO-285): they
  // come down with the sync, and a cloud-seeded pair would be a second set.
  const hosted = needsSetup && (await isHostedWorkspace(workspaceId))
  if (needsSetup && !hosted) {
    const [createdGeneral] = await ensureDefaultConversations(workspaceId)
    // Gives every existing member their note-to-self, so the workspace creator
    // and older accounts need no separate backfill.
    await ensureSelfConversation(workspaceId, userId)
    const target = general ?? createdGeneral
    if (target && !memberships.some((m: any) => m.conversationId === target.id)) {
      await ensureGeneralMembership(target, userId)
    }
    memberships = await loadMemberships()
    conversations = await loadConversations()
  }
  if (options.since) {
    conversations = await conversationsChangedSince(conversations, memberships, options.since)
  }
  const membershipByConv = new Map<string, any>(memberships.map((m: any) => [m.conversationId, m]))

  const directIds = conversations.filter((c: any) => c.kind === 'dm' || c.kind === 'group_dm').map((c: any) => c.id)
  const { byConversation: participants, orphanedDirectIds } = await participantNames(workspaceId, directIds, userId)
  // Agent DMs left behind by a project deleted before cleanup existed: archive them now.
  const orphanedDmIds = conversations
    .filter((c: any) => c.kind === 'dm' && !c.archivedAt && orphanedDirectIds.has(c.id))
    .map((c: any) => c.id)
  if (orphanedDmIds.length) {
    const archivedAt = new Date()
    await db.conversation.updateMany({ where: { id: { in: orphanedDmIds } }, data: { archivedAt } }).catch(() => {})
    for (const c of conversations) if (orphanedDmIds.includes(c.id)) c.archivedAt = archivedAt
  }
  const mentionCounts = await unreadMentionCounts(userId, memberships)
  const unread = await unreadCounts(userId, conversations, membershipByConv)
  const lastMessages = await lastMessagePreviews(
    directIds,
    workspaceId,
    new Set(conversations.map((c: any) => c.id)),
  )
  const docs = await docUpdatedAts(conversations.map((c: any) => c.id))

  return conversations.map((c: any) => {
    const m = membershipByConv.get(c.id)
    return serializeConversation(c, {
      hasDoc: docs.has(c.id),
      docUpdatedAt: docs.get(c.id) ?? null,
      joined: !!m,
      starred: !!m?.starred,
      muted: !!m?.muted,
      notifyLevel: m?.notifyLevel ?? 'default',
      lastReadSeq: m?.lastReadSeq ?? 0,
      unreadCount: unread.get(c.id) ?? 0,
      mentionCount: mentionCounts.get(c.id) ?? 0,
      participants: participants.get(c.id) ?? undefined,
      lastMessage: lastMessages.get(c.id) ?? undefined,
    })
  })
}

const LAST_MESSAGE_PREVIEW_CHARS = 140

export interface LastMessage {
  preview: string
  authorId: string | null
  authorType: string
  createdAt: Date
}

/**
 * The subset of a full conversation list that changed at or after `since`:
 * the conversation row itself (a new message bumps `lastSeq`/`lastMessageAt`),
 * the reader's own membership (a read, a star, a mute), or its doc.
 */
async function conversationsChangedSince(
  conversations: any[],
  memberships: any[],
  since: Date,
): Promise<any[]> {
  if (!conversations.length) return conversations
  const touched = new Set<string>()
  for (const c of conversations) if (c.updatedAt >= since) touched.add(c.id)
  for (const m of memberships) if (m.updatedAt && m.updatedAt >= since) touched.add(m.conversationId)
  const docs = await db.conversationDoc.findMany({
    where: { conversationId: { in: conversations.map((c: any) => c.id) }, updatedAt: { gte: since } },
    select: { conversationId: true },
  })
  for (const doc of docs) touched.add(doc.conversationId)
  return conversations.filter((c: any) => touched.has(c.id))
}

/**
 * The newest top-level message of each conversation, for the DM list's second
 * line. One grouped query finds the newest seq per conversation, one more
 * reads those rows, so cost does not grow with message history.
 */
export async function lastMessagePreviews(
  conversationIds: string[],
  workspaceId: string,
  /** The reader's own channels, so a `#` reference is only named if they can see it. */
  visibleConversationIds?: Set<string>,
): Promise<Map<string, LastMessage>> {
  const out = new Map<string, LastMessage>()
  if (!conversationIds.length) return out
  const latest = await db.conversationMessage.groupBy({
    by: ['conversationId'],
    where: { conversationId: { in: conversationIds }, deletedAt: null, threadRootId: null },
    _max: { seq: true },
  })
  if (!latest.length) return out
  const rows = await db.conversationMessage.findMany({
    where: { OR: latest.map((l: any) => ({ conversationId: l.conversationId, seq: l._max.seq })), deletedAt: null },
    select: {
      conversationId: true, text: true, authorUserId: true, authorType: true, createdAt: true,
      attachments: { select: { mimeType: true, name: true, durationMs: true } },
    },
  })
  const names = {
    ...(await loadNamesForTexts(db, workspaceId, rows.map((r: any) => r.text ?? ''), visibleConversationIds)),
    workspaceAgentName: await agentDisplayName(workspaceId, null),
  }
  for (const row of rows as any[]) {
    const text = flattenMarkdownBlocks(renderMentionsAsText(row.text ?? '', names)).slice(0, LAST_MESSAGE_PREVIEW_CHARS)
    const preview = text || previewForAttachments(row.attachments)
    out.set(row.conversationId, { preview, authorId: row.authorUserId ?? null, authorType: row.authorType, createdAt: row.createdAt })
  }
  return out
}

/**
 * A message is "in the channel view" when it's top-level, or a thread reply also sent to the
 * channel. Every unread-shaped count must use this same rule. A thread-only reply still bumps
 * `Conversation.lastSeq`, but the reader's `lastReadSeq` can only advance to the newest message
 * the channel view actually shows — so any count that included a thread-only reply could never
 * be cleared, and the badge would return on the next list refresh.
 */
const inChannelView = () => ({ OR: [{ threadRootId: null }, { alsoSentToChannel: true }] })

/** Unread messages in the channel view: thread replies only count when also sent to the channel. */
async function unreadCounts(userId: string, conversations: any[], membershipByConv: Map<string, any>) {
  const counts = new Map<string, number>()
  const behind = conversations.filter((c: any) => {
    const m = membershipByConv.get(c.id)
    return m && c.lastSeq > m.lastReadSeq
  })
  if (!behind.length) return counts
  const rows = await db.conversationMessage.groupBy({
    by: ['conversationId'],
    where: {
      OR: behind.map((c: any) => ({ conversationId: c.id, seq: { gt: membershipByConv.get(c.id).lastReadSeq } })),
      AND: [
        inChannelView(),
        { OR: [{ authorUserId: null }, { authorUserId: { not: userId } }] },
      ],
      deletedAt: null,
    },
    _count: { _all: true },
  })
  for (const row of rows as any[]) counts.set(row.conversationId, row._count._all)
  return counts
}

async function unreadMentionCounts(userId: string, memberships: any[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (!memberships.length) return counts
  const lastRead = new Map<string, number>(memberships.map((m: any) => [m.conversationId, m.lastReadSeq]))
  const oldest = memberships.some((m: any) => !m.lastReadAt)
    ? null
    : new Date(Math.min(...memberships.map((m: any) => new Date(m.lastReadAt).getTime())))
  const mentions = await db.conversationMention.findMany({
    where: {
      targetUserId: userId,
      ...(oldest ? { createdAt: { gte: oldest } } : {}),
      message: {
        conversationId: { in: memberships.map((m: any) => m.conversationId) },
        deletedAt: null,
        // Same rule as `unreadCounts`: a mention only badges the channel when the message is in
        // the channel view. A thread-only mention is delivered through the inbox (`kind: 'thread'`)
        // and a push instead — badging the channel for it strands a badge reading can't clear.
        ...inChannelView(),
      },
    },
    select: { message: { select: { conversationId: true, seq: true } } },
    orderBy: { createdAt: 'desc' },
    take: 500,
  })
  for (const { message } of mentions) {
    if (message.seq > (lastRead.get(message.conversationId) ?? 0)) {
      counts.set(message.conversationId, (counts.get(message.conversationId) ?? 0) + 1)
    }
  }
  return counts
}

/** Channel doc `updatedAt` by conversation id, for `hasDoc` / `docUpdatedAt` on conversation payloads. */
async function docUpdatedAts(conversationIds: string[]): Promise<Map<string, Date>> {
  if (!conversationIds.length) return new Map()
  const rows = await db.conversationDoc.findMany({
    where: { conversationId: { in: conversationIds } },
    select: { conversationId: true, updatedAt: true },
  })
  return new Map(rows.map((r: any) => [r.conversationId, r.updatedAt]))
}

export async function getConversationForUser(conversationId: string, userId: string) {
  const access = await loadAccess(conversationId, userId)
  const members = await listMembers(access.conversation.workspaceId, conversationId)
  const docs = await docUpdatedAts([conversationId])
  const movedToChatSessionId = await movedAgentDmChatSession(access.conversation)
  return serializeConversation(access.conversation, {
    hasDoc: docs.has(conversationId),
    docUpdatedAt: docs.get(conversationId) ?? null,
    joined: !!access.membership,
    starred: !!access.membership?.starred,
    muted: !!access.membership?.muted,
    notifyLevel: access.membership?.notifyLevel ?? 'default',
    lastReadSeq: access.membership?.lastReadSeq ?? 0,
    canPost: canPost(access),
    canReply: canPost(access, { threadReply: true }),
    canManage: canManage(access),
    canDelete: deleteBlocker(access) === null,
    systemManaged: !!access.conversation.systemManagedBy,
    movedToChatSessionId,
    members,
  })
}

/**
 * An old `/c/<agentDmId>` link: the chat that DM became, so the client can
 * redirect instead of showing a retired conversation (SHO-412).
 */
async function movedAgentDmChatSession(conversation: any): Promise<string | null> {
  const dmKey = conversation?.dmKey
  if (conversation?.kind !== 'dm' || typeof dmKey !== 'string' || !dmKey.startsWith('a:')) return null
  const rest = dmKey.slice(2)
  const sep = rest.lastIndexOf(':')
  if (sep <= 0) return null
  const personId = rest.slice(0, sep)
  const target = rest.slice(sep + 1)
  const directKey = `a:${conversation.workspaceId}:${personId}:${target}`
  const session = await db.chatSession.findUnique({ where: { directKey }, select: { id: true } }).catch(() => null)
  return session?.id ?? null
}

async function listMembers(workspaceId: string, conversationId: string) {
  const rows = await db.conversationMember.findMany({
    where: { conversationId },
    include: { user: { select: USER_SELECT } },
    orderBy: { createdAt: 'asc' },
  })
  const projectIds = rows.filter((r: any) => r.projectId).map((r: any) => r.projectId)
  const projects = projectIds.length
    ? await db.project.findMany({ where: { id: { in: projectIds } }, select: { id: true, name: true } })
    : []
  const names = new Map<string, string>(projects.map((p: any) => [p.id, p.name]))
  const workspaceAgentName = rows.some((r: any) => r.memberType === 'agent' && !r.projectId)
    ? await agentDisplayName(workspaceId, null)
    : null
  return rows.map((r: any) => r.memberType === 'agent'
    ? {
        id: r.id, type: 'agent' as const, projectId: r.projectId ?? null,
        name: r.projectId ? names.get(r.projectId) ?? 'Agent' : workspaceAgentName,
        agentTrigger: r.agentTrigger, agentKeywords: r.agentKeywords ?? null, agentMuted: !!r.agentMuted,
      }
    : {
        id: r.id, type: 'user' as const, userId: r.userId, role: r.role,
        name: r.user?.name || r.user?.email || 'Unknown', image: r.user?.image ?? null,
      })
}

export interface CreateChannelInput {
  workspaceId: string
  userId: string
  name: string
  kind?: 'public' | 'private'
  topic?: string | null
  memberUserIds?: string[]
}

export async function createChannel(input: CreateChannelInput) {
  const role = await getWorkspaceRole(input.workspaceId, input.userId)
  if (!role) throw new ConversationError(403, 'forbidden', 'No access to this workspace')
  if (role === 'viewer') throw new ConversationError(403, 'forbidden', 'Viewers cannot create channels')
  const name = input.name?.trim()
  const base = slugify(name ?? '')
  if (!name || !base) throw new ConversationError(400, 'invalid_name', 'Channel name is required')
  const kind = input.kind === 'private' ? 'private' : 'public'
  const slug = await uniqueSlug(input.workspaceId, base)
  const conversation = await db.conversation.create({
    data: {
      workspaceId: input.workspaceId,
      kind,
      name: slug,
      slug,
      topic: input.topic?.trim() || null,
      createdById: input.userId,
    },
  })
  const invitees = await filterWorkspaceMembers(input.workspaceId, input.memberUserIds ?? [])
  await db.conversationMember.create({
    data: { conversationId: conversation.id, memberType: 'user', userId: input.userId, role: 'owner' },
  })
  for (const uid of invitees) {
    if (uid === input.userId) continue
    await db.conversationMember.create({ data: { conversationId: conversation.id, memberType: 'user', userId: uid } })
  }
  await publish(conversation, { type: 'conversation.created', conversation: serializeConversation(conversation) })
  return conversation
}

async function filterWorkspaceMembers(workspaceId: string, userIds: string[]): Promise<string[]> {
  const unique = [...new Set(userIds.filter((id) => typeof id === 'string' && id))]
  if (!unique.length) return []
  const members = await db.member.findMany({
    where: { workspaceId, projectId: null, userId: { in: unique } },
    select: { userId: true },
  })
  return members.map((m: any) => m.userId)
}

export async function updateConversation(
  conversationId: string,
  userId: string,
  patch: { name?: string; topic?: string | null; archived?: boolean; kind?: 'public' | 'private' },
) {
  const access = await loadAccess(conversationId, userId)
  const conv = access.conversation
  const isDirect = conv.kind === 'dm' || conv.kind === 'group_dm'
  const data: Record<string, unknown> = {}
  if (patch.topic !== undefined) {
    if (!canPost(access) && !canManage(access)) throw new ConversationError(403, 'forbidden', 'You cannot edit this topic')
    data.topic = patch.topic?.toString().trim().slice(0, 500) || null
  }
  if (patch.name !== undefined || patch.archived !== undefined || patch.kind !== undefined) {
    if (isDirect || conv.kind === 'activity') throw new ConversationError(400, 'invalid', 'This conversation cannot be renamed or archived')
    if (!canManage(access)) throw new ConversationError(403, 'forbidden', 'Only channel owners and workspace admins can do that')
    if (conv.slug === DEFAULT_CHANNEL_SLUG && (patch.archived || patch.kind === 'private')) {
      throw new ConversationError(400, 'invalid', '#general cannot be archived or made private')
    }
  }
  if (patch.name !== undefined) {
    const base = slugify(patch.name)
    if (!base) throw new ConversationError(400, 'invalid_name', 'Channel name is required')
    if (base !== conv.slug) {
      const slug = await uniqueSlug(conv.workspaceId, base)
      data.slug = slug
      data.name = slug
    }
  }
  if (patch.archived !== undefined) data.archivedAt = patch.archived ? new Date() : null
  if (patch.kind !== undefined && patch.kind !== conv.kind) data.kind = patch.kind
  if (!Object.keys(data).length) return conv
  const before = await conversationAudience(conv)
  const updated = await db.conversation.update({ where: { id: conversationId }, data })
  const after = await conversationAudience(updated)
  const audience = before === null || after === null ? null : [...new Set([...before, ...after])]
  publishConversationEvent(updated.workspaceId, {
    type: 'conversation.updated', conversationId, conversation: serializeConversation(updated),
  }, audience)
  return updated
}

export async function joinConversation(conversationId: string, userId: string) {
  const access = await loadAccess(conversationId, userId)
  if (!isOpenKind(access.conversation.kind)) throw new ConversationError(403, 'forbidden', 'Private conversations require an invitation')
  if (access.membership) return access.membership
  const membership = await db.conversationMember.create({
    data: { conversationId, memberType: 'user', userId, lastReadSeq: access.conversation.lastSeq, lastReadAt: new Date() },
  })
  await publish(access.conversation, { type: 'member.joined', userId })
  return membership
}

export async function leaveConversation(conversationId: string, userId: string) {
  const access = await loadAccess(conversationId, userId)
  if (access.conversation.kind === 'dm') throw new ConversationError(400, 'invalid', 'You cannot leave a direct message')
  if (access.conversation.slug === DEFAULT_CHANNEL_SLUG && isOpenKind(access.conversation.kind)) {
    throw new ConversationError(400, 'invalid', 'Everyone in the workspace is in #general')
  }
  if (!access.membership) return
  const audience = await conversationAudience(access.conversation)
  await db.conversationMember.delete({ where: { id: access.membership.id } })
  publishConversationEvent(access.conversation.workspaceId, { type: 'member.left', conversationId, userId }, audience)
  await postLeaveNotice(conversationId, userId)
}

/**
 * Why `access` can't delete this conversation, or null when it can. Only
 * channels; #general is permanent; a mirrored channel belongs to its provider;
 * and a channel an agent system declares would come back on its next apply.
 */
export function deleteBlocker(access: ConversationAccess): ConversationError | null {
  const conv = access.conversation
  if (conv.kind !== 'public' && conv.kind !== 'private') return new ConversationError(400, 'invalid', 'Only channels can be deleted')
  if (conv.slug === DEFAULT_CHANNEL_SLUG) return new ConversationError(400, 'invalid', '#general cannot be deleted')
  if (conv.provider && conv.provider !== 'shogo') {
    return new ConversationError(400, 'invalid', 'This channel mirrors another chat app; delete it there')
  }
  if (!canManage(access)) return new ConversationError(403, 'forbidden', 'Only channel owners and workspace admins can do that')
  if (conv.systemManagedBy) {
    return new ConversationError(
      409,
      'system_managed',
      `#${conv.name} is declared by an agent system. Remove it from teamChannels in shogo-system.yaml and run system_apply, then delete it.`,
      { managedBy: conv.systemManagedBy },
    )
  }
  return null
}

async function systemManagedError(conv: any): Promise<ConversationError> {
  const managedBy: string = conv.systemManagedBy
  const project = await db.project.findUnique({ where: { id: managedBy }, select: { name: true } }).catch(() => null)
  const owner = project ? `the agent system in "${project.name}"` : 'an agent system'
  return new ConversationError(
    409,
    'system_managed',
    `#${conv.name} is declared by ${owner}. Remove it from teamChannels in that shogo-system.yaml and run system_apply, then delete it.`,
    { managedBy, projectName: project?.name ?? null },
  )
}

/**
 * Permanently delete a channel and everything in it: messages, threads,
 * files, pins, drafts, scheduled posts, huddles and its doc all cascade.
 * References without a foreign key go in the same transaction — schedules,
 * triggers and tasks that posted results here stop posting instead of failing,
 * and the channel's reminders and inbox items are removed. Stored file bytes
 * are deleted afterwards, best effort.
 */
export async function deleteConversation(conversationId: string, userId: string): Promise<void> {
  const access = await loadAccess(conversationId, userId)
  const blocker = deleteBlocker(access)
  if (blocker?.code === 'system_managed') throw await systemManagedError(access.conversation)
  if (blocker) throw blocker
  const conv = access.conversation
  const audience = await conversationAudience(conv)
  const files = await db.conversationAttachment.findMany({ where: { conversationId }, select: { storageKey: true } })
  const unlinkNotify = { notifyConversationId: null, notifyThreadRootId: null }
  await db.$transaction([
    db.agentSchedule.updateMany({ where: { notifyConversationId: conversationId }, data: unlinkNotify }),
    db.eventSubscription.updateMany({ where: { notifyConversationId: conversationId }, data: unlinkNotify }),
    db.agentTask.updateMany({ where: { notifyConversationId: conversationId }, data: { notifyConversationId: null } }),
    db.integrationCredentialApproval.updateMany({ where: { conversationId }, data: { conversationId: null, messageId: null } }),
    db.chatReminder.deleteMany({ where: { conversationId } }),
    db.chatInboxItem.deleteMany({ where: { conversationId } }),
    db.conversation.delete({ where: { id: conversationId } }),
  ])
  console.info(`[conversations] user ${userId} deleted #${conv.name} (${conversationId}) in workspace ${conv.workspaceId}`)
  publishConversationEvent(conv.workspaceId, { type: 'conversation.deleted', conversationId }, audience)
  const results = await Promise.allSettled(files.map((f: { storageKey: string }) => deleteConversationFile(f.storageKey)))
  const failed = results.filter((r) => r.status === 'rejected').length
  if (failed) console.warn(`[conversations] ${failed} of ${files.length} stored file(s) of deleted ${conversationId} could not be removed`)
}

/** Display names for user ids, in the order given, falling back to the email. */
async function displayNamesFor(userIds: string[]): Promise<string[]> {
  const users = await db.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, name: true, email: true },
  })
  const byId = new Map<string, string>(users.map((u: any) => [u.id, u.name || u.email || 'Someone']))
  return userIds.map((id) => byId.get(id) ?? 'Someone')
}

/**
 * Posts one membership line on the channel and returns its seq, or 0 when the
 * line could not be written. Best-effort on purpose — a failed notice must
 * never fail the membership change it records.
 */
async function postMembershipLine(
  conversationId: string,
  userIds: string[],
  blocks: Record<string, unknown>,
  buildText: (names: string[], channel: string) => string,
): Promise<number> {
  try {
    const conv = await db.conversation.findUnique({
      where: { id: conversationId },
      select: { id: true, kind: true, name: true },
    })
    if (!conv) return 0
    const names = await displayNamesFor(userIds)
    const result = await postMessage({
      conversationId,
      authorType: 'system',
      text: buildText(names, membershipChannelLabel(conv.kind, conv.name ?? 'channel')),
      blocks: { type: 'membership', ...blocks },
    })
    return Number((result.row as { seq?: number } | undefined)?.seq ?? 0)
  } catch (err) {
    console.error('[conversations] membership notice failed:', (err as Error).message)
    return 0
  }
}

/**
 * Posts the "who added whom" line and catches the new members' read position up
 * past it, so being added doesn't arrive as unread.
 */
async function postMembershipNotice(
  conversationId: string,
  addedIds: string[],
  actorName: string | null,
  addedById: string | null,
): Promise<void> {
  const seq = await postMembershipLine(
    conversationId,
    addedIds,
    { addedUserIds: addedIds, addedById },
    (names, channel) => addedMembersNoticeText(names, actorName, channel),
  )
  if (seq <= 0) return
  try {
    await db.conversationMember.updateMany({
      where: { conversationId, userId: { in: addedIds }, lastReadSeq: { lt: seq } },
      data: { lastReadSeq: seq, lastReadAt: new Date() },
    })
  } catch (err) {
    console.error('[conversations] membership read catch-up failed:', (err as Error).message)
  }
}

/** The record of a removal, kept for the people who can still read the channel. */
async function postRemovalNotice(
  conversationId: string,
  removedIds: string[],
  actorName: string | null,
  removedById: string | null,
): Promise<void> {
  await postMembershipLine(
    conversationId,
    removedIds,
    { removedUserIds: removedIds, removedById },
    (names, channel) => removedMembersNoticeText(names, actorName, channel),
  )
}

/** The record of somebody leaving of their own accord. */
async function postLeaveNotice(conversationId: string, leftId: string): Promise<void> {
  await postMembershipLine(
    conversationId,
    [leftId],
    { leftUserIds: [leftId] },
    (names, channel) => leftMembersNoticeText(names, channel),
  )
}

export async function addUserMembers(conversationId: string, actorId: string, userIds: string[]) {
  const access = await loadAccess(conversationId, actorId)
  const conv = access.conversation
  if (conv.kind === 'dm' || conv.kind === 'activity') throw new ConversationError(400, 'invalid', 'Members cannot be added to this conversation')
  if (!canPost(access) && !canManage(access)) throw new ConversationError(403, 'forbidden', 'You cannot add members here')
  const valid = await filterWorkspaceMembers(conv.workspaceId, userIds)
  const existing = await db.conversationMember.findMany({
    where: { conversationId, userId: { in: valid } },
    select: { userId: true },
  })
  const have = new Set(existing.map((e: any) => e.userId))
  const added: string[] = []
  for (const uid of valid) {
    if (have.has(uid)) continue
    // Caught up as of the add: being added grants the history, it shouldn't
    // land as a wall of unread badges.
    await db.conversationMember.create({ data: { conversationId, memberType: 'user', userId: uid, lastReadSeq: conv.lastSeq } })
    added.push(uid)
  }
  if (added.length) {
    await publish(conv, { type: 'member.joined', userIds: added })
    const actorName = (await displayNamesFor([actorId]))[0] ?? null
    await postMembershipNotice(conversationId, added, actorName, actorId)
  }
  return added
}

/**
 * An agent adds workspace members to a channel it can see (public, or private
 * with the agent as a member; the caller resolves visibility). Accepts user
 * ids or emails. Returns the user ids that were newly added.
 */
export async function addUserMembersAsAgent(
  conversation: { id: string; kind: string; workspaceId: string; archivedAt?: Date | null },
  users: string[],
  actor: { projectId?: string | null } = {},
) {
  if (conversation.kind !== 'public' && conversation.kind !== 'private') {
    throw new ConversationError(400, 'invalid', 'People can only be added to channels')
  }
  if (conversation.archivedAt) throw new ConversationError(400, 'archived', 'This channel is archived')
  const wanted = users.map((u) => String(u).trim()).filter(Boolean)
  if (!wanted.length) return []
  const members = await db.member.findMany({
    where: {
      workspaceId: conversation.workspaceId,
      projectId: null,
      OR: [{ userId: { in: wanted } }, { user: { email: { in: [...new Set([...wanted, ...wanted.map((w) => w.toLowerCase())])] } } }],
    },
    select: { userId: true },
  })
  const valid: string[] = [...new Set<string>(members.map((m: any) => m.userId as string))]
  const existing = await db.conversationMember.findMany({
    where: { conversationId: conversation.id, userId: { in: valid } },
    select: { userId: true },
  })
  const have = new Set(existing.map((e: any) => e.userId))
  const added: string[] = []
  for (const uid of valid) {
    if (have.has(uid)) continue
    const conv = await db.conversation.findUnique({ where: { id: conversation.id }, select: { lastSeq: true } })
    await db.conversationMember.create({ data: { conversationId: conversation.id, memberType: 'user', userId: uid, lastReadSeq: conv?.lastSeq ?? 0 } })
    added.push(uid)
  }
  if (added.length) {
    await publish(conversation, { type: 'member.joined', userIds: added })
    const actorName = await agentDisplayName(conversation.workspaceId, actor.projectId ?? null)
    await postMembershipNotice(conversation.id, added, actorName, null)
  }
  return added
}

export async function removeMember(conversationId: string, actorId: string, memberId: string) {
  const access = await requireManage(conversationId, actorId)
  const row = await db.conversationMember.findFirst({ where: { id: memberId, conversationId } })
  if (!row) throw new ConversationError(404, 'not_found', 'Member not found')
  const audience = await conversationAudience(access.conversation)
  await db.conversationMember.delete({ where: { id: row.id } })
  publishConversationEvent(access.conversation.workspaceId, {
    type: 'member.left', conversationId, userId: row.userId ?? undefined, memberId,
  }, audience)
  if (row.memberType === 'user' && row.userId) {
    const actorName = (await displayNamesFor([actorId]))[0] ?? null
    await postRemovalNotice(conversationId, [row.userId], actorName, actorId)
  }
}

export async function updateMembership(
  conversationId: string,
  userId: string,
  patch: { starred?: boolean; muted?: boolean; notifyLevel?: string },
) {
  const access = await loadAccess(conversationId, userId)
  if (!access.membership) throw new ConversationError(400, 'not_member', 'Join the conversation first')
  const data: Record<string, unknown> = {}
  if (typeof patch.starred === 'boolean') data.starred = patch.starred
  if (typeof patch.muted === 'boolean') data.muted = patch.muted
  if (patch.notifyLevel && ['default', 'all', 'mentions', 'none'].includes(patch.notifyLevel)) data.notifyLevel = patch.notifyLevel
  return db.conversationMember.update({ where: { id: access.membership.id }, data })
}

// ─── Direct messages ─────────────────────────────────────────────────────────

export async function openDirectConversation(workspaceId: string, userId: string, otherUserIds: string[]) {
  const role = await getWorkspaceRole(workspaceId, userId)
  if (!role) throw new ConversationError(403, 'forbidden', 'No access to this workspace')
  const others = (await filterWorkspaceMembers(workspaceId, otherUserIds)).filter((id) => id !== userId)
  if (!others.length && otherUserIds.some((id) => id !== userId)) {
    throw new ConversationError(400, 'invalid_members', 'Those people are not in this workspace')
  }
  if (others.length + 1 > MAX_GROUP_DM_PARTICIPANTS) {
    throw new ConversationError(400, 'too_many', `Group DMs are limited to ${MAX_GROUP_DM_PARTICIPANTS} people. Create a private channel instead.`)
  }
  const participants = [...new Set([userId, ...others])].sort()
  const dmKey = `u:${participants.join(',')}`
  const kind = participants.length <= 2 ? 'dm' : 'group_dm'
  const conversation = await findOrCreateDirect(workspaceId, dmKey, kind, userId, async (conversationId) => {
    for (const uid of participants) await ensureUserMember(conversationId, uid)
  })
  // Someone else may have asked for the same group a moment ago (a call adding
  // people has everyone ask at once) and be returned it before its members
  // were written, and a person who left an earlier group with these people
  // would otherwise be locked out of it. The key is exactly these people, so
  // everyone in it belongs in it.
  const added = await ensureUserMembers(conversation.id, participants)
  if (added.length) {
    await publish(conversation, { type: 'conversation.created', conversation: serializeConversation(conversation) })
  }
  return conversation
}

/** Add one person to a conversation unless they already are (safe to race). */
async function ensureUserMember(conversationId: string, userId: string): Promise<boolean> {
  const existing = await db.conversationMember.findFirst({ where: { conversationId, userId } })
  if (existing) return false
  try {
    await db.conversationMember.create({ data: { conversationId, memberType: 'user', userId } })
    return true
  } catch (err: any) {
    if (err?.code === 'P2002') return false
    throw err
  }
}

async function ensureUserMembers(conversationId: string, userIds: string[]): Promise<string[]> {
  const added: string[] = []
  for (const uid of userIds) if (await ensureUserMember(conversationId, uid)) added.push(uid)
  return added
}

export async function openAgentConversation(workspaceId: string, userId: string, target: AgentTarget) {
  const role = await getWorkspaceRole(workspaceId, userId)
  if (!role) throw new ConversationError(403, 'forbidden', 'No access to this workspace')
  await assertAgentInWorkspace(workspaceId, target)
  const dmKey = `a:${userId}:${target.projectId ?? 'ws'}`
  return findOrCreateDirect(workspaceId, dmKey, 'dm', userId, async (conversationId) => {
    await db.conversationMember.create({ data: { conversationId, memberType: 'user', userId } })
    await db.conversationMember.create({
      data: { conversationId, memberType: 'agent', projectId: target.projectId, agentTrigger: 'all' },
    })
  })
}

/**
 * Everyone has a direct message with themselves — the scratchpad Slack calls
 * "You", for notes you don't want to send anyone. Idempotent and keyed on
 * `u:<userId>`, so provisioning twice costs one indexed lookup.
 */
export async function ensureSelfConversation(workspaceId: string, userId: string) {
  const dmKey = `u:${userId}`
  const existing = await db.conversation.findFirst({ where: { workspaceId, dmKey } })
  if (existing) return existing
  if (!(await getWorkspaceRole(workspaceId, userId))) return null
  return findOrCreateDirect(workspaceId, dmKey, 'dm', userId, async (conversationId) => {
    await db.conversationMember.create({ data: { conversationId, memberType: 'user', userId } })
  })
}

async function findOrCreateDirect(
  workspaceId: string,
  dmKey: string,
  kind: 'dm' | 'group_dm',
  creatorId: string,
  addMembers: (conversationId: string) => Promise<void>,
) {
  const existing = await db.conversation.findFirst({ where: { workspaceId, dmKey } })
  if (existing) return existing
  let conversation: any
  try {
    conversation = await db.conversation.create({ data: { workspaceId, kind, dmKey, createdById: creatorId } })
  } catch {
    const raced = await db.conversation.findFirst({ where: { workspaceId, dmKey } })
    if (raced) return raced
    throw new ConversationError(409, 'conflict', 'Could not open the conversation')
  }
  await addMembers(conversation.id)
  await publish(conversation, { type: 'conversation.created', conversation: serializeConversation(conversation) })
  return conversation
}

// ─── Agent members ───────────────────────────────────────────────────────────

/** With `viewerId`, the agent's project must also be readable by that user (restricted projects). */
export async function assertAgentInWorkspace(workspaceId: string, target: AgentTarget, viewerId?: string) {
  if (!target.projectId) return
  const project = await db.project.findUnique({ where: { id: target.projectId }, select: { workspaceId: true } })
  const readable = !!project && project.workspaceId === workspaceId && (!viewerId
    || (await loadAuthzAccess({ userId: viewerId, via: 'session' }, { projectId: target.projectId })).permissions.has('project:read'))
  if (!readable) {
    throw new ConversationError(400, 'invalid_agent', 'That agent is not in this workspace')
  }
}

export const AGENT_TRIGGERS = ['mention', 'keyword', 'all', 'auto']

/** Silence (or restore) an agent's channel triggers; a direct @mention still reaches it. */
export async function setAgentMuted(conversationId: string, actorId: string, target: AgentTarget, muted: boolean): Promise<void> {
  const access = await loadAccess(conversationId, actorId)
  if (!canPost(access)) throw new ConversationError(403, 'forbidden', 'You cannot change agents here')
  const member = await db.conversationMember.findFirst({
    where: { conversationId, memberType: 'agent', projectId: target.projectId },
  })
  if (!member) throw new ConversationError(404, 'not_found', 'That agent is not in this channel')
  if (member.agentMuted !== muted) {
    await db.conversationMember.update({ where: { id: member.id }, data: { agentMuted: muted } })
    await publish(access.conversation, { type: 'member.joined', agent: { projectId: target.projectId } })
  }
}

export async function addAgentMember(
  conversationId: string,
  actorId: string,
  input: { projectId: string | null; trigger?: string; keywords?: string | null },
) {
  const access = await loadAccess(conversationId, actorId)
  if (!canPost(access)) throw new ConversationError(403, 'forbidden', 'You cannot add agents here')
  await assertAgentInWorkspace(access.conversation.workspaceId, { projectId: input.projectId }, actorId)
  const trigger = AGENT_TRIGGERS.includes(input.trigger ?? '') ? input.trigger! : 'mention'
  const existing = await db.conversationMember.findFirst({
    where: { conversationId, memberType: 'agent', projectId: input.projectId },
  })
  const data = { agentTrigger: trigger, agentKeywords: input.keywords?.trim() || null }
  const row = existing
    ? await db.conversationMember.update({ where: { id: existing.id }, data })
    : await db.conversationMember.create({
        data: { conversationId, memberType: 'agent', projectId: input.projectId, ...data },
      })
  await publish(access.conversation, { type: 'member.joined', agent: { projectId: input.projectId } })
  return row
}

export async function listAgentMembers(conversationId: string) {
  return db.conversationMember.findMany({ where: { conversationId, memberType: 'agent' } })
}

/**
 * Takes a deleted project's agent out of team chat: its DMs are archived (history is
 * kept), it leaves every channel and group DM, and clients are told to refresh their
 * lists and agent pickers. `workspaceId` is passed so the pickers refresh even when the
 * agent was never in a conversation.
 */
export async function removeProjectAgent(projectId: string, workspaceId?: string | null): Promise<void> {
  const rows = await db.conversationMember.findMany({
    where: { memberType: 'agent', projectId },
    include: { conversation: true },
  })
  const workspaces = new Set<string>(workspaceId ? [workspaceId] : [])
  for (const row of rows) {
    const conversation = row.conversation
    workspaces.add(conversation.workspaceId)
    if (conversation.kind === 'dm') {
      if (conversation.archivedAt) continue
      const audience = await conversationAudience(conversation)
      const updated = await db.conversation.update({ where: { id: conversation.id }, data: { archivedAt: new Date() } })
      publishConversationEvent(updated.workspaceId, {
        type: 'conversation.updated', conversationId: updated.id, conversation: serializeConversation(updated),
      } as any, audience)
    } else {
      await db.conversationMember.delete({ where: { id: row.id } })
      await publish(conversation, { type: 'member.left', agent: { projectId } })
    }
  }
  for (const ws of workspaces) {
    publishConversationEvent(ws, { type: 'agent.updated', projectId } as any)
  }
}

// ─── Messages ────────────────────────────────────────────────────────────────

export interface PostMessageInput {
  conversationId: string
  text: string
  authorType?: 'user' | 'agent' | 'bot' | 'system'
  authorUserId?: string | null
  authorAgentRef?: { projectId: string | null; name: string; iconUrl?: string | null } | null
  botId?: string | null
  threadRootId?: string | null
  alsoSentToChannel?: boolean
  clientMsgId?: string | null
  attachmentIds?: string[]
  blocks?: unknown
  agentStatus?: string | null
  agentSessionId?: string | null
  externalRef?: string | null
  externalThreadRef?: string | null
  /** Agent @mention chain this message belongs to; `rootMessageId` is filled in here. */
  agentChain?: AgentChain | null
  /** Record mentions (and notify) on a system message. Off by default so join/leave notices stay quiet. */
  systemMentions?: boolean
  /**
   * Store the text as written: no `@Name` resolution and no mention rows. For
   * content written outside Shogo (an email), where an `@` must never page a
   * person or wake an agent.
   */
  skipMentions?: boolean
  createdAt?: Date
}

export interface PostMessageResult {
  message: SerializedMessage
  row: any
  conversation: any
  mentions: ParsedMention[]
  duplicate: boolean
  /** `mention_warnings` for tool results: plain `@Name`s that could not be resolved. */
  mentionWarnings?: string[]
}

/**
 * Plain `@Name` resolution for the insert point. `postMessage` is the one place
 * a message row is written — every route, service, script and approval post
 * lands there — so it is the one place this policy lives, and the mention rows
 * derived from its result are what `afterMessagePosted` wakes agents from.
 * Mirrored external channels keep their own text; system notices stay quiet.
 */
async function resolveForInsert(
  input: PostMessageInput,
  conversation: { workspaceId: string; provider?: string | null },
  text: string,
): Promise<{ text: string; warnings: string[] }> {
  if (conversation.provider !== 'shogo' || input.authorType === 'system' || input.skipMentions || !text.includes('@')) {
    return { text, warnings: [] }
  }
  try {
    // Lazy: `conversation-directory` imports this module for the agent display helpers.
    const { resolveFriendlyMentions, mentionWarnings } = await import('./conversation-directory')
    const resolved = await resolveFriendlyMentions(conversation.workspaceId, text, input.authorAgentRef?.projectId ?? null)
    return { text: resolved.text, warnings: mentionWarnings(resolved.ambiguous) }
  } catch (err) {
    // A lookup failure must never lose the message: post it as written.
    console.warn('[Conversations] mention resolution failed:', (err as Error).message)
    return { text, warnings: [] }
  }
}

/** Add a user mention for each member of every mentioned group (members get notified as if mentioned). */
export async function expandGroupMentions(workspaceId: string, mentions: ParsedMention[]): Promise<ParsedMention[]> {
  const groupIds = mentions.flatMap((m) => (m.targetType === 'group' ? [m.groupId] : []))
  if (!groupIds.length) return mentions
  const members = await db.userGroupMember.findMany({
    where: { groupId: { in: groupIds }, group: { workspaceId } },
    select: { userId: true },
  })
  const seen = new Set(mentions.flatMap((m) => (m.targetType === 'user' ? [m.userId] : [])))
  const extra: ParsedMention[] = []
  for (const { userId } of members) {
    if (seen.has(userId)) continue
    seen.add(userId)
    extra.push({ targetType: 'user', userId })
  }
  return [...mentions, ...extra]
}

export async function postMessage(input: PostMessageInput): Promise<PostMessageResult> {
  const text = (input.text ?? '').toString()
  const attachmentIds = (input.attachmentIds ?? []).filter((id) => typeof id === 'string')
  if (!text.trim() && !attachmentIds.length && input.authorType !== 'agent') {
    throw new ConversationError(400, 'empty', 'Message is empty')
  }
  if (text.length > MAX_MESSAGE_CHARS) {
    throw new ConversationError(400, 'too_long', `Messages are limited to ${MAX_MESSAGE_CHARS} characters`)
  }

  const conversation = await db.conversation.findUnique({ where: { id: input.conversationId } })
  if (!conversation) throw notFound()

  const forwarded = await forwardPostMessage(input, conversation)
  if (forwarded) return forwarded

  return insertMessage(input, conversation, { text, attachmentIds })
}

/**
 * The home region's half of a forwarded `postMessage` (`POST
 * /api/internal/conversations/post-message`). Runs the insert here — seq,
 * mentions, wakes and hooks happen in this region, once — and never routes
 * again.
 */
export async function postMessageInHomeRegion(input: PostMessageInput & { createdAt?: string | Date | null }): Promise<PostMessageResult> {
  return insertMessageWithForwardingDisabled({
    ...input,
    createdAt: input.createdAt ? new Date(input.createdAt) : undefined,
  })
}

/** `postMessage` with the home-region guard skipped (the caller already routed). */
async function insertMessageWithForwardingDisabled(input: PostMessageInput): Promise<PostMessageResult> {
  const text = (input.text ?? '').toString()
  const attachmentIds = (input.attachmentIds ?? []).filter((id) => typeof id === 'string')
  const conversation = await db.conversation.findUnique({ where: { id: input.conversationId } })
  if (!conversation) throw notFound()
  return insertMessage(input, conversation, { text, attachmentIds })
}

/**
 * Forward a message insert to the conversation's home region when this region
 * does not own it. Returns the home region's result, or null to insert locally.
 *
 * The guard lives here, at the single insert point, because `postMessage` has
 * ~40 callers (work boards, the agent dispatcher, chat providers, huddles,
 * polls, approvals, mail) and many are background paths no HTTP router ever
 * sees — exactly how Odin's EU channel ended up with rows written in both
 * regions (SHO-585). A caller that forwards gets the home region's message and
 * must not re-run its own side effects; `unavailable` is a retryable 503, never
 * a local write.
 */
async function forwardPostMessage(
  input: PostMessageInput,
  conversation: { workspaceId: string },
): Promise<PostMessageResult | null> {
  const routed = await routeToHomeRegion<{ result: PostMessageResult }>(
    conversation.workspaceId,
    POST_MESSAGE_FORWARD_PATH,
    { input: { ...input, createdAt: input.createdAt ? input.createdAt.toISOString() : null } },
  )
  if (routed.outcome === 'local') return null
  if (routed.outcome === 'rejected') {
    // The home region understood and refused (empty, too long, not a member).
    // That answer is final — retrying it would loop — so hand it back as the
    // caller's own error rather than a 503 that invites another attempt.
    const answer = routed.error as { error?: unknown; message?: unknown } | null
    throw new ConversationError(
      refusedStatus(routed.status),
      typeof answer?.error === 'string' ? answer.error : 'home_region_refused',
      typeof answer?.message === 'string' ? answer.message : 'The region that serves this conversation refused the message',
    )
  }
  if (routed.outcome !== 'forwarded' || !routed.data?.result) {
    throw new ConversationError(
      503,
      'home_region_unavailable',
      'This workspace is served from another region right now — retry in a moment',
    )
  }
  console.log('[region-write] forwarded postMessage', {
    workspaceId: conversation.workspaceId,
    conversationId: input.conversationId,
    authorType: input.authorType ?? 'user',
    caller: postMessageCaller(),
    from: RAW_REGION_ID,
  })
  return reviveForwardedResult(routed.data.result, conversation)
}

/**
 * The home region's refusal as a `ConversationError` status. Only the codes the
 * error class models are passed through; anything else is a conflict, which is
 * the honest default — the write was refused, and the caller must not retry.
 */
function refusedStatus(status: number | undefined): 400 | 403 | 404 | 409 {
  return status === 400 || status === 403 || status === 404 || status === 409 ? status : 409
}

/** The first frame outside this module — how we learn which caller wrote it. */
function postMessageCaller(): string {
  const frames = (new Error().stack ?? '').split('\n').slice(2)
  for (const frame of frames) {
    if (frame.includes('conversation.service.ts')) continue
    const match = frame.match(/([^\s(]+\.tsx?:\d+)/)
    if (match) return match[1]
  }
  return 'unknown'
}

/**
 * JSON turned the home region's `Date`s into strings. Callers here expect the
 * same shape `postMessage` returns, and the conversation row is theirs (the
 * home region's copy catches up by replication), so restore both.
 */
function reviveForwardedResult(result: any, conversation: any): PostMessageResult {
  const toDate = (value: unknown) => (typeof value === 'string' ? new Date(value) : value)
  if (result?.message) {
    result.message.createdAt = toDate(result.message.createdAt)
    result.message.lastReplyAt = toDate(result.message.lastReplyAt)
  }
  for (const key of ['createdAt', 'updatedAt', 'lastReplyAt', 'editedAt', 'deletedAt']) {
    if (result?.row?.[key]) result.row[key] = toDate(result.row[key])
  }
  return { ...result, conversation }
}

/** The insert itself. Everything below here runs in one region, once. */
async function insertMessage(
  input: PostMessageInput,
  conversation: any,
  prepared: { text: string; attachmentIds: string[] },
): Promise<PostMessageResult> {
  const { text, attachmentIds } = prepared

  if (input.clientMsgId) {
    const existing = await db.conversationMessage.findFirst({
      where: { conversationId: conversation.id, clientMsgId: input.clientMsgId },
      include: MESSAGE_INCLUDE,
    })
    if (existing) {
      return { message: serializeMessage(existing), row: existing, conversation, mentions: [], duplicate: true }
    }
  }
  if (input.externalRef) {
    const existing = await db.conversationMessage.findFirst({
      where: { conversationId: conversation.id, externalRef: input.externalRef },
      include: MESSAGE_INCLUDE,
    })
    if (existing) {
      return { message: serializeMessage(existing), row: existing, conversation, mentions: [], duplicate: true }
    }
  }

  let root: any = null
  if (input.threadRootId) {
    root = await db.conversationMessage.findUnique({ where: { id: input.threadRootId } })
    if (!root || root.conversationId !== conversation.id) {
      throw new ConversationError(400, 'invalid_thread', 'Thread not found in this conversation')
    }
    if (root.threadRootId) root = await db.conversationMessage.findUnique({ where: { id: root.threadRootId } })
  }

  const now = input.createdAt ?? new Date()
  const bumped = await db.conversation.update({
    where: { id: conversation.id },
    data: { lastSeq: { increment: 1 }, lastMessageAt: now },
    select: { lastSeq: true },
  })
  // A hosted workspace's channel is written from two databases (SHO-285): a
  // message that syncs in from the other side does not advance this copy's
  // `lastSeq`, so it can fall behind the rows already here and mint a `seq`
  // that collides. Take the higher of the counter and the messages that exist.
  const highest = await db.conversationMessage.aggregate({ where: { conversationId: conversation.id }, _max: { seq: true } })
  const seq = Math.max(bumped.lastSeq, (highest?._max?.seq ?? 0) + 1)
  if (seq !== bumped.lastSeq) {
    await db.conversation.update({ where: { id: conversation.id }, data: { lastSeq: seq } })
  }
  const resolved = await resolveForInsert(input, conversation, text)
  const storedText = resolved.text
  const mentions = input.skipMentions || (input.authorType === 'system' && !input.systemMentions)
    ? []
    : await expandGroupMentions(conversation.workspaceId, parseMentions(storedText))

  const id = crypto.randomUUID()
  const row = await db.conversationMessage.create({
    data: {
      id,
      conversationId: conversation.id,
      workspaceId: conversation.workspaceId,
      seq,
      threadRootId: root?.id ?? null,
      alsoSentToChannel: !!(root && input.alsoSentToChannel),
      authorType: input.authorType ?? 'user',
      authorUserId: input.authorUserId ?? null,
      authorAgentRef: input.authorAgentRef ?? undefined,
      botId: input.botId ?? null,
      text: storedText,
      blocks: input.blocks ?? undefined,
      clientMsgId: input.clientMsgId ?? null,
      agentStatus: input.agentStatus ?? null,
      agentSessionId: input.agentSessionId ?? null,
      externalRef: input.externalRef ?? null,
      externalThreadRef: input.externalThreadRef ?? null,
      agentChain: input.agentChain ? { ...input.agentChain, rootMessageId: root?.id ?? id } : undefined,
      createdAt: now,
      mentions: mentions.length
        ? {
            create: mentions.map((m) => ({
              targetType: m.targetType,
              targetUserId: m.targetType === 'user' ? m.userId : null,
              projectId: m.targetType === 'agent' ? m.projectId : null,
            })),
          }
        : undefined,
    },
  })

  const uploader = input.authorUserId
    ? { uploaderUserId: input.authorUserId }
    : input.authorType === 'agent' && input.authorAgentRef
      ? { uploaderAgentRef: input.authorAgentRef.projectId ? `project:${input.authorAgentRef.projectId}` : 'workspace' }
      : null
  if (attachmentIds.length && uploader) {
    await db.conversationAttachment.updateMany({
      where: {
        id: { in: attachmentIds },
        conversationId: conversation.id,
        ...uploader,
        messageId: null,
      },
      data: { messageId: row.id },
    })
  }

  if (input.authorUserId && input.authorType !== 'system') {
    await db.conversationMember.updateMany({
      where: { conversationId: conversation.id, userId: input.authorUserId, lastReadSeq: { lt: seq } },
      data: { lastReadSeq: seq, lastReadAt: now },
    })
  }

  const full = await db.conversationMessage.findUnique({ where: { id: row.id }, include: MESSAGE_INCLUDE })
  const message = serializeMessage(full)
  await publish(conversation, { type: 'message.created', message }, full)

  if (root) {
    const updatedRoot = await db.conversationMessage.update({
      where: { id: root.id },
      data: { replyCount: { increment: 1 }, lastReplyAt: now },
      include: MESSAGE_INCLUDE,
    })
    await publish(conversation, { type: 'message.updated', message: serializeMessage(updatedRoot) })
  }

  return { message, row: full, conversation, mentions, duplicate: false, mentionWarnings: resolved.warnings }
}

type TextSettledHook = (row: any) => void
const textSettledHooks: TextSettledHook[] = []

/**
 * Run `hook` when a message's final text changes after posting: a person
 * edits it, or an agent reply finishes. Not called for the initial post
 * (see `registerAfterPostHook`) or while an agent reply is streaming.
 */
export function onMessageTextSettled(hook: TextSettledHook): void {
  textSettledHooks.push(hook)
}

export async function updateMessageInternal(
  messageId: string,
  data: Record<string, unknown>,
  opts: { moveToEnd?: boolean } = {},
) {
  // A reply that finished after other messages landed belongs after them, since the client
  // orders by seq. It is announced as a new message so unread counts and badges follow it.
  let moved = false
  if (opts.moveToEnd) {
    const current = await db.conversationMessage.findUnique({ where: { id: messageId }, select: { conversationId: true, seq: true } })
    const later = current
      ? await db.conversationMessage.findFirst({
          where: { conversationId: current.conversationId, seq: { gt: current.seq }, deletedAt: null },
          select: { id: true },
        })
      : null
    if (current && later) {
      const bumped = await db.conversation.update({
        where: { id: current.conversationId },
        data: { lastSeq: { increment: 1 }, lastMessageAt: new Date() },
        select: { lastSeq: true },
      })
      data = { ...data, seq: bumped.lastSeq }
      moved = true
    }
  }
  const row = await db.conversationMessage.update({ where: { id: messageId }, data, include: MESSAGE_INCLUDE })
  const conversation = await db.conversation.findUnique({ where: { id: row.conversationId } })
  const message = serializeMessage(row)
  if (conversation) await publish(conversation, moved ? { type: 'message.created', message, moved: true } : { type: 'message.updated', message }, row)
  if ('text' in data && !row.deletedAt && row.agentStatus !== 'running') {
    for (const hook of textSettledHooks) hook(row)
  }
  return message
}

/** Re-derive a message's mention rows from `text` (edits, finished agent replies). */
export async function replaceMentions(messageId: string, workspaceId: string, text: string): Promise<ParsedMention[]> {
  await db.conversationMention.deleteMany({ where: { messageId } })
  const mentions = await expandGroupMentions(workspaceId, parseMentions(text))
  for (const m of mentions) {
    await db.conversationMention.create({
      data: {
        messageId,
        targetType: m.targetType,
        targetUserId: m.targetType === 'user' ? m.userId : null,
        projectId: m.targetType === 'agent' ? m.projectId : null,
      },
    })
  }
  return mentions
}

export async function editMessage(messageId: string, userId: string, text: string) {
  const row = await db.conversationMessage.findUnique({ where: { id: messageId } })
  if (!row || row.deletedAt) throw new ConversationError(404, 'not_found', 'Message not found')
  await requirePost(row.conversationId, userId)
  if (row.authorType !== 'user' || row.authorUserId !== userId) {
    throw new ConversationError(403, 'forbidden', 'You can only edit your own messages')
  }
  const next = (text ?? '').toString()
  if (!next.trim()) throw new ConversationError(400, 'empty', 'Message is empty')
  if (next.length > MAX_MESSAGE_CHARS) throw new ConversationError(400, 'too_long', 'Message is too long')
  await replaceMentions(messageId, row.workspaceId, next)
  await db.conversationMessageEmbedding.deleteMany({ where: { messageId } })
  return updateMessageInternal(messageId, { text: next, editedAt: new Date() })
}

export async function deleteMessage(messageId: string, userId: string) {
  const row = await db.conversationMessage.findUnique({ where: { id: messageId } })
  if (!row || row.deletedAt) throw new ConversationError(404, 'not_found', 'Message not found')
  const access = await loadAccess(row.conversationId, userId)
  const own = row.authorType === 'user' && row.authorUserId === userId
  if (!own && !canManage(access)) throw new ConversationError(403, 'forbidden', 'You can only delete your own messages')
  await db.conversationReaction.deleteMany({ where: { messageId } })
  // Agent mentions stay: a person's tag is what lets an agent into a people DM,
  // and deleting the message must not take that access with it (SHO-673).
  await db.conversationMention.deleteMany({ where: { messageId, targetType: { not: 'agent' } } })
  return updateMessageInternal(messageId, { text: '', blocks: null, deletedAt: new Date() })
}

/**
 * Who a `from` filter selects: one person, or one agent. `projectId: null` is
 * the workspace agent, which has no project of its own.
 */
export type MessageAuthorFilter =
  | { type: 'user'; userId: string }
  | { type: 'agent'; projectId: string | null }

const INVALID_FROM = 'from must be user:<userId>, agent:<projectId> or agent:ws'

/**
 * Parse the `from` query param (SHO-419): `user:<userId>`, `agent:<projectId>`,
 * or `agent:ws` for the workspace agent. Anything else is a 400 rather than a
 * silently unfiltered page.
 */
export function parseFromParam(raw: string | null | undefined): MessageAuthorFilter | undefined {
  const value = (raw ?? '').trim()
  if (!value) return undefined
  if (value === 'agent:ws') return { type: 'agent', projectId: null }
  if (value.startsWith('user:')) {
    const userId = value.slice('user:'.length)
    if (userId) return { type: 'user', userId }
  }
  if (value.startsWith('agent:')) {
    const projectId = value.slice('agent:'.length)
    if (projectId) return { type: 'agent', projectId }
  }
  throw new ConversationError(400, 'invalid_from', INVALID_FROM)
}

export interface ListMessagesOptions {
  beforeSeq?: number
  afterSeq?: number
  limit?: number
  threadRootId?: string
  /**
   * Only rows written or changed at/after this instant (SHO-260). A device that
   * already holds this conversation asks for the delta instead of the newest
   * page: an edit, a soft delete or a reaction bumps `updatedAt`, so those come
   * through as changed rows even though `seq` did not move.
   */
  changedSince?: Date
  /**
   * Only the messages this member sent — top-level posts and thread replies
   * alike — newest first (SHO-419). Exclusive with the thread and delta reads:
   * it is its own view of the conversation, not a narrowing of the timeline.
   */
  from?: MessageAuthorFilter
}

/**
 * The newest `updatedAt` a delta read returned, or the caller's own floor when
 * nothing changed. This is the cursor the client stores and sends back.
 */
function newestUpdatedAt(
  rows: Array<{ updatedAt?: Date | null }>,
  floor: Date,
): string {
  let newest = floor.getTime()
  for (const row of rows) {
    const at = row?.updatedAt ? new Date(row.updatedAt).getTime() : NaN
    if (!Number.isNaN(at) && at > newest) newest = at
  }
  return new Date(newest).toISOString()
}

/**
 * The cursor a *plain* page hands back (SHO-260). A device that just downloaded
 * a page has no cursor of its own, and without one it can never ask for a
 * delta — every reopen would run `loadInitial` again. The newest `updatedAt` on
 * the page is that floor: anything that changes later is >= it.
 */
function pageCursor(rows: Array<{ updatedAt?: Date | null }>): string | undefined {
  let newest = 0
  for (const row of rows) {
    const at = row?.updatedAt ? new Date(row.updatedAt).getTime() : NaN
    if (!Number.isNaN(at) && at > newest) newest = at
  }
  return newest ? new Date(newest).toISOString() : undefined
}

export async function listMessages(conversationId: string, userId: string, opts: ListMessagesOptions = {}) {
  const { conversation } = await loadAccess(conversationId, userId)
  const result = await listMessagesUnchecked(conversationId, opts)
  if (conversation.kind !== 'activity') return result
  return { ...result, messages: result.messages.filter((m: { blocks?: unknown }) => canSeeMessage(m, userId)) }
}

export async function listMessagesUnchecked(conversationId: string, opts: ListMessagesOptions = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  if (opts.from) {
    if (opts.threadRootId || opts.afterSeq !== undefined || opts.changedSince) {
      throw new ConversationError(
        400,
        'invalid_filter',
        'from cannot be combined with threadRootId, afterSeq or changedSince',
      )
    }
    return listMessagesFrom(conversationId, opts.from, opts.beforeSeq, limit)
  }
  if (opts.threadRootId) {
    const root = await db.conversationMessage.findUnique({ where: { id: opts.threadRootId }, include: MESSAGE_INCLUDE })
    if (!root || root.conversationId !== conversationId) throw new ConversationError(404, 'not_found', 'Thread not found')
    const replies = await db.conversationMessage.findMany({
      where: {
        conversationId,
        threadRootId: root.id,
        ...(opts.afterSeq !== undefined ? { seq: { gt: opts.afterSeq } } : {}),
        ...(opts.changedSince ? { updatedAt: { gte: opts.changedSince } } : {}),
      },
      include: MESSAGE_INCLUDE,
      orderBy: { seq: 'asc' },
      take: 500,
    })
    return {
      root: serializeMessage(root),
      messages: replies.map(serializeMessage),
      hasMore: false,
      ...(opts.changedSince
        ? { cursor: newestUpdatedAt(replies, opts.changedSince) }
        : { cursor: pageCursor(replies.length ? replies : [root]) }),
    }
  }

  const where: Record<string, unknown> = {
    conversationId,
    OR: [{ threadRootId: null }, { alsoSentToChannel: true }],
  }
  if (opts.changedSince) {
    const rows = await db.conversationMessage.findMany({
      where: { ...where, updatedAt: { gte: opts.changedSince } },
      include: MESSAGE_INCLUDE,
      orderBy: { seq: 'asc' },
      take: limit + 1,
    })
    return {
      messages: rows.slice(0, limit).map(serializeMessage),
      hasMore: rows.length > limit,
      cursor: newestUpdatedAt(rows.slice(0, limit), opts.changedSince),
    }
  }
  if (opts.afterSeq !== undefined) {
    const rows = await db.conversationMessage.findMany({
      where: { conversationId, seq: { gt: opts.afterSeq } },
      include: MESSAGE_INCLUDE,
      orderBy: { seq: 'asc' },
      take: limit + 1,
    })
    const page = rows.slice(0, limit)
    return {
      messages: page.map(serializeMessage),
      hasMore: rows.length > limit,
      cursor: pageCursor(page),
    }
  }
  if (opts.beforeSeq !== undefined) where.seq = { lt: opts.beforeSeq }
  const rows = await db.conversationMessage.findMany({
    where,
    include: MESSAGE_INCLUDE,
    orderBy: { seq: 'desc' },
    take: limit + 1,
  })
  const page = rows.slice(0, limit).reverse()
  return {
    messages: page.map(serializeMessage),
    hasMore: rows.length > limit,
    cursor: pageCursor(page),
  }
}

/**
 * One member's messages in a conversation — top-level posts and thread replies
 * alike — newest first, paged by `beforeSeq` (SHO-419).
 *
 * The author match runs in SQL rather than as a Prisma `where`: `authorAgentRef`
 * is `Json` on Postgres and a JSON string on SQLite, and Prisma cannot express
 * "this agent" on both. Matching after the page was taken would hand back short
 * pages with a wrong `hasMore`, which is exactly the bug global search has.
 */
async function listMessagesFrom(
  conversationId: string,
  from: MessageAuthorFilter,
  beforeSeq: number | undefined,
  limit: number,
) {
  const ids = await authorMessageIds(conversationId, from, beforeSeq, limit + 1)
  const page = ids.slice(0, limit)
  const rows = page.length
    ? await db.conversationMessage.findMany({ where: { id: { in: page } }, include: MESSAGE_INCLUDE })
    : []
  const byId = new Map<string, any>(rows.map((row: any) => [row.id, row] as [string, any]))
  const ordered = page.map((id) => byId.get(id)).filter(Boolean)
  return {
    messages: ordered.map(serializeMessage),
    hasMore: ids.length > limit,
    cursor: pageCursor(ordered),
  }
}

/**
 * Ids of one member's messages in a conversation, newest first. Written once
 * against a small dialect (placeholders, the enum cast, JSON access) so desktop
 * and cloud run the same statement shape on the same columns.
 */
async function authorMessageIds(
  conversationId: string,
  from: MessageAuthorFilter,
  beforeSeq: number | undefined,
  take: number,
): Promise<string[]> {
  const sqlite = process.env.SHOGO_LOCAL_MODE === 'true'
  const params: unknown[] = []
  const bind = (value: unknown) => {
    params.push(value)
    return sqlite ? '?' : `$${params.length}`
  }
  const where = [
    `m."conversationId" = ${bind(conversationId)}`,
    `m."deletedAt" IS NULL`,
    sqlite ? `m."authorType" <> 'system'` : `m."authorType"::text <> 'system'`,
  ]
  if (from.type === 'user') {
    where.push(sqlite ? `m."authorType" = 'user'` : `m."authorType"::text = 'user'`)
    where.push(`m."authorUserId" = ${bind(from.userId)}`)
  } else {
    where.push(sqlite ? `m."authorType" = 'agent'` : `m."authorType"::text = 'agent'`)
    // The workspace agent's ref carries `projectId: null`; a ref that is not
    // valid JSON (nothing writes one) is treated the same way rather than
    // making `json_extract` raise and take the whole page down.
    where.push(
      sqlite
        ? `(CASE WHEN json_valid(m."authorAgentRef") THEN json_extract(m."authorAgentRef", '$.projectId') END) IS ${bind(from.projectId)}`
        : `m."authorAgentRef"->>'projectId' IS NOT DISTINCT FROM ${bind(from.projectId)}`,
    )
  }
  if (beforeSeq !== undefined) where.push(`m."seq" < ${bind(beforeSeq)}`)
  const rows = await db.$queryRawUnsafe(
    `SELECT m."id" FROM conversation_messages m WHERE ${where.join(' AND ')} ORDER BY m."seq" DESC LIMIT ${bind(take)}`,
    ...params,
  )
  return rows.map((row: any) => row.id)
}

export async function getMessage(messageId: string, userId: string) {
  const row = await db.conversationMessage.findUnique({ where: { id: messageId }, include: MESSAGE_INCLUDE })
  if (!row) throw new ConversationError(404, 'not_found', 'Message not found')
  const access = await loadAccess(row.conversationId, userId)
  if (!canSeeMessage(row, userId)) throw new ConversationError(404, 'not_found', 'Message not found')
  // A quote names where the message came from, and this is the only place the
  // reader's access to that channel has already been checked. Name and kind
  // only: a topic is not needed to label a reference.
  const { conversation } = access
  return {
    ...serializeMessage(row),
    conversation: { id: conversation.id, name: conversation.name ?? null, kind: conversation.kind },
  }
}

/** Most messages one quote batch may ask for. */
export const MESSAGE_BATCH_LIMIT = 50

/**
 * Several messages at once, for quote cards: a channel that links eight
 * messages opens with one request instead of eight. Each message is checked
 * exactly as {@link getMessage} checks it, and one the reader may not see —
 * deleted, elsewhere, or never existed — is listed in `missing` without saying
 * which, the same neutral answer the single read gives.
 */
export async function getMessages(messageIds: string[], userId: string) {
  const ids = [...new Set(messageIds.filter((id) => typeof id === 'string' && id.length > 0))]
  if (ids.length > MESSAGE_BATCH_LIMIT) {
    throw new ConversationError(400, 'too_many_ids', `At most ${MESSAGE_BATCH_LIMIT} messages per request`)
  }
  if (ids.length === 0) return { messages: [], missing: [] as string[] }
  const rows = await db.conversationMessage.findMany({ where: { id: { in: ids } }, include: MESSAGE_INCLUDE })
  const accessByConversation = new Map<string, Promise<ConversationAccess | null>>()
  const accessFor = (conversationId: string) => {
    let pending = accessByConversation.get(conversationId)
    if (!pending) {
      pending = loadAccess(conversationId, userId).catch((err) => {
        if (err instanceof ConversationError) return null
        throw err
      })
      accessByConversation.set(conversationId, pending)
    }
    return pending
  }
  const byId = new Map<string, any>()
  for (const row of rows) {
    const access = await accessFor(row.conversationId)
    if (!access || !canSeeMessage(row, userId)) continue
    const { conversation } = access
    byId.set(row.id, {
      ...serializeMessage(row),
      conversation: { id: conversation.id, name: conversation.name ?? null, kind: conversation.kind },
    })
  }
  return {
    messages: ids.filter((id) => byId.has(id)).map((id) => byId.get(id)),
    missing: ids.filter((id) => !byId.has(id)),
  }
}

export interface ReactionAddedEvent {
  message: any
  conversation: any
  reactorId: string
  emoji: string
}
type ReactionHook = (event: ReactionAddedEvent) => void | Promise<void>
const reactionHooks: ReactionHook[] = []

export function onReactionAdded(hook: ReactionHook): void {
  reactionHooks.push(hook)
}

export async function setReaction(messageId: string, userId: string, emoji: string, on: boolean) {
  const clean = (emoji ?? '').toString().trim()
  if (!clean || clean.length > 64) throw new ConversationError(400, 'invalid_emoji', 'Invalid emoji')
  const row = await db.conversationMessage.findUnique({ where: { id: messageId } })
  if (!row || row.deletedAt) throw new ConversationError(404, 'not_found', 'Message not found')
  const access = await loadAccess(row.conversationId, userId)
  if (access.role === 'viewer') throw new ConversationError(403, 'forbidden', 'Viewers cannot react')
  if (on) {
    const existing = await db.conversationReaction.findFirst({ where: { messageId, userId, emoji: clean } })
    if (!existing) {
      try {
        await db.conversationReaction.create({ data: { messageId, userId, emoji: clean } })
        for (const hook of reactionHooks) {
          void Promise.resolve(hook({ message: row, conversation: access.conversation, reactorId: userId, emoji: clean }))
            .catch((err) => console.warn('[conversations] reaction hook failed:', err?.message))
        }
      } catch {
        // Concurrent duplicate toggle; the unique index already holds the reaction.
      }
    }
  } else {
    await db.conversationReaction.deleteMany({ where: { messageId, userId, emoji: clean } })
  }
  const reactions = await db.conversationReaction.findMany({ where: { messageId }, select: { emoji: true, userId: true } })
  const summary = summarizeReactions(reactions)
  // A reaction lives in its own table, so the parent row would otherwise keep
  // its old `updatedAt` and a device asking "what changed?" would never see it
  // (SHO-260).
  await db.conversationMessage.update({ where: { id: messageId }, data: { updatedAt: new Date() } })
  await publish(access.conversation, { type: 'reaction.changed', messageId, reactions: summary })
  return summary
}

/**
 * Set the read position for a conversation member.
 *
 * `seq` is clamped to the conversation's current `lastSeq`. An explicit `seq`
 * normally moves the marker to exactly that value — including backwards,
 * which is how "mark as unread" works.
 *
 * `advance: true` is for the "I'm reading, keep my position up to date" caller
 * (`useMarkReadWhileVisible`). It never moves the marker backwards: two such
 * requests can race over the network and arrive out of order, and without
 * this the one carrying the smaller `seq` would silently undo progress the
 * other already recorded, resurrecting a badge the user had already cleared.
 */
export async function markRead(conversationId: string, userId: string, seq?: number, opts?: { advance?: boolean }) {
  const access = await loadAccess(conversationId, userId)
  if (!access.membership) return { lastReadSeq: 0 }
  const lastSeq = access.conversation.lastSeq
  const target = seq !== undefined && Number.isFinite(seq)
    ? Math.min(Math.max(0, Math.floor(seq)), lastSeq)
    : lastSeq
  if (opts?.advance && target <= access.membership.lastReadSeq) {
    return { lastReadSeq: access.membership.lastReadSeq, unreadCount: access.membership.lastReadSeq >= lastSeq ? 0 : undefined }
  }
  const updated = await db.conversationMember.update({
    where: { id: access.membership.id },
    data: { lastReadSeq: target, lastReadAt: new Date() },
  })
  // Reading the conversation makes its held phone pushes unnecessary.
  cancelDelayedPushes(userId, conversationId)
  const unreadCount = target >= lastSeq ? 0 : await db.conversationMessage.count({
    where: {
      conversationId,
      seq: { gt: target },
      deletedAt: null,
      AND: [
        inChannelView(),
        { OR: [{ authorUserId: null }, { authorUserId: { not: userId } }] },
      ],
    },
  })
  publishConversationEvent(access.conversation.workspaceId, {
    type: 'read', conversationId, userId, seq: updated.lastReadSeq, unreadCount,
  }, [userId])
  if (target >= lastSeq) {
    const { count } = await db.chatInboxItem.updateMany({
      where: { userId, conversationId, readAt: null, kind: { not: 'thread' } },
      data: { readAt: new Date() },
    })
    if (count) {
      const snapshot = await unreadInboxSnapshot(access.conversation.workspaceId, userId)
      publishConversationEvent(access.conversation.workspaceId, { type: 'inbox.read', ...snapshot }, [userId])
    }
  }
  return { lastReadSeq: updated.lastReadSeq, unreadCount }
}

// ─── Mentionables ────────────────────────────────────────────────────────────

export async function listMentionables(workspaceId: string, userId: string) {
  const readable = await accessibleProjectsWhere({ userId, via: 'session' }, workspaceId)
  const [members, projects, profile] = await Promise.all([
    db.member.findMany({
      where: { workspaceId, projectId: null },
      include: { user: { select: USER_SELECT } },
    }),
    db.project.findMany({
      where: { AND: [{ workspaceId }, readable] },
      select: { id: true, name: true, description: true, buddyLook: true, settings: true },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    }),
    db.workspaceAgentProfile.findUnique({ where: { workspaceId }, select: { name: true, avatarUrl: true, buddyLook: true } }).catch(() => null),
  ])
  const seen = new Set<string>()
  const people = []
  for (const m of members) {
    if (!m.user || seen.has(m.user.id)) continue
    seen.add(m.user.id)
    people.push({ id: m.user.id, name: m.user.name || m.user.email, email: m.user.email, image: m.user.image ?? null, role: m.role })
  }
  return {
    people,
    agents: [
      { key: 'ws', projectId: null, name: profile?.name || 'Shogo', description: 'Workspace agent', image: profile?.avatarUrl ?? null, buddyLook: storedAgentBuddyLook(profile?.buddyLook), boards: true },
      ...projects.map((p: any) => ({
        key: `p:${p.id}`, projectId: p.id, name: p.name, description: p.description ?? null, image: null, buddyLook: storedAgentBuddyLook(p.buddyLook),
        /** Whether the agent can work cards (its Boards capability). */
        boards: normalizeCapabilitySettings(parseProjectSettings(p.settings)).boardsEnabled,
      })),
    ],
  }
}

// ─── Declined link previews ─────────────────────────────────────────────────
//
// When somebody shares a link out of a closed conversation, they are asked
// whether a preview of it should be attached. A refusal is stored here — the
// URLs only, never a copy of what they point at — so the card is withheld for
// every reader without the linked content ever touching this message.

/** A message can carry a handful of links; a hostile one cannot carry a page. */
const PREVIEW_MAX_OPT_OUTS = 20

/**
 * URLs whose author declined a preview. Anything that is not a plain http(s)
 * URL is dropped rather than stored, so a malformed payload cannot grow the
 * block without bound.
 */
export function normalizeLinkPreviewOptOuts(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const url = item.trim()
    if (!url || url.length > 2048 || !/^https?:\/\//i.test(url)) continue
    if (!out.includes(url)) out.push(url)
    if (out.length >= PREVIEW_MAX_OPT_OUTS) break
  }
  return out
}


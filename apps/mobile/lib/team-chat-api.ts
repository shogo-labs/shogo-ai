// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Client for workspace team chat: channels, DMs and agent DMs
 * (`/api/workspaces/:workspaceId/conversations`, `/api/conversations/:id`,
 * `/api/conversation-messages/:id`).
 */
import type { LearnProfileSummary } from './learn-badge-art'
import type { BuddyLookWire, BuddyPresetId } from '@shogo/shared-app/buddy-look'
import type { HttpClient } from '@shogo-ai/sdk'
import { getSDKHttpClient } from '@shogo/shared-app/domain'
import { Platform } from 'react-native'
import { API_URL, createHttpClient } from './api'
import { authClient } from './auth-client'
import type { LiveChunk } from './live-audio'
import type { Question } from './team-chat-kinds'
import { isStreamPart, type StreamPart, type UploadPart } from './upload-part'
import { putFileFromDisk } from './native-file-upload'
import { routeUrl } from './workspace-route'
import { sharedRead } from './shared-read'

export type ConversationKind = 'public' | 'private' | 'dm' | 'group_dm' | 'activity'

export type ChatModeValue = 'off' | 'native' | 'external' | 'bridged'
export type ExternalChatProvider = 'slack' | 'teams' | 'google_chat'

export interface WorkspaceChatMode {
  mode: ChatModeValue
  provider: ExternalChatProvider | null
  isDefault: boolean
  canManage: boolean
  installations: Array<{ provider: ExternalChatProvider; tenantName: string | null; createdAt: string }>
}

/** How many agent replies may work at once, and how busy the queue is now. */
export interface AgentCapacity {
  /** Slots a new run is admitted against right now. */
  limit: number
  /** The most this workspace may be configured to. */
  max: number
  /** What a workspace with no explicit setting gets. */
  defaultLimit: number
  /** The workspace's own setting, or null when it uses the default. */
  configured: number | null
  source: 'plan' | 'local'
  planId: string
  running: number
  parked: number
  queued: number
  canManage: boolean
}

/** Where a queued reply stands: 1 is next in line. */
export interface QueuePosition {
  position: number
  ahead: number
  running: number
  limit: number
}

/** Whether the Shogo chat UI (sidebar, channels, DMs) is available in this mode. */
export function nativeChatVisible(mode: ChatModeValue | null | undefined): boolean {
  return mode === 'native' || mode === 'bridged'
}
export type AgentStatus = 'running' | 'done' | 'error' | 'stopped'

export type Participant =
  | { type: 'user'; id: string; name: string; image: string | null; /** Your own row, in the note-to-self conversation. */ self?: boolean }
  | { type: 'agent'; projectId: string | null; name: string | null }

export interface ConversationSummary {
  id: string
  workspaceId: string
  kind: ConversationKind
  name: string | null
  slug: string | null
  topic: string | null
  lastSeq: number
  lastMessageAt: string | null
  archivedAt: string | null
  createdAt: string
  joined: boolean
  starred: boolean
  muted: boolean
  notifyLevel: string
  lastReadSeq: number
  unreadCount: number
  mentionCount: number
  participants?: Participant[]
  /** Whether the channel has a doc (the shared markdown document tab). */
  hasDoc?: boolean
  docUpdatedAt?: string | null
  /** Newest top-level message; sent for direct messages only. */
  lastMessage?: {
    preview: string
    authorId: string | null
    authorType: 'user' | 'agent' | 'bot' | 'system' | string
    createdAt: string
  }
}

export type ConversationMember =
  | { id: string; type: 'user'; userId: string; role: string; name: string; image: string | null }
  | { id: string; type: 'agent'; projectId: string | null; name: string | null; agentTrigger: string; agentKeywords: string | null; agentMuted?: boolean }

export interface ConversationDetail extends Omit<ConversationSummary, 'unreadCount' | 'mentionCount' | 'participants' | 'lastMessage'> {
  canPost: boolean
  /** Can reply in threads (true in #activity even though top-level posts are system-only). */
  canReply: boolean
  canManage: boolean
  /** This user may permanently delete the channel (older servers omit it). */
  canDelete?: boolean
  /** An agent system's manifest declares this channel, so it can't be deleted until it stops. */
  systemManaged?: boolean
  /** An old agent DM: the chat it became, so the client redirects instead of showing it (SHO-412). */
  movedToChatSessionId?: string | null
  members: ConversationMember[]
}

export interface ReactionSummary {
  emoji: string
  count: number
  userIds: string[]
}

export interface MessageAttachment {
  id: string
  name: string
  mimeType: string
  size: number
  width: number | null
  height: number | null
  url: string
  /** Voice notes only: clip length in ms, so a player can show the total up front. */
  durationMs?: number | null
  /** Voice notes only: waveform levels 0-100, space separated. */
  peaks?: string | null
  /** A small sample of the file's content, if the server could read it. Built
   *  during the upload's background extraction, so it may arrive later than the
   *  message itself (as a `message.updated`). */
  preview?: AttachmentPreview | null
}

/**
 * Mirrors `AttachmentPreview` in `apps/api/src/services/conversation-file-preview.ts`.
 * `v` is the shape version: a preview from a different version is dropped by the
 * server, and anything unrecognised here renders as no preview.
 */
export type AttachmentPreview =
  | { v: 1; kind: 'text'; lines: string[]; pages?: number }
  | { v: 1; kind: 'code'; lines: string[]; lang?: string }
  | { v: 1; kind: 'slides'; title: string; bullets: string[]; count: number }
  | { v: 1; kind: 'table'; rows: string[][]; sheet?: string; truncated: boolean }

export type ConversationFileKind = 'image' | 'document' | 'other'

/** A file shared in a conversation, as the Files pane lists it. */
export interface ConversationFile {
  id: string
  conversationId: string
  messageId: string
  threadRootId: string | null
  name: string
  mimeType: string
  kind: ConversationFileKind
  size: number
  width: number | null
  height: number | null
  uploadedBy: { id: string | null; name: string }
  createdAt: string
  url: string
}

export interface ConversationFilePage {
  files: ConversationFile[]
  nextCursor: string | null
}

/**
 * What the file viewer needs to decide how to show a file, from
 * `GET /api/conversation-files/:id/meta`. Deliberately not the capability
 * URL's response: that one redirects to storage, which is what sent people to
 * a browser tab in the first place.
 */
export interface ConversationFileMeta {
  id: string
  conversationId: string
  messageId: string | null
  name: string
  mimeType: string
  size: number
  width: number | null
  height: number | null
  durationMs: number | null
  peaks: string | null
  preview: AttachmentPreview | null
  createdAt: string
  /** Capability URL, still needed to download or to open outside the app. */
  url: string
  /** The server holds this file's text, or can extract it on demand. */
  hasText: boolean
}

/** A page of a file's text, from `GET /api/conversation-files/:id/text`. */
export interface ConversationFileText {
  fileId: string
  name: string
  mimeType: string
  /** Null when nothing could be read out of the file. */
  text: string | null
  offset: number
  totalChars: number
  nextOffset: number | null
}

export interface ChatMessage {
  id: string
  conversationId: string
  workspaceId: string
  seq: number
  threadRootId: string | null
  replyCount: number
  lastReplyAt: string | null
  alsoSentToChannel: boolean
  authorType: 'user' | 'agent' | 'bot' | 'system'
  author: { id: string; name: string; image: string | null } | null
  authorUserId: string | null
  authorAgent: { projectId: string | null; name: string; iconUrl?: string | null } | null
  text: string
  blocks: Record<string, unknown> | null
  clientMsgId: string | null
  agentSessionId: string | null
  agentStatus: AgentStatus | null
  reactions: ReactionSummary[]
  attachments: MessageAttachment[]
  pinned?: { byId: string; at: string } | null
  editedAt: string | null
  deletedAt: string | null
  createdAt: string
  /**
   * When the row last changed. Sent (SHO-260) so a device that just downloaded
   * a page can seed its delta cursor even if the page carried none.
   */
  updatedAt?: string | null
  /**
   * Where the message lives. Only the single-message fetch returns this (a
   * quote labels itself from it); list responses leave it off.
   */
  conversation?: { id: string; name: string | null; kind: ConversationKind } | null
  /** Client-only: optimistic send not yet acknowledged, or failed. */
  pending?: 'sending' | 'failed'
}

export interface SearchResponse {
  results: Array<{
    message: ChatMessage
    conversation: { id: string; kind: ConversationKind; name: string | null; slug: string | null }
  }>
  terms: string[]
  hasMore: boolean
  /** Set for semantic searches: false when the server has no embedding provider. */
  semantic?: boolean
}

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export interface AskCitation {
  n: number
  cited: boolean
  message: ChatMessage
  conversation: SearchResponse['results'][number]['conversation']
}

export interface AskResult {
  answer: string
  citations: AskCitation[]
  semantic: boolean
}

export interface UserStatus {
  emoji: string | null
  text: string | null
  expiresAt: string | null
  dnd: boolean
}

export type PresenceStatus = 'active' | 'away' | 'offline'

export interface Mentionables {
  people: Array<{ id: string; name: string; email: string; image: string | null; role: string }>
  /** `boards` is false for agents with the Boards capability off; they can't be given cards. */
  agents: Array<{ key: string; projectId: string | null; name: string; description: string | null; image: string | null; buddyLook?: BuddyLookWire | null; boards?: boolean }>
  statuses?: Record<string, UserStatus>
  groups?: UserGroup[]
}

/** An action an agent is waiting on a person to approve, across all channels. */
export interface PendingApproval {
  /** The channel message holding the card; decide through `decideApproval`. */
  messageId: string
  conversationId: string
  requestId: string
  projectId: string
  agentName: string
  toolName: string
  summary: string
  reason?: string
  expiresAt?: string
  createdAt: string
}

export interface AgentCard {
  projectId: string | null
  name: string
  iconUrl: string | null
  /** The look saved on the agent; null means the one generated from its id. */
  buddyLook?: BuddyLookWire | null
  /** The viewer may change the agent's look. */
  canEdit?: boolean
  role: string | null
  /** The model the agent runs with, already labelled by the API (`Auto`, `Claude Sonnet 4.6`). */
  model: { id: string; label: string }
  owner: { id: string; name: string } | null
  channels: Array<{ conversationId: string; kind: string; name: string | null; slug: string | null; agentTrigger: string; muted: boolean }>
}

/** A person's profile: who they are, their local time, and their status. */
export interface UserCard {
  id: string
  name: string
  email: string
  /** Email local part — the exact token search's `in:@` / `from:@` resolves. */
  handle: string
  image: string | null
  role: string
  isSelf: boolean
  timezone: string | null
  /** `HH:MM` on their clock. */
  localTime: string | null
  localTimeLabel: string | null
  status: UserStatus | null
  /** Shogo Learn level and badges; null until they start learning. */
  learn?: LearnProfileSummary | null
}

export interface UserGroup {
  id: string
  handle: string
  name: string
  description: string | null
  createdById: string
  memberIds: string[]
}

export interface CustomEmoji {
  id: string
  name: string
  url: string
  createdById: string
}

export interface LinkUnfurl {
  url: string
  title: string
  description: string | null
  image: string | null
  siteName: string | null
}

export type NotifyLevel = 'all' | 'mentions' | 'none'
export type MembershipNotifyLevel = NotifyLevel | 'default'

export interface ChatSettings {
  statusEmoji: string | null
  statusText: string | null
  statusExpiresAt: string | null
  dndUntil: string | null
  quietHours: string | null
  timezone: string | null
  notifyDefault: NotifyLevel
  keywords: string[]
  emailDigest: 'off' | 'daily'
  messageSound: MessageSound
  /** Which sound a chat message plays on web and desktop. */
  messageTone: MessageTone
  huddleSound: HuddleSound
  /** Direct messages also appear in the Activity inbox. */
  dmInActivity: boolean
  /** Unread thread replies count toward the Activity badge. */
  threadRepliesInBadge: boolean
  /** When a phone push goes out. */
  mobilePushDelay: MobilePushDelay
}

export type MobilePushDelay = 'immediate' | 'inactive' | 'inactive_5m' | 'inactive_10m'

export type MessageSound = 'default' | 'subtle' | 'off'
export type MessageTone = 'drift' | 'ember' | 'knock' | 'chirp' | 'pristine' | 'definite' | 'juntos' | 'confirmation' | 'question' | 'glass'
export type HuddleSound = 'ring' | 'chime' | 'off'

export type InboxKind = 'mention' | 'dm' | 'thread' | 'reaction' | 'reminder' | 'keyword' | 'broadcast' | 'message' | 'question'

/** A question an agent asked, across channels the viewer can read. */
export interface QuestionListItem {
  messageId: string
  conversationId: string
  threadRootId: string | null
  conversation: { id: string; kind: string; name: string | null; slug: string | null }
  agent: { projectId: string | null; name: string; iconUrl: string | null }
  question: Question
  askedAt: string
  /** For the viewer, or open to anyone. */
  mine: boolean
  canAnswer: boolean
}

export interface QuestionInbox {
  questions: QuestionListItem[]
  /** Open questions for the viewer, for the badge. */
  openCount: number
  approvals: PendingApproval[]
}

export interface InboxItem {
  id: string
  kind: InboxKind
  conversationId: string | null
  messageId: string | null
  threadRootId: string | null
  actorUserId: string | null
  title: string
  preview: string
  readAt: string | null
  createdAt: string
  conversation: { id: string; kind: ConversationKind; name: string | null; slug: string | null } | null
}

export type ConversationRef = { id: string; kind: ConversationKind; name: string | null; slug: string | null }

export interface SavedItem {
  savedAt: string
  message: ChatMessage
  conversation: ConversationRef
}

/** A thread pinned to the viewer's own sidebar (per user, synced). */
export interface ThreadPinItem {
  conversationId: string
  conversation: ConversationRef
  threadRootId: string
  /** A card thread's `KEY title`, otherwise the root's first line. */
  title: string
  replyCount: number
  lastReplyAt: string | null
  unread: boolean
  pinnedAt: string
}

export interface Draft {
  conversationId: string
  threadRootId: string | null
  text: string
  updatedAt: string
  conversation?: ConversationRef
}

export interface ScheduledMessage {
  id: string
  conversationId: string
  threadRootId: string | null
  alsoSentToChannel: boolean
  text: string
  sendAt: string
  status: 'pending' | 'sent' | 'cancelled' | 'failed'
  sentMessageId: string | null
  error: string | null
  conversation: ConversationRef | null
}

export interface Reminder {
  id: string
  text: string
  remindAt: string
  status: 'pending' | 'fired' | 'done' | 'cancelled'
  messageId: string | null
  conversationId: string | null
  firedAt: string | null
  createdAt: string
}

export interface InboxPage {
  items: InboxItem[]
  unread: number
  /** The unread items that are thread replies. */
  unreadThreads?: number
  hasMore: boolean
}

/** One team-chat message the viewer sent — the Activity panel's Sent view. */
export interface SentMessage {
  id: string
  conversationId: string
  threadRootId: string | null
  /** Sliced to a single-row preview server-side. */
  text: string
  createdAt: string
  conversation: ConversationRef | null
}

export interface SentPage {
  items: SentMessage[]
  hasMore: boolean
}

export interface MessagePage {
  messages: ChatMessage[]
  hasMore: boolean
  root?: ChatMessage
  /** Newest `updatedAt` this page knows about — the delta cursor (SHO-260). */
  cursor?: string
}

export interface CatchUpResult {
  summary: string | null
  messageCount: number
  fromSeq: number
  toSeq: number
}

/** The turn behind an agent's final message (see the API's agent-work-log). */
export interface AgentWorkLog {
  parts: Array<Record<string, unknown>>
  startedAt: number
  completedAt: number
  toolCalls: number
}

export type TeamChatEvent =
  | { type: 'ready'; workspaceId: string; userId: string }
  | { type: 'message.created'; conversationId: string; message: ChatMessage; moved?: boolean }
  | { type: 'message.updated'; conversationId: string; message: ChatMessage }
  | { type: 'reaction.changed'; conversationId: string; messageId: string; reactions: ReactionSummary[] }
  | { type: 'agent.delta'; conversationId: string; messageId: string; text: string; tool: string | null; tools?: Array<{ name: string; done: boolean }>; queue?: QueuePosition | null; waiting?: { tool: string | null } | null; summarizing?: boolean }
  | { type: 'agent.capacity'; workspaceId: string; limit: number; running: number; parked: number; queued: number }
  | { type: 'conversation.created'; conversationId: string; conversation: ConversationSummary }
  | { type: 'conversation.updated'; conversationId: string; conversation: ConversationSummary }
  | { type: 'conversation.deleted'; conversationId: string }
  | { type: 'member.joined' | 'member.left'; conversationId: string; userId?: string; userIds?: string[] }
  | { type: 'read'; conversationId: string; userId: string; seq: number; unreadCount?: number }
  | { type: 'typing'; conversationId: string; threadRootId: string | null; userId: string; name: string }
  | { type: 'presence'; userId: string; status: PresenceStatus }  | { type: 'huddle.presence'; userId: string; inHuddle: boolean }

  | {
      type: 'notification'
      conversationId: string | null
      messageId: string | null
      threadRootId: string | null
      reason: 'dm' | 'mention' | 'keyword' | 'broadcast' | 'thread' | 'message' | 'reminder'
      title: string
      body: string
    }
  | { type: 'settings.changed'; settings: ChatSettings }
  | { type: 'status.changed'; userId: string; status: UserStatus | null }
  | { type: 'inbox.created'; item: InboxItem }
  | { type: 'inbox.read'; unread: number; unreadThreads?: number; threadRootId?: string }
  | { type: 'saved.changed'; messageId: string; saved: boolean }
  | { type: 'thread_pin.changed'; threadRootId: string; pinned: boolean; pin: ThreadPinItem | null }
  | { type: 'draft.changed'; draft: Draft }
  | { type: 'scheduled.failed'; id: string; error: string | null }
  | { type: 'groups.changed' }
  | { type: 'agent.updated'; projectId: string | null }
  | { type: 'emoji.changed' }
  | { type: 'board.changed'; boardId: string; conversationId?: string; action: string; itemId?: string }
  | { type: 'huddle.updated'; conversationId: string; huddle: Huddle | null }
  | {
      type: 'huddle.ring'
      conversationId: string
      conversationKind: ConversationKind
      huddleId: string
      from: { userId: string; name: string; image: string | null }
      /** Someone rang you into a huddle already under way (as opposed to a call starting in your DM). */
      invite?: boolean
      /** The channel the invitation is for, when it isn't a DM. */
      conversationName?: string | null
    }
  | { type: 'huddle.declined'; conversationId: string; huddleId: string; userId: string; name: string }
  | { type: 'huddle.notes'; conversationId: string; huddleId: string; enabled: boolean; changedById: string; name: string }
  | { type: 'huddle.knock'; conversationId: string; huddleId: string; request: { id: string; name: string; guest: boolean } }
  | {
      type: 'doc.updated'
      conversationId: string
      version: number
      title: string
      locked: boolean
      updatedBy: DocAuthor | null
    }
  /**
   * A chat's turn started or ended somewhere else — another window, another
   * device, or the server itself (SHO-299). Carries no message text; a panel
   * showing that chat uses it to attach to the live turn or repaint history.
   */
  | { type: 'chat-session.turn'; chatSessionId: string; turnId: string; state: 'started' | 'ended' }

export interface DocAuthor {
  type: 'user' | 'agent'
  id: string | null
  name: string
}

/** A channel's shared markdown document. */
export interface ChannelDoc {
  id: string
  conversationId: string
  title: string
  content: string
  version: number
  locked: boolean
  /** How full the doc is; the doc is injected into every agent's prompt, so full is expensive. */
  budget?: DocBudget
  updatedBy: DocAuthor | null
  createdAt: string
  updatedAt: string
}

export type DocBudgetLevel = 'ok' | 'warn' | 'critical'

export interface DocBudget {
  chars: number
  limit: number
  /** Percent used, one decimal. */
  pct: number
  level: DocBudgetLevel
}

/** A section archived out of a channel doc. `content` is only on a single-archive read. */
export interface ChannelDocArchive {
  id: string
  conversationId: string
  title: string
  heading: string
  chars: number
  content?: string
  archivedBy: DocAuthor | null
  createdAt: string
}

export interface ChannelDocState {
  doc: ChannelDoc | null
  canEdit: boolean
  canManage: boolean
}

export interface ChannelDocRevision {
  id: string
  version: number
  title: string
  content: string
  updatedBy: DocAuthor | null
  createdAt: string
  updatedAt: string
}

/** Thrown by `saveDoc` when someone else saved first; `current` is the doc as it is now. */
export class DocConflictError extends Error {
  constructor(public current: ChannelDoc | null) {
    super('This doc was changed by someone else')
    this.name = 'DocConflictError'
  }
}

function asDocConflict(err: unknown): DocConflictError | null {
  const e = err as { status?: number; details?: { error?: { code?: string; doc?: ChannelDoc | null } } }
  if (e?.status !== 409 || e.details?.error?.code !== 'doc_conflict') return null
  return new DocConflictError(e.details.error.doc ?? null)
}

export interface HuddleParticipant {
  userId: string
  name: string
  image: string | null
  joinedAt: string
  /** An outside guest let in through the huddle link. */
  guest?: boolean
}

/** Someone rung into the huddle who hasn't joined yet. */
export interface HuddleInvitee {
  userId: string
  name: string
  image: string | null
  status: 'ringing' | 'declined' | 'missed'
  invitedById: string
}

/** Someone knocking to be let into the huddle: everyone in the call sees Admit and Deny. */
export interface HuddleJoinRequest {
  id: string
  /** Set for a workspace member without access to the conversation; null for an outside guest. */
  userId: string | null
  name: string
  image: string | null
  guest: boolean
  createdAt: string
}

/** A live audio call in a conversation. */
export interface Huddle {
  id: string
  conversationId: string
  workspaceId: string
  startedById: string
  startedAt: string
  /** The "started a huddle" message: chat during the call is posted as replies to it. */
  messageId?: string | null
  participants: HuddleParticipant[]
  /** People rung in who haven't joined: "Ringing…" tiles. */
  invited: HuddleInvitee[]
  /**
   * Everyone the call's chat is shared with (people who have been in the call
   * or were invited, and the members of a DM it started in). Only grows; when
   * it changes, ask for your chat again with `huddleChat`.
   */
  chatMembers?: string[]
  /** People knocking through the huddle link. */
  requests?: HuddleJoinRequest[]
  /** Notes: a speaker-labelled transcript, and an auto summary posted when the call ends. */
  notes?: {
    enabled: boolean
    /**
     * Why the LiveKit fallback can't cover a track no device is transcribing
     * (an all-native call, or a coverer who left). Null when it can.
     */
    unavailableReason?: string | null
  }
}

/** Audio-socket ticket that transcribes one person in a huddle. */
export interface HuddleNotesTicket {
  ticket: string
  path: string
  backend: string
  expiresInMs: number
}

/** One line of a huddle transcript, labelled with who said it. */
export interface HuddleNotesSegment {
  start: number
  end: number
  text: string
  speaker?: string
}

/** A finished huddle's notes, as `GET /api/huddles/:id/notes` returns them. */
export interface HuddleNotesDetail {
  huddleId: string
  meeting: {
    id: string
    title: string | null
    duration: number | null
    status: string
    createdAt: string
    workspaceId?: string
    enhanceStatus?: string
    enhancedNotes?: string | null
    [key: string]: unknown
  }
  transcript: { text: string; segments: HuddleNotesSegment[]; language?: string }
  actionItems: Array<{ text: string; owner?: string; done: boolean }>
}

/** Where one person chats during a call. */
export interface HuddleChatTarget {
  conversationId: string
  kind: string
  /** The huddle's start message when the chat is its thread; null for a plain group conversation. */
  threadRootId: string | null
  members: string[]
  /** Not the conversation the call started in: a person added to the call moved the chat to a matching group. */
  moved: boolean
}

/** The shareable huddle link. */
export interface HuddleLink {
  token: string
  /** App path that opens the join page. */
  path: string
}

/** What a huddle link shows before anyone asks to join. */
export interface HuddleLinkInfo {
  enabled?: boolean
  live: boolean
  startedBy?: string | null
  participantCount?: number
  /** `member` can join directly; `knock` has to ask to be let in. */
  access?: 'member' | 'knock'
  /** You are signed in; otherwise you join as a guest with just a name. */
  signedIn?: boolean
  conversationId?: string
  workspaceId?: string
  label?: string | null
}

export interface HuddleKnock {
  requestId: string | null
  status: 'waiting' | 'admitted'
  guest: boolean
  conversationId?: string
  workspaceId?: string
}

export type HuddleRequestStatus = 'waiting' | 'admitted' | 'denied' | 'expired' | 'ended'

export interface HuddleRequestResult {
  status: HuddleRequestStatus
  /** Guests get a LiveKit token the moment they are let in. */
  token?: string
  url?: string
  guestId?: string
  conversationId?: string
  workspaceId?: string
}

/** A poll block on a huddle-thread message. */
export interface PollBlock {
  question: string
  options: Array<{ id: string; text: string }>
  multiple: boolean
  closed: boolean
  tally: Record<string, number>
  voters: Record<string, string[]>
}

/** A Q&A block on a huddle-thread message. */
export interface QuestionBlock {
  answered: boolean
  upvotes: number
  upvoters: string[]
}

/** A live huddle as the workspace list returns it. */
export interface ActiveHuddle extends Huddle {
  conversationKind: ConversationKind
  /** Started in a DM moments ago without you, so it should still be ringing here. */
  ringing: boolean
  /** Set when the ring is an invitation to a huddle already under way. */
  invite?: { from: { userId: string; name: string; image: string | null }; conversationName: string | null; at: string }
}

export interface HuddleJoin {
  huddle: Huddle
  /** LiveKit access token for the huddle's room. */
  token: string
  /** LiveKit server URL (`wss://`). */
  url: string
}

export const mentionToken = {
  user: (id: string) => `<@u:${id}>`,
  agent: (projectId: string | null) => (projectId ? `<@a:p:${projectId}>` : '<@a:ws>'),
}

export function conversationTitle(c: Pick<ConversationSummary, 'kind' | 'name' | 'participants'>): string {
  if (c.kind === 'dm' || c.kind === 'group_dm') {
    const names = (c.participants ?? [])
      .map((p) => {
        const name = p.name ?? 'Agent'
        // A note-to-self lists you, so say which row is you.
        return p.type === 'user' && p.self ? `${name} (you)` : name
      })
      .filter(Boolean)
    return names.length ? names.join(', ') : 'Direct message'
  }
  return c.name ?? 'channel'
}

export function isAgentDm(c: Pick<ConversationSummary, 'kind' | 'participants'>): boolean {
  return c.kind === 'dm' && (c.participants ?? []).some((p) => p.type === 'agent')
}

/** The note-to-self conversation: a direct message whose only member is you. */
export function isSelfDm(c: Pick<ConversationSummary, 'kind' | 'participants'>): boolean {
  return c.kind === 'dm' && (c.participants ?? []).some((p) => p.type === 'user' && p.self === true)
}

/**
 * A lazily-resolved client, so team chat is routed like the rest of the app.
 *
 * The domain client is the SDK interceptor's insert point (Remote Control).
 * Resolving it per call rather than once matters — many callers build an api at
 * module scope, before the domain provider has mounted, and a client captured
 * then would never see the interceptor.
 */
function teamChatHttp() {
  return getSDKHttpClient() ?? createHttpClient()
}

export function teamChatApi() {
  // Forward each call to whichever client exists when it is made (see
  // `teamChatHttp` above). Inheriting the client's methods through a proxy keeps
  // every existing `api.get(...)` / `api.patch(...)` call site untouched.
  const http = new Proxy({} as HttpClient, {
    get(_target, prop) {
      const client = teamChatHttp() as unknown as Record<string | symbol, unknown>
      const value = client[prop]
      return typeof value === 'function' ? value.bind(client) : value
    },
  })
  const ws = (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}`
  const conv = (id: string) => `/api/conversations/${encodeURIComponent(id)}`
  const msg = (id: string) => `/api/conversation-messages/${encodeURIComponent(id)}`
  const file = (id: string) => `/api/conversation-files/${encodeURIComponent(id)}`
  return {
    async list(workspaceId: string): Promise<ConversationSummary[]> {
      // The sidebar and the `#channel` directory both ask for this on mount; at
      // 6× CPU the second lands before the first answers, so share one request
      // instead of two (SHO-705). Sequential re-mounts still refetch — the hooks
      // read `listCache` first.
      return sharedRead(`conv-list:${workspaceId}`, async () =>
        (await http.get<{ conversations: ConversationSummary[] }>(`${ws(workspaceId)}/conversations`)).data
          .conversations ?? [],
      )
    },
    /**
     * Reconnect/foreground catch-up: the conversations that changed since the
     * last full list, plus the server's clock so the next call has its cursor.
     * Merged into what the client already has instead of re-downloading 150 rows.
     */
    async listSince(
      workspaceId: string,
      since: string,
    ): Promise<{ conversations: ConversationSummary[]; syncedAt: string | null }> {
      const data = (
        await http.get<{ conversations?: ConversationSummary[]; syncedAt?: string }>(
          `${ws(workspaceId)}/conversations?since=${encodeURIComponent(since)}`,
        )
      ).data
      return { conversations: data.conversations ?? [], syncedAt: data.syncedAt ?? null }
    },
    async createChannel(workspaceId: string, input: { name: string; kind: 'public' | 'private'; topic?: string }) {
      return (await http.post<{ conversation: ConversationSummary }>(`${ws(workspaceId)}/conversations`, input)).data
        .conversation
    },
    async openDm(workspaceId: string, userIds: string[]) {
      return (await http.post<{ conversation: ConversationSummary }>(`${ws(workspaceId)}/dms`, { userIds })).data
        .conversation
    },
    /**
     * The person's chat with an agent: a project chat for a project agent, a
     * workspace chat for the workspace agent. Finds or creates it (SHO-412).
     */
    async openAgentChat(workspaceId: string, projectId: string | null) {
      return (
        await http.post<{ chatSessionId: string; projectId: string | null }>(`${ws(workspaceId)}/agent-chat`, { projectId })
      ).data
    },
    /** The note-to-self conversation. Same endpoint: you are the only member. */
    async openSelfDm(workspaceId: string, userId: string) {
      return (await http.post<{ conversation: ConversationSummary }>(`${ws(workspaceId)}/dms`, { userIds: [userId] })).data
        .conversation
    },
    async search(
      workspaceId: string,
      q: string,
      opts: { offset?: number; sort?: 'relevance' | 'recent'; mode?: 'keyword' | 'semantic' } = {},
    ): Promise<SearchResponse> {
      const params = new URLSearchParams({ q, offset: String(opts.offset ?? 0), sort: opts.sort ?? 'relevance', tz: localTimeZone() })
      if (opts.mode === 'semantic') params.set('mode', 'semantic')
      return (await http.get<SearchResponse>(`${ws(workspaceId)}/conversations/search?${params}`)).data
    },
    async ask(workspaceId: string, question: string): Promise<AskResult> {
      return (await http.post<AskResult>(`${ws(workspaceId)}/conversations/ask`, { question })).data
    },
    async chatMode(workspaceId: string): Promise<WorkspaceChatMode> {
      return (await http.get<WorkspaceChatMode>(`${ws(workspaceId)}/chat-mode`)).data
    },
    async setChatMode(workspaceId: string, input: { mode: ChatModeValue; provider?: ExternalChatProvider | null }): Promise<WorkspaceChatMode> {
      return (await http.patch<WorkspaceChatMode>(`${ws(workspaceId)}/chat-mode`, input)).data
    },
    /** How many agents may work at once here, and how many are running or queued. */
    async agentCapacity(workspaceId: string): Promise<AgentCapacity> {
      return (await http.get<AgentCapacity>(`${ws(workspaceId)}/agent-capacity`)).data
    },
    async setAgentCapacity(workspaceId: string, agentReplyConcurrency: number | null): Promise<AgentCapacity> {
      return (await http.put<AgentCapacity>(`${ws(workspaceId)}/agent-capacity`, { agentReplyConcurrency })).data
    },
    async chatConnectCode(workspaceId: string, provider: ExternalChatProvider): Promise<{ code: string; command: string; expiresAt: string }> {
      return (await http.post<{ code: string; command: string; expiresAt: string }>(
        `${ws(workspaceId)}/chat-installations/${provider}/connect-code`,
        {},
      )).data
    },
    async disconnectChatProvider(workspaceId: string, provider: ExternalChatProvider): Promise<void> {
      await http.delete(`${ws(workspaceId)}/chat-installations/${provider}`)
    },
    async chatSettings(workspaceId: string): Promise<ChatSettings> {
      // Five components mount `useChatSettings` on a chat screen; share the one
      // in-flight read (SHO-705). `settings.changed` and `updateChatSettings`
      // keep the store current afterwards.
      return sharedRead(`chat-settings:${workspaceId}`, async () =>
        (await http.get<{ settings: ChatSettings }>(`${ws(workspaceId)}/chat-settings`)).data.settings,
      )
    },
    async updateChatSettings(workspaceId: string, patch: Partial<ChatSettings>): Promise<ChatSettings> {
      return (await http.patch<{ settings: ChatSettings }>(`${ws(workspaceId)}/chat-settings`, patch)).data.settings
    },
    async inbox(workspaceId: string, opts: { unreadOnly?: boolean; before?: string; beforeId?: string; limit?: number } = {}): Promise<InboxPage> {
      const q = new URLSearchParams()
      if (opts.unreadOnly) q.set('filter', 'unread')
      if (opts.before) q.set('before', opts.before)
      if (opts.beforeId) q.set('beforeId', opts.beforeId)
      if (opts.limit) q.set('limit', String(opts.limit))
      return (await http.get<InboxPage>(`${ws(workspaceId)}/inbox?${q}`)).data
    },
    async sentMessages(
      workspaceId: string,
      opts: { before?: string; beforeId?: string; limit?: number } = {},
    ): Promise<SentPage> {
      const q = new URLSearchParams()
      if (opts.before) q.set('before', opts.before)
      if (opts.beforeId) q.set('beforeId', opts.beforeId)
      if (opts.limit) q.set('limit', String(opts.limit))
      return (await http.get<SentPage>(`${ws(workspaceId)}/sent-messages?${q}`)).data
    },
    async markInboxRead(
      workspaceId: string,
      input: { ids?: string[]; all?: boolean; conversationId?: string; threadRootId?: string; unread?: boolean },
    ): Promise<number> {
      return (await http.post<{ updated: number }>(`${ws(workspaceId)}/inbox/read`, input)).data.updated
    },
    async pin(messageId: string, on: boolean): Promise<ChatMessage> {
      return (await http.post<{ message: ChatMessage }>(`${msg(messageId)}/pin`, { on })).data.message
    },
    async pins(conversationId: string): Promise<ChatMessage[]> {
      return (await http.get<{ messages: ChatMessage[] }>(`${conv(conversationId)}/pins`)).data.messages ?? []
    },
    async getDoc(conversationId: string): Promise<ChannelDocState> {
      return (await http.get<ChannelDocState>(`${conv(conversationId)}/doc`)).data
    },
    async saveDoc(conversationId: string, input: { title: string; content: string; baseVersion: number }): Promise<ChannelDoc> {
      try {
        return (await http.request<{ doc: ChannelDoc }>(`${conv(conversationId)}/doc`, { method: 'PUT', body: input })).data.doc
      } catch (err) {
        throw asDocConflict(err) ?? err
      }
    },
    async listDocRevisions(conversationId: string): Promise<ChannelDocRevision[]> {
      return (await http.get<{ revisions: ChannelDocRevision[] }>(`${conv(conversationId)}/doc/revisions`)).data.revisions ?? []
    },
    async restoreDocRevision(conversationId: string, revisionId: string, baseVersion: number): Promise<ChannelDoc> {
      try {
        return (await http.post<{ doc: ChannelDoc }>(
          `${conv(conversationId)}/doc/revisions/${encodeURIComponent(revisionId)}/restore`,
          { baseVersion },
        )).data.doc
      } catch (err) {
        throw asDocConflict(err) ?? err
      }
    },
    async lockDoc(conversationId: string, locked: boolean): Promise<ChannelDoc> {
      return (await http.post<{ doc: ChannelDoc }>(`${conv(conversationId)}/doc/lock`, { locked })).data.doc
    },
    async listDocArchives(conversationId: string): Promise<ChannelDocArchive[]> {
      return (await http.get<{ archives: ChannelDocArchive[] }>(`${conv(conversationId)}/doc/archives`)).data.archives ?? []
    },
    async getDocArchive(conversationId: string, archiveId: string): Promise<ChannelDocArchive> {
      return (await http.get<{ archive: ChannelDocArchive }>(
        `${conv(conversationId)}/doc/archives/${encodeURIComponent(archiveId)}`,
      )).data.archive
    },
    async archiveDocSection(
      conversationId: string,
      section: string,
      baseVersion: number,
    ): Promise<{ doc: ChannelDoc; archive: ChannelDocArchive }> {
      try {
        return (await http.post<{ doc: ChannelDoc; archive: ChannelDocArchive }>(
          `${conv(conversationId)}/doc/archives`,
          { section, baseVersion },
        )).data
      } catch (err) {
        throw asDocConflict(err) ?? err
      }
    },
    async restoreDocArchive(conversationId: string, archiveId: string, baseVersion: number): Promise<ChannelDoc> {
      try {
        return (await http.post<{ doc: ChannelDoc }>(
          `${conv(conversationId)}/doc/archives/${encodeURIComponent(archiveId)}/restore`,
          { baseVersion },
        )).data.doc
      } catch (err) {
        throw asDocConflict(err) ?? err
      }
    },
    async save(messageId: string, on: boolean) {
      await http.post(`${msg(messageId)}/save`, { on })
    },
    async saved(workspaceId: string): Promise<SavedItem[]> {
      // The saved feed, the Later badge and the Later panel each ask on mount;
      // share the one in-flight request (SHO-705). `saved.changed` keeps the
      // stores current afterwards.
      return sharedRead(`saved:${workspaceId}`, async () =>
        (await http.get<{ items: SavedItem[] }>(`${ws(workspaceId)}/saved`)).data.items ?? [],
      )
    },
    async threadPin(messageId: string, on: boolean): Promise<{ pinned: boolean; threadRootId: string; pin: ThreadPinItem | null }> {
      return (await http.post<{ pinned: boolean; threadRootId: string; pin: ThreadPinItem | null }>(`${msg(messageId)}/thread-pin`, { on })).data
    },
    async threadPins(workspaceId: string): Promise<ThreadPinItem[]> {
      return (await http.get<{ items: ThreadPinItem[] }>(`${ws(workspaceId)}/thread-pins`)).data.items ?? []
    },
    async drafts(workspaceId: string): Promise<Draft[]> {
      return (await http.get<{ drafts: Draft[] }>(`${ws(workspaceId)}/drafts`)).data.drafts ?? []
    },
    async putDraft(conversationId: string, text: string, threadRootId?: string | null): Promise<Draft> {
      return (await http.post<{ draft: Draft }>(`${conv(conversationId)}/draft`, { text, threadRootId: threadRootId ?? null })).data.draft
    },
    async scheduled(workspaceId: string): Promise<ScheduledMessage[]> {
      return (await http.get<{ scheduled: ScheduledMessage[] }>(`${ws(workspaceId)}/scheduled`)).data.scheduled ?? []
    },
    async schedule(
      conversationId: string,
      input: { text: string; sendAt: string; threadRootId?: string | null; alsoSentToChannel?: boolean },
    ): Promise<ScheduledMessage> {
      return (await http.post<{ scheduled: ScheduledMessage }>(`${conv(conversationId)}/scheduled`, input)).data.scheduled
    },
    async updateScheduled(id: string, patch: { text?: string; sendAt?: string }): Promise<ScheduledMessage> {
      return (await http.patch<{ scheduled: ScheduledMessage }>(`/api/scheduled-messages/${encodeURIComponent(id)}`, patch)).data.scheduled
    },
    async cancelScheduled(id: string) {
      await http.delete(`/api/scheduled-messages/${encodeURIComponent(id)}`)
    },
    async reminders(workspaceId: string): Promise<Reminder[]> {
      return (await http.get<{ reminders: Reminder[] }>(`${ws(workspaceId)}/reminders`)).data.reminders ?? []
    },
    async createReminder(
      workspaceId: string,
      input: { command?: string; text?: string; remindAt?: string; messageId?: string },
    ): Promise<Reminder> {
      return (await http.post<{ reminder: Reminder }>(`${ws(workspaceId)}/reminders`, input)).data.reminder
    },
    async updateReminder(id: string, patch: { status?: 'done' | 'cancelled'; remindAt?: string }): Promise<Reminder> {
      return (await http.patch<{ reminder: Reminder }>(`/api/reminders/${encodeURIComponent(id)}`, patch)).data.reminder
    },
    async groups(workspaceId: string): Promise<UserGroup[]> {
      return (await http.get<{ groups: UserGroup[] }>(`${ws(workspaceId)}/user-groups`)).data.groups ?? []
    },
    async createGroup(workspaceId: string, input: { handle: string; name?: string; description?: string; memberIds?: string[] }) {
      return (await http.post<{ group: UserGroup }>(`${ws(workspaceId)}/user-groups`, input)).data.group
    },
    async updateGroup(id: string, patch: { handle?: string; name?: string; description?: string | null; memberIds?: string[] }) {
      return (await http.patch<{ group: UserGroup }>(`/api/user-groups/${encodeURIComponent(id)}`, patch)).data.group
    },
    async deleteGroup(id: string) {
      await http.delete(`/api/user-groups/${encodeURIComponent(id)}`)
    },
    async emoji(workspaceId: string): Promise<CustomEmoji[]> {
      // Two mounts ask for the workspace's emoji in the same boot; share the
      // in-flight request (SHO-705). `emoji.changed` reloads it.
      return sharedRead(`emoji:${workspaceId}`, async () =>
        (await http.get<{ emoji: CustomEmoji[] }>(`${ws(workspaceId)}/emoji`)).data.emoji ?? [],
      )
    },
    async uploadEmoji(workspaceId: string, name: string, file: File | UploadPart): Promise<CustomEmoji> {
      const form = new FormData()
      form.append('name', name)
      form.append('file', file as any)
      const res = await fetch(`${API_URL}${ws(workspaceId)}/emoji`, {
        method: 'POST',
        body: form,
        credentials: Platform.OS === 'web' ? 'include' : 'omit',
        headers: nativeCookieHeader(),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        throw new Error(body?.error?.message ?? `Upload failed (${res.status})`)
      }
      return (await res.json()).emoji
    },
    async deleteEmoji(id: string) {
      await http.delete(`/api/custom-emoji/${encodeURIComponent(id)}`)
    },
    async agentCard(workspaceId: string, projectId: string | null): Promise<AgentCard> {
      const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''
      return (await http.get<{ card: AgentCard }>(`${ws(workspaceId)}/agent-card${qs}`)).data.card
    },
    async userCard(workspaceId: string, userId: string): Promise<UserCard> {
      return (await http.get<{ card: UserCard }>(`${ws(workspaceId)}/user-card?userId=${encodeURIComponent(userId)}`)).data.card
    },
    /** Save an agent's buddy preset; `null` goes back to the preset generated from its id. */
    async setAgentBuddyLook(workspaceId: string, projectId: string | null, preset: BuddyPresetId | null): Promise<BuddyLookWire | null> {
      const key = projectId ?? 'ws'
      const res = await http.request<{ buddyLook: BuddyLookWire | null }>(`${ws(workspaceId)}/agents/${encodeURIComponent(key)}/buddy`, { method: 'PUT', body: { look: preset === null ? null : { preset } } })
      return res.data.buddyLook
    },
    async mentionables(workspaceId: string): Promise<Mentionables> {
      return (await http.get<Mentionables>(`${ws(workspaceId)}/mentionables`)).data
    },
    /** Approvals agents are waiting on that this person can answer, newest first. */
    async pendingApprovals(workspaceId: string): Promise<PendingApproval[]> {
      return (await http.get<{ approvals: PendingApproval[] }>(`${ws(workspaceId)}/approvals/pending`)).data.approvals
    },
    /**
     * Batched: ~400 ids would push the URL past the server's header limit.
     * `huddle` is the subset of these ids currently in a huddle.
     */
    async presence(workspaceId: string, userIds: string[]): Promise<{ presence: Record<string, PresenceStatus>; huddle: string[] }> {
      const out: Record<string, PresenceStatus> = {}
      const huddle = new Set<string>()
      for (let i = 0; i < userIds.length; i += 200) {
        const ids = userIds.slice(i, i + 200).map(encodeURIComponent).join(',')
        const res = (await http.get<{ presence: Record<string, PresenceStatus>; huddle?: string[] }>(`${ws(workspaceId)}/presence?userIds=${ids}`)).data
        Object.assign(out, res.presence)
        for (const id of res.huddle ?? []) huddle.add(id)
      }
      return { presence: out, huddle: [...huddle] }
    },
    async get(id: string): Promise<ConversationDetail> {
      return (await http.get<{ conversation: ConversationDetail }>(conv(id))).data.conversation
    },
    async update(id: string, patch: { name?: string; topic?: string | null; archived?: boolean }) {
      return (await http.patch<{ conversation: ConversationDetail }>(conv(id), patch)).data.conversation
    },
    /** Permanently delete a channel with all its messages and files. */
    async delete(id: string) {
      await http.delete(conv(id))
    },
    async join(id: string) {
      await http.post(`${conv(id)}/join`, {})
    },
    async leave(id: string) {
      await http.post(`${conv(id)}/leave`, {})
    },
    async addMembers(id: string, userIds: string[]) {
      await http.post(`${conv(id)}/members`, { userIds })
    },
    async addAgent(id: string, input: { projectId: string | null; trigger?: 'mention' | 'all' | 'keyword' | 'auto'; keywords?: string }) {
      await http.post(`${conv(id)}/agents`, input)
    },
    async setAgentMuted(id: string, projectId: string | null, muted: boolean) {
      await http.patch(`${conv(id)}/agents`, { projectId, muted })
    },
    async removeMember(id: string, memberId: string) {
      await http.delete(`${conv(id)}/members/${encodeURIComponent(memberId)}`)
    },
    async updateMembership(id: string, patch: { starred?: boolean; muted?: boolean; notifyLevel?: MembershipNotifyLevel }) {
      await http.patch(`${conv(id)}/membership`, patch)
    },
    async messages(
      id: string,
      opts: {
        beforeSeq?: number
        afterSeq?: number
        threadRootId?: string
        limit?: number
        /** Delta read: only rows whose `updatedAt` moved since this instant (SHO-260). */
        changedSince?: string
        /**
         * One member's messages — top-level posts and thread replies — newest
         * first (SHO-419). `agent:ws` is the workspace agent.
         */
        from?: string
      } = {},
    ): Promise<MessagePage> {
      const q = new URLSearchParams()
      if (opts.beforeSeq) q.set('beforeSeq', String(opts.beforeSeq))
      if (opts.afterSeq !== undefined) q.set('afterSeq', String(opts.afterSeq))
      if (opts.threadRootId) q.set('threadRootId', opts.threadRootId)
      if (opts.limit) q.set('limit', String(opts.limit))
      if (opts.changedSince) q.set('changedSince', opts.changedSince)
      if (opts.from) q.set('from', opts.from)
      return (await http.get<MessagePage>(`${conv(id)}/messages?${q}`)).data
    },
    async post(
      id: string,
      input: { text: string; threadRootId?: string | null; alsoSentToChannel?: boolean; clientMsgId: string; attachmentIds?: string[]; linkPreviewsOff?: string[] },
    ): Promise<ChatMessage> {
      return (await http.post<{ message: ChatMessage }>(`${conv(id)}/messages`, input)).data.message
    },
    /** Files shared in a conversation, newest first. */
    async files(
      id: string,
      opts: { q?: string; kind?: ConversationFileKind; cursor?: string; limit?: number } = {},
    ): Promise<ConversationFilePage> {
      const q = new URLSearchParams()
      if (opts.q) q.set('q', opts.q)
      if (opts.kind) q.set('kind', opts.kind)
      if (opts.cursor) q.set('cursor', opts.cursor)
      if (opts.limit) q.set('limit', String(opts.limit))
      return (await http.get<ConversationFilePage>(`${conv(id)}/files?${q}`)).data
    },
    async markRead(id: string, seq?: number, opts?: { advance?: boolean }): Promise<{ lastReadSeq: number; unreadCount?: number }> {
      const body: Record<string, unknown> = {}
      if (seq !== undefined) body.seq = seq
      if (opts?.advance) body.advance = true
      return (await http.post<{ lastReadSeq: number; unreadCount?: number }>(`${conv(id)}/read`, body)).data
    },
    async message(messageId: string): Promise<ChatMessage> {
      return (await http.get<{ message: ChatMessage }>(msg(messageId))).data.message
    },
    /**
     * Several messages in one request (quote cards). A message the viewer may
     * not read is only listed in `missing`, the same neutral answer as a 404.
     */
    async messagesById(messageIds: string[]): Promise<{ messages: ChatMessage[]; missing: string[] }> {
      const q = new URLSearchParams({ ids: messageIds.join(',') })
      return (await http.get<{ messages: ChatMessage[]; missing: string[] }>(`/api/conversation-messages?${q}`)).data
    },
    /** What a file is, for the viewer. Never redirects to storage. */
    async fileMeta(
      attachmentId: string,
    ): Promise<{ file: ConversationFileMeta; conversation: { id: string; name: string | null; kind: string } }> {
      return (
        await http.get<{ file: ConversationFileMeta; conversation: { id: string; name: string | null; kind: string } }>(
          `${file(attachmentId)}/meta`,
        )
      ).data
    },
    /**
     * A page of a file's text, extracted server-side when needed.
     *
     * `raw` returns the body as written (blank lines and indentation intact)
     * instead of the tidied search text — what a markdown renderer needs.
     */
    async fileText(
      attachmentId: string,
      opts: { offset?: number; limit?: number; raw?: boolean } = {},
    ): Promise<ConversationFileText> {
      const q = new URLSearchParams()
      if (opts.offset !== undefined) q.set('offset', String(opts.offset))
      if (opts.limit !== undefined) q.set('limit', String(opts.limit))
      if (opts.raw) q.set('raw', '1')
      const suffix = q.toString() ? `?${q}` : ''
      return (await http.get<ConversationFileText>(`${file(attachmentId)}/text${suffix}`)).data
    },
    async catchUp(id: string): Promise<CatchUpResult> {
      return (await http.post<CatchUpResult>(`${conv(id)}/catch-up`, {})).data
    },
    async edit(messageId: string, text: string): Promise<ChatMessage> {
      return (await http.patch<{ message: ChatMessage }>(msg(messageId), { text })).data.message
    },
    async remove(messageId: string) {
      await http.delete(msg(messageId))
    },
    async react(messageId: string, emoji: string, on?: boolean) {
      return (await http.post<{ reactions: ReactionSummary[] }>(`${msg(messageId)}/reactions`, { emoji, on })).data.reactions
    },
    async stopAgent(messageId: string) {
      await http.post(`${msg(messageId)}/stop`, {})
    },
    /**
     * Start a queued team-chat message now: it goes to the front of the queue
     * and the reply in front of it is stopped, the same as the chat queue's
     * Send now. A wake that already ran throws, so the row can say why.
     */
    async sendWakeNow(wakeId: string) {
      await http.post(`/api/agent-wakes/${encodeURIComponent(wakeId)}/send-now`, {})
    },
    /** Take a queued team-chat message off the queue. It never runs. */
    async removeWake(wakeId: string) {
      await http.delete(`/api/agent-wakes/${encodeURIComponent(wakeId)}`)
    },
    /** What an agent did before its final message: its turn's parts, trimmed for the channel. */
    async workLog(messageId: string): Promise<AgentWorkLog> {
      return (await http.get<AgentWorkLog>(`${msg(messageId)}/work`)).data
    },
    /** Approve or deny an action an agent is waiting on. The first answer wins; later ones throw. */
    async decideApproval(messageId: string, decision: 'approve' | 'deny'): Promise<ChatMessage> {
      return (await http.post<{ message: ChatMessage }>(`${msg(messageId)}/approval`, { decision })).data.message
    },
    /** Agent questions the viewer can see, plus approvals waiting on them. */
    async questions(workspaceId: string, opts: { status?: 'open' | 'answered' | 'all'; scope?: 'mine' | 'all' } = {}): Promise<QuestionInbox> {
      const q = new URLSearchParams()
      if (opts.status) q.set('status', opts.status)
      if (opts.scope) q.set('scope', opts.scope)
      return (await http.get<QuestionInbox>(`${ws(workspaceId)}/questions?${q}`)).data
    },
    /**
     * Answer an agent's question. The first answer wins; later ones throw. The
     * person's answers on a card go to its thread together: `relay` is `held`
     * while they still have questions open there, and `reply` is null then.
     */
    async answerQuestion(messageId: string, questionId: string, input: { answer?: string; secret?: string }): Promise<{ message: ChatMessage; question: Question; relay: 'sent' | 'held'; reply: ChatMessage | null }> {
      return (await http.post<{ message: ChatMessage; question: Question; relay: 'sent' | 'held'; reply: ChatMessage | null }>(`${msg(messageId)}/questions/${encodeURIComponent(questionId)}/answer`, input)).data
    },
    async dismissQuestion(messageId: string, questionId: string): Promise<{ message: ChatMessage; question: Question }> {
      return (await http.post<{ message: ChatMessage; question: Question }>(`${msg(messageId)}/questions/${encodeURIComponent(questionId)}/dismiss`, {})).data
    },
    async huddles(workspaceId: string): Promise<{ enabled: boolean; huddles: ActiveHuddle[] }> {
      // The huddle banner and the incoming-call ringer both fetch on mount and
      // on every reconnect; share the one in-flight read (SHO-705).
      return sharedRead(`huddles:${workspaceId}`, async () =>
        (await http.get<{ enabled: boolean; huddles: ActiveHuddle[] }>(`${ws(workspaceId)}/huddles`)).data,
      )
    },
    async joinHuddle(id: string): Promise<HuddleJoin> {
      return (await http.post<HuddleJoin>(`${conv(id)}/huddle/join`, {})).data
    },
    async leaveHuddle(id: string): Promise<Huddle | null> {
      return (await http.post<{ huddle: Huddle | null }>(`${conv(id)}/huddle/leave`, {})).data.huddle
    },
    async declineHuddle(id: string): Promise<Huddle | null> {
      return (await http.post<{ huddle: Huddle | null }>(`${conv(id)}/huddle/decline`, {})).data.huddle
    },
    /** Ring more people into the huddle you're in. */
    async inviteToHuddle(id: string, userIds: string[]): Promise<Huddle> {
      return (await http.post<{ huddle: Huddle }>(`${conv(id)}/huddle/invite`, { userIds })).data.huddle
    },
    async cancelHuddleInvite(id: string, userId: string): Promise<Huddle | null> {
      return (await http.post<{ huddle: Huddle | null }>(`${conv(id)}/huddle/invite/${encodeURIComponent(userId)}/cancel`, {})).data.huddle
    },
    /** Mute someone's mic (the host or a workspace admin). */
    async muteHuddleParticipant(id: string, userId: string): Promise<void> {
      await http.post(`${conv(id)}/huddle/mute`, { userId })
    },
    /** Remove someone from the call (the host or a workspace admin). */
    async removeHuddleParticipant(id: string, userId: string): Promise<Huddle | null> {
      return (await http.post<{ huddle: Huddle | null }>(`${conv(id)}/huddle/remove`, { userId })).data.huddle
    },
    /** The shareable link for the huddle you're in; `rotate` revokes the old one (host only). */
    async huddleLink(id: string, opts: { rotate?: boolean } = {}): Promise<HuddleLink> {
      return (await http.post<HuddleLink>(`${conv(id)}/huddle/link`, { rotate: opts.rotate === true })).data
    },
    async admitHuddleRequest(id: string, requestId: string): Promise<Huddle | null> {
      return (await http.post<{ huddle: Huddle | null }>(`${conv(id)}/huddle/requests/${encodeURIComponent(requestId)}/admit`, {})).data.huddle
    },
    /** Turn notes on or off for the rest of the call. Any participant may. */
    async setHuddleNotes(id: string, enabled: boolean): Promise<Huddle | null> {
      return (await http.post<{ huddle: Huddle }>(`${conv(id)}/huddle/notes`, { enabled })).data.huddle
    },
    /** The audio-socket ticket that transcribes one person in this huddle. */
    async huddleNotesTicket(id: string, opts: { forUserId?: string | null; client?: 'web' | 'desktop' | 'native' } = {}): Promise<HuddleNotesTicket> {
      return (await http.post<HuddleNotesTicket>(`${conv(id)}/huddle/notes/ticket`, opts)).data
    },
    /** One WAV chunk from this device, when the audio socket can't run. */
    async postHuddleNotesChunk(id: string, chunk: LiveChunk, opts: { forUserId?: string | null; client?: string | null } = {}): Promise<void> {
      await postNotesChunk(`${conv(id)}/huddle/notes/chunk`, chunk, opts)
    },
    async denyHuddleRequest(id: string, requestId: string): Promise<Huddle | null> {
      return (await http.post<{ huddle: Huddle | null }>(`${conv(id)}/huddle/requests/${encodeURIComponent(requestId)}/deny`, {})).data.huddle
    },
    async huddleLinkInfo(token: string): Promise<HuddleLinkInfo> {
      return (await http.get<HuddleLinkInfo>(`/api/huddle-links/${encodeURIComponent(token)}`)).data
    },
    /** Ask to be let in. Guests (no account) give a name. */
    async knockOnHuddle(token: string, name?: string): Promise<HuddleKnock> {
      return (await http.post<HuddleKnock>(`/api/huddle-links/${encodeURIComponent(token)}/knock`, name ? { name } : {})).data
    },
    async huddleJoinRequest(requestId: string): Promise<HuddleRequestResult> {
      return (await http.get<HuddleRequestResult>(`/api/huddle-links/requests/${encodeURIComponent(requestId)}`)).data
    },
    async leaveHuddleAsGuest(requestId: string): Promise<void> {
      await http.post(`/api/huddle-links/requests/${encodeURIComponent(requestId)}/leave`, {})
    },
    /** Leave as a guest from a closing tab: survives page unload, never throws. */
    leaveHuddleAsGuestOnUnload(requestId: string): void {
      try {
        void fetch(`${API_URL}/api/huddle-links/requests/${encodeURIComponent(requestId)}/leave`, {
          method: 'POST',
          keepalive: true,
          credentials: 'omit',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }).catch(() => {})
      } catch {}
    },
    /** The notes ticket for an admitted guest: their request id is their credential. */
    async guestHuddleNotesTicket(requestId: string): Promise<HuddleNotesTicket> {
      return (await http.post<HuddleNotesTicket>(`/api/huddle-links/requests/${encodeURIComponent(requestId)}/notes/ticket`, {})).data
    },
    /** One WAV chunk of a guest's speech, when the socket can't run. */
    async guestHuddleNotesChunk(requestId: string, chunk: LiveChunk): Promise<void> {
      await postNotesChunk(`/api/huddle-links/requests/${encodeURIComponent(requestId)}/notes/chunk`, chunk, {})
    },
    /** A finished huddle's notes: the meeting row, its transcript and action items. */
    async huddleNotes(huddleId: string): Promise<HuddleNotesDetail> {
      return (await http.get<HuddleNotesDetail>(`/api/huddles/${encodeURIComponent(huddleId)}/notes`)).data
    },
    /** Delete a huddle's notes (the person who started it, or a workspace admin). */
    async deleteHuddleNotes(huddleId: string): Promise<void> {
      await http.delete(`/api/huddles/${encodeURIComponent(huddleId)}/notes`)
    },
    /** Where you chat in this call: your DM for two people, the exact group DM for more. */
    async huddleChat(id: string): Promise<HuddleChatTarget | null> {
      return (await http.get<{ chat: HuddleChatTarget | null }>(`${conv(id)}/huddle/chat`)).data.chat
    },
    async postHuddlePoll(id: string, input: { question: string; options: string[]; multiple?: boolean }): Promise<ChatMessage> {
      return (await http.post<{ message: ChatMessage }>(`${conv(id)}/huddle/polls`, input)).data.message
    },
    async postHuddleQuestion(id: string, text: string): Promise<ChatMessage> {
      return (await http.post<{ message: ChatMessage }>(`${conv(id)}/huddle/questions`, { text })).data.message
    },
    /** Vote on a poll option, or upvote a question with `optionId: 'up'`. Voting again takes the vote back. */
    async voteOnMessage(messageId: string, optionId: string): Promise<ChatMessage> {
      return (await http.post<{ message: ChatMessage }>(`${msg(messageId)}/vote`, { optionId })).data.message
    },
    async closePoll(messageId: string): Promise<ChatMessage> {
      return (await http.post<{ message: ChatMessage }>(`${msg(messageId)}/poll/close`, {})).data.message
    },
    async setQuestionAnswered(messageId: string, answered = true): Promise<ChatMessage> {
      return (await http.post<{ message: ChatMessage }>(`${msg(messageId)}/question/answered`, { answered })).data.message
    },
    /** Leave from a closing tab: survives page unload, never throws. */
    leaveHuddleOnUnload(id: string): void {
      try {
        void fetch(`${API_URL}${conv(id)}/huddle/leave`, {
          method: 'POST',
          keepalive: true,
          credentials: Platform.OS === 'web' ? 'include' : 'omit',
          headers: { 'Content-Type': 'application/json', ...nativeCookieHeader() },
          body: '{}',
        }).catch(() => {})
      } catch {}
    },
    async upload(
      id: string,
      file: StreamPart | UploadPart | File,
      /** Voice-note metadata: the server can't decode audio, so it comes from the recorder. */
      audio?: { durationMs?: number | null; peaks?: string | null },
    ): Promise<MessageAttachment> {
      // A file that still lives on disk goes up through the upload task, which
      // streams it from the path: the route pipes the body straight to storage,
      // so a 400 MB video never reaches the JS heap. `bytes()` and a `File` body
      // both do — the native global `fetch` is `expo/fetch`, which normalises
      // every Blob-like into a `Uint8Array` before sending (SHO-702). Only
      // inline bytes (a small image, a voice note) take the buffered multipart
      // route.
      const params = new URLSearchParams()
      if (audio?.durationMs) params.set('durationMs', String(Math.round(audio.durationMs)))
      if (audio?.peaks) params.set('peaks', audio.peaks)

      if (isStreamPart(file)) {
        params.set('name', file.name || 'file')
        params.set('type', file.type || 'application/octet-stream')
        const result = await putFileFromDisk(
          `${API_URL}${conv(id)}/attachments?${params.toString()}`,
          file.uri,
          file.type || 'application/octet-stream',
          nativeCookieHeader(),
        )
        if (!result) throw new Error(`Could not upload "${file.name}" (upload cancelled).`)
        if (result.status < 200 || result.status >= 300) {
          const body = parseJson(result.body)
          throw new Error(body?.error?.message ?? `Upload failed (${result.status})`)
        }
        return parseJson(result.body).attachment
      }

      const browserFile = asBlob(file)
      if (browserFile) {
        params.set('name', browserFile.name || 'file')
        params.set('type', browserFile.type || 'application/octet-stream')
        const res = await fetch(`${API_URL}${conv(id)}/attachments?${params.toString()}`, {
          method: 'PUT',
          body: browserFile,
          credentials: Platform.OS === 'web' ? 'include' : 'omit',
          headers: nativeCookieHeader(),
        })
        if (!res.ok) {
          const body = await res.json().catch(() => null)
          throw new Error(body?.error?.message ?? `Upload failed (${res.status})`)
        }
        return (await res.json()).attachment
      }

      const form = new FormData()
      form.append('file', file as any)
      if (audio?.durationMs) form.append('durationMs', String(Math.round(audio.durationMs)))
      if (audio?.peaks) form.append('peaks', audio.peaks)
      const res = await fetch(`${API_URL}${conv(id)}/attachments`, {
        method: 'POST',
        body: form,
        credentials: Platform.OS === 'web' ? 'include' : 'omit',
        headers: nativeCookieHeader(),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        throw new Error(body?.error?.message ?? `Upload failed (${res.status})`)
      }
      return (await res.json()).attachment
    },
  }
}

/**
 * Server file links are root-relative; resolve them against the API origin.
 * `<img>` loads bypass the fetch router, so a cloud workspace's links are
 * routed here or they'd hit the desktop's local API.
 */
export function absoluteApiUrl(url: string): string {
  return url.startsWith('/') && API_URL ? routeUrl(`${API_URL}${url}`, API_URL) : url
}

export function nativeCookieHeader(): Record<string, string> {
  if (Platform.OS === 'web') return {}
  const cookie = (authClient as { getCookie?: () => string | null }).getCookie?.()
  return cookie ? { Cookie: cookie } : {}
}

/**
 * The browser `File` for a source, or null when the source is in-memory bytes.
 *
 * A `File` is a Blob the browser reads from disk as the request goes out, so it
 * streams; the bytes never enter this process. A `StreamPart` (a file on disk
 * on a phone) is handled by the upload task, not here (SHO-702).
 */
function asBlob(source: StreamPart | UploadPart | File): File | null {
  if (isStreamPart(source)) return null
  if (typeof (source as UploadPart).bytes === 'function') return null
  const file = source as File
  return typeof (file as Blob).arrayBuffer === 'function' ? file : null
}

/** The JSON body of an upload response, or null when it is not JSON. */
function parseJson(raw: string | undefined | null): any {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export class HuddleNotesError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

/**
 * One WAV chunk of live speech, when the audio socket can't run. Raw fetch:
 * the SDK client JSON-serializes bodies and this one is binary.
 */
async function postNotesChunk(
  path: string,
  chunk: LiveChunk,
  opts: { forUserId?: string | null; client?: string | null },
): Promise<void> {
  const res = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    body: new Uint8Array(chunk.wav),
    credentials: Platform.OS === 'web' ? 'include' : 'omit',
    headers: {
      ...nativeCookieHeader(),
      'Content-Type': 'audio/wav',
      'X-Live-Seq': String(chunk.seq),
      ...(opts.forUserId ? { 'X-Notes-For': opts.forUserId } : {}),
      ...(opts.client ? { 'X-Client-Platform': opts.client } : {}),
    },
  })
  if (res.ok) return
  const body = await res.json().catch(() => null)
  throw new HuddleNotesError(body?.error?.message ?? `Live notes failed (${res.status})`, res.status)
}

/** Where this workspace's live team-chat traffic comes from. */
export function realtimeUrls(workspaceId: string): { ws: string; sse: string } {
  const base = `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}`
  return {
    // WebSockets bypass the fetch router; the desktop API relays this one.
    ws: routeUrl(`${base}/rt`, API_URL!).replace(/^http/, 'ws'),
    sse: `${base}/conversations/events`,
  }
}

export function newClientMsgId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (c?.randomUUID) return c.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

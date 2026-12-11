// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Rows and section headers shared by the Channels, DMs and Home panels, on
 * desktop and mobile. People and agents use the same row: a person shows a
 * presence dot, an agent shows a bot mark.
 */
import { memo, useState, type ReactNode } from 'react'
import { Pressable, Text, View } from 'react-native'
import { Bot, ChevronDown, ChevronRight, Hash, Lock, Mail, MessageSquare, Pencil, PinOff, Plus, Radio, Users } from 'lucide-react-native'
import { cn } from '@shogo/shared-ui/primitives'
import { densityFor } from '../../lib/phone-density'
import { usePhoneLayout } from '../../lib/native-phone-layout'
import { conversationTitle, isSelfDm, type ConversationSummary, type ThreadPinItem } from '../../lib/team-chat-api'
import { isConversationUnread } from '../../lib/team-chat-counts'
import { setThreadPinned, useHasDraft } from '../../hooks/useChatItems'
import { useMailboxConversationIds } from '../../hooks/useMail'
import { PresenceDot } from './PresenceDot'
import { InlineMarkdown } from './InlineMarkdown'
import { UserAvatar } from './UserAvatar'

export function conversationHref(id: string): string {
  return `/(app)/c/${encodeURIComponent(id)}`
}

export function hasAgent(c: Pick<ConversationSummary, 'participants'>): boolean {
  return (c.participants ?? []).some((p) => p.type === 'agent')
}

export function iconFor(c: ConversationSummary, isMailbox = false) {
  if (isMailbox) return Mail
  if (c.kind === 'activity') return Radio
  if (c.kind === 'private') return Lock
  if (c.kind === 'public') return Hash
  if (hasAgent(c)) return Bot
  return Users
}

export function rowTitle(c: ConversationSummary): string {
  return c.kind === 'public' || c.kind === 'private' || c.kind === 'activity' ? c.name ?? 'channel' : conversationTitle(c)
}

/** Unread that should draw attention: mentions anywhere, any unread in a DM. */
export function attentionCount(c: ConversationSummary): number {
  if (c.muted) return 0
  if (c.mentionCount) return c.mentionCount
  return c.kind === 'dm' || c.kind === 'group_dm' ? c.unreadCount : 0
}

export function CountPill({ count }: { count: number }) {
  if (count <= 0) return null
  return (
    <View className="min-w-[18px] items-center rounded-full bg-destructive px-1.5" testID="count-pill">
      <Text className="text-[10px] font-semibold text-white">{count > 99 ? '99+' : count}</Text>
    </View>
  )
}

function DraftMark({ conversationId }: { conversationId: string }) {
  const hasDraft = useHasDraft(conversationId)
  return hasDraft ? <Pencil size={11} className="text-muted-foreground" accessibilityLabel="Draft" /> : null
}

export interface ConversationRowProps {
  conversation: ConversationSummary
  workspaceId: string
  active?: boolean
  /** Show the newest message under the name (direct messages carry one). */
  preview?: boolean
  onPress: (c: ConversationSummary) => void
}

/** The size of a row's start slot, so a person and an agent match. */
export function rowIconSize(comfortable: boolean): number {
  return densityFor(comfortable).icon.nav
}

export interface ChatRowViewProps {
  /** What sits at the start of the row — an avatar, a presence dot or an icon, sized by `rowIconSize`. */
  start: ReactNode
  title: string
  /** A second line under the title, in the same slot a person's preview uses. */
  subtitle?: ReactNode
  unread?: boolean
  active?: boolean
  /** Anything after the title: a draft mark, a count pill. */
  trailing?: ReactNode
  accessibilityLabel?: string
  accessibilityRole?: 'link' | 'button'
  testID?: string
  onPress: () => void
  /** Resolved once by the list, so rows in a long list stay hook-free. */
  comfortable: boolean
}

/**
 * The one row shape people, channels and agents all render, so the three
 * cannot drift apart: a fixed-size start slot, one title line, an optional
 * second line and whatever trailing marks the caller needs.
 */
export function ChatRowView({
  start,
  title,
  subtitle,
  unread = false,
  active = false,
  trailing,
  accessibilityLabel,
  accessibilityRole = 'link',
  testID,
  onPress,
  comfortable,
}: ChatRowViewProps) {
  const density = densityFor(comfortable)
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel ?? title}
      className={cn(
        'flex-row items-center',
        comfortable ? `${density.rowMin} gap-3 rounded-md px-3 py-2` : 'gap-2 rounded-lg px-2 py-1',
        active
          ? comfortable
            ? 'bg-accent'
            : 'bg-sidebar-accent'
          : comfortable
            ? 'active:bg-accent/50'
            : 'hover:bg-sidebar-accent/60 active:bg-sidebar-accent/60',
      )}
    >
      <View style={{ width: rowIconSize(comfortable) }} className="items-center">
        {start}
      </View>
      <View className="min-w-0 flex-1">
        <Text
          className={cn(
            comfortable ? density.text.body : 'text-xs',
            comfortable
              ? active || unread
                ? 'text-foreground'
                : 'text-muted-foreground'
              : active
                ? 'font-semibold text-sidebar-accent-foreground'
                : unread
                  ? 'font-semibold text-sidebar-foreground'
                  : 'text-sidebar-foreground/80',
            comfortable && unread && 'font-semibold',
          )}
          numberOfLines={1}
        >
          {title}
        </Text>
        {subtitle ? (
          <Text className={cn('text-xs', unread ? 'text-foreground' : 'text-muted-foreground')} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {trailing}
    </Pressable>
  )
}

/**
 * A conversation row, without a `useWindowDimensions` subscription of its own.
 * Long lists render this with a `comfortable` they resolved once, so a list of
 * 150 rows does not hold 150 dimension subscriptions.
 */
export const ConversationRowView = memo(function ConversationRowView({
  conversation: c,
  workspaceId,
  active = false,
  preview = false,
  onPress,
  comfortable,
}: ConversationRowProps & { comfortable: boolean }) {
  const mailboxIds = useMailboxConversationIds(workspaceId)
  const Icon = iconFor(c, mailboxIds.has(c.id))
  const unread = !active && isConversationUnread(c)
  const title = rowTitle(c)
  const peers = c.kind === 'dm' ? c.participants ?? [] : []
  // A direct message names the other person and says whether they are around.
  // The one row that names you is the note-to-self, and nobody sits across from
  // you there, so it shows your own face in that same start slot.
  const peer = peers.length === 1 ? peers[0]! : null
  const self = peer?.type === 'user' && peer.self === true ? peer : null
  const dmPeer = peer?.type === 'user' && !isSelfDm(c) ? peer.id : null
  const iconSize = rowIconSize(comfortable)
  const mentions = !active ? c.mentionCount : 0
  return (
    <ChatRowView
      comfortable={comfortable}
      onPress={() => onPress(c)}
      accessibilityLabel={`${title}${c.mentionCount ? `, ${c.mentionCount} mentions` : unread ? ', unread' : ''}`}
      start={
        self ? (
          <UserAvatar name={self.name} image={self.image} size={iconSize} />
        ) : dmPeer ? (
          <PresenceDot userId={dmPeer} workspaceId={workspaceId} />
        ) : (
          <Icon
            size={iconSize}
            className={
              comfortable
                ? active || unread
                  ? 'text-foreground'
                  : 'text-muted-foreground'
                : active
                  ? 'text-sidebar-accent-foreground'
                  : unread
                    ? 'text-sidebar-foreground'
                    : 'text-sidebar-foreground/70'
            }
          />
        )
      }
      title={title}
      unread={unread}
      active={active}
      subtitle={
        preview && c.lastMessage?.preview ? (
          <InlineMarkdown text={c.lastMessage.preview} numberOfLines={1} testID="conversation-preview" />
        ) : undefined
      }
      trailing={
        <>
          {!active && <DraftMark conversationId={c.id} />}
          <CountPill count={mentions} />
        </>
      }
    />
  )
})

export function ConversationRow(props: ConversationRowProps) {
  const comfortable = usePhoneLayout()
  return <ConversationRowView {...props} comfortable={comfortable} />
}

export interface ThreadRowProps {
  pin: ThreadPinItem
  workspaceId: string
  /** The thread this row points at is open in the pane. */
  active?: boolean
  onPress: (pin: ThreadPinItem) => void
}

/** Where a pinned thread lives, under its title: `#channel` or the DM it came from. */
export function threadRowSubtitle(pin: ThreadPinItem): string {
  const { kind, name, slug } = pin.conversation
  if (kind === 'public' || kind === 'private' || kind === 'activity') return `#${name ?? slug ?? 'channel'}`
  return 'Direct message'
}

/**
 * A thread pinned to the viewer's own sidebar. The row opens
 * `/c/<conversation>?thread=<root>` and carries its own unpin control, so a
 * pin can be removed without opening the thread first.
 */
export const ThreadRowView = memo(function ThreadRowView({
  pin,
  workspaceId,
  active = false,
  onPress,
  comfortable,
}: ThreadRowProps & { comfortable: boolean }) {
  const iconSize = rowIconSize(comfortable)
  return (
    <ChatRowView
      comfortable={comfortable}
      testID={`thread-pin:${pin.threadRootId}`}
      accessibilityLabel={`${pin.title}, pinned thread in ${threadRowSubtitle(pin)}${pin.unread ? ', unread' : ''}`}
      onPress={() => onPress(pin)}
      active={active}
      unread={pin.unread}
      start={
        <MessageSquare
          size={iconSize}
          className={
            comfortable
              ? active || pin.unread
                ? 'text-foreground'
                : 'text-muted-foreground'
              : active
                ? 'text-sidebar-accent-foreground'
                : pin.unread
                  ? 'text-sidebar-foreground'
                  : 'text-sidebar-foreground/70'
          }
        />
      }
      title={pin.title}
      subtitle={threadRowSubtitle(pin)}
      trailing={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Unpin ${pin.title} from sidebar`}
          testID={`thread-pin-unpin:${pin.threadRootId}`}
          onPress={(e) => {
            e?.stopPropagation?.()
            void setThreadPinned(pin.threadRootId, pin.threadRootId, workspaceId, false).catch(() => {})
          }}
          className="rounded p-0.5 active:bg-accent/60 hover:bg-accent/40"
        >
          <PinOff size={12} className="text-muted-foreground" />
        </Pressable>
      }
    />
  )
})

export function ThreadRow(props: ThreadRowProps) {
  const comfortable = usePhoneLayout()
  return <ThreadRowView {...props} comfortable={comfortable} />
}

export interface PanelSectionProps {
  label: string
  addLabel?: string
  onAdd?: () => void
  /** Hide the chevron and keep the section open. */
  fixed?: boolean
  /** Start closed, for groups that are rarely needed. */
  defaultCollapsed?: boolean
  children: ReactNode
}

export interface PanelSectionHeaderProps {
  label: string
  addLabel?: string
  onAdd?: () => void
  /** Hide the chevron and keep the section open. */
  fixed?: boolean
  expanded: boolean
  onToggle?: () => void
  /** Resolved once by the list, so headers in a long list stay hook-free. */
  comfortable: boolean
}

/** The chevron, label and "+" of a section, without its rows. */
export const PanelSectionHeader = memo(function PanelSectionHeader({
  label,
  addLabel,
  onAdd,
  fixed,
  expanded,
  onToggle,
  comfortable,
}: PanelSectionHeaderProps) {
  const density = densityFor(comfortable)
  const Chevron = expanded ? ChevronDown : ChevronRight
  return (
    <View className="flex-row items-center">
      <Pressable
        onPress={onToggle}
        accessibilityRole="button"
        aria-expanded={expanded}
        accessibilityLabel={`${expanded ? 'Collapse' : 'Expand'} ${label}`}
        className={cn(
          'flex-1 flex-row items-center gap-1.5 rounded-lg px-1 py-1',
          comfortable ? 'active:bg-accent/50' : 'hover:bg-sidebar-accent/60 active:bg-sidebar-accent/60',
        )}
      >
        <Text
          className={cn(
            'flex-1 text-muted-foreground',
            comfortable
              ? `font-semibold uppercase tracking-wider ${density.text.label}`
              : 'text-[13px] font-medium text-sidebar-muted-foreground',
          )}
        >
          {label}
        </Text>
        {!fixed && <Chevron size={12} className="text-muted-foreground" />}
      </Pressable>
      {onAdd && (
        <Pressable onPress={onAdd} accessibilityRole="button" accessibilityLabel={addLabel} className="rounded-md p-1 active:bg-accent/50 hover:bg-accent/50">
          <Plus size={12} className="text-muted-foreground" />
        </Pressable>
      )}
    </View>
  )
})

/** A collapsible, labelled group of rows with an optional "+" action. */
export function PanelSection({ label, addLabel, onAdd, fixed, defaultCollapsed, children }: PanelSectionProps) {
  const comfortable = usePhoneLayout()
  const [expanded, setExpanded] = useState(!defaultCollapsed)
  return (
    <View className={comfortable ? 'mb-2' : 'mb-2 mt-3'}>
      <PanelSectionHeader
        label={label}
        addLabel={addLabel}
        onAdd={onAdd}
        fixed={fixed}
        expanded={expanded}
        onToggle={fixed ? undefined : () => setExpanded((v) => !v)}
        comfortable={comfortable}
      />
      {(expanded || fixed) && children}
    </View>
  )
}

export interface PanelLinkProps {
  icon: React.ElementType
  label: string
  count?: number
  /** What the count counts, for screen readers. Unread unless the row says otherwise. */
  countNoun?: string
  onPress: () => void
}

/** A plain action row: an icon, a label and an optional count. */
export function PanelLink({ icon: Icon, label, count = 0, countNoun = 'unread', onPress }: PanelLinkProps) {
  const comfortable = usePhoneLayout()
  const density = densityFor(comfortable)
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={count ? `${label}, ${count} ${countNoun}` : label}
      onPress={onPress}
      className={cn(
        'flex-row items-center',
        comfortable ? `${density.rowMin} gap-3 rounded-md px-3 py-2 active:bg-accent/50` : 'gap-2 rounded-lg px-2 py-1 hover:bg-sidebar-accent/60 active:bg-sidebar-accent/60',
      )}
    >
      <Icon size={comfortable ? density.icon.nav : 12} className={count ? 'text-foreground' : 'text-muted-foreground'} />
      <Text
        className={cn(
          'flex-1',
          comfortable ? density.text.body : 'text-xs',
          comfortable
            ? count
              ? 'font-semibold text-foreground'
              : 'text-muted-foreground'
            : count
              ? 'font-semibold text-sidebar-foreground'
              : 'text-sidebar-foreground/80',
        )}
      >
        {label}
      </Text>
      <CountPill count={count} />
    </Pressable>
  )
}

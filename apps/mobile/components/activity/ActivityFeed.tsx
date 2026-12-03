// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Everything that happened, by people and by agents, in one list: filter
 * chips, a strip of agents working right now, and a row per event. Used as
 * the Activity tab on mobile and the Activity panel on desktop.
 *
 * The `Sent` chip is the one view of what *you* did: it swaps the inbound feed
 * for the team-chat messages you sent, newest first.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FlatList, Image, Pressable, RefreshControl, ScrollView, Text, View } from 'react-native'
import { useFocusEffect, useRouter } from 'expo-router'
import * as Network from 'expo-network'
import { AlarmClock, AtSign, Bot, ChevronRight, Heart, Lock, Megaphone, MessageCircleQuestion, MessageSquare, MessagesSquare, Square, Tag } from 'lucide-react-native'
import { cn } from '@shogo/shared-ui/primitives'
import { useWorkspaceInView } from '../../hooks/useWorkspaceInView'
import { useAgentActivity } from '../../hooks/useAgentActivity'
import { useInbox, useSentMessages } from '../../hooks/useChatPrefs'
import { customEmojiFor, useCustomEmoji, useCustomEmojiFeed } from '../../hooks/useCustomEmoji'
import { useOpenQuestionCount } from '../../hooks/useOpenQuestions'
import { useWorkspaceExperience } from '../../hooks/useWorkspaceExperience'
import { openActiveChat } from '../../lib/open-active-chat'
import { openConversationTarget } from '../../lib/team-chat-nav'
import { useTeamChatEvents } from '../../lib/team-chat-connection'
import { ACTIVITY_FILTERS, buildFeed, canStopRunningChat, groupFeed, relativeTime, type ActivityEntry, type ActivityFilter, type FeedHeaderRow } from '../../lib/activity-feed'
import { stopRunningChat } from '../../lib/stop-running-chat'
import { AgentAvatar } from '../team-chat/AgentAvatar'
import type { AgentTask } from '../../lib/api'
import { RunPeekHover } from './RunPeekHover'
import { ActivityErrorBanner, ActivityLoadErrorState } from './ActivityFeedPrimitives'
import type { InboxKind } from '../../lib/team-chat-api'
import { Spinner } from '@/components/ui/spinner'

const KIND_ICON: Record<InboxKind, typeof AtSign> = {
  mention: AtSign,
  dm: MessageSquare,
  thread: MessagesSquare,
  reaction: Heart,
  reminder: AlarmClock,
  keyword: Tag,
  broadcast: Megaphone,
  message: MessageSquare,
  question: MessageCircleQuestion,
}

/** Polls only while the screen showing the feed is focused. */
function useFocused(): boolean {
  const [focused, setFocused] = useState(true)
  useFocusEffect(
    useCallback(() => {
      setFocused(true)
      return () => setFocused(false)
    }, []),
  )
  return focused
}

export interface ActivityFeedProps {
  /** Tighter rows for the desktop side panel. */
  compact?: boolean
  /** Phone tab: the "Unreads" chip shares a baseline with the floating "+" on the right. */
  withFloatingCreate?: boolean
}

export function ActivityFeed({ compact = false, withFloatingCreate = false }: ActivityFeedProps) {
  const router = useRouter()
  const workspace = useWorkspaceInView()
  const workspaceId = workspace?.id ?? null
  // Reactions can use the workspace's custom emoji, so have them loaded.
  useCustomEmojiFeed(workspaceId)
  const focused = useFocused()
  const [filter, setFilter] = useState<ActivityFilter>('all')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [stopError, setStopError] = useState<string | null>(null)
  /**
   * The server filters, not `buildFeed`. Filtering unread on the client means
   * every page arrives mostly-read, the filtered list never fills the viewport,
   * and `onEndReached` walks the whole history to find the unread items in it.
   */
  const inbox = useInbox(workspaceId, unreadOnly)
  const sent = useSentMessages(workspaceId, filter === 'sent')
  const agents = useAgentActivity({ polling: focused, light: true, watchRunning: true })
  const experience = useWorkspaceExperience()
  const waitingOnYou = useOpenQuestionCount(experience.kind === 'team' ? workspaceId : null)

  const feed = useMemo(
    () => buildFeed({
      inbox: inbox.items,
      tasks: agents.tasks,
      activeChats: agents.activeChats,
      sent: filter === 'sent' ? sent.items : [],
      filter,
      unreadOnly,
    }),
    [inbox.items, agents.tasks, agents.activeChats, sent.items, filter, unreadOnly],
  )
  /** Day sections, so a long backlog reads as history instead of a flat wall. */
  const rows = useMemo(() => groupFeed(feed.entries), [feed.entries])
  const hasActivity = feed.running.length > 0 || feed.entries.length > 0
  const usesInbox = filter !== 'sent' && filter !== 'agents'
  const usesAgents = filter === 'all' || filter === 'agents'
  const error = filter === 'sent'
    ? sent.error
    : usesInbox
      ? inbox.error || (usesAgents ? agents.error : null)
      : agents.error
  const loading = filter === 'sent'
    ? sent.loading && sent.items.length === 0
    : !hasActivity && (
      (usesInbox && inbox.loading && inbox.items.length === 0) ||
      (usesAgents && agents.loading && agents.tasks.length === 0 && agents.activeChats.length === 0)
    )
  const networkState = Network.useNetworkState()
  const offline = networkState.isConnected === false || networkState.isInternetReachable === false
  const stale = Boolean((error || offline) && hasActivity && !loading)
  const unavailable = Boolean((error || offline) && !hasActivity && (!loading || offline))
  const empty = !loading && !error && !offline && !hasActivity
  /**
   * Paging is explicit in both views: the footer asks for the next page. The
   * list never loads older rows on its own.
   */
  const paging = filter === 'sent'
    ? { hasMore: sent.hasMore, loadingMore: sent.loading, loadMore: sent.loadMore }
    : { hasMore: inbox.hasMore, loadingMore: inbox.loadingMore, loadMore: inbox.loadMore }

  const open = (entry: ActivityEntry) => {
    if (entry.sent) {
      const message = entry.sent
      openConversationTarget(router, { conversationId: message.conversationId, thread: message.threadRootId })
      return
    }
    if (entry.inbox) {
      const item = entry.inbox
      if (!item.readAt) void inbox.markRead([item.id])
      if (!item.conversationId) return
      openConversationTarget(router, { conversationId: item.conversationId, thread: item.threadRootId ?? item.messageId })
      return
    }
    if (entry.agent?.chat) {
      openActiveChat(router, entry.agent.chat)
      return
    }
    const task = entry.agent?.task
    if (task) openTask(router, task)
  }

  const pickFilter = (id: ActivityFilter) => {
    setFilter(id)
    // Sent has nothing unread, and the pill is hidden there — carrying the
    // filter over would empty the view with no way to see why.
    if (id === 'sent') setUnreadOnly(false)
  }

  /**
   * Stop the run behind a row. The strip is a poll behind the server, so the
   * row leaves on its own; a refused stop says why instead of disappearing.
   */
  const stop = (entry: ActivityEntry) => {
    const chat = entry.agent?.chat
    if (!chat) return
    setStopError(null)
    void stopRunningChat(chat, workspaceId)
      .catch((err: unknown) => setStopError(err instanceof Error ? err.message : 'That run could not be stopped.'))
  }

  const retrying = useRef(false)
  const wasOnline = useRef<boolean | null>(null)
  const retry = useCallback(async () => {
    if (retrying.current) return
    retrying.current = true
    try {
      if (filter === 'sent') {
        await sent.refresh()
        return
      }
      if (filter === 'all') {
        await Promise.all([inbox.refresh(), agents.refresh({ manual: true })])
      } else if (filter === 'agents') {
        await agents.refresh({ manual: true })
      } else {
        await inbox.refresh()
      }
    } finally {
      retrying.current = false
    }
  }, [agents.refresh, filter, inbox.refresh, sent.refresh])

  const errorRef = useRef(error)
  errorRef.current = error
  // Refresh on link recovery or on the realtime connection's ready frame.
  useEffect(() => {
    if (networkState.isConnected === undefined && networkState.isInternetReachable === undefined) return
    const isOnline = networkState.isConnected === true && networkState.isInternetReachable !== false
    if (wasOnline.current === false && isOnline) void retry()
    wasOnline.current = isOnline
  }, [networkState.isConnected, networkState.isInternetReachable, retry])
  useTeamChatEvents(workspaceId, (event) => {
    if (event.type === 'ready' && errorRef.current) void retry()
  })

  return (
    <View className="flex-1 bg-background">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        className="max-h-12 shrink-0 grow-0"
        contentContainerClassName={cn('items-center gap-2', compact ? 'px-3 py-2' : 'px-4 py-2')}
      >
        {ACTIVITY_FILTERS.map(({ id, label }) => (
          <Pressable
            key={id}
            accessibilityRole="button"
            aria-selected={filter === id}
            onPress={() => pickFilter(id)}
            className={cn('rounded-full border px-3 py-1', filter === id ? 'border-primary bg-primary/10' : 'border-border active:bg-accent/50')}
          >
            <Text className={cn('text-xs', filter === id ? 'font-medium text-primary' : 'text-muted-foreground')}>{label}</Text>
          </Pressable>
        ))}
      </ScrollView>

      <FlatList
        className="flex-1"
        data={rows}
        keyExtractor={(row) => row.key}
        contentContainerClassName="flex-grow pb-28"
        refreshControl={
          <RefreshControl
            refreshing={agents.refreshing || sent.refreshing}
            onRefresh={() => {
              void agents.refresh({ manual: true })
              void inbox.refresh()
              if (filter === 'sent') sent.refresh()
            }}
          />
        }
        ListHeaderComponent={
          <>
            {waitingOnYou > 0 && filter !== 'sent' ? (
              <Pressable
                onPress={() => router.push('/(app)/c/questions' as any)}
                accessibilityRole="link"
                accessibilityLabel={`${waitingOnYou} ${waitingOnYou === 1 ? 'question' : 'questions'} waiting on you`}
                className={cn('flex-row items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 active:bg-amber-500/20', compact ? 'px-3 py-2' : 'px-4 py-2.5')}
                testID="questions-waiting"
              >
                <MessageCircleQuestion size={14} className="text-amber-600" />
                <Text className="flex-1 text-sm font-medium text-amber-800 dark:text-amber-300">
                  {`Waiting on you: ${waitingOnYou} ${waitingOnYou === 1 ? 'question' : 'questions'}`}
                </Text>
                <ChevronRight size={14} className="text-amber-700 dark:text-amber-400" />
              </Pressable>
            ) : null}
            {feed.running.length > 0 && <RunningNow entries={feed.running} compact={compact} onOpen={open} onStop={stop} workspaceId={workspaceId} />}
            {loading && !offline ? <Spinner className="mt-8" /> : null}
            {stopError && filter !== 'sent' ? <Text className="px-4 pt-2 text-sm text-destructive">{stopError}</Text> : null}
            {stale ? (
              <View className={cn('px-4 pt-3', compact && 'px-3')}>
                <ActivityErrorBanner
                  message={offline ? 'Connection lost. Showing last updated activity.' : 'Couldn’t refresh activity. Showing last updated activity.'}
                  onRetry={() => void retry()}
                  stale
                />
              </View>
            ) : null}
          </>
        }
        renderItem={({ item }) =>
          item.type === 'header' ? (
            <FeedSectionHeader row={item} compact={compact} />
          ) : (
            <ActivityRow entry={item.entry} compact={compact} onPress={() => open(item.entry)} />
          )
        }
        ListEmptyComponent={
          unavailable ? (
            <ActivityLoadErrorState onRetry={() => void retry()} />
          ) : empty ? (
            <Text className="px-6 pt-10 text-center text-sm text-muted-foreground">
              {unreadOnly
                ? "You're all caught up."
                : filter === 'agents'
                  ? 'Agent work shows up here.'
                  : filter === 'sent'
                    ? 'Messages you send show up here.'
                    : 'Messages, mentions, and agent work show up here.'}
            </Text>
          ) : null
        }
        ListFooterComponent={
          paging.loadingMore ? (
            <View className="items-center py-3">
              <Spinner size="small" />
            </View>
          ) : paging.hasMore ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Show older activity"
              onPress={() => paging.loadMore()}
              className="items-center py-3 active:bg-accent/50"
              testID="show-older"
            >
              <Text className="text-xs font-medium text-muted-foreground">Show older</Text>
            </Pressable>
          ) : feed.entries.length > 0 && filter !== 'sent' ? (
            <Text className="py-3 text-center text-xs text-muted-foreground">You&apos;re all caught up.</Text>
          ) : null
        }
      />

      {filter === 'sent' ? null : (
        <Pressable
          accessibilityRole="button"
          aria-selected={unreadOnly}
          accessibilityLabel="Unreads only"
          onPress={() => setUnreadOnly((v) => !v)}
          className={cn(
            // Phones keep the right corner for the floating "+".
            compact
              ? 'absolute bottom-4 right-4'
              // Sized and centred on the floating "+" (see style below).
              : withFloatingCreate
                ? 'absolute left-4'
                : 'absolute bottom-7 left-4',
            'rounded-full border px-4 py-2 shadow-sm',
            unreadOnly ? 'border-primary bg-primary' : 'border-border bg-card active:bg-accent/50',
          )}
          style={
            withFloatingCreate && !compact
              // 40pt tall, centred on the 56pt "+" (measured: this container ends ~4pt above its).
              ? { bottom: 32, height: 40, justifyContent: 'center', paddingVertical: 0, paddingHorizontal: 18 }
              : undefined
          }
        >
          <Text className={cn('text-xs font-medium', unreadOnly ? 'text-primary-foreground' : 'text-foreground')}>Unreads</Text>
        </Pressable>
      )}
    </View>
  )
}

function openTask(router: ReturnType<typeof useRouter>, task: AgentTask) {
  if (task.projectId) {
    router.push({
      pathname: '/(app)/projects/[id]',
      params: { id: task.projectId, ...(task.chatSessionId ? { chatSessionId: task.chatSessionId } : {}) },
    } as any)
  } else {
    router.push({
      pathname: '/(app)/agent',
      params: task.chatSessionId ? { chatSessionId: task.chatSessionId } : {},
    } as any)
  }
}

/** The agents working right now, kept above the history. */
export function RunningNow({
  entries,
  compact,
  onOpen,
  onStop,
  workspaceId,
}: {
  entries: ActivityEntry[]
  compact?: boolean
  onOpen: (e: ActivityEntry) => void
  /** Stops the run behind a row; the row leaves the strip on the next poll. */
  onStop?: (e: ActivityEntry) => void
  workspaceId?: string | null
}) {
  return (
    <View className={cn('border-b border-border/60', compact ? 'px-3 pb-2' : 'px-4 pb-3')} testID="running-now">
      <View className="flex-row items-center gap-2 pb-1 pt-2">
        <View className="h-2 w-2 rounded-full bg-primary" />
        <Text className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{`Running now · ${entries.length}`}</Text>
      </View>
      {entries.map((entry) => {
        const chat = entry.agent?.chat
        const second = [entry.context, entry.preview].filter((part) => !!part).join(' · ')
        return (
          <RunPeekHover key={entry.id} workspaceId={workspaceId} chat={chat ?? undefined}>
          {/* The row's press target and its Stop are siblings: a pressable
              inside a pressable is an invalid nested <button> on web, and the
              browser then picks which one a click means. */}
          <View className="flex-row items-center gap-2.5 rounded-md px-1 py-1.5">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${entry.title}, ${entry.agent?.state === 'queued' ? 'queued' : 'running'}`}
              onPress={() => onOpen(entry)}
              className="min-w-0 flex-1 flex-row items-center gap-2.5 rounded-md active:bg-accent/50"
            >
              {chat ? (
                // The agent's own avatar, so six runs are six agents at a glance.
                <View
                  className={cn('rounded-lg', entry.agent?.state === 'running' && 'border border-primary/60')}
                  testID={`running-avatar-${entry.id}`}
                >
                  <AgentAvatar
                    name={chat.agentName || chat.projectName || 'Agent'}
                    projectId={chat.projectId}
                    workspaceId={workspaceId ?? null}
                    size={30}
                  />
                </View>
              ) : (
                <AgentMark running />
              )}
              <View className="min-w-0 flex-1">
                <Text className="text-sm font-medium text-foreground" numberOfLines={1}>{entry.title}</Text>
                {second ? <Text className="text-xs text-muted-foreground" numberOfLines={1}>{second}</Text> : null}
              </View>
            </Pressable>
            {chat && onStop && canStopRunningChat(chat) ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Stop ${entry.title}`}
                testID={`stop-${entry.id}`}
                hitSlop={8}
                onPress={() => onStop(entry)}
                className="h-8 w-8 items-center justify-center rounded-full border border-border active:bg-accent"
              >
                <Square size={11} className="fill-foreground text-foreground" />
              </Pressable>
            ) : null}
          </View>
          </RunPeekHover>
        )
      })}
    </View>
  )
}

/** The agent avatar: a bot, ringed while it works. */
export function AgentMark({ running = false, size = 32 }: { running?: boolean; size?: number }) {
  return (
    <View
      style={{ width: size, height: size }}
      className={cn('items-center justify-center rounded-lg bg-primary/15', running && 'border border-primary/60')}
    >
      <Bot size={Math.round(size / 2)} className="text-primary" />
    </View>
  )
}

/** A day divider: "Today 12". Slack's Activity is grouped the same way. */
function FeedSectionHeader({ row, compact }: { row: FeedHeaderRow; compact: boolean }) {
  return (
    <View
      className={cn(
        'flex-row items-baseline gap-1.5 border-b border-border/60 bg-muted/40',
        compact ? 'px-3 py-1' : 'px-4 py-1.5',
      )}
      testID={`section-${row.section}`}
    >
      <Text className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{row.label}</Text>
      <Text className="text-[11px] text-muted-foreground/70">{row.count}</Text>
    </View>
  )
}

/** The emoji a reaction used, so the row says what happened instead of a generic heart. */
function ReactionEmoji({ emoji }: { emoji: string }) {
  const custom = customEmojiFor(emoji, useCustomEmoji())
  if (custom) return <Image source={{ uri: custom.url }} style={{ width: 20, height: 20 }} accessibilityLabel={emoji} />
  return <Text style={{ fontSize: 16 }} accessibilityLabel={emoji}>{emoji}</Text>
}

function ActivityRow({ entry, compact, onPress }: { entry: ActivityEntry; compact: boolean; onPress: () => void }) {
  const Icon = KIND_ICON[entry.kind as InboxKind] ?? MessageSquare
  const failed = entry.agent?.state === 'failed'
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${entry.title}, ${entry.context}${entry.unread ? ', unread' : ''}`}
      onPress={onPress}
      className={cn('flex-row gap-3 active:bg-accent/50', compact ? 'px-3 py-2' : 'px-4 py-3', entry.unread && 'bg-primary/5')}
    >
      {entry.source === 'agent' ? (
        <AgentMark />
      ) : (
        <View style={{ width: 32, height: 32 }} className="items-center justify-center rounded-lg bg-muted">
          {entry.emoji ? <ReactionEmoji emoji={entry.emoji} /> : <Icon size={16} className="text-muted-foreground" />}
        </View>
      )}
      <View className="min-w-0 flex-1">
        <View className="flex-row items-center gap-2">
          <Text className={cn('flex-1 text-sm text-foreground', entry.unread && 'font-semibold')} numberOfLines={1}>{entry.title}</Text>
          <Text className="text-[11px] text-muted-foreground">{relativeTime(entry.at)}</Text>
          {entry.unread && <View testID="unread-dot" className={cn('h-2 w-2 rounded-full', failed ? 'bg-destructive' : 'bg-primary')} />}
        </View>
        <View className="flex-row items-center gap-1">
          {entry.private && <Lock size={10} className="text-muted-foreground" />}
          <Text className={cn('text-xs', failed ? 'text-destructive' : 'text-muted-foreground')} numberOfLines={1}>{entry.context}</Text>
        </View>
        {entry.preview ? <Text className="mt-0.5 text-xs text-muted-foreground" numberOfLines={compact ? 1 : 2}>{entry.preview}</Text> : null}
      </View>
    </Pressable>
  )
}

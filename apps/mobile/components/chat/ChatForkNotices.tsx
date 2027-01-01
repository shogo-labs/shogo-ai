// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Says what a chat fork is doing, wherever the person is in the app: it is
 * being prepared, it is ready (with a way to open it), or it failed.
 *
 * Mount once near the root, inside the toast provider. Renders nothing itself.
 */
import { useEffect, useRef } from 'react'
import { Pressable, Text, View } from 'react-native'
import { usePathname, useRouter } from 'expo-router'
import { chatSessionEvents } from '../../lib/chat-session-events'
import {
  retryChatFork,
  subscribeChatForks,
  type ChatFork,
} from '../../lib/chat-forks'
import { Spinner } from '../ui/spinner'
import { Toast, ToastDescription, ToastTitle, useToast } from '../ui/toast'

/** How long "you're in the fork" stays. The other notices wait to be read. */
const OPENED_NOTICE_MS = 5_000

const COPY: Record<ChatFork['status'], { title: string; description: string }> = {
  preparing: {
    title: 'Preparing your fork…',
    description: "You can keep working. We'll tell you when it's ready.",
  },
  opened: {
    title: "You're now in the fork",
    description: 'The original chat is unchanged.',
  },
  ready: {
    title: 'Your fork is ready',
    description: 'Open it to carry on from that reply.',
  },
  failed: { title: "Couldn't fork this chat", description: '' },
}

function NoticeButton({
  label,
  onPress,
  primary,
}: {
  label: string
  onPress: () => void
  primary?: boolean
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      className={
        primary
          ? 'rounded-md bg-primary px-3 py-1.5 active:opacity-80'
          : 'rounded-md border border-border px-3 py-1.5 active:opacity-80'
      }
    >
      <Text
        className={
          primary
            ? 'text-xs font-semibold text-primary-foreground'
            : 'text-xs font-medium text-foreground'
        }
      >
        {label}
      </Text>
    </Pressable>
  )
}

export function ChatForkNotices() {
  const toast = useToast()
  const router = useRouter()
  const pathname = usePathname()
  // The subscription lives as long as the app; it reads the latest of these.
  const latest = useRef({ toast, router, pathname })
  latest.current = { toast, router, pathname }

  useEffect(() => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>()

    const openFork = (fork: ChatFork) => {
      if (!fork.sessionId) return
      if (!fork.projectId) {
        latest.current.router.push({
          pathname: '/(app)/agent',
          params: { chatSessionId: fork.sessionId },
        } as any)
        return
      }
      if (latest.current.pathname === `/projects/${fork.projectId}`) {
        chatSessionEvents.requestSelect({
          projectId: fork.projectId,
          sessionId: fork.sessionId,
          reveal: true,
        })
        return
      }
      latest.current.router.push({
        pathname: '/(app)/projects/[id]',
        params: { id: fork.projectId, chatSessionId: fork.sessionId },
      } as any)
    }

    const unsubscribe = subscribeChatForks((fork) => {
      const toastId = `chat-fork-${fork.id}`
      clearTimeout(timers.get(toastId))
      timers.delete(toastId)
      const close = () => latest.current.toast.close(toastId)
      const { title, description } = COPY[fork.status]
      // Showing the same id again replaces the notice in place. `duration` is
      // off because the provider's timer would outlive the replaced notice.
      latest.current.toast.show({
        id: toastId,
        // Not `top`: that container spans the window and takes every click
        // level with the notice, and this one can stay for minutes.
        placement: 'top right',
        duration: null,
        render: ({ id }: { id: string }) => (
          <Toast
            nativeID={id}
            testID={`chat-fork-notice-${fork.status}`}
            variant="outline"
            action={fork.status === 'failed' ? 'error' : 'muted'}
          >
            <View className="flex-row items-center gap-2">
              {fork.status === 'preparing' ? <Spinner size="small" /> : null}
              <ToastTitle>{title}</ToastTitle>
            </View>
            <ToastDescription>{fork.problem ?? description}</ToastDescription>
            {fork.status !== 'opened' ? (
              <View className="mt-2 flex-row gap-2">
                {fork.status === 'ready' ? (
                  <NoticeButton
                    primary
                    label="Open fork"
                    onPress={() => {
                      close()
                      openFork(fork)
                    }}
                  />
                ) : null}
                {fork.canRetry ? (
                  <NoticeButton
                    primary
                    label="Try again"
                    onPress={() => void retryChatFork(fork.id)}
                  />
                ) : null}
                {/* Hiding it loses nothing: the outcome shows it again. */}
                <NoticeButton
                  label={fork.status === 'preparing' ? 'Hide' : 'Dismiss'}
                  onPress={close}
                />
              </View>
            ) : null}
          </Toast>
        ),
      } as any)
      if (fork.status === 'opened') {
        timers.set(toastId, setTimeout(close, OPENED_NOTICE_MS))
      }
    })

    return () => {
      unsubscribe()
      timers.forEach((timer) => clearTimeout(timer))
    }
  }, [])

  return null
}

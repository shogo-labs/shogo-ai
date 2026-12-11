// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The pin/unpin control in a thread pane's header. It toggles the viewer's own
 * sidebar pin for the thread on screen, the same action the message menu
 * offers, so a thread is pinned from where it is being read.
 */
import { Pressable } from 'react-native'
import { Pin, PinOff } from 'lucide-react-native'
import { setThreadPinned, useIsThreadPinned } from '../../hooks/useChatItems'

export function ThreadPinButton({ workspaceId, threadRootId }: { workspaceId: string; threadRootId: string }) {
  const pinned = useIsThreadPinned(threadRootId)
  return (
    <Pressable
      onPress={() => void setThreadPinned(threadRootId, threadRootId, workspaceId, !pinned).catch(() => {})}
      accessibilityRole="button"
      accessibilityLabel={pinned ? 'Unpin from sidebar' : 'Pin to sidebar'}
      testID="thread-pin-toggle"
      className="rounded-md p-1.5 active:bg-muted hover:bg-muted"
    >
      {pinned ? <PinOff size={16} className="text-primary" /> : <Pin size={16} className="text-muted-foreground" />}
    </Pressable>
  )
}

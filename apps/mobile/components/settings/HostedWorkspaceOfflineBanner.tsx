// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * "Runs on DrPathak · offline since 3 Dec, 00:37" (SHO-689).
 *
 * A hosted workspace's compute is a paired desktop (SHO-285). When that machine
 * goes away the workspace looked completely normal: the runtime answered
 * `503 host_offline`, chat sends were queued server-side and never replied, and
 * nothing on screen said why. The customer who hit it spent ten hours sending
 * 887 failing calls and then deleted the workspace.
 *
 * So the workspace says it itself, wherever it is opened: the agent landing
 * (`WorkspaceAgentChatScreen` — the screen `/` actually renders), the phone home
 * feed, the pre-landing builder and the project layout, next to
 * `WorkspaceMovedBanner`. One component, because desktop and web both render
 * `apps/mobile`.
 */
import { View } from 'react-native'
import { WifiOff } from 'lucide-react-native'
import { Text } from '../ui/text'
import { useWorkspaceInView } from '../../hooks/useWorkspaceInView'
import { formatOfflineSince } from '../../lib/host-presence'

export function HostedWorkspaceOfflineBanner({ insetTop = 0 }: { insetTop?: number } = {}) {
  const view = useWorkspaceInView()
  // Cloud workspaces have no machine to be away, and until the first answer
  // comes back there is nothing to say — a warning that flashes on every open
  // would be worse than the silence it replaces.
  if (!view || view.host !== 'machine' || !view.hostPresence) return null

  const name = view.hostName || 'that computer'

  if (view.hostPresence === 'online') return null

  if (view.hostPresence === 'heartbeat') {
    // The machine is polling: the tunnel is opening, which the automatic retry
    // handles. Only a quiet line, no warning.
    return (
      <View
        accessibilityRole="status"
        testID="hosted-workspace-reconnecting"
        className="border-b border-border bg-muted/40 px-4 py-1.5"
        style={insetTop ? { marginTop: insetTop } : undefined}
      >
        <Text className="text-xs text-muted-foreground">Reconnecting to {name}…</Text>
      </View>
    )
  }

  const since = formatOfflineSince(view.hostLastSeenAt)
  return (
    <View
      accessibilityRole="alert"
      testID="hosted-workspace-offline-banner"
      className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-2"
      style={insetTop ? { marginTop: insetTop } : undefined}
    >
      <View className="flex-row items-center gap-2">
        <WifiOff size={14} className="text-amber-600 dark:text-amber-400" />
        <Text className="flex-1 text-xs font-medium text-amber-800 dark:text-amber-200">
          Runs on {name}
          {since ? ` · offline since ${since}` : ' · offline'}
        </Text>
      </View>
      <Text className="mt-1 text-xs text-amber-800/90 dark:text-amber-200/90">
        This workspace's agents run on that computer. Open Shogo on {name} and stay signed in to
        bring it back. Messages you send now wait and run when it's back.
      </Text>
      {view.hostIsOwner ? (
        <Text className="mt-1 text-xs text-amber-800/90 dark:text-amber-200/90">
          To run it in Shogo Cloud instead, open Shogo on {name} → Settings → Workspace → Move to
          cloud.
        </Text>
      ) : null}
    </View>
  )
}

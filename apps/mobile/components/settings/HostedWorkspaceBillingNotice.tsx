// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * "This workspace runs on DrPathak." on the billing page (SHO-689 §E).
 *
 * A hosted workspace's compute is a paired desktop. A plan bought here changes
 * its limits and models; it does not move the compute or bring the machine back
 * — and the customer who hit this paid for Business expecting it to fix a
 * desktop that was simply switched off.
 *
 * So the page says both things plainly: where the workspace runs, and which
 * workspace is actually charged. The charge line only appears when it is not
 * this workspace — `resolveBillingWorkspaceId` lends a host owner's plan — so a
 * cloud workspace's page is unchanged.
 */
import { View } from 'react-native'
import { WifiOff, Info } from 'lucide-react-native'
import { Text } from '../ui/text'

export function HostedWorkspaceBillingNotice({
  hostName,
  presence,
  payerName,
}: {
  /** The machine the workspace's agents run on, e.g. "DrPathak". */
  hostName: string
  presence?: 'online' | 'heartbeat' | 'offline' | null
  /** The workspace the plan is billed to, when it is not this one. */
  payerName?: string | null
}) {
  const offline = presence === 'offline'
  const Icon = offline ? WifiOff : Info

  return (
    <View
      accessibilityRole={offline ? 'alert' : undefined}
      testID="hosted-workspace-billing-notice"
      className={
        offline
          ? 'mb-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3'
          : 'mb-4 rounded-xl border border-border bg-muted/40 p-3'
      }
    >
      <View className="flex-row items-start gap-2">
        <Icon
          size={16}
          className={
            offline
              ? 'mt-0.5 shrink-0 text-amber-600 dark:text-amber-400'
              : 'mt-0.5 shrink-0 text-muted-foreground'
          }
        />
        <View className="flex-1">
          <Text
            className={
              offline
                ? 'text-sm font-medium text-amber-800 dark:text-amber-200'
                : 'text-sm font-medium text-foreground'
            }
          >
            This workspace runs on {hostName}
            {offline ? ' — offline right now' : ''}.
          </Text>
          <Text
            className={
              offline
                ? 'mt-1 text-xs text-amber-800/90 dark:text-amber-200/90'
                : 'mt-1 text-xs text-muted-foreground'
            }
          >
            A plan changes your limits and models, not where it runs. If {hostName} is offline,
            upgrading won't bring it back.
          </Text>
          {payerName ? (
            <Text
              className={
                offline
                  ? 'mt-1 text-xs text-amber-800/90 dark:text-amber-200/90'
                  : 'mt-1 text-xs text-muted-foreground'
              }
            >
              Billed to {payerName}, which pays for the workspaces {hostName} runs.
            </Text>
          ) : null}
        </View>
      </View>
    </View>
  )
}

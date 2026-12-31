// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * EnvironmentPicker
 *
 * Popover-based selector (drop-in twin of the model picker in ChatInput)
 * that lets the user choose where an agent session runs:
 *
 *   ☁️ Shogo Cloud         — default. agent runs in a cloud pod.
 *   🖥️ <instance name>     — routes all agent traffic through the Remote
 *                            Control tunnel to that paired machine
 *                            (Phase 1 / shogo-worker + desktop app).
 *
 * No new server endpoint, no new context — reuses:
 *   - useActiveInstance()    (`packages/shared-app/src/hooks/useActiveInstance.tsx`)
 *   - useInstancePicker()    (`packages/shared-app/src/hooks/useInstancePicker.ts`)
 *
 * When an instance is selected, `apps/mobile/app/(app)/projects/[id]/_layout.tsx`
 * already rewrites `agentUrl` through `${apiUrl}/api/instances/:id/p/...`,
 * so the chat + canvas + SSE streams all follow automatically.
 */
import React, { useState, useMemo, useEffect } from "react"
import { View, Text, Pressable, ScrollView, Platform } from "react-native"
import { Cloud, Laptop, Check, RefreshCw } from "lucide-react-native"
import {
  Popover,
  PopoverBackdrop,
  PopoverContent,
} from "@/components/ui/popover"
import { cn } from "@shogo/shared-ui/primitives"
import { useActiveInstance } from "../../contexts/active-instance"
import { useInstancePicker, type Instance } from "@shogo/shared-app/hooks"
import { useActiveWorkspace } from "../../hooks/useActiveWorkspace"
import { API_URL } from "../../lib/api"
import { nativeSessionCookie } from "../../lib/auth-client"
import { usePlatformConfig } from "../../lib/platform-config"
import { useComposerPlusClose } from "./ComposerPlusMenu"
import { WebTooltip } from "./WebTooltip"
import { useIsNativePhoneLayout } from "../../lib/native-phone-layout"
import { Spin } from "@/components/ui/Spin";

function getAuthHeaders(): Record<string, string> {
  if (Platform.OS === "web") return {}
  const cookie = nativeSessionCookie()
  return cookie ? { Cookie: cookie } : {}
}

function StatusDot({ status }: { status: Instance["status"] }) {
  const color =
    status === "online"
      ? "bg-green-500"
      : status === "heartbeat"
      ? "bg-yellow-500"
      : "bg-muted-foreground/40"
  return <View className={cn("h-2 w-2 rounded-full", color)} />
}

export interface EnvironmentPickerProps {
  disabled?: boolean
  prominentMobile?: boolean
  compactMobile?: boolean
  /** `list` renders options inline (plus-sheet). Default is the toolbar icon. */
  presentation?: "icon" | "list"
  /** When presentation is `list`, refresh paired machines when this becomes true. */
  listActive?: boolean
}

export function EnvironmentPicker({ disabled, prominentMobile = false, compactMobile = false, presentation = "icon", listActive = false }: EnvironmentPickerProps) {
  const isNativePhone = useIsNativePhoneLayout()
  const useProminentTrigger = prominentMobile && isNativePhone
  const useCompactTrigger = compactMobile && isNativePhone
  const [open, setOpen] = useState(false)
  const closePlusSheet = useComposerPlusClose()
  const workspace = useActiveWorkspace()
  const platformConfig = usePlatformConfig()
  // Until `/api/config` has answered, assume remote access is on so the picker
  // does not flash the notice on every open (SHO-755).
  const remoteAccessEnabled =
    !platformConfig.configLoaded || platformConfig.features.remoteAccess
  const { instance: activeInstance, setInstance, clearInstance } = useActiveInstance()

  const fetchOptions: RequestInit = useMemo(
    () => ({
      credentials: Platform.OS === "web" ? ("include" as const) : ("omit" as const),
      headers: { ...getAuthHeaders() },
    }),
    [],
  )

  const { instances, loading, connecting, select, disconnect, refresh } = useInstancePicker({
    workspaceId: workspace?.id,
    apiUrl: API_URL ?? "",
    activeInstance,
    setInstance,
    clearInstance,
    fetchOptions,
    remoteAccessEnabled,
  })

  const displayLabel = activeInstance ? activeInstance.name : "Cloud"
  const triggerIcon = activeInstance
    ? <Laptop className="text-emerald-500" size={useCompactTrigger ? 13 : useProminentTrigger ? 16 : 14} />
    : ( <Cloud className="text-muted-foreground" size={useCompactTrigger ? 13 : useProminentTrigger ? 16 : 14} />
  )

  useEffect(() => {
    if (presentation === "list" && listActive && remoteAccessEnabled) refresh()
  }, [listActive, remoteAccessEnabled])

  const menuBody = (
        <View>
          <View className="px-3 pt-3 pb-1 flex-row items-center justify-between">
            <Text className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">
              Run Agent On
            </Text>
            {remoteAccessEnabled && (
              <Pressable
                onPress={() => refresh()}
                accessibilityLabel="Refresh instances"
                className="h-5 w-5 items-center justify-center rounded hover:bg-muted/40"
              >
                <Spin active={loading}>
                  <RefreshCw
                    className={cn("h-3 w-3 text-muted-foreground", loading && "animate-spin")}
                    size={10}
                  />
                </Spin>
              </Pressable>
            )}
          </View>

          {/* Shogo Cloud — default */}
          <Pressable
            onPress={() => {
              clearInstance()
              setOpen(false)
              closePlusSheet?.()
            }}
            disabled={disabled}
            className="flex-row items-center gap-2.5 px-3 py-2.5 active:bg-muted/60"
          >
            <Cloud className="h-4 w-4 text-foreground" size={16} />
            <View className="flex-1">
              <Text className="text-sm font-medium text-foreground">Shogo Cloud</Text>
              <Text className="text-[10px] text-muted-foreground">Default · managed runtime</Text>
            </View>
            {!activeInstance && <Check className="h-4 w-4 text-primary" size={16} />}
          </Pressable>

          <View className="h-px bg-border/50 mx-2" />

          {!remoteAccessEnabled ? (
            <View className="px-3 py-3">
              <Text className="text-sm font-medium text-foreground">
                Remote access is unavailable
              </Text>
              <Text className="text-[11px] text-muted-foreground leading-relaxed mt-1">
                Remote access is turned off on this server, so this device can't control remote machines right now.
              </Text>
            </View>
          ) : (
            <>
              {/* Paired machines */}
              <View className="px-3 pt-2.5 pb-1">
                <Text className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">
                  My Machines
                </Text>
              </View>

              {loading && instances.length === 0 && (
                <View className="px-3 py-4">
                  <Text className="text-xs text-muted-foreground">Loading…</Text>
                </View>
              )}

              {!loading && instances.length === 0 && (
                <View className="px-3 py-3">
                  <Text className="text-xs text-muted-foreground leading-relaxed">
                    No paired machines. Run{" "}
                    <Text className="font-mono text-foreground">shogo worker start</Text>{" "}
                    on a machine to add one.
                  </Text>
                </View>
              )}

              {instances.map((inst) => {
                const isActive = activeInstance?.instanceId === inst.id
                const isConnecting = connecting === inst.id
                return (
                  <Pressable
                    key={inst.id}
                    disabled={isConnecting || disabled}
                    onPress={async () => {
                      await select(inst)
                      setOpen(false)
                      closePlusSheet?.()
                    }}
                    className={cn(
                      "flex-row items-center gap-2.5 px-3 py-2.5 active:bg-muted/60",
                      isConnecting && "opacity-60",
                    )}
                  >
                    <StatusDot status={inst.status} />
                    <View className="flex-1">
                      <Text className="text-sm font-medium text-foreground">
                        {inst.name}
                      </Text>
                      <Text className="text-[10px] text-muted-foreground">
                        {inst.hostname}
                        {inst.os && ` · ${inst.os}`}
                        {inst.status !== "online" && (
                          <Text className="text-amber-600">  · {inst.status}</Text>
                        )}
                      </Text>
                    </View>
                    {isConnecting && (
                      <Text className="text-[10px] text-muted-foreground">connecting…</Text>
                    )}
                    {isActive && <Check className="h-4 w-4 text-primary" size={16} />}
                  </Pressable>
                )
              })}
            </>
          )}

          {activeInstance && (
            <>
              <View className="h-px bg-border/50 mx-2 mt-1" />
              <Pressable
                onPress={() => {
                  disconnect()
                  setOpen(false)
                  closePlusSheet?.()
                }}
                disabled={disabled}
                className="px-3 py-2.5 active:bg-muted/60"
              >
                <Text className="text-xs text-destructive font-medium">
                  Disconnect · fall back to Cloud
                </Text>
              </Pressable>
            </>
          )}
        </View>
  )

  if (presentation === "list") {
    return menuBody
  }

  return (
    <Popover
      placement="top"
      size="xs"
      isOpen={open}
      onOpen={() => { setOpen(true); if (remoteAccessEnabled) refresh() }}
      onClose={() => setOpen(false)}
      trigger={(triggerProps) => (
        <WebTooltip label={`Environment: ${displayLabel}`}>
          <Pressable
            {...triggerProps}
            disabled={disabled}
            hitSlop={useProminentTrigger && !useCompactTrigger ? 6 : undefined}
            accessibilityLabel={`Environment: ${displayLabel}`}
            className={cn(
              useCompactTrigger
                ? "h-7 w-7 items-center justify-center rounded-lg border border-border/45 bg-muted/30"
                : useProminentTrigger
                  ? "h-8 w-8 items-center justify-center rounded-lg border border-border/45 bg-muted/30"
                : "h-[22px] w-[22px] items-center justify-center rounded-md",
              activeInstance && "bg-emerald-500/10",
            )}
          >
            {triggerIcon}
          </Pressable>
        </WebTooltip>
      )}
    >
      <PopoverBackdrop />
      <PopoverContent className="w-[280px] p-0 max-h-[360px]">
        <ScrollView>
          {menuBody}
        </ScrollView>
      </PopoverContent>
    </Popover>
  )
}

// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { useEffect, useRef } from "react"
import { Pressable, ScrollView, Text, View } from "react-native"
import { Image } from "expo-image"
import { BUDDY_ANIM_LABELS, BUDDY_ANIMS, type BuddyAnim, type BuddyPresetId } from "@shogo/shared-app/buddy-assets"
import { BUDDY_LOOPS, BUDDY_STILLS } from "../../../lib/buddy-assets"
import { BUDDY_PRESETS } from "./look"
import { ShogoBuddy, type ShogoBuddyHandle } from "./ShogoBuddy"
import type { BuddyState } from "./buddy-state"
import { cn } from "@shogo/shared-ui/primitives"

interface BuddyCustomizerProps {
  /** The chosen preset. */
  look: BuddyPresetId
  onChange: (preset: BuddyPresetId) => void
  /** Kept for callers that pass the app accent; the renders have their own colours. */
  color?: string
  state?: BuddyState
  previewSize?: number
  /** `compact` fits a phone sheet, `full` a settings page. Both show the same controls. */
  layout?: "full" | "compact"
  inline?: boolean
}

/** Hops the preview whenever the pick changes after the first render. */
function usePreviewHop(preset: BuddyPresetId) {
  const preview = useRef<ShogoBuddyHandle>(null)
  const first = useRef(true)
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    preview.current?.hop()
  }, [preset])
  return preview
}

function PresetTile({
  preset,
  label,
  active,
  size,
  onPress,
}: {
  preset: BuddyPresetId
  label: string
  active: boolean
  size: number
  onPress: () => void
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      aria-selected={active}
      accessibilityLabel={label}
      className={cn(
        "items-center rounded-xl border p-1",
        active ? "border-primary bg-primary/10" : "border-border bg-card active:bg-muted",
      )}
      style={{ width: size + 12 }}
    >
      {active ? (
        <ShogoBuddy preset={preset} size={size} state="idle" />
      ) : (
        <Image source={BUDDY_STILLS[preset]} style={{ width: size, height: size }} contentFit="contain" accessible={false} />
      )}
      <Text className={cn("mt-1 text-[11px] font-semibold", active ? "text-primary" : "text-muted-foreground")}>{label}</Text>
    </Pressable>
  )
}

function LoopPreview({ preset, size }: { preset: BuddyPresetId; size: number }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityLabel="Every animation">
      <View className="flex-row gap-2 pb-1">
        {BUDDY_ANIMS.map((anim: BuddyAnim) => (
          <View key={anim} className="items-center rounded-xl bg-muted p-1" style={{ width: size + 8 }}>
            <Image source={BUDDY_LOOPS[preset][anim]} style={{ width: size, height: size }} contentFit="contain" accessible={false} />
            <Text className="text-[10px] text-muted-foreground">{BUDDY_ANIM_LABELS[anim]}</Text>
          </View>
        ))}
      </View>
    </ScrollView>
  )
}

/**
 * Pick a Shogo: the 12 rendered presets, with a live preview and a row showing
 * every loop. Holds no state; the caller owns and saves the choice.
 */
export function BuddyCustomizer({ look, onChange, state = "idle", previewSize = 120, layout = "full" }: BuddyCustomizerProps) {
  const preview = usePreviewHop(look)
  const tile = layout === "compact" ? 56 : 64
  const loop = layout === "compact" ? 52 : 64

  return (
    <View className="gap-4">
      <View className="items-center justify-end self-center rounded-2xl bg-muted pb-2" style={{ width: previewSize + 48 }}>
        <ShogoBuddy ref={preview} preset={look} size={previewSize} state={state} interactive accessibilityLabel="Your Shogo preview" />
      </View>

      <View className="flex-row flex-wrap justify-center gap-2" accessibilityLabel="Buddies">
        {BUDDY_PRESETS.map((preset) => (
          <PresetTile
            key={preset.id}
            preset={preset.id}
            label={preset.label}
            active={preset.id === look}
            size={tile}
            onPress={() => onChange(preset.id)}
          />
        ))}
      </View>

      <LoopPreview preset={look} size={loop} />
    </View>
  )
}

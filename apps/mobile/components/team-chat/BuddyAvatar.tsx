// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { View } from "react-native"
import { Image } from "expo-image"
import { presetIdForLook, type BuddyLook, type BuddyPresetId } from "../island/buddy/look"
import { BUDDY_AVATARS } from "../../lib/buddy-assets"

/** Tint behind the head crop, kept from the drawn avatar so the chip still reads on light themes. */
export const DEFAULT_BUDDY_AVATAR_COLOR = "#FB8C00"

/**
 * The tint a list row uses behind an agent's buddy. The renders carry their own
 * colours now, so every agent shares the Shogo tint; agents are told apart by
 * their preset, not their body colour.
 */
export function buddyAvatarColor(_look?: Partial<BuddyLook> | BuddyPresetId | null): string {
  return DEFAULT_BUDDY_AVATAR_COLOR
}

export interface BuddyAvatarProps {
  /** The rendered preset. Wins over `look` when both are given. */
  preset?: BuddyPresetId
  /** A saved look (current wire shape or the old accessory shape); mapped to a preset. */
  look?: Partial<BuddyLook> | BuddyPresetId | null
  size?: number
  accessibilityLabel?: string
}

/**
 * A buddy in a list: always the preset's static head crop, never a loop, so a
 * busy channel does not play dozens of animations at once.
 */
export function BuddyAvatar({ preset, look, size = 32, accessibilityLabel }: BuddyAvatarProps) {
  const resolved = preset ?? (typeof look === "string" ? presetIdForLook({ preset: look }) : look ? presetIdForLook(look) : "classic")
  return (
    <View
      accessible
      accessibilityLabel={accessibilityLabel}
      style={{ width: size, height: size, borderRadius: 8, overflow: "hidden", backgroundColor: `${DEFAULT_BUDDY_AVATAR_COLOR}26` }}
      testID="buddy-avatar"
    >
      <Image
        source={BUDDY_AVATARS[resolved]}
        style={{ width: size, height: size }}
        contentFit="contain"
        accessible={false}
        accessibilityIgnoresInvertColors
      />
    </View>
  )
}

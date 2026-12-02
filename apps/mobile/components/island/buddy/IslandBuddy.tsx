// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { useEffect, useRef } from "react"
import { Animated, Easing, Platform, View } from "react-native"
import { BUDDY_ASPECT, type BuddyState } from "./buddy-state"
import type { BuddyPresetId, BuddyLook } from "./look"
import { ShogoBuddy, type ShogoBuddyHandle } from "./ShogoBuddy"

/** How the buddy arrives when its island mode mounts. The renders have no
 * mark-to-character morph, so every entrance is the same short fade. */
export type IslandBuddyEntrance = "logo" | "fold" | "unfold" | "appear" | "character"

/** The character is about two thirds of the frame width; the rest is transparent. */
const BODY_OF_CANVAS = 0.66

/**
 * A Shogo buddy sized by its body diameter and centred in a box, for the
 * island's wings and header. The frame is square and transparent, so it may
 * spill past the box without clipping the character.
 */
export function IslandBuddy({
  body,
  width,
  height,
  state,
  preset,
  look,
  color: _color,
  entrance,
  reducedMotion,
}: {
  /** Body diameter in px. */
  body: number
  width: number
  height: number
  state: BuddyState
  preset?: BuddyPresetId
  look?: Partial<BuddyLook> | BuddyPresetId | null
  /** Kept for call sites that used to tint the drawn body; the renders are fixed. */
  color?: string
  /** Kept for the island's idle rest; the renders have no pointer-following eyes. */
  peek?: boolean
  followPointer?: boolean
  /** Read once, when this buddy mounts. */
  entrance: IslandBuddyEntrance
  reducedMotion: boolean
}) {
  const ref = useRef<ShogoBuddyHandle>(null)
  const size = Math.round(body / BODY_OF_CANVAS)
  const frameHeight = size * BUDDY_ASPECT
  const top = height / 2 - frameHeight / 2
  const fade = useRef(new Animated.Value(entrance === "character" || entrance === "logo" ? 1 : 0)).current

  useEffect(() => {
    if (entrance === "character" || entrance === "logo" || reducedMotion) {
      fade.setValue(1)
      return
    }
    Animated.timing(fade, {
      toValue: 1,
      duration: 220,
      easing: Easing.out(Easing.quad),
      useNativeDriver: Platform.OS !== "web",
    }).start()
  }, [entrance, fade, reducedMotion])

  return (
    <View pointerEvents="none" style={{ width, height }}>
      <Animated.View style={{ position: "absolute", left: (width - size) / 2, top, opacity: fade }}>
        <ShogoBuddy ref={ref} size={size} state={state} preset={preset} look={look} reducedMotion={reducedMotion} />
      </Animated.View>
    </View>
  )
}

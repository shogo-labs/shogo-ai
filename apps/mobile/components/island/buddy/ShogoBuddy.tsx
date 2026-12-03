// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react"
import { Animated, Easing, Platform, Text, View, type StyleProp, type ViewStyle } from "react-native"
import { Image } from "expo-image"
import {
  BUDDY_ANIM_MS,
  buddyPlayback,
  type BuddyAnim,
  type BuddyOverlay,
  type BuddyPresetId,
} from "@shogo/shared-app/buddy-assets"
import { BUDDY_LOOPS, BUDDY_STILLS } from "../../../lib/buddy-assets"
import { presetIdForLook, type BuddyLook } from "./look"
import type { BuddyEmote, BuddyState } from "./buddy-state"

export interface ShogoBuddyHandle {
  /** Plays a one-shot emote loop, then hands back to the state's loop. */
  emote(emote: BuddyEmote): void
  poke(): void
  hop(): void
  appear(): void
  jiggle(strength?: number): void
}

export interface ShogoBuddyProps {
  /** Body width in points; the render is square, so this is also the height. */
  size: number
  state: BuddyState
  /** The rendered preset. Wins over `look` when both are given. */
  preset?: BuddyPresetId
  /** A saved look (current wire shape or the old accessory shape); mapped to a preset. */
  look?: Partial<BuddyLook> | BuddyPresetId | null
  /** Kept for call sites that used to tint the drawn body; the renders are fixed. */
  color?: string
  /** Draw the resting pose instead of playing the loop. */
  still?: boolean
  reducedMotion?: boolean
  /** Click-to-poke, with a button role on web. */
  interactive?: boolean
  /** Accepted for call sites that no longer have eyes to follow the pointer. */
  followPointer?: boolean
  mini?: boolean
  accessibilityLabel?: string
  onDizzy?: () => void
  style?: StyleProp<ViewStyle>
}

function overlayFor(overlay: BuddyOverlay | null): string | null {
  switch (overlay) {
    case "ellipsis":
      return "…"
    case "exclamation":
      return "!"
    case "question":
      return "?"
    case "hearts":
      return "♥"
    case "confetti":
      return "✦"
    case "zzz":
      return "z z"
    default:
      return null
  }
}

/**
 * The Shogo buddy: one rendered loop from the 3D set, with the small mark the
 * state adds drawn on top. Swapping state swaps the source, and because every
 * loop shares one crop and floor line the character never shifts.
 */
export const ShogoBuddy = forwardRef<ShogoBuddyHandle, ShogoBuddyProps>(function ShogoBuddy(
  {
    size,
    state,
    preset,
    look,
    still = false,
    reducedMotion = false,
    interactive = false,
    accessibilityLabel = "Shogo",
    style,
  },
  ref,
) {
  const resolved = useMemo<BuddyPresetId>(() => {
    if (preset) return preset
    if (typeof look === "string") return presetIdForLook({ preset: look })
    return look ? presetIdForLook(look) : "classic"
  }, [preset, look])

  const [emote, setEmote] = useState<BuddyEmote | null>(null)
  const emoteTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const shake = useRef(new Animated.Value(0)).current
  const hop = useRef(new Animated.Value(0)).current
  const fade = useRef(new Animated.Value(1)).current

  const playback = buddyPlayback(state, emote)
  const anim: BuddyAnim = still || reducedMotion ? "idle" : playback.anim
  const overlay = still || reducedMotion ? null : playback.overlay
  const source = still || reducedMotion ? BUDDY_STILLS[resolved] : BUDDY_LOOPS[resolved][anim]

  const run = useCallback(
    (value: Animated.Value, to: number, duration: number) => {
      if (reducedMotion) return
      value.setValue(0)
      Animated.sequence([
        Animated.timing(value, { toValue: to, duration, easing: Easing.out(Easing.quad), useNativeDriver: Platform.OS !== "web" }),
        Animated.timing(value, { toValue: 0, duration, easing: Easing.in(Easing.quad), useNativeDriver: Platform.OS !== "web" }),
      ]).start()
    },
    [reducedMotion],
  )

  useImperativeHandle(
    ref,
    () => ({
      emote(next) {
        if (emoteTimer.current) clearTimeout(emoteTimer.current)
        setEmote(next)
        const duration = BUDDY_ANIM_MS[buddyPlayback(state, next).anim]
        emoteTimer.current = setTimeout(() => setEmote(null), duration)
      },
      poke() {
        run(hop, -0.06, 140)
      },
      hop() {
        run(hop, -0.06, 140)
      },
      appear() {
        if (reducedMotion) return
        fade.setValue(0)
        Animated.timing(fade, { toValue: 1, duration: 240, useNativeDriver: Platform.OS !== "web" }).start()
      },
      jiggle(strength = 0.08) {
        run(shake, strength, 90)
      },
    }),
    [fade, hop, reducedMotion, run, shake, state],
  )

  useEffect(
    () => () => {
      if (emoteTimer.current) clearTimeout(emoteTimer.current)
    },
    [],
  )

  // Error shakes and dizzy wobbles are the only loops that need motion on top.
  useEffect(() => {
    if (reducedMotion || still) return
    const moving = overlay === "shake" || overlay === "wobble"
    if (!moving) return
    const value = overlay === "shake" ? shake : hop
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(value, { toValue: 1, duration: 120, useNativeDriver: Platform.OS !== "web" }),
        Animated.timing(value, { toValue: -1, duration: 120, useNativeDriver: Platform.OS !== "web" }),
        Animated.timing(value, { toValue: 0, duration: 120, useNativeDriver: Platform.OS !== "web" }),
      ]),
    )
    animation.start()
    return () => {
      animation.stop()
      value.setValue(0)
    }
  }, [hop, overlay, reducedMotion, shake, still])

  const mark = overlayFor(overlay)
  const transform = [
    { translateY: hop.interpolate({ inputRange: [-1, 0, 1], outputRange: [-size * 0.05, 0, size * 0.05] }) },
    { translateX: shake.interpolate({ inputRange: [-1, 0, 1], outputRange: [-size * 0.03, 0, size * 0.03] }) },
    { rotate: shake.interpolate({ inputRange: [-1, 0, 1], outputRange: ["-4deg", "0deg", "4deg"] }) },
  ]

  const content = (
    <Animated.View style={[{ width: size, height: size, opacity: fade, transform }, style]}>
      <Image
        source={source}
        style={{ width: size, height: size }}
        contentFit="contain"
        autoplay={!still && !reducedMotion}
        recyclingKey={`${resolved}:${anim}`}
        accessible={false}
        accessibilityIgnoresInvertColors
      />
      {mark ? (
        <Text
          pointerEvents="none"
          className="font-bold text-primary"
          style={{
            position: "absolute",
            top: size * 0.02,
            right: size * 0.06,
            fontSize: Math.max(10, size * 0.16),
          }}
        >
          {mark}
        </Text>
      ) : null}
    </Animated.View>
  )

  if (!interactive) {
    return (
      <View accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {content}
      </View>
    )
  }
  return (
    <View
      accessible
      accessibilityRole="button"
      accessibilityLabel={`${accessibilityLabel}. Press to poke.`}
      onTouchEnd={() => run(hop, -0.06, 140)}
      style={{ width: size, height: size }}
    >
      {content}
    </View>
  )
})

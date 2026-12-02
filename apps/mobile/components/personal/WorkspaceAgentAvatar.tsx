// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { View } from "react-native"
import { useBuddyLook } from "../../contexts/buddy-look"
import { useBuddyStill } from "../../hooks/useBuddyStill"
import { ShogoBuddy } from "../island/buddy/ShogoBuddy"
import type { BuddyState } from "../island/buddy/buddy-state"
import { useIslandAccent } from "../island/island-accent"

interface WorkspaceAgentAvatarProps {
  size?: number
  state?: BuddyState
}

/**
 * A fixed square slot for the workspace companion. The renders are taller than
 * they are wide; keeping the slot square lets the character overflow upward
 * without moving the header.
 *
 * Never `interactive`: both call sites put this inside the header button that
 * opens the profile menu, and web maps an interactive buddy to a real
 * `<button>` — a button inside a button is invalid HTML, so React logs it and
 * Expo's log box covers the bottom of the screen (which swallowed the taps
 * SHO-628's CI hit). Poke belongs on the standalone buddies: the agent profile
 * and the customiser preview.
 */
export function WorkspaceAgentAvatar({ size = 48, state = "idle" }: WorkspaceAgentAvatarProps) {
  const { look } = useBuddyLook()
  const color = useIslandAccent()
  // A buried screen's buddy is off-screen but still drawing: the WebView is a
  // constant CPU and GPU cost on iOS until it is told to hold one frame.
  const still = useBuddyStill()

  return (
    <View
      accessible
      accessibilityLabel="Shogo workspace avatar"
      style={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "flex-end",
        overflow: "visible",
      }}
    >
      <ShogoBuddy
        size={size}
        state={state}
        color={color}
        look={look}
        still={still}
        accessibilityLabel="Shogo workspace avatar"
      />
    </View>
  )
}

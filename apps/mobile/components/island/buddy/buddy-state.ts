// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// The states the buddy reacts to. The character itself is a rendered 3D preset
// (see @shogo/shared-app/buddy-assets for which loop each state plays), so this
// file only carries the vocabulary plus the island's idle-sleep rule.

import type { IslandSession, IslandSnapshot } from "../types"

export type BuddyState =
  | "idle"
  | "working"
  | "thinking"
  | "approval"
  | "question"
  | "error"
  | "finished"
  | "sleeping"
  | "dizzy"

export type BuddyEmote = "love" | "surprised" | "happy" | "annoyed" | "wink" | "proud"

/** The renders are square: the character fills a 256 px frame, transparent around it. */
export const BUDDY_ASPECT = 1

/** Idle for this long with the island open and the buddy dozes off. */
export const BUDDY_SLEEP_AFTER_MS = 10 * 60_000

export function buddyStateForSession(session: Pick<IslandSession, "status">): BuddyState {
  switch (session.status) {
    case "running":
      return "working"
    case "needs_approval":
      return "approval"
    case "needs_answer":
      return "question"
    case "done":
      return "finished"
    default:
      return "idle"
  }
}

const PRIORITY: BuddyState[] = ["error", "approval", "question", "working", "finished", "idle"]

/** The state the main buddy shows for the whole island: whatever needs the
 * user most, then work in progress, then the last finish. */
export function buddyStateForSnapshot(snapshot: IslandSnapshot, now = Date.now()): BuddyState {
  if (snapshot.notice) return "error"
  const states = new Set(snapshot.sessions.map(buddyStateForSession))
  const best = PRIORITY.find((state) => states.has(state)) ?? "idle"
  if (best !== "idle") return best
  const lastActivity = Math.max(0, ...snapshot.sessions.map((s) => s.lastActivityAt ?? 0), snapshot.updatedAt)
  return lastActivity > 0 && now - lastActivity > BUDDY_SLEEP_AFTER_MS ? "sleeping" : "idle"
}

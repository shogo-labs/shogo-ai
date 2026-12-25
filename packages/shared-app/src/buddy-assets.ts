// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// The rendered 3D buddy set: 13 presets, 8 loops each. This module is the one
// place that knows which loop a state or emote plays, and which small mark the
// app draws on top of it, so the API, the app and the desktop island agree
// without shipping the images themselves.

/** The 13 rendered presets, in the order the package ships them. */
export const BUDDY_PRESET_IDS = [
  'classic',
  'kitty',
  'fox',
  'cool',
  'bunny',
  'dragon',
  'wizard',
  'dapper',
  'party',
  'snow-day',
  'dj',
  'visor-bot',
  'tilak',
] as const

export type BuddyPresetId = (typeof BUDDY_PRESET_IDS)[number]

/** The 8 loops every preset has. */
export const BUDDY_ANIMS = [
  'idle',
  'busy',
  'needs-you',
  'celebrate',
  'uh-oh',
  'surprised',
  'love',
  'sleeping',
] as const

export type BuddyAnim = (typeof BUDDY_ANIMS)[number]

/**
 * Marks the app draws over the loop instead of baking one file per state. Each
 * preset therefore ships 8 loops, not the 20-odd states the app has.
 */
export const BUDDY_OVERLAYS = [
  'ellipsis',
  'exclamation',
  'question',
  'hearts',
  'confetti',
  'shake',
  'wobble',
  'zzz',
] as const

export type BuddyOverlay = (typeof BUDDY_OVERLAYS)[number]

export type BuddyStateId =
  | 'idle'
  | 'working'
  | 'thinking'
  | 'approval'
  | 'question'
  | 'error'
  | 'finished'
  | 'sleeping'
  | 'dizzy'

export type BuddyEmoteId = 'love' | 'surprised' | 'happy' | 'annoyed' | 'wink' | 'proud'

const STATE_PLAY: Record<BuddyStateId, { anim: BuddyAnim; overlay: BuddyOverlay | null }> = {
  idle: { anim: 'idle', overlay: null },
  working: { anim: 'busy', overlay: 'ellipsis' },
  thinking: { anim: 'busy', overlay: 'ellipsis' },
  approval: { anim: 'needs-you', overlay: 'exclamation' },
  question: { anim: 'needs-you', overlay: 'question' },
  error: { anim: 'uh-oh', overlay: 'shake' },
  finished: { anim: 'celebrate', overlay: 'confetti' },
  sleeping: { anim: 'sleeping', overlay: 'zzz' },
  dizzy: { anim: 'surprised', overlay: 'wobble' },
}

const EMOTE_PLAY: Record<BuddyEmoteId, { anim: BuddyAnim; overlay: BuddyOverlay | null }> = {
  love: { anim: 'love', overlay: 'hearts' },
  surprised: { anim: 'surprised', overlay: null },
  happy: { anim: 'celebrate', overlay: 'confetti' },
  proud: { anim: 'celebrate', overlay: 'confetti' },
  annoyed: { anim: 'uh-oh', overlay: 'shake' },
  wink: { anim: 'idle', overlay: null },
}

/** The loop a state plays, ignoring any emote. */
export function animForState(state: BuddyStateId): BuddyAnim {
  return (STATE_PLAY[state] ?? STATE_PLAY.idle).anim
}

/** The loop a one-shot emote plays. */
export function animForEmote(emote: BuddyEmoteId): BuddyAnim {
  return (EMOTE_PLAY[emote] ?? EMOTE_PLAY.wink).anim
}

/**
 * The loop to show, and the mark to draw on top of it. An emote wins over the
 * state while it plays, which is how the app plays `love` without the state
 * machinery knowing about it.
 */
export function buddyPlayback(
  state: BuddyStateId,
  emote?: BuddyEmoteId | null,
): { anim: BuddyAnim; overlay: BuddyOverlay | null } {
  if (emote) return EMOTE_PLAY[emote] ?? STATE_PLAY.idle
  return STATE_PLAY[state] ?? STATE_PLAY.idle
}

/** How long one play-through of a loop runs, so an emote can hand back to the state. */
export const BUDDY_ANIM_MS: Record<BuddyAnim, number> = {
  idle: 3600,
  busy: 3000,
  'needs-you': 3000,
  celebrate: 3000,
  'uh-oh': 3000,
  surprised: 3000,
  love: 3000,
  sleeping: 3600,
}

export function isBuddyPresetId(value: unknown): value is BuddyPresetId {
  return typeof value === 'string' && (BUDDY_PRESET_IDS as readonly string[]).includes(value)
}

export function isBuddyAnim(value: unknown): value is BuddyAnim {
  return typeof value === 'string' && (BUDDY_ANIMS as readonly string[]).includes(value)
}

/** Human label for the preset picker. */
export const BUDDY_PRESET_LABELS: Record<BuddyPresetId, string> = {
  classic: 'Classic',
  kitty: 'Kitty',
  fox: 'Fox',
  cool: 'Cool',
  bunny: 'Bunny',
  dragon: 'Dragon',
  wizard: 'Wizard',
  dapper: 'Dapper',
  party: 'Party',
  'snow-day': 'Snow day',
  dj: 'DJ',
  'visor-bot': 'Visor bot',
  tilak: 'Tilak',
}

/** Human label for the loop preview row. */
export const BUDDY_ANIM_LABELS: Record<BuddyAnim, string> = {
  idle: 'Idle',
  busy: 'Busy',
  'needs-you': 'Needs you',
  celebrate: 'Celebrate',
  'uh-oh': 'Uh-oh',
  surprised: 'Surprised',
  love: 'Love',
  sleeping: 'Sleeping',
}

// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Test-only stand-in for `lib/buddy-assets`.
 *
 * The real map is 120 static `require('…​.webp')` calls, which Metro rewrites
 * into asset ids but Bun cannot resolve at all — importing it under `bun test`
 * throws "Cannot find module .../idle.webp" at module load, in every suite that
 * renders a buddy. Tests only need something to pass to <Image source>, so
 * every entry is a stable number keyed by preset and animation.
 */
import { BUDDY_ANIMS, BUDDY_PRESET_IDS } from '@shogo/shared-app/buddy-assets'

let next = 1
const idFor = new Map<string, number>()
function id(key: string): number {
  const existing = idFor.get(key)
  if (existing) return existing
  idFor.set(key, next)
  return next++
}

export const BUDDY_LOOPS = Object.fromEntries(
  BUDDY_PRESET_IDS.map((preset) => [preset, Object.fromEntries(BUDDY_ANIMS.map((anim) => [anim, id(`${preset}/${anim}`)]))]),
) as Record<string, Record<string, number>>

export const BUDDY_STILLS = Object.fromEntries(BUDDY_PRESET_IDS.map((preset) => [preset, id(`${preset}/still`)])) as Record<string, number>

export const BUDDY_AVATARS = Object.fromEntries(BUDDY_PRESET_IDS.map((preset) => [preset, id(`${preset}/avatar`)])) as Record<string, number>

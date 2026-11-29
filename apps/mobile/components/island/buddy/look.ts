// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// Display names and the preset list for the buddy picker. What a look means
// (preset ids, validation, the legacy accessory mapping) lives in
// @shogo/shared-app/buddy-look; the bundled renders live in lib/buddy-assets.

export {
  BUDDY_PRESET_LOOKS,
  DEFAULT_BUDDY_LOOK,
  DEFAULT_BUDDY_PRESET,
  legacyLookForPreset,
  normalizeBuddyColor,
  normalizeBuddyLook,
  presetIdForLook,
  type BuddyLook,
  type BuddyLookWire,
  type BuddyPresetId,
} from "@shogo/shared-app/buddy-look"

export { BUDDY_ANIM_LABELS, BUDDY_PRESET_IDS, BUDDY_PRESET_LABELS } from "@shogo/shared-app/buddy-assets"

import { BUDDY_PRESET_IDS, BUDDY_PRESET_LABELS, type BuddyPresetId } from "@shogo/shared-app/buddy-assets"

export interface BuddyPreset {
  id: BuddyPresetId
  label: string
}

/** The 12 rendered buddies, in the order the picker shows them. */
export const BUDDY_PRESETS: BuddyPreset[] = BUDDY_PRESET_IDS.map((id) => ({ id, label: BUDDY_PRESET_LABELS[id] }))

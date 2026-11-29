// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// The bundled buddy renders. Metro needs a literal `require()` per file, so this
// map is written out; `apps/mobile/scripts/buddy-assets` regenerates the files and
// the test next to it fails if the map and `assets/buddy/` ever disagree.

import type { BuddyAnim, BuddyPresetId } from "@shogo/shared-app/buddy-assets"

/** The 8 loops, per preset. */
export const BUDDY_LOOPS: Record<BuddyPresetId, Record<BuddyAnim, number>> = {
  "classic": {
    "idle": require("../../assets/buddy/classic/idle.webp"),
    "busy": require("../../assets/buddy/classic/busy.webp"),
    "needs-you": require("../../assets/buddy/classic/needs-you.webp"),
    "celebrate": require("../../assets/buddy/classic/celebrate.webp"),
    "uh-oh": require("../../assets/buddy/classic/uh-oh.webp"),
    "surprised": require("../../assets/buddy/classic/surprised.webp"),
    "love": require("../../assets/buddy/classic/love.webp"),
    "sleeping": require("../../assets/buddy/classic/sleeping.webp"),
  },
  "kitty": {
    "idle": require("../../assets/buddy/kitty/idle.webp"),
    "busy": require("../../assets/buddy/kitty/busy.webp"),
    "needs-you": require("../../assets/buddy/kitty/needs-you.webp"),
    "celebrate": require("../../assets/buddy/kitty/celebrate.webp"),
    "uh-oh": require("../../assets/buddy/kitty/uh-oh.webp"),
    "surprised": require("../../assets/buddy/kitty/surprised.webp"),
    "love": require("../../assets/buddy/kitty/love.webp"),
    "sleeping": require("../../assets/buddy/kitty/sleeping.webp"),
  },
  "fox": {
    "idle": require("../../assets/buddy/fox/idle.webp"),
    "busy": require("../../assets/buddy/fox/busy.webp"),
    "needs-you": require("../../assets/buddy/fox/needs-you.webp"),
    "celebrate": require("../../assets/buddy/fox/celebrate.webp"),
    "uh-oh": require("../../assets/buddy/fox/uh-oh.webp"),
    "surprised": require("../../assets/buddy/fox/surprised.webp"),
    "love": require("../../assets/buddy/fox/love.webp"),
    "sleeping": require("../../assets/buddy/fox/sleeping.webp"),
  },
  "cool": {
    "idle": require("../../assets/buddy/cool/idle.webp"),
    "busy": require("../../assets/buddy/cool/busy.webp"),
    "needs-you": require("../../assets/buddy/cool/needs-you.webp"),
    "celebrate": require("../../assets/buddy/cool/celebrate.webp"),
    "uh-oh": require("../../assets/buddy/cool/uh-oh.webp"),
    "surprised": require("../../assets/buddy/cool/surprised.webp"),
    "love": require("../../assets/buddy/cool/love.webp"),
    "sleeping": require("../../assets/buddy/cool/sleeping.webp"),
  },
  "bunny": {
    "idle": require("../../assets/buddy/bunny/idle.webp"),
    "busy": require("../../assets/buddy/bunny/busy.webp"),
    "needs-you": require("../../assets/buddy/bunny/needs-you.webp"),
    "celebrate": require("../../assets/buddy/bunny/celebrate.webp"),
    "uh-oh": require("../../assets/buddy/bunny/uh-oh.webp"),
    "surprised": require("../../assets/buddy/bunny/surprised.webp"),
    "love": require("../../assets/buddy/bunny/love.webp"),
    "sleeping": require("../../assets/buddy/bunny/sleeping.webp"),
  },
  "dragon": {
    "idle": require("../../assets/buddy/dragon/idle.webp"),
    "busy": require("../../assets/buddy/dragon/busy.webp"),
    "needs-you": require("../../assets/buddy/dragon/needs-you.webp"),
    "celebrate": require("../../assets/buddy/dragon/celebrate.webp"),
    "uh-oh": require("../../assets/buddy/dragon/uh-oh.webp"),
    "surprised": require("../../assets/buddy/dragon/surprised.webp"),
    "love": require("../../assets/buddy/dragon/love.webp"),
    "sleeping": require("../../assets/buddy/dragon/sleeping.webp"),
  },
  "wizard": {
    "idle": require("../../assets/buddy/wizard/idle.webp"),
    "busy": require("../../assets/buddy/wizard/busy.webp"),
    "needs-you": require("../../assets/buddy/wizard/needs-you.webp"),
    "celebrate": require("../../assets/buddy/wizard/celebrate.webp"),
    "uh-oh": require("../../assets/buddy/wizard/uh-oh.webp"),
    "surprised": require("../../assets/buddy/wizard/surprised.webp"),
    "love": require("../../assets/buddy/wizard/love.webp"),
    "sleeping": require("../../assets/buddy/wizard/sleeping.webp"),
  },
  "dapper": {
    "idle": require("../../assets/buddy/dapper/idle.webp"),
    "busy": require("../../assets/buddy/dapper/busy.webp"),
    "needs-you": require("../../assets/buddy/dapper/needs-you.webp"),
    "celebrate": require("../../assets/buddy/dapper/celebrate.webp"),
    "uh-oh": require("../../assets/buddy/dapper/uh-oh.webp"),
    "surprised": require("../../assets/buddy/dapper/surprised.webp"),
    "love": require("../../assets/buddy/dapper/love.webp"),
    "sleeping": require("../../assets/buddy/dapper/sleeping.webp"),
  },
  "party": {
    "idle": require("../../assets/buddy/party/idle.webp"),
    "busy": require("../../assets/buddy/party/busy.webp"),
    "needs-you": require("../../assets/buddy/party/needs-you.webp"),
    "celebrate": require("../../assets/buddy/party/celebrate.webp"),
    "uh-oh": require("../../assets/buddy/party/uh-oh.webp"),
    "surprised": require("../../assets/buddy/party/surprised.webp"),
    "love": require("../../assets/buddy/party/love.webp"),
    "sleeping": require("../../assets/buddy/party/sleeping.webp"),
  },
  "snow-day": {
    "idle": require("../../assets/buddy/snow-day/idle.webp"),
    "busy": require("../../assets/buddy/snow-day/busy.webp"),
    "needs-you": require("../../assets/buddy/snow-day/needs-you.webp"),
    "celebrate": require("../../assets/buddy/snow-day/celebrate.webp"),
    "uh-oh": require("../../assets/buddy/snow-day/uh-oh.webp"),
    "surprised": require("../../assets/buddy/snow-day/surprised.webp"),
    "love": require("../../assets/buddy/snow-day/love.webp"),
    "sleeping": require("../../assets/buddy/snow-day/sleeping.webp"),
  },
  "dj": {
    "idle": require("../../assets/buddy/dj/idle.webp"),
    "busy": require("../../assets/buddy/dj/busy.webp"),
    "needs-you": require("../../assets/buddy/dj/needs-you.webp"),
    "celebrate": require("../../assets/buddy/dj/celebrate.webp"),
    "uh-oh": require("../../assets/buddy/dj/uh-oh.webp"),
    "surprised": require("../../assets/buddy/dj/surprised.webp"),
    "love": require("../../assets/buddy/dj/love.webp"),
    "sleeping": require("../../assets/buddy/dj/sleeping.webp"),
  },
  "visor-bot": {
    "idle": require("../../assets/buddy/visor-bot/idle.webp"),
    "busy": require("../../assets/buddy/visor-bot/busy.webp"),
    "needs-you": require("../../assets/buddy/visor-bot/needs-you.webp"),
    "celebrate": require("../../assets/buddy/visor-bot/celebrate.webp"),
    "uh-oh": require("../../assets/buddy/visor-bot/uh-oh.webp"),
    "surprised": require("../../assets/buddy/visor-bot/surprised.webp"),
    "love": require("../../assets/buddy/visor-bot/love.webp"),
    "sleeping": require("../../assets/buddy/visor-bot/sleeping.webp"),
  },
}

/** The resting pose, for reduced motion and list avatars. */
export const BUDDY_STILLS: Record<BuddyPresetId, number> = {
  "classic": require("../../assets/buddy/classic/still.webp"),
  "kitty": require("../../assets/buddy/kitty/still.webp"),
  "fox": require("../../assets/buddy/fox/still.webp"),
  "cool": require("../../assets/buddy/cool/still.webp"),
  "bunny": require("../../assets/buddy/bunny/still.webp"),
  "dragon": require("../../assets/buddy/dragon/still.webp"),
  "wizard": require("../../assets/buddy/wizard/still.webp"),
  "dapper": require("../../assets/buddy/dapper/still.webp"),
  "party": require("../../assets/buddy/party/still.webp"),
  "snow-day": require("../../assets/buddy/snow-day/still.webp"),
  "dj": require("../../assets/buddy/dj/still.webp"),
  "visor-bot": require("../../assets/buddy/visor-bot/still.webp"),
}

/** Head-and-shoulders crop, for list avatars that must never animate. */
export const BUDDY_AVATARS: Record<BuddyPresetId, number> = {
  "classic": require("../../assets/buddy/classic/avatar.webp"),
  "kitty": require("../../assets/buddy/kitty/avatar.webp"),
  "fox": require("../../assets/buddy/fox/avatar.webp"),
  "cool": require("../../assets/buddy/cool/avatar.webp"),
  "bunny": require("../../assets/buddy/bunny/avatar.webp"),
  "dragon": require("../../assets/buddy/dragon/avatar.webp"),
  "wizard": require("../../assets/buddy/wizard/avatar.webp"),
  "dapper": require("../../assets/buddy/dapper/avatar.webp"),
  "party": require("../../assets/buddy/party/avatar.webp"),
  "snow-day": require("../../assets/buddy/snow-day/avatar.webp"),
  "dj": require("../../assets/buddy/dj/avatar.webp"),
  "visor-bot": require("../../assets/buddy/visor-bot/avatar.webp"),
}

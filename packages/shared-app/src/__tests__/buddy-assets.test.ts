// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The state → loop → mark table is the whole of AC-3: every state and emote the
 * app has must land on one of the 8 renders, with the small mark drawn on top
 * instead of a baked file per state.
 *
 * The mapping itself is the one the asset package documents (its README):
 * idle/wink→idle, working/thinking→busy, approval/question→needs-you,
 * finished/happy/proud→celebrate, error/annoyed→uh-oh,
 * surprised/dizzy→surprised, love→love, sleeping→sleeping.
 */
import { describe, expect, test } from 'bun:test'
import {
  BUDDY_ANIMS,
  BUDDY_ANIM_MS,
  BUDDY_PRESET_IDS,
  BUDDY_PRESET_LABELS,
  animForEmote,
  animForState,
  buddyPlayback,
  isBuddyAnim,
  isBuddyPresetId,
  type BuddyEmoteId,
  type BuddyStateId,
} from '../buddy-assets'

const STATES: Record<BuddyStateId, { anim: string; overlay: string | null }> = {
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

const EMOTES: Record<BuddyEmoteId, { anim: string; overlay: string | null }> = {
  love: { anim: 'love', overlay: 'hearts' },
  surprised: { anim: 'surprised', overlay: null },
  happy: { anim: 'celebrate', overlay: 'confetti' },
  proud: { anim: 'celebrate', overlay: 'confetti' },
  annoyed: { anim: 'uh-oh', overlay: 'shake' },
  wink: { anim: 'idle', overlay: null },
}

describe('the 12 presets and 8 loops', () => {
  test('names every preset and every loop', () => {
    expect(BUDDY_PRESET_IDS).toHaveLength(12)
    expect(BUDDY_ANIMS).toHaveLength(8)
    for (const preset of BUDDY_PRESET_IDS) expect(BUDDY_PRESET_LABELS[preset]).toBeTruthy()
    expect(isBuddyPresetId('snow-day')).toBe(true)
    // The three presets the rendered set dropped are not ids any more.
    for (const gone of ['terminal', 'hacker-cat', 'robot-pet']) expect(isBuddyPresetId(gone)).toBe(false)
    expect(isBuddyAnim('needs-you')).toBe(true)
    expect(isBuddyAnim('terminal')).toBe(false)
  })

  test('every loop has a plausible duration', () => {
    for (const anim of BUDDY_ANIMS) {
      const ms = BUDDY_ANIM_MS[anim]
      // The renders are 35–47 frames at 12 fps, so 2.9–3.9 s.
      expect(ms, anim).toBeGreaterThanOrEqual(2_900)
      expect(ms, anim).toBeLessThanOrEqual(3_900)
    }
  })
})

describe('state → loop', () => {
  test('every state plays its loop from the table', () => {
    for (const [state, expected] of Object.entries(STATES)) {
      expect(animForState(state as BuddyStateId), state).toBe(expected.anim as never)
    }
  })

  test('every emote plays its loop from the table', () => {
    for (const [emote, expected] of Object.entries(EMOTES)) {
      expect(animForEmote(emote as BuddyEmoteId), emote).toBe(expected.anim as never)
    }
  })

  test('an unknown state falls back to idle rather than throwing', () => {
    expect(animForState('nonsense' as BuddyStateId)).toBe('idle')
    expect(animForEmote('nonsense' as BuddyEmoteId)).toBe('idle')
  })
})

describe('state → loop and mark', () => {
  test('each state draws its mark over the loop', () => {
    for (const [state, expected] of Object.entries(STATES)) {
      expect(buddyPlayback(state as BuddyStateId), state).toEqual({ anim: expected.anim, overlay: expected.overlay })
    }
  })

  test('a playing emote wins over the state, mark included', () => {
    for (const [emote, expected] of Object.entries(EMOTES)) {
      expect(buddyPlayback('working', emote as BuddyEmoteId), emote).toEqual({ anim: expected.anim, overlay: expected.overlay })
    }
  })

  test('the state is back the moment the emote ends', () => {
    expect(buddyPlayback('sleeping', null)).toEqual({ anim: 'sleeping', overlay: 'zzz' })
    expect(buddyPlayback('sleeping', undefined)).toEqual({ anim: 'sleeping', overlay: 'zzz' })
  })
})

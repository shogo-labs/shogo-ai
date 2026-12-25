// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, test } from 'bun:test'
import {
  BUDDY_FACE_IDS,
  BUDDY_PRESET_LOOKS,
  BUDDY_TOPPER_IDS,
  DEFAULT_BUDDY_LOOK,
  DEFAULT_BUDDY_PRESET,
  legacyLookForPreset,
  normalizeBuddyLook,
  parseBuddyLook,
  presetIdForLook,
  resolveAgentLook,
  seededBuddyPreset,
} from '../buddy-look'
import { BUDDY_PRESET_IDS } from '../buddy-assets'

const ids = Array.from({ length: 60 }, (_, i) => `project-${i}-${(i * 7919).toString(16)}`)

describe('presetIdForLook', () => {
  test('maps every old preset to a rendered preset', () => {
    for (const entry of BUDDY_PRESET_LOOKS) expect(presetIdForLook(entry.look)).toBe(entry.preset)
  })

  test('keeps the 13 kept presets exactly as they were', () => {
    for (const id of BUDDY_PRESET_IDS) expect(presetIdForLook({ preset: id })).toBe(id)
  })

  test('a preset id this build has never heard of falls back to classic', () => {
    // What an app built before `tilak` existed does with a saved `{ preset: 'tilak' }`:
    // it has no render for the id, so it must draw classic rather than nothing.
    expect(presetIdForLook({ preset: 'not-a-preset' })).toBe('classic')
    expect(normalizeBuddyLook('not-a-preset')).toBe('classic')
    expect(normalizeBuddyLook(undefined)).toBe('classic')
    // And the tilak itself is expressible only as a preset: the legacy accessory
    // vocabulary has no row for it, so an old customiser gets the default look.
    expect(legacyLookForPreset('tilak')).toEqual(DEFAULT_BUDDY_LOOK)
  })

  test('maps the three dropped screen-face presets', () => {
    const byId = new Map(BUDDY_PRESET_LOOKS.map((entry) => [entry.id, entry.look]))
    expect(presetIdForLook(byId.get('terminal'))).toBe('visor-bot')
    expect(presetIdForLook(byId.get('hacker-cat'))).toBe('kitty')
    expect(presetIdForLook(byId.get('robot-pet'))).toBe('visor-bot')
  })

  test('a screen face with ears is a kitty in any mix', () => {
    expect(presetIdForLook({ ...DEFAULT_BUDDY_LOOK, face: 'screen', topper: 'ears', neck: 'scarf' })).toBe('kitty')
  })

  test('the topper decides a custom mix', () => {
    const expected: Record<string, string> = {
      ears: 'kitty',
      bear: 'kitty',
      fox: 'fox',
      bunny: 'bunny',
      horns: 'dragon',
      wizard: 'wizard',
      crown: 'dapper',
      party: 'party',
      beanie: 'snow-day',
      headphones: 'dj',
    }
    for (const [topper, preset] of Object.entries(expected)) {
      expect(presetIdForLook({ ...DEFAULT_BUDDY_LOOK, topper, blush: false })).toBe(preset as never)
    }
  })

  test('eyewear decides only when no topper does', () => {
    expect(presetIdForLook({ ...DEFAULT_BUDDY_LOOK, topper: 'none', eyewear: 'sunglasses' })).toBe('cool')
    expect(presetIdForLook({ ...DEFAULT_BUDDY_LOOK, topper: 'none', eyewear: 'nerd' })).toBe('wizard')
    expect(presetIdForLook({ ...DEFAULT_BUDDY_LOOK, topper: 'none', eyewear: 'monocle' })).toBe('dapper')
    expect(presetIdForLook({ ...DEFAULT_BUDDY_LOOK, topper: 'none', eyewear: 'stars' })).toBe('party')
    expect(presetIdForLook({ ...DEFAULT_BUDDY_LOOK, topper: 'none', eyewear: 'goggles' })).toBe('snow-day')
    // Crown plus shades keeps the crown.
    expect(presetIdForLook({ ...DEFAULT_BUDDY_LOOK, topper: 'crown', eyewear: 'sunglasses' })).toBe('dapper')
  })

  test('everything else is the classic Shogo', () => {
    expect(presetIdForLook(DEFAULT_BUDDY_LOOK)).toBe('classic')
    expect(presetIdForLook({ topper: 'halo', color: '#123456' })).toBe('classic')
    expect(presetIdForLook(null)).toBe('classic')
    expect(presetIdForLook('nonsense')).toBe('classic')
  })

  test('every topper and every face lands on a real preset', () => {
    for (const topper of BUDDY_TOPPER_IDS) {
      for (const face of BUDDY_FACE_IDS) {
        const preset = presetIdForLook({ ...DEFAULT_BUDDY_LOOK, topper, face })
        expect(BUDDY_PRESET_IDS).toContain(preset)
      }
    }
  })
})

describe('parseBuddyLook', () => {
  test('accepts the preset shape', () => {
    for (const id of BUDDY_PRESET_IDS) expect(parseBuddyLook({ preset: id })).toEqual({ ok: true, look: { preset: id } })
  })

  test('rejects an unknown preset', () => {
    const parsed = parseBuddyLook({ preset: 'terminal' })
    expect(parsed.ok).toBe(false)
  })

  test('accepts a legacy shape and stores the mapped preset', () => {
    const parsed = parseBuddyLook({ ...DEFAULT_BUDDY_LOOK, topper: 'fox', tail: 'fox' })
    expect(parsed).toEqual({ ok: true, look: { preset: 'fox' } })
  })

  test('rejects an unknown field and a bad colour', () => {
    expect(parseBuddyLook({ preset: 'fox', nope: 1 }).ok).toBe(false)
    expect(parseBuddyLook({ ...DEFAULT_BUDDY_LOOK, color: 'orange' }).ok).toBe(false)
  })
})

describe('legacyLookForPreset', () => {
  test('returns the accessory shape older clients can draw', () => {
    expect(legacyLookForPreset('fox')).toEqual(BUDDY_PRESET_LOOKS.find((entry) => entry.id === 'fox')!.look)
    expect(legacyLookForPreset('classic')).toEqual(DEFAULT_BUDDY_LOOK)
  })
})

describe('seededBuddyPreset', () => {
  test('is deterministic', () => {
    for (const id of ids) expect(seededBuddyPreset(id)).toBe(seededBuddyPreset(id))
  })

  test('spreads agents across most of the set', () => {
    expect(new Set(ids.map(seededBuddyPreset)).size).toBeGreaterThan(8)
  })

  test('always names a real preset', () => {
    for (const id of ids) expect(BUDDY_PRESET_IDS).toContain(seededBuddyPreset(id))
  })
})

describe('resolveAgentLook', () => {
  test('prefers a stored preset', () => {
    expect(resolveAgentLook({ preset: 'party' }, 'p1')).toBe('party')
    // The app's look store hands the hook a bare preset id, not the wire shape.
    expect(resolveAgentLook('party', 'p1')).toBe('party')
    expect(resolveAgentLook('snow-day', null)).toBe('snow-day')
    expect(resolveAgentLook('terminal', 'p1')).toBe(seededBuddyPreset('p1'))
  })

  test('reads a stored legacy look', () => {
    expect(resolveAgentLook({ ...DEFAULT_BUDDY_LOOK, topper: 'headphones' }, 'p1')).toBe('dj')
  })

  test('falls back to the seeded preset for project agents', () => {
    expect(resolveAgentLook(null, 'p1')).toBe(seededBuddyPreset('p1'))
  })

  test('keeps the classic Shogo for the workspace agent', () => {
    expect(resolveAgentLook(null, null)).toBe(DEFAULT_BUDDY_PRESET)
  })
})

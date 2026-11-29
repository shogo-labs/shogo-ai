// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// Which buddy a user or agent shows. The buddy itself is a set of rendered 3D
// presets (see `buddy-assets`), so a saved look is now one preset id. Everything
// saved by the old code-drawn customiser (accessories, colour, finish) is still
// read and mapped to the closest preset, because the API stores it as JSON and
// older app builds keep writing that shape.
//
// Shared by the API (strict validation on save), the app (lenient reads) and,
// via a parity test, the desktop island protocol.

import { BUDDY_PRESET_IDS, isBuddyPresetId, type BuddyPresetId } from './buddy-assets'

export type { BuddyPresetId } from './buddy-assets'

export const BUDDY_TOPPER_IDS = [
  'orb',
  'stubby',
  'ears',
  'fox',
  'bunny',
  'bear',
  'horns',
  'halo',
  'sprout',
  'crown',
  'party',
  'beanie',
  'wizard',
  'headphones',
  'none',
] as const
export const BUDDY_FACE_IDS = ['classic', 'visor', 'screen'] as const
export const BUDDY_TAIL_IDS = ['none', 'fox', 'cat', 'bunny', 'dragon', 'cable'] as const
export const BUDDY_EYEWEAR_IDS = ['none', 'sunglasses', 'nerd', 'monocle', 'stars', '3d', 'goggles'] as const
export const BUDDY_NECK_IDS = ['none', 'scarf', 'bandana', 'bowtie'] as const
export const BUDDY_FINISH_IDS = ['classic', 'modern'] as const

/** What sits on top of the head. */
export type BuddyTopper = (typeof BUDDY_TOPPER_IDS)[number]
/** How the face is drawn. */
export type BuddyFace = (typeof BUDDY_FACE_IDS)[number]
/** What sticks out behind the body. */
export type BuddyTail = (typeof BUDDY_TAIL_IDS)[number]
/** Worn over the eyes; only shows on the classic face. */
export type BuddyEyewear = (typeof BUDDY_EYEWEAR_IDS)[number]
/** Worn round the lower body. */
export type BuddyNeck = (typeof BUDDY_NECK_IDS)[number]
/** Glossy cartoon (`classic`) or flatter and cleaner (`modern`). */
export type BuddyFinishId = (typeof BUDDY_FINISH_IDS)[number]

/**
 * The old code-drawn look. Nothing writes it any more; it is still read, because
 * every saved `buddyLook` and every older app build speaks this shape.
 */
export interface BuddyLook {
  topper: BuddyTopper
  face: BuddyFace
  tail: BuddyTail
  eyewear: BuddyEyewear
  neck: BuddyNeck
  /** Ear-pieces on the sides. */
  bolts: boolean
  /** Rosy cheeks; only shows on the classic face. */
  blush: boolean
  /** Body colour as `#RRGGBB`; null follows the app's accent colour. */
  color: string | null
  finish: BuddyFinishId
}

/** What is stored on a user, project or workspace agent from now on. */
export interface BuddyLookRecord {
  preset: BuddyPresetId
}

const LOOK_KEYS = ['topper', 'face', 'tail', 'eyewear', 'neck', 'bolts', 'blush', 'color', 'finish'] as const

export const DEFAULT_BUDDY_LOOK: BuddyLook = {
  topper: 'orb',
  face: 'classic',
  tail: 'none',
  eyewear: 'none',
  neck: 'none',
  bolts: false,
  blush: true,
  color: null,
  finish: 'classic',
}

/** The buddy the workspace agent (and anyone unsaved) shows. */
export const DEFAULT_BUDDY_PRESET: BuddyPresetId = 'classic'

const dressed = (parts: Partial<BuddyLook>): BuddyLook => ({ ...DEFAULT_BUDDY_LOOK, ...parts })

/**
 * The accessory shape behind each preset, including the three screen-face
 * presets the rendered set dropped. Exact matches map straight through; the
 * three dropped ones map to their nearest render.
 */
export const BUDDY_PRESET_LOOKS: { id: string; preset: BuddyPresetId; look: BuddyLook }[] = [
  { id: 'classic', preset: 'classic', look: DEFAULT_BUDDY_LOOK },
  { id: 'kitty', preset: 'kitty', look: dressed({ topper: 'ears' }) },
  { id: 'fox', preset: 'fox', look: dressed({ topper: 'fox', tail: 'fox' }) },
  { id: 'cool', preset: 'cool', look: dressed({ eyewear: 'sunglasses', blush: false }) },
  { id: 'bunny', preset: 'bunny', look: dressed({ topper: 'bunny', tail: 'bunny' }) },
  { id: 'dragon', preset: 'dragon', look: dressed({ topper: 'horns', tail: 'dragon', blush: false }) },
  { id: 'wizard', preset: 'wizard', look: dressed({ topper: 'wizard', eyewear: 'nerd' }) },
  { id: 'dapper', preset: 'dapper', look: dressed({ topper: 'crown', eyewear: 'monocle', neck: 'bowtie', blush: false }) },
  { id: 'party', preset: 'party', look: dressed({ topper: 'party', eyewear: 'stars', neck: 'bowtie' }) },
  { id: 'snow-day', preset: 'snow-day', look: dressed({ topper: 'beanie', eyewear: 'goggles', neck: 'scarf' }) },
  { id: 'dj', preset: 'dj', look: dressed({ topper: 'headphones', eyewear: 'sunglasses', blush: false }) },
  { id: 'visor-bot', preset: 'visor-bot', look: dressed({ topper: 'stubby', face: 'visor', bolts: true, blush: false }) },
  // Gone from the rendered set: the closest render is used instead.
  { id: 'terminal', preset: 'visor-bot', look: dressed({ topper: 'none', face: 'screen', blush: false }) },
  { id: 'hacker-cat', preset: 'kitty', look: dressed({ topper: 'ears', face: 'screen', blush: false }) },
  { id: 'robot-pet', preset: 'visor-bot', look: dressed({ topper: 'stubby', face: 'screen', tail: 'cable', bolts: true, blush: false }) },
]

/** Topper alone decides the preset when nothing more specific does. */
const TOPPER_PRESET: Partial<Record<BuddyTopper, BuddyPresetId>> = {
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

/** Eyewear is checked after the topper, so a hat plus shades keeps the hat. */
const EYEWEAR_PRESET: Partial<Record<BuddyEyewear, BuddyPresetId>> = {
  sunglasses: 'cool',
  '3d': 'cool',
  nerd: 'wizard',
  monocle: 'dapper',
  stars: 'party',
  goggles: 'snow-day',
}

const oneOf =
  <T extends string>(ids: readonly T[]) =>
  (value: unknown): value is T =>
    (ids as readonly unknown[]).includes(value)

export const isBuddyTopper = oneOf(BUDDY_TOPPER_IDS)
export const isBuddyFace = oneOf(BUDDY_FACE_IDS)
export const isBuddyTail = oneOf(BUDDY_TAIL_IDS)
export const isBuddyEyewear = oneOf(BUDDY_EYEWEAR_IDS)
export const isBuddyNeck = oneOf(BUDDY_NECK_IDS)
export const isBuddyFinish = oneOf(BUDDY_FINISH_IDS)

/** `#RRGGBB` in upper case, or null if `value` isn't a six-digit hex colour. */
export function normalizeBuddyColor(value: unknown): string | null {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toUpperCase() : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function sameLook(a: BuddyLook, b: BuddyLook): boolean {
  return LOOK_KEYS.every((key) => a[key] === b[key])
}

/**
 * The preset a saved or received look stands for. An exact match on one of the
 * old presets wins, so a saved `fox` keeps its fox. Otherwise the face decides a
 * robot look, then the topper, then the eyewear, and anything left is the
 * classic Shogo — which is what the workspace agent and a never-customised user
 * get.
 */
export function presetIdForLook(value: unknown): BuddyPresetId {
  if (!isRecord(value)) return DEFAULT_BUDDY_PRESET
  if (isBuddyPresetId(value.preset)) return value.preset
  const look = normalizeLegacyLook(value)
  const exact = BUDDY_PRESET_LOOKS.find((entry) => sameLook(entry.look, look))
  if (exact) return exact.preset
  if (look.face === 'visor') return 'visor-bot'
  if (look.face === 'screen') return look.topper === 'ears' || look.topper === 'bear' ? 'kitty' : 'visor-bot'
  const byTopper = TOPPER_PRESET[look.topper]
  if (byTopper) return byTopper
  const byEyewear = EYEWEAR_PRESET[look.eyewear]
  if (byEyewear) return byEyewear
  return DEFAULT_BUDDY_PRESET
}

/**
 * Lenient read of the accessory shape: each field falls back to the default on
 * its own, so a value saved by a newer client still keeps what this build knows.
 */
export function normalizeLegacyLook(value: unknown): BuddyLook {
  if (!isRecord(value)) return DEFAULT_BUDDY_LOOK
  const d = DEFAULT_BUDDY_LOOK
  return {
    topper: isBuddyTopper(value.topper) ? value.topper : d.topper,
    face: isBuddyFace(value.face) ? value.face : d.face,
    tail: isBuddyTail(value.tail) ? value.tail : d.tail,
    eyewear: isBuddyEyewear(value.eyewear) ? value.eyewear : d.eyewear,
    neck: isBuddyNeck(value.neck) ? value.neck : d.neck,
    bolts: typeof value.bolts === 'boolean' ? value.bolts : d.bolts,
    blush: typeof value.blush === 'boolean' ? value.blush : d.blush,
    color: normalizeBuddyColor(value.color),
    finish: isBuddyFinish(value.finish) ? value.finish : d.finish,
  }
}

/**
 * Strict parse for writes. `{ preset }` is the shape everything writes now; the
 * old accessory shape is still accepted and mapped, because a desktop or App
 * Store build from before this change keeps sending it.
 */
export function parseBuddyLook(value: unknown): { ok: true; look: BuddyLookRecord } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: 'look must be an object' }
  if ('preset' in value) {
    if (!isBuddyPresetId(value.preset)) {
      return { ok: false, error: `preset must be one of ${BUDDY_PRESET_IDS.join(', ')}` }
    }
    const extra = Object.keys(value).find((key) => key !== 'preset' && !(LOOK_KEYS as readonly string[]).includes(key))
    if (extra) return { ok: false, error: `unknown field "${extra}"` }
    return { ok: true, look: { preset: value.preset } }
  }
  const extra = Object.keys(value).find((key) => !(LOOK_KEYS as readonly string[]).includes(key))
  if (extra) return { ok: false, error: `unknown field "${extra}"` }
  if (!isBuddyTopper(value.topper)) {
    return { ok: false, error: `topper must be one of ${BUDDY_TOPPER_IDS.join(', ')}` }
  }
  if (!isBuddyFace(value.face)) {
    return { ok: false, error: `face must be one of ${BUDDY_FACE_IDS.join(', ')}` }
  }
  const tail = value.tail ?? 'none'
  if (!isBuddyTail(tail)) return { ok: false, error: `tail must be one of ${BUDDY_TAIL_IDS.join(', ')}` }
  const eyewear = value.eyewear ?? 'none'
  if (!isBuddyEyewear(eyewear)) return { ok: false, error: `eyewear must be one of ${BUDDY_EYEWEAR_IDS.join(', ')}` }
  const neck = value.neck ?? 'none'
  if (!isBuddyNeck(neck)) return { ok: false, error: `neck must be one of ${BUDDY_NECK_IDS.join(', ')}` }
  if (typeof value.bolts !== 'boolean' || typeof value.blush !== 'boolean') {
    return { ok: false, error: 'bolts and blush must be booleans' }
  }
  const color = value.color == null ? null : normalizeBuddyColor(value.color)
  if (value.color != null && !color) return { ok: false, error: 'color must be a #RRGGBB hex colour or null' }
  const finish = value.finish ?? 'classic'
  if (!isBuddyFinish(finish)) return { ok: false, error: `finish must be one of ${BUDDY_FINISH_IDS.join(', ')}` }
  return {
    ok: true,
    look: {
      preset: presetIdForLook({
        topper: value.topper,
        face: value.face,
        tail,
        eyewear,
        neck,
        bolts: value.bolts,
        blush: value.blush,
        color,
        finish,
      }),
    },
  }
}

/** Lenient read used everywhere a stored value is shown. */
export function normalizeBuddyLook(value: unknown): BuddyPresetId {
  return presetIdForLook(value)
}

/** The accessory shape to hand to a client that only knows the old customiser. */
export function legacyLookForPreset(preset: BuddyPresetId): BuddyLook {
  const entry = BUDDY_PRESET_LOOKS.find((candidate) => candidate.preset === preset && isBuddyPresetId(candidate.id))
  return entry ? { ...entry.look } : { ...DEFAULT_BUDDY_LOOK }
}

/**
 * What the API sends: the preset plus the accessory fields of that preset, so a
 * desktop or App Store build from before this change still draws the closest
 * thing instead of falling back to a default.
 */
export interface BuddyLookWire extends BuddyLook {
  preset: BuddyPresetId
}

export function buddyLookWire(preset: BuddyPresetId): BuddyLookWire {
  return { preset, ...legacyLookForPreset(preset) }
}

/** 32-bit FNV-1a. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * A stable preset generated from `seed` (an agent's project id), so agents
 * nobody has customised still look different from each other.
 */
export function seededBuddyPreset(seed: string): BuddyPresetId {
  return BUDDY_PRESET_IDS[fnv1a(seed) % BUDDY_PRESET_IDS.length]
}

/**
 * The preset an agent shows: the one saved on it, else one generated from its
 * project id. The workspace agent (no project) keeps the classic Shogo.
 *
 * `stored` is a preset id when the app's look store holds one, and the wire or
 * legacy shape when it comes from an API card — both have to resolve, or every
 * saved look would fall back to the seeded preset (SHO-628 QA).
 */
export function resolveAgentLook(stored: unknown, projectId: string | null): BuddyPresetId {
  if (isBuddyPresetId(stored)) return stored
  if (isRecord(stored)) return presetIdForLook(stored)
  return projectId ? seededBuddyPreset(projectId) : DEFAULT_BUDDY_PRESET
}

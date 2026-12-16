// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The marketing intent a sign-up link arrived with.
 *
 * An Instagram ad points at something like
 * `/sign-up?utm_source=ig&utm_campaign=launch&plan=basic&prompt=build%20me%20a%20site`.
 * Every hop through auth used to drop it: the signed-in redirect to `/` keeps
 * only `chatSessionId`/`embed`, so by the time someone had signed up, the plan,
 * trial, prompt and campaign were gone.
 *
 * This module is the carrier (SHO-613). The auth layout captures the
 * allow-listed keys once — first touch wins per key, so a later `?utm_source=`
 * does not overwrite the ad that actually brought them — and the post-auth
 * redirect replays them.
 *
 * SHO-614 layered three things on top, and both halves matter:
 *
 *  1. The capture also runs from the **root layout's first render**, because
 *     `/sign-up` redirects to `/sign-in` and a redirect that rebuilds the href
 *     drops the query string before the auth layout ever sees it.
 *  2. Verifying the email can happen in another browser, where there is no
 *     storage at all — so the capture also writes a first-party
 *     `__shogo_intent` cookie that rides on the sign-up request, and the server
 *     stores it on the user row.
 *  3. `template` / `app_template` stay folded in here: `pending_template_id` is
 *     still written, so every existing template deep link keeps working.
 *
 * The stored shape is the flat allow-listed map (`readSignupIntent`); the typed
 * view onboarding and the cookie care about (`getSignupIntent`) is derived from
 * it by the shared validator, so there is exactly one copy of the intent.
 */
import { Platform } from 'react-native'
import {
  cleanOffer,
  normalizeSignupIntent,
  serializeSignupIntent,
  type SignupIntent,
  type SignupOffer,
} from '@shogo/shared-app/signup-intent'
import { safeGetItem, safeRemoveItem, safeSetItem } from './safe-storage'

export type { SignupIntent, SignupOffer } from '@shogo/shared-app/signup-intent'

/**
 * The only parameters that survive auth. An allow-list, not "everything":
 * these are the ones a later card reads, and copying an arbitrary query string
 * onto a signed-in URL is how open-redirect and cache-poisoning bugs get in.
 *
 * `plan` / `trial` / `prompt` / `intent` and the `utm_*` set are SHO-613's;
 * `template` / `app_template` are folded in from the older template deep links
 * so one capture covers both (SHO-614).
 */
export const SIGNUP_INTENT_KEYS = [
  'plan',
  'trial',
  'offer',
  'prompt',
  'intent',
  'template',
  'app_template',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
] as const

export type SignupIntentKey = (typeof SIGNUP_INTENT_KEYS)[number]

/** The value as stored: every allow-listed key, stringly typed, first touch wins. */
export type SignupIntentMap = Partial<Record<SignupIntentKey, string>>

export type IntentParams = Record<string, string | string[] | undefined | null>

export const SIGNUP_INTENT_STORAGE_KEY = 'shogo_signup_intent'
export const SIGNUP_INTENT_COOKIE = '__shogo_intent'
/** Same lifetime as the cookie, so both copies stop being trusted together. */
export const SIGNUP_INTENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const COOKIE_MAX_AGE_SECONDS = SIGNUP_INTENT_MAX_AGE_MS / 1000
/** Storage slots the app already reads; folded into the capture below. */
export const PENDING_TEMPLATE_KEY = 'pending_template_id'
export const PENDING_APP_TEMPLATE_KEY = 'pending_app_template'

/**
 * Params the capture consumes, so a refresh can't capture the same link twice.
 * The `utm_*` keys are deliberately absent: the campaign belongs in the address
 * bar for attribution, and the map already holds whatever it needs.
 */
const CONSUMED_PARAMS = ['prompt', 'plan', 'trial', 'intent', 'template', 'app_template']

/**
 * The offer a link carried on THIS load (SHO-734): the URL's `?offer=` seen by
 * `captureSignupIntent`, or a native deep link's (set from the root layout).
 *
 * The stored intent is no substitute: build-first onboarding keeps `offer`
 * behind for the post-build offer card (`clearSignupIntent`), so a stored
 * `offer` can be days old and is not a request to open a checkout now. This
 * one lives in memory only — a reload never reuses it — and the front door
 * takes it (read + cleared) when it acts on it.
 */
let freshOffer: SignupOffer | null = null

/** Record the offer a native deep link carried (no storage, no cookie there). */
export function setFreshOffer(raw: string | null | undefined): void {
  freshOffer = cleanOffer(raw) ?? null
}

/** Read the offer this load carried, and forget it. */
export function takeFreshOffer(): SignupOffer | null {
  const offer = freshOffer
  freshOffer = null
  return offer
}

interface StoredIntent {
  map: SignupIntentMap
  capturedAt?: number
}

function isWeb(): boolean {
  return Platform.OS === 'web' && typeof window !== 'undefined'
}

function cookieAttributes(maxAgeSeconds: number): string {
  const secure = typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; Secure' : ''
  return `; Path=/; Max-Age=${maxAgeSeconds}; SameSite=Lax${secure}`
}

function writeIntentCookie(intent: SignupIntent): void {
  if (!isWeb()) return
  try {
    document.cookie = `${SIGNUP_INTENT_COOKIE}=${serializeSignupIntent(intent)}${cookieAttributes(COOKIE_MAX_AGE_SECONDS)}`
  } catch {
    // A blocked cookie jar only costs cross-device support, never sign-up.
  }
}

function clearIntentCookie(): void {
  if (!isWeb()) return
  try {
    document.cookie = `${SIGNUP_INTENT_COOKIE}=${cookieAttributes(0)}`
  } catch {}
}

/** The allow-listed values present in `params`, with empty ones dropped. */
export function pickSignupIntent(params: IntentParams | null | undefined): SignupIntentMap {
  const picked: SignupIntentMap = {}
  for (const key of SIGNUP_INTENT_KEYS) {
    const raw = params?.[key]
    const value = Array.isArray(raw) ? raw.find((entry) => typeof entry === 'string' && entry.length > 0) : raw
    if (typeof value === 'string' && value.length > 0) picked[key] = value
  }
  return picked
}

/** The stored record, or an empty one when absent, stale or unparseable. */
function readStoredIntent(now: number = Date.now()): StoredIntent {
  if (!isWeb()) return { map: {} }
  const raw = safeGetItem(SIGNUP_INTENT_STORAGE_KEY)
  if (!raw) return { map: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    safeRemoveItem(SIGNUP_INTENT_STORAGE_KEY)
    return { map: {} }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    safeRemoveItem(SIGNUP_INTENT_STORAGE_KEY)
    return { map: {} }
  }
  const record = parsed as Record<string, unknown>
  const capturedAt = typeof record.capturedAt === 'number' && Number.isFinite(record.capturedAt)
    ? record.capturedAt
    : undefined
  if (capturedAt === undefined || now - capturedAt > SIGNUP_INTENT_MAX_AGE_MS) {
    safeRemoveItem(SIGNUP_INTENT_STORAGE_KEY)
    return { map: {} }
  }
  return { map: pickSignupIntent(record as IntentParams), capturedAt }
}

function writeStoredIntent(map: SignupIntentMap): void {
  try {
    safeSetItem(SIGNUP_INTENT_STORAGE_KEY, JSON.stringify({ ...map, capturedAt: Date.now() }))
  } catch {}
}

function searchParamsRecord(): IntentParams {
  try {
    const params = new URLSearchParams(window.location.search)
    const record: IntentParams = {}
    params.forEach((value, key) => {
      record[key] = value
    })
    return record
  } catch {
    return {}
  }
}

/**
 * Strip the consumed params from the address bar. Everything else — `mode`,
 * the `utm_*` set, `chatSessionId`, `ph_did` — belongs to another card and is
 * left exactly as it was.
 */
function stripConsumedParams(): void {
  try {
    const params = new URLSearchParams(window.location.search)
    let changed = false
    for (const name of CONSUMED_PARAMS) {
      if (!params.has(name)) continue
      params.delete(name)
      changed = true
    }
    if (!changed) return
    const qs = params.toString()
    window.history.replaceState({}, '', window.location.pathname + (qs ? `?${qs}` : ''))
  } catch {}
}

/**
 * Read the sign-up intent out of the URL (or out of `params`, when the caller
 * already has them), store it for this browser and for the server, and strip
 * the consumed params from the address bar.
 *
 * Synchronous and idempotent, because two callers need it at different
 * moments: the root layout during its first render (before the
 * `/sign-up` → `/sign-in` redirect can drop the query), and the auth layout
 * with the params it actually landed on. First touch wins per key.
 */
export function captureSignupIntent(params?: IntentParams | null): SignupIntent | null {
  if (!isWeb()) return null
  const fromUrl = params === undefined
  const incoming = pickSignupIntent(fromUrl ? searchParamsRecord() : params)

  // An offer in the URL is a live request (SHO-734); one that is only in the
  // stored map — kept by build-first onboarding — is not. So this reads
  // `incoming`, never the merged map.
  if (incoming.offer) freshOffer = cleanOffer(incoming.offer) ?? null

  // `template` / `app_template` predate this module: keep writing the slots
  // the home screen and the old links already read.
  if (incoming.template) safeSetItem(PENDING_TEMPLATE_KEY, incoming.template)
  if (incoming.app_template) safeSetItem(PENDING_APP_TEMPLATE_KEY, incoming.app_template)

  if (fromUrl) stripConsumedParams()

  // First touch wins per key, so the ad that brought the visitor is the one
  // that gets credited even if a later hop carries a different campaign.
  const merged: SignupIntentMap = { ...incoming, ...readStoredIntent().map }
  if (Object.keys(merged).length === 0) return null

  writeStoredIntent(merged)
  const typed = normalizeSignupIntent(merged)
  if (typed) writeIntentCookie(typed)
  return typed
}

/**
 * The stored map: what the redirect replays and what the app's front door
 * forwards. Empty when nothing was captured (or it aged out).
 */
export function readSignupIntent(now: number = Date.now()): SignupIntentMap {
  return readStoredIntent(now).map
}

/**
 * The typed view onboarding acts on — `prompt` to prefill, `plan`/`trial` for
 * the billing handover. Derived from the same stored map through the shared
 * validator, so the client and the server agree on what a valid intent is.
 */
export function getSignupIntent(now: number = Date.now()): SignupIntent | null {
  return normalizeSignupIntent(readSignupIntent(now))
}

/** Forget it once the first build has started, or once onboarding is done. */
export function clearSignupIntent(options?: { keep?: readonly SignupIntentKey[] }): void {
  if (!isWeb()) return
  const keep = options?.keep ?? []
  const stored = readStoredIntent().map
  const kept: SignupIntentMap = {}
  for (const key of keep) {
    const value = stored[key]
    if (value) kept[key] = value
  }
  if (Object.keys(kept).length === 0) {
    safeRemoveItem(SIGNUP_INTENT_STORAGE_KEY)
    clearIntentCookie()
    return
  }
  // Build-first onboarding (SHO-662) keeps `plan` / `trial` so the trial can be
  // offered when the first build finishes; the prompt has been sent, so it goes.
  writeStoredIntent(kept)
  const typed = normalizeSignupIntent(kept)
  if (typed) writeIntentCookie(typed)
  else clearIntentCookie()
}

/**
 * `path` with the intent appended as a query string. Existing query and hash
 * are preserved, and an empty intent returns the path untouched so a direct
 * visit produces exactly the URL it always did.
 */
export function withSignupIntent(path: string, intent: SignupIntentMap = readSignupIntent()): string {
  const entries = SIGNUP_INTENT_KEYS.flatMap((key) => {
    const value = intent[key]
    return value ? [[key, value] as const] : []
  })
  if (entries.length === 0) return path

  const hashAt = path.indexOf('#')
  const hash = hashAt >= 0 ? path.slice(hashAt) : ''
  const base = hashAt >= 0 ? path.slice(0, hashAt) : path
  const separator = base.includes('?') ? '&' : '?'
  const query = entries.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&')
  return `${base}${separator}${query}${hash}`
}

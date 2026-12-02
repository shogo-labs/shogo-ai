// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The Meta pixel's start-up: consent, load, init, PageView (SHO-635).
 *
 * The pixel used to be inlined into the studio's `index.html` by
 * `scripts/inject-analytics.js` (and, for deployed images, by
 * `docker/shogo-runtime-env.sh`), which fired `init` + `PageView` before any of
 * our code ran. That is fine in the US and unlawful in the EEA/UK/CH, and the
 * studio is one bundle for both regions — so the gate has to run in the app,
 * where the visitor's edge country and their stored choice are both known.
 *
 * The injected snippet now only defines the `fbq` queue stub and hands over the
 * pixel id. Nothing third-party is fetched and nothing is sent until
 * `bootstrapAdTracking()` has a country and a decision:
 *
 *  - outside the consent blocklist → grant, load, init, one PageView;
 *  - inside it, choice granted    → the same;
 *  - inside it, no choice yet     → revoke, show the banner, send nothing;
 *  - inside it, choice declined   → revoke, no banner, send nothing.
 */
import { Platform } from 'react-native'
import { API_URL } from './api-url'
import {
  AD_CONSENT_COOKIE,
  AD_COUNTRY_COOKIE,
  isAdConsentRequiredCountry,
} from '@shogo/shared-app/conversion-events'
import { getRuntimeFbPixelId } from './runtime-env'
import { safeGetItem, safeSetItem } from './safe-storage'

declare global {
  interface Window {
    fbq?: (...args: unknown[]) => void
    __shogoFbPixelId?: string
  }
}

/** Persisted choice: 'granted' | 'denied'. Absent means "never asked". */
const CHOICE_KEY = 'shogo_ad_consent'
/** The last edge country we were told, so a failed lookup can still gate. */
const COUNTRY_KEY = 'shogo_ad_country'
/** Remembered user for advanced matching, replayed once consent arrives. */
const ADVANCED_MATCHING_KEY = 'shogo_ad_advanced_matching'
const FB_EVENTS_SCRIPT_ID = 'shogo-fb-pixel'

export interface AdTrackingState {
  /** The edge country the API reported, when the look-up answered. */
  country: string | null
  consentRequired: boolean
  /** `null` = never asked; `false` = declined; `true` = accepted. */
  choice: boolean | null
  /** Show the cookie banner (required country × no choice yet). */
  bannerVisible: boolean
  /** The pixel has been loaded and initialised for this page. */
  pixelActive: boolean
}

interface AdvancedMatching {
  em?: string
  external_id?: string
}

const INITIAL_STATE: AdTrackingState = {
  country: null,
  consentRequired: false,
  choice: null,
  bannerVisible: false,
  pixelActive: false,
}

let state: AdTrackingState = { ...INITIAL_STATE }
let bootstrapped: Promise<void> | null = null
let lastAdvancedMatching: AdvancedMatching | null = null
let initialisedMatchKey: string | null = null
const listeners = new Set<(next: AdTrackingState) => void>()

function isWeb(): boolean {
  return Platform.OS === 'web' && typeof window !== 'undefined' && typeof document !== 'undefined'
}

function fbq(...args: unknown[]) {
  if (!isWeb()) return
  window.fbq?.(...args)
}

function setState(patch: Partial<AdTrackingState>) {
  state = { ...state, ...patch }
  for (const listener of listeners) listener(state)
}

export function getAdTrackingState(): AdTrackingState {
  return state
}

export function subscribeAdTracking(listener: (next: AdTrackingState) => void): () => void {
  listeners.add(listener)
  listener(state)
  return () => {
    listeners.delete(listener)
  }
}

/** Test seam: forget everything this module remembers about the page. */
export function __resetAdTrackingForTest(): void {
  state = { ...INITIAL_STATE }
  bootstrapped = null
  lastAdvancedMatching = null
  initialisedMatchKey = null
  listeners.clear()
}

/**
 * `fbq`'s own queue stub, so a call made before the library arrives is queued
 * rather than dropped. The injected snippet defines the same shape; whichever
 * runs first wins and the other is a no-op.
 */
function ensureFbqStub() {
  if (!isWeb() || window.fbq) return
  const stub = ((...args: unknown[]) => {
    stub.queue.push(args)
  }) as unknown as ((...args: unknown[]) => void) & { queue: unknown[][]; loaded: boolean; version: string }
  stub.queue = []
  stub.loaded = true
  stub.version = '2.0'
  window.fbq = stub as unknown as typeof window.fbq
}

/** Fetch Meta's library — only ever after consent, never before. */
function loadFbEventsScript() {
  if (!isWeb() || document.getElementById(FB_EVENTS_SCRIPT_ID)) return
  const script = document.createElement('script')
  script.id = FB_EVENTS_SCRIPT_ID
  script.async = true
  script.src = 'https://connect.facebook.net/en_US/fbevents.js'
  document.head.appendChild(script)
}

function readCookie(name: string): string | null {
  if (!isWeb() || !document.cookie) return null
  for (const part of document.cookie.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    if (part.slice(0, eq).trim() !== name) continue
    try {
      return decodeURIComponent(part.slice(eq + 1).trim())
    } catch {
      return part.slice(eq + 1).trim()
    }
  }
  return null
}

function writeCookie(name: string, value: string, maxAgeSeconds: number) {
  if (!isWeb()) return
  const host = window.location?.hostname ?? ''
  const domain = host === 'shogo.ai' || host.endsWith('.shogo.ai') ? '; Domain=.shogo.ai' : ''
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${maxAgeSeconds}; SameSite=Lax${domain}`
}

/** The visitor's stored choice, from the cookie the sign-up POST can carry. */
export function readAdConsentChoice(): boolean | null {
  const raw = readCookie(AD_CONSENT_COOKIE) ?? safeGetItem(CHOICE_KEY)
  if (raw === 'granted') return true
  if (raw === 'denied') return false
  return null
}

function rememberChoice(granted: boolean) {
  const value = granted ? 'granted' : 'denied'
  safeSetItem(CHOICE_KEY, value)
  writeCookie(AD_CONSENT_COOKIE, value, 180 * 24 * 60 * 60)
}

function rememberCountry(country: string | null) {
  if (!country) return
  safeSetItem(COUNTRY_KEY, country)
  writeCookie(AD_COUNTRY_COOKIE, country, 24 * 60 * 60)
}

function storedCountry(): string | null {
  return readCookie(AD_COUNTRY_COOKIE) ?? safeGetItem(COUNTRY_KEY)
}

/**
 * The visitor's country, from the API's edge (`CF-IPCountry`).
 *
 * A failed look-up falls back to the country we were told last and, failing
 * that, to `null` — which the caller treats as consent-required. Getting this
 * wrong the other way (tracking an EEA visitor because a request timed out) is
 * the expensive mistake.
 */
async function fetchRegion(): Promise<{ country: string | null; consentRequired: boolean } | null> {
  try {
    const response = await fetch(`${API_URL}/api/analytics/region`, { credentials: 'include' })
    if (!response.ok) return null
    const body = await response.json() as { country?: string | null; consentRequired?: boolean }
    const country = typeof body.country === 'string' && body.country ? body.country.toUpperCase() : null
    return { country, consentRequired: body.consentRequired ?? isAdConsentRequiredCountry(country) }
  } catch {
    return null
  }
}

function pixelId(): string | undefined {
  return getRuntimeFbPixelId() ?? (isWeb() ? window.__shogoFbPixelId : undefined)
}

/**
 * Load + init the pixel for this page, once. `init` carries the advanced
 * matching parameters (lowercased email, external id) when we know them, which
 * is what lifts Meta's match quality above a bare cookie.
 */
function activatePixel(matching: AdvancedMatching | null) {
  const id = pixelId()
  if (!isWeb() || !id) return
  ensureFbqStub()
  fbq('consent', 'grant')
  loadFbEventsScript()

  const key = matching ? `${matching.external_id ?? ''}|${matching.em ?? ''}` : ''
  if (!state.pixelActive) {
    fbq('init', id, matching ?? undefined)
    fbq('track', 'PageView')
    initialisedMatchKey = key
    setState({ pixelActive: true })
    return
  }
  // Already running: a later sign-in still has to attach the person, once.
  if (key && key !== initialisedMatchKey) {
    fbq('init', id, matching ?? undefined)
    initialisedMatchKey = key
  }
}

function revokePixel() {
  if (!isWeb()) return
  ensureFbqStub()
  fbq('consent', 'revoke')
}

function applyDecision(matching: AdvancedMatching | null) {
  if (state.consentRequired && state.choice !== true) {
    revokePixel()
    return
  }
  activatePixel(matching ?? lastAdvancedMatching)
}

/**
 * Start (or deliberately not start) the pixel. Safe to call more than once:
 * the work happens on the first call only.
 */
export function bootstrapAdTracking(): Promise<void> {
  if (!isWeb() || !pixelId()) return Promise.resolve()
  if (bootstrapped) return bootstrapped

  bootstrapped = (async () => {
    ensureFbqStub()
    lastAdvancedMatching = rememberedAdvancedMatching()
    const region = await fetchRegion()
    const country = region?.country ?? storedCountry()
    // A failed look-up with nothing remembered is the one case we cannot
    // decide, and deciding wrong here means tracking an EEA visitor without
    // consent — so it asks (banner), and answering it starts the pixel.
    const consentRequired = region
      ? region.consentRequired
      : country
        ? isAdConsentRequiredCountry(country)
        : true
    rememberCountry(country)

    const choice = readAdConsentChoice()
    setState({
      country,
      consentRequired,
      choice,
      bannerVisible: consentRequired && choice === null,
    })
    applyDecision(lastAdvancedMatching)
  })()

  return bootstrapped
}

/** Tell the server so the attribution row carries the choice (no PII). */
function reportChoice(granted: boolean) {
  if (!isWeb()) return
  try {
    void fetch(`${API_URL}/api/analytics/ad-consent`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ granted }),
    }).catch(() => {})
  } catch {}
}

/** The visitor accepted: remember it, start the pixel, stop asking. */
export function acceptAdConsent(): void {
  rememberChoice(true)
  setState({ choice: true, bannerVisible: false })
  applyDecision(lastAdvancedMatching)
  reportChoice(true)
}

/** The visitor declined: remember it, keep the pixel off, stop asking. */
export function declineAdConsent(): void {
  rememberChoice(false)
  setState({ choice: false, bannerVisible: false })
  revokePixel()
  reportChoice(false)
}

/**
 * Advanced matching after authentication (SHO-635): the person's lowercased
 * email and our user id, so Meta can match the browser events to the same
 * person the Conversions API reports. Initialised once per user id, and only
 * when the pixel is allowed to run — otherwise it is remembered and replayed
 * when consent arrives.
 */
export function initPixelAdvancedMatching(params: {
  email?: string | null
  userId?: string | null
}): void {
  if (!isWeb()) return
  const em = typeof params.email === 'string' ? params.email.trim().toLowerCase() : ''
  const external_id = typeof params.userId === 'string' ? params.userId.trim() : ''
  if (!em && !external_id) return

  const matching: AdvancedMatching = {
    ...(em ? { em } : {}),
    ...(external_id ? { external_id } : {}),
  }
  lastAdvancedMatching = matching
  safeSetItem(ADVANCED_MATCHING_KEY, JSON.stringify(matching))

  if (!state.pixelActive) return
  activatePixel(matching)
}

/** The matching we remembered from an earlier page load, for the first init. */
export function rememberedAdvancedMatching(): AdvancedMatching | null {
  if (lastAdvancedMatching) return lastAdvancedMatching
  const raw = safeGetItem(ADVANCED_MATCHING_KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as AdvancedMatching
    lastAdvancedMatching = parsed
    return parsed
  } catch {
    return null
  }
}

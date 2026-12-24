// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The conversion contract shared by the browser and the server (SHO-611).
 *
 * Meta only dedupes a Conversions API event against a pixel event when both
 * carry the same `event_name` + `event_id` on the same pixel. The ids and the
 * first-party cookie names therefore live here, imported by
 * `apps/mobile/lib/tracking.ts` and by `apps/api/src/lib/meta-capi.ts`, so the
 * two sides cannot drift apart.
 *
 * Also the one cookie contract the marketing site follows (card 5): write
 * `__shogo_utm` on `Domain=.shogo.ai` as URL-encoded JSON in the
 * `AttributionCookiePayload` shape, and append the visitor's PostHog
 * `distinct_id` to studio links as `ph_did`.
 */

/** First-party cookie the website (or the studio app) stores attribution in. */
export const SHOGO_UTM_COOKIE = '__shogo_utm'
/** Meta's click id cookie. */
export const META_FBC_COOKIE = '_fbc'
/** Meta's browser id cookie. */
export const META_FBP_COOKIE = '_fbp'
/** Query parameter, and the key inside `__shogo_utm`, carrying PostHog's id. */
export const POSTHOG_DISTINCT_ID_PARAM = 'ph_did'

/** How long the attribution cookie lives: 90 days, in seconds. */
export const ATTRIBUTION_COOKIE_MAX_AGE_SECONDS = 90 * 24 * 60 * 60

/** The JSON blob `__shogo_utm` carries. Every field is optional. */
export interface AttributionCookiePayload {
  utmSource?: string
  utmMedium?: string
  utmCampaign?: string
  /** Meta's stable ad-platform campaign id, passed as `utm_id`. */
  utmId?: string
  utmContent?: string
  utmTerm?: string
  referrer?: string
  landingPage?: string
  fbclid?: string
  gclid?: string
  phDid?: string
}

/** `signup_<userId>` — the id both `trackSignUp` and `CompleteRegistration` use. */
export function signupEventId(userId: string): string {
  return `signup_${userId}`
}

/** A purchase's id is the Stripe checkout session id itself. */
export function purchaseEventId(checkoutSessionId: string): string {
  return checkoutSessionId
}

/**
 * `InitiateCheckout`'s id: the checkout session id (SHO-709).
 *
 * The browser fires the pixel event with the value `createCheckoutSession`
 * returned and the server fires the Conversions API event when it creates that
 * same session, so the two collapse into one conversion instead of counting the
 * button tap — which is what used to happen, 97 times, before any session
 * existed. No prefix: Meta treats `event_name` + `event_id` as one pair, and a
 * session can never also be a `Purchase` for a different event name.
 */
export function initiateCheckoutEventId(checkoutSessionId: string): string {
  return checkoutSessionId
}

/**
 * A free trial's id, anchored to the *checkout session* (SHO-635).
 *
 * The browser reaches the success page with `session_id` and the server sees
 * the same session in `checkout.session.completed`, so this is the one id both
 * sides can compute — a subscription id would not be available to the browser.
 * The `trial_` prefix keeps it from ever colliding with the session id a
 * Purchase uses for the same session (a $0 trial sends no Purchase at all).
 */
export function trialEventId(checkoutSessionId: string): string {
  return `trial_${checkoutSessionId}`
}

/**
 * The server-only `Activated` custom event's id (SHO-635): one per user, ever.
 * Anchoring on the user — not the first turn — is what makes a retried or
 * concurrent first turn dedupe in Meta even if two sends escaped.
 */
export function activatedEventId(userId: string): string {
  return `activated_${userId}`
}

/**
 * The server-only `Engaged` custom event's id (SHO-708): one per user, ever.
 *
 * `Engaged` is the 5th typed message inside the first 24 hours — the point where
 * a sign-up has actually started a conversation rather than answered one
 * message. Anchoring on the user means a retried send, or two turns racing each
 * other, still dedupe in Meta.
 */
export function engagedEventId(userId: string): string {
  return `engaged_${userId}`
}

/**
 * The server-only `Returned` custom event's id (SHO-708): one per user, ever.
 *
 * `Returned` is a typed message 20h–7d after sign-up — someone who came back on
 * their own the next day, which on the ad account converts ~6× the base rate.
 */
export function returnedEventId(userId: string): string {
  return `returned_${userId}`
}

/**
 * A trial→paid conversion's id, anchored to the *subscription* (SHO-618).
 *
 * A free trial's checkout reports no purchase (`amount_total` is 0), and the
 * first real money arrives later as an `invoice.payment_succeeded`. Keying on
 * the subscription rather than that invoice keeps every retried or re-sent
 * invoice on one id. The `inv_` prefix keeps it from ever *equalling* a `cs_…`
 * session id; what actually stops a trial counting twice is upstream — its $0
 * checkout produces no purchase, and only the first post-trial invoice
 * qualifies.
 */
export function invoicePurchaseEventId(subscriptionId: string): string {
  return `inv_${subscriptionId}`
}

/**
 * Countries whose visitors must opt in before any ad tracking (EEA 27 + UK +
 * Switzerland), by ISO-3166 alpha-2 (SHO-635).
 *
 * `studio.shogo.ai` is one bundle for every region, so the gate cannot be a
 * separate build: it is decided per visitor from the edge country the API reads
 * off `CF-IPCountry`. Keep this list in one place — the browser gate, the signup
 * attribution row and every server CAPI send read it from here.
 */
export const AD_CONSENT_REQUIRED_COUNTRIES: readonly string[] = [
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR',
  'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK',
  'SI', 'ES', 'SE',
  'GB', 'CH',
]

/** First-party cookie the app writes the visitor's ad-consent choice to. */
export const AD_CONSENT_COOKIE = '__shogo_ad_consent'
/** First-party cookie the app writes the last edge country it was told. */
export const AD_COUNTRY_COOKIE = '__shogo_ad_country'

/** Is this an EEA/UK/CH visitor, i.e. one who must consent before ad tracking? */
export function isAdConsentRequiredCountry(country: string | null | undefined): boolean {
  const code = country?.trim().toUpperCase()
  return !!code && AD_CONSENT_REQUIRED_COUNTRIES.includes(code)
}

/**
 * Whether the server may send an ad conversion for this person.
 *
 * A visitor outside the consent blocklist is fine as before; one inside it is
 * only fine once they have accepted the banner. `null` consent means "never
 * asked", which is not consent.
 */
export function adConversionsAllowed(attribution: {
  country?: string | null
  adConsent?: boolean | null
} | null | undefined): boolean {
  if (!isAdConsentRequiredCountry(attribution?.country)) return true
  return attribution?.adConsent === true
}

/**
 * Meta's documented `_fbc` value: `fb.1.<click time in ms>.<fbclid>`.
 *
 * The subdomain index is always 1: Shogo's pixel is on the root domain and has
 * no subdomain-indexed variants.
 */
export function buildFbcFromFbclid(fbclid: string, clickedAt: number = Date.now()): string {
  return `fb.1.${clickedAt}.${fbclid}`
}

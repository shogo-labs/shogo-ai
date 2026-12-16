// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { cleanOffer, type SignupOffer } from '@shogo/shared-app/signup-intent'
import { SIGNUP_INTENT_KEYS } from './signup-intent'

/**
 * Where `/` sends a signed-in user, and with which query string.
 *
 * `apps/mobile/app/index.tsx` is the app's front door: every full page load of
 * `/` enters there and redirects into the `(app)` group. A bare
 * `<Redirect href="/(app)" />` dropped the incoming query string, so a link
 * like `/?chatSessionId=X` — written by the workspace agent chat so a reload,
 * a second tab or Back reopens the chat that is running — arrived at the
 * landing with no `chatSessionId`, and the landing minted a fresh empty chat
 * instead (SHO-300).
 *
 * Only the parameters the landing itself understands are forwarded. `workspace`
 * is deliberately not one of them: on `/agent` and `/(app)` it is the guarded
 * "a link wants to move you" input (SHO-284, `adoptableWorkspaceParam`), and
 * handing that flow a workspace on every `/` load would change which code path
 * decides the active workspace. `file` goes with it for the same reason.
 *
 * The sign-up intent keys (`plan`, `trial`, `prompt`, `utm_*`) ride along in
 * both directions, because an Instagram ad link is followed through `/` by
 * exactly the visitors this front door exists for (SHO-613): the redirect to
 * onboarding has to keep them (`onboardingRedirectHref`), and so does the
 * redirect into the app for an account that already finished onboarding.
 */

/**
 * The query parameters the landing keeps. Anything else is dropped.
 *
 * `SIGNUP_INTENT_KEYS` is spread rather than repeated so the allow-list that
 * captures the intent and the list that forwards it can never drift apart.
 */
const FORWARDED_PARAMS = ['chatSessionId', 'embed', ...SIGNUP_INTENT_KEYS] as const

export type RootQueryParams = Record<
  string,
  string | string[] | undefined | null
>

export interface AppRedirectTarget {
  pathname: '/(app)'
  params: Record<string, string | string[]>
}

export interface OnboardingRedirectTarget {
  pathname: '/(onboarding)'
  params: Record<string, string | string[]>
}

export interface OfferRedirectTarget {
  pathname: '/(app)/billing'
  params: { offer: SignupOffer; entry: 'offer_link' }
}

export interface OfferRedirectInput {
  /** The params `/` was opened with. */
  params: RootQueryParams | null | undefined
  /** The offer this load captured (in memory only — see `signup-intent.ts`). */
  freshOffer?: SignupOffer | string | null
  /** `Platform.OS`. */
  platform: string
  /** A desktop/local API has no intro offers to sell. */
  localMode: boolean
}

/** The first non-empty string for `key` in `params`, or null. */
function paramString(
  params: RootQueryParams | null | undefined,
  key: string,
): string | null {
  const value = params?.[key]
  const first = Array.isArray(value)
    ? value.find((entry) => typeof entry === 'string' && entry.length > 0)
    : value
  return typeof first === 'string' && first.length > 0 ? first : null
}

/**
 * Where an offer link (`?offer=india_intro`, SHO-734) sends a signed-in,
 * onboarded user: straight to the billing page's offer checkout. Until now the
 * offer was only ever acted on inside first-time onboarding, so anyone who
 * already had an account landed on the home screen and the offer was dropped.
 *
 * The checkout itself is the existing `?offer=` handling on `/(app)/billing`;
 * this only decides whether `/` should go there instead of `/(app)`.
 *
 * Only an offer that arrived **on this load** counts: the URL's param, or the
 * fresh offer captured from it / from a native deep link. A `offer` left in
 * storage by build-first onboarding is never acted on — otherwise every later
 * reload of `/` would bounce the person to billing.
 *
 * Returns null when:
 *  - there is no valid offer (an unknown key cannot invent a discount);
 *  - this is a desktop/local API — no intro offers exist there;
 *  - it is iOS — Apple in-app purchase cannot sell a Stripe INR coupon (the
 *    user can still claim it from Safari on the web);
 *  - the link names a chat or an embed — that is not an offer link;
 *  - the URL is the return from a Checkout this app opened (`checkout=…`,
 *    `session_id=…`), which would otherwise loop a cancelled Checkout straight
 *    back into a new one.
 */
export function offerRedirectHref(
  input: OfferRedirectInput,
): OfferRedirectTarget | null {
  const { params, freshOffer, platform, localMode } = input
  if (localMode) return null
  if (platform === 'ios') return null
  if (paramString(params, 'chatSessionId') || paramString(params, 'embed')) return null
  if (paramString(params, 'checkout') || paramString(params, 'session_id')) return null
  const offer = cleanOffer(paramString(params, 'offer')) ?? cleanOffer(freshOffer ?? undefined)
  if (!offer) return null
  return { pathname: '/(app)/billing', params: { offer, entry: 'offer_link' } }
}

/**
 * The `FORWARDED_PARAMS` that carry a value, as expo-router `params`. Empty
 * values are dropped (an `?a=&b=` link means nothing to the landing, and
 * expo-router would otherwise serialise them into the next URL).
 */
function forwardedParams(params: RootQueryParams | null | undefined): Record<string, string | string[]> {
  const forwarded: Record<string, string | string[]> = {}
  for (const key of FORWARDED_PARAMS) {
    const value = params?.[key]
    if (Array.isArray(value)) {
      const kept = value.filter(
        (entry) => typeof entry === 'string' && entry.length > 0,
      )
      if (kept.length > 0) forwarded[key] = kept
      continue
    }
    if (typeof value === 'string' && value.length > 0) forwarded[key] = value
  }
  return forwarded
}

/**
 * The redirect target for the params `/` was opened with: the plain route when
 * there is nothing to forward, otherwise the route plus the parameters above
 * that carry a value.
 */
export function appRedirectHref(
  params: RootQueryParams | null | undefined,
): '/(app)' | AppRedirectTarget {
  const forwarded = forwardedParams(params)
  if (Object.keys(forwarded).length === 0) return '/(app)'
  return { pathname: '/(app)', params: forwarded }
}

/**
 * The same rule for `/` → onboarding: a visitor who signs up from an ad must
 * still have `plan`/`utm_*` in the URL when onboarding opens, because the
 * onboarding screen (and the cards after this one) read them from there.
 */
export function onboardingRedirectHref(
  params: RootQueryParams | null | undefined,
): '/(onboarding)' | OnboardingRedirectTarget {
  const forwarded = forwardedParams(params)
  if (Object.keys(forwarded).length === 0) return '/(onboarding)'
  return { pathname: '/(onboarding)', params: forwarded }
}

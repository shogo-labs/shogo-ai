// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The free trial a pricing-trial visitor is still owed (SHO-662).
 *
 * Build-first onboarding stays as it is: someone who taps "Start 7-day trial" on
 * the pricing page, signs up and types an idea goes straight into the build.
 * Their plan/trial survives that handover on the account (`User.signupIntent`
 * keeps `{ plan, trial }`), and this module is the browser half: the offer, the
 * chat session it was deferred for, and — with `TrialOfferCard` — the moment it
 * is shown.
 *
 * The session id is why this is a separate key rather than part of the
 * sign-up intent: the intent is replayed into sign-up URLs, and the chat
 * session is not a marketing parameter. It lives only in this browser, which is
 * exactly the scope of the offer card (the account's copy is what a dismissal
 * clears for the other devices).
 */
import { Platform } from 'react-native'
import type { SignupOffer, SignupPlan } from '@shogo/shared-app/signup-intent'
import { safeGetItem, safeRemoveItem, safeSetItem } from './safe-storage'
import { SIGNUP_INTENT_MAX_AGE_MS } from './signup-intent'

export const TRIAL_OFFER_STORAGE_KEY = 'shogo_trial_offer'

export interface TrialOffer {
  /** The plan tapped on the pricing page. */
  plan: SignupPlan
  /**
   * Whether the pricing link asked for the trial (`?trial=1`). Kept for the
   * analytics and the stored record; the card offers the trial whenever the
   * account is still eligible (SHO-692), because the server starts one for
   * every eligible seat-plan checkout anyway.
   */
  trial: boolean
  /**
   * `basic_intro` when the link was an offer: the card sells it, not the trial.
   * The India offer is not carried here — its copy and price are INR, and it is
   * sold on the billing page from `GET /api/billing/regional-pricing`.
   */
  offer?: Extract<SignupOffer, 'basic_intro'>
  /** The chat session onboarding created for the first build. */
  chatSessionId: string
}

interface StoredTrialOffer extends TrialOffer {
  capturedAt: number
}

function isWeb(): boolean {
  return Platform.OS === 'web' && typeof window !== 'undefined'
}

function isPlan(value: unknown): value is SignupPlan {
  return value === 'basic' || value === 'business'
}

/** Remember the offer for the session the first build runs in. */
export function saveTrialOffer(offer: TrialOffer): void {
  if (!isWeb()) return
  if (!isPlan(offer.plan) || !offer.chatSessionId) return
  const stored: StoredTrialOffer = {
    plan: offer.plan,
    trial: offer.trial === true,
    ...(offer.offer === 'basic_intro' ? { offer: offer.offer } : {}),
    chatSessionId: offer.chatSessionId,
    capturedAt: Date.now(),
  }
  try {
    safeSetItem(TRIAL_OFFER_STORAGE_KEY, JSON.stringify(stored))
  } catch {}
}

/**
 * The offer, or null when there is none / it aged out / it is unparseable.
 * A shape the client would not have written is dropped rather than trusted.
 */
export function readTrialOffer(now: number = Date.now()): TrialOffer | null {
  if (!isWeb()) return null
  const raw = safeGetItem(TRIAL_OFFER_STORAGE_KEY)
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    safeRemoveItem(TRIAL_OFFER_STORAGE_KEY)
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    safeRemoveItem(TRIAL_OFFER_STORAGE_KEY)
    return null
  }
  const record = parsed as Record<string, unknown>
  const capturedAt = typeof record.capturedAt === 'number' ? record.capturedAt : NaN
  if (!Number.isFinite(capturedAt) || now - capturedAt > SIGNUP_INTENT_MAX_AGE_MS) {
    safeRemoveItem(TRIAL_OFFER_STORAGE_KEY)
    return null
  }
  if (!isPlan(record.plan)) {
    safeRemoveItem(TRIAL_OFFER_STORAGE_KEY)
    return null
  }
  const chatSessionId = typeof record.chatSessionId === 'string' ? record.chatSessionId.trim() : ''
  if (!chatSessionId) {
    safeRemoveItem(TRIAL_OFFER_STORAGE_KEY)
    return null
  }
  return {
    plan: record.plan,
    trial: record.trial === true,
    ...(record.offer === 'basic_intro' ? { offer: 'basic_intro' as const } : {}),
    chatSessionId,
  }
}

/** Forget it: the trial was started, the paid plan bought, or "Not now" tapped. */
export function clearTrialOffer(): void {
  if (!isWeb()) return
  safeRemoveItem(TRIAL_OFFER_STORAGE_KEY)
}

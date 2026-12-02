// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The browser/server conversion contract (SHO-611, SHO-635).
 *
 * Both sides import this module, so these assertions are what stops the pixel
 * event and the Conversions API event from drifting into two conversions Meta
 * cannot dedupe — and what keeps a revenue event from being counted twice.
 */
import { describe, test, expect } from 'bun:test'
import {
  AD_CONSENT_COOKIE,
  AD_CONSENT_REQUIRED_COUNTRIES,
  AD_COUNTRY_COOKIE,
  ATTRIBUTION_COOKIE_MAX_AGE_SECONDS,
  META_FBC_COOKIE,
  META_FBP_COOKIE,
  POSTHOG_DISTINCT_ID_PARAM,
  SHOGO_UTM_COOKIE,
  activatedEventId,
  adConversionsAllowed,
  buildFbcFromFbclid,
  invoicePurchaseEventId,
  isAdConsentRequiredCountry,
  purchaseEventId,
  signupEventId,
  trialEventId,
} from '../lib/conversion-events'

describe('conversion event ids', () => {
  test('a sign-up is keyed signup_<userId>', () => {
    expect(signupEventId('user-1')).toBe('signup_user-1')
  })

  test('a purchase is the checkout session id, and it is the only revenue event', () => {
    expect(purchaseEventId('cs_test_1')).toBe('cs_test_1')
  })

  test('a trial is keyed on the checkout session both sides can see', () => {
    expect(trialEventId('cs_test_1')).toBe('trial_cs_test_1')
    // A trial has no paid session, so it can never collide with a Purchase id.
    expect(trialEventId('cs_test_1')).not.toBe(purchaseEventId('cs_test_1'))
  })

  test('Activated is keyed on the user, so a retried first turn still dedupes', () => {
    expect(activatedEventId('user-1')).toBe('activated_user-1')
  })

  test('a trial conversion is keyed on the subscription, never a session id', () => {
    expect(invoicePurchaseEventId('sub_1')).toBe('inv_sub_1')
    // A retried invoice and the original conversion share one id...
    expect(invoicePurchaseEventId('sub_1')).toBe(invoicePurchaseEventId('sub_1'))
    // ...and it can never equal a `cs_…` checkout id (the trial's $0 checkout
    // is what stops it counting twice; the prefix keeps the ids distinct).
    expect(invoicePurchaseEventId('sub_1')).not.toBe(purchaseEventId('cs_test_1'))
  })
})

describe('the attribution cookie contract', () => {
  test('names the cookies and the link parameter card 5 has to write', () => {
    expect(SHOGO_UTM_COOKIE).toBe('__shogo_utm')
    expect(META_FBC_COOKIE).toBe('_fbc')
    expect(META_FBP_COOKIE).toBe('_fbp')
    expect(POSTHOG_DISTINCT_ID_PARAM).toBe('ph_did')
    expect(ATTRIBUTION_COOKIE_MAX_AGE_SECONDS).toBe(90 * 24 * 60 * 60)
  })

  test('builds _fbc in the format Meta documents', () => {
    expect(buildFbcFromFbclid('IwAR123', 1_700_000_000_000)).toBe('fb.1.1700000000000.IwAR123')
  })
})

describe('the ad-consent gate', () => {
  test('covers the EEA 27, the UK and Switzerland, and nothing else', () => {
    expect(AD_CONSENT_REQUIRED_COUNTRIES).toHaveLength(29)
    for (const code of ['DE', 'FR', 'GB', 'CH', 'IE', 'SE', 'PL']) {
      expect(isAdConsentRequiredCountry(code)).toBe(true)
    }
    for (const code of ['US', 'CA', 'AU', 'IN', 'BR', 'JP']) {
      expect(isAdConsentRequiredCountry(code)).toBe(false)
    }
    // Missing country (local dev, a header-less request) is not the EEA.
    expect(isAdConsentRequiredCountry(null)).toBe(false)
    expect(isAdConsentRequiredCountry('')).toBe(false)
    // Case and padding never change the answer.
    expect(isAdConsentRequiredCountry(' de ')).toBe(true)
  })

  test('only a required country needs a granted choice', () => {
    expect(adConversionsAllowed({ country: 'US', adConsent: null })).toBe(true)
    expect(adConversionsAllowed({ country: 'DE', adConsent: null })).toBe(false)
    expect(adConversionsAllowed({ country: 'DE', adConsent: false })).toBe(false)
    expect(adConversionsAllowed({ country: 'DE', adConsent: true })).toBe(true)
    expect(adConversionsAllowed(null)).toBe(true)
  })

  test('the browser writes the choice and the country to first-party cookies', () => {
    expect(AD_CONSENT_COOKIE).toBe('__shogo_ad_consent')
    expect(AD_COUNTRY_COOKIE).toBe('__shogo_ad_country')
  })
})

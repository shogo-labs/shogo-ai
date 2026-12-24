// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The browser half of the trial a pricing-trial visitor is still owed
 * (SHO-662): plan, whether they asked for the trial, and the chat session
 * onboarding created for their first build.
 *
 * The session id is what makes the offer card appear in that chat only, and
 * the stored record has the same one-week lifetime as the sign-up intent it
 * was carved out of.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

const platform = { OS: 'web' as string }
mock.module('react-native', () => ({ Platform: platform }))

const {
  TRIAL_OFFER_STORAGE_KEY,
  saveTrialOffer,
  readTrialOffer,
  clearTrialOffer,
} = await import('../trial-offer')
const { SIGNUP_INTENT_MAX_AGE_MS } = await import('../signup-intent')

function store(value: unknown): void {
  window.localStorage.setItem(TRIAL_OFFER_STORAGE_KEY, JSON.stringify(value))
}

beforeEach(() => {
  platform.OS = 'web'
  window.localStorage.clear()
})
afterEach(() => {
  clearTrialOffer()
})

describe('saveTrialOffer / readTrialOffer', () => {
  test('round-trips the plan, the trial flag and the session', () => {
    saveTrialOffer({ plan: 'business', trial: true, chatSessionId: 'sess_1' })
    expect(readTrialOffer()).toEqual({ plan: 'business', trial: true, chatSessionId: 'sess_1' })
  })

  test('keeps the intro offer with the plan', () => {
    saveTrialOffer({ plan: 'basic', trial: false, offer: 'basic_intro', chatSessionId: 'sess_o' })
    expect(readTrialOffer()).toEqual({ plan: 'basic', trial: false, offer: 'basic_intro', chatSessionId: 'sess_o' })
  })

  test('drops an offer the app does not know', () => {
    store({ plan: 'basic', trial: false, offer: 'free_forever', chatSessionId: 'sess_x', capturedAt: Date.now() })
    expect(readTrialOffer()).toEqual({ plan: 'basic', trial: false, chatSessionId: 'sess_x' })
  })

  test('keeps a plan-only offer as a non-trial hand-off', () => {
    saveTrialOffer({ plan: 'basic', trial: false, chatSessionId: 'sess_2' })
    const offer = readTrialOffer()
    expect(offer?.plan).toBe('basic')
    expect(offer?.trial).toBe(false)
  })

  test('refuses to store a plan billing does not sell', () => {
    saveTrialOffer({ plan: 'pro' as any, trial: true, chatSessionId: 'sess_1' })
    expect(readTrialOffer()).toBeNull()
  })

  test('refuses a record without a session — nothing could tie it to a build', () => {
    saveTrialOffer({ plan: 'business', trial: true, chatSessionId: '' })
    expect(readTrialOffer()).toBeNull()
  })

  test('drops the offer once it is older than the sign-up intent', () => {
    store({ plan: 'business', trial: true, chatSessionId: 'sess_1', capturedAt: Date.now() })
    expect(readTrialOffer(Date.now() + SIGNUP_INTENT_MAX_AGE_MS + 1)).toBeNull()
    expect(window.localStorage.getItem(TRIAL_OFFER_STORAGE_KEY)).toBeNull()
  })

  test('drops garbage instead of throwing', () => {
    window.localStorage.setItem(TRIAL_OFFER_STORAGE_KEY, '{not json')
    expect(readTrialOffer()).toBeNull()
    store({ plan: 'basic', trial: false, chatSessionId: 'sess_1', capturedAt: Date.now() })
    expect(readTrialOffer()).not.toBeNull()
  })

  test('is idle on native', () => {
    platform.OS = 'ios'
    saveTrialOffer({ plan: 'business', trial: true, chatSessionId: 'sess_1' })
    expect(window.localStorage.getItem(TRIAL_OFFER_STORAGE_KEY)).toBeNull()
    expect(readTrialOffer()).toBeNull()
  })
})

describe('clearTrialOffer', () => {
  test('forgets the offer', () => {
    saveTrialOffer({ plan: 'business', trial: true, chatSessionId: 'sess_1' })
    clearTrialOffer()
    expect(readTrialOffer()).toBeNull()
  })
})

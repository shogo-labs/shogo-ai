// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * When the trial offer card may appear (SHO-662). Every "must not show" rule
 * from the card's acceptance criteria is exercised here, because the card is
 * rendered inside an 11k-line panel and a stalled/stopped/idle turn is easier
 * to prove at this level than through it.
 */
import { describe, expect, test } from 'bun:test'
import type { UIMessage } from 'ai'
import {
  offerTurnDoneFromTranscript,
  shouldShowTrialOffer,
  trialOfferOffersTrial,
} from '../trial-offer-visibility'

const offer = { plan: 'business' as const, trial: true, chatSessionId: 'sess_onboard' }

function assistant(parts: Array<Record<string, unknown>>): UIMessage {
  return { id: 'a1', role: 'assistant', parts } as unknown as UIMessage
}

const completed = [{ type: 'text', text: 'Built it.' }, { type: 'data-turn-complete', data: {} }]
const persistedCompleted = [
  { type: 'text', text: 'Built it.' },
  { type: 'data-turn-timing', data: { completedAt: 1_700_000_000_000 } },
]
const stillRunning = [{ type: 'text', text: 'Working…' }]
const stopped = [{ type: 'text', text: 'Built it.' }, { type: 'data-turn-stopped', data: { turnId: 't1' } }]
const interrupted = [{ type: 'text', text: 'Built it.' }, { type: 'data-turn-interrupted', data: {} }]

const base = {
  messages: [assistant(completed)],
  isStreaming: false,
  historyLoaded: true,
}

describe('offerTurnDoneFromTranscript', () => {
  test('a turn that reported complete is finished', () => {
    expect(offerTurnDoneFromTranscript(base)).toBe(true)
  })

  test('a replayed history row with a persisted completedAt is finished (reload)', () => {
    expect(offerTurnDoneFromTranscript({ ...base, messages: [assistant(persistedCompleted)] })).toBe(true)
  })

  test('a turn the server declared interrupted is finished history', () => {
    expect(offerTurnDoneFromTranscript({ ...base, messages: [assistant(interrupted)] })).toBe(true)
  })

  test('nothing is finished while streaming', () => {
    expect(offerTurnDoneFromTranscript({ ...base, isStreaming: true })).toBe(false)
  })

  test('history that has not loaded yet is not a finished build', () => {
    expect(offerTurnDoneFromTranscript({ ...base, historyLoaded: false })).toBe(false)
  })

  test('a session with no assistant reply yet is not finished', () => {
    expect(offerTurnDoneFromTranscript({ ...base, messages: [] })).toBe(false)
    expect(
      offerTurnDoneFromTranscript({
        ...base,
        messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'build it' }] } as unknown as UIMessage],
      }),
    ).toBe(false)
  })

  test('a still-running turn is not finished', () => {
    expect(offerTurnDoneFromTranscript({ ...base, messages: [assistant(stillRunning)] })).toBe(false)
  })

  test('a turn the user stopped is not a finished build', () => {
    expect(offerTurnDoneFromTranscript({ ...base, messages: [assistant(stopped)] })).toBe(false)
  })

  test('only the newest assistant row decides', () => {
    expect(
      offerTurnDoneFromTranscript({
        ...base,
        messages: [assistant(completed), assistant(stillRunning)],
      }),
    ).toBe(false)
  })
})

describe('shouldShowTrialOffer', () => {
  const visible = {
    offer,
    sessionId: 'sess_onboard',
    billingEnabled: true,
    hasActiveSubscription: false,
    trialStatusKnown: true,
    completedTurn: true,
    turnDoneFromTranscript: false,
  }

  test('shows in the session onboarding created, after its turn completed', () => {
    expect(shouldShowTrialOffer(visible)).toBe(true)
  })

  test('shows on a reload of that session, from the transcript alone', () => {
    expect(shouldShowTrialOffer({ ...visible, completedTurn: false, turnDoneFromTranscript: true })).toBe(true)
  })

  test('never before a turn finished', () => {
    expect(shouldShowTrialOffer({ ...visible, completedTurn: false, turnDoneFromTranscript: false })).toBe(false)
  })

  test('never in another session', () => {
    expect(shouldShowTrialOffer({ ...visible, sessionId: 'sess_other' })).toBe(false)
    expect(shouldShowTrialOffer({ ...visible, sessionId: null })).toBe(false)
  })

  test('never for an account without a kept offer (plain /sign-up)', () => {
    expect(shouldShowTrialOffer({ ...visible, offer: null })).toBe(false)
  })

  test('never once the workspace has a subscription', () => {
    expect(shouldShowTrialOffer({ ...visible, hasActiveSubscription: true })).toBe(false)
  })

  test('never on a surface without billing', () => {
    expect(shouldShowTrialOffer({ ...visible, billingEnabled: false })).toBe(false)
  })

  test('never before the server has answered whether a trial is available', () => {
    expect(shouldShowTrialOffer({ ...visible, trialStatusKnown: false })).toBe(false)
  })
})

describe('trialOfferOffersTrial', () => {
  test('offers the trial whenever the account is eligible, whatever the link asked for', () => {
    expect(trialOfferOffersTrial(offer, true)).toBe(true)
    expect(trialOfferOffersTrial(offer, false)).toBe(false)
    // A `?checkout=` sign-up now sees the trial too (SHO-692): the server starts
    // one for every eligible seat-plan checkout, so the card must say so.
    expect(trialOfferOffersTrial({ ...offer, trial: false }, true)).toBe(true)
    expect(trialOfferOffersTrial(null, true)).toBe(false)
  })
})

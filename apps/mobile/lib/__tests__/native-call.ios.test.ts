// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-660: the Android phone-account gate must not change iPhone behaviour.
 * CallKit has no phone account, so a ring still goes to `displayIncomingCall`
 * even when `checkPhoneAccountEnabled()` says no.
 */
import { expect, mock, test } from 'bun:test'
import type { NativeCallRing } from '../native-call'

const state = { displayCallCount: 0, accountChecks: 0 }

mock.module('react-native', () => ({
  Platform: { OS: 'ios' },
  NativeModules: { RNCallKeep: {} },
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: () => {} }),
  },
}))

mock.module('react-native-iap', () => ({ getStorefront: async () => 'USA' }))

mock.module('react-native-callkeep', () => ({
  default: {
    CONSTANTS: { END_CALL_REASONS: { ANSWERED_ELSEWHERE: 4, DECLINED_ELSEWHERE: 5, MISSED: 2, REMOTE_ENDED: 2 } },
    setup: async () => true,
    addEventListener: () => ({ remove: () => {} }),
    displayIncomingCall: () => {
      state.displayCallCount += 1
    },
    checkPhoneAccountEnabled: async () => {
      state.accountChecks += 1
      return false
    },
    setCurrentCallActive: () => {},
    reportEndCallWithUUID: () => {},
    endAllCalls: () => {},
  },
}))

mock.module('expo-crypto', () => ({ randomUUID: () => 'uuid-ios' }))
mock.module('../api', () => ({ api: { putVoipToken: async () => {} }, createHttpClient: () => ({}) }))
mock.module('../huddle-call', () => ({
  getHuddleCall: () => ({ status: 'idle' }),
  subscribeHuddleCall: () => () => {},
}))
mock.module('../notifications/huddle-call-prefs', () => ({ subscribeAnnounceHuddleCalls: () => () => {} }))
mock.module('../notifications/mobile-push-registration', () => ({ subscribePushToken: () => () => {} }))

const { showNativeIncomingCall } = await import('../native-call.native')

function ring(huddleId: string): NativeCallRing {
  return {
    huddleId,
    conversationId: 'conversation-1',
    workspaceId: 'workspace-1',
    kind: 'dm',
    from: { userId: 'user-1', name: 'Ada', image: null },
  }
}

test('iOS rings on the call screen even when the Android phone account reads disabled', async () => {
  // The storefront check that enables CallKit runs at import and on returning to the app.
  await new Promise((resolve) => setTimeout(resolve, 10))

  expect(showNativeIncomingCall(ring('huddle-ios'))).toBe(true)
  expect(state.displayCallCount).toBe(1)
})

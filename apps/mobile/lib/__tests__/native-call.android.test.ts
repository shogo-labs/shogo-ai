// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-660: Android only rings on the system call screen when the Shogo phone
 * account is enabled. Without it, callkeep's `displayIncomingCall` returns
 * without doing anything, so the ring used to disappear silently — the caller
 * now gets `false` and shows an ordinary notification instead.
 */
import { expect, mock, test } from 'bun:test'
import type { NativeCallRing } from '../native-call'

const state = {
  displayCallCount: 0,
  accountEnabled: false,
  /** Resolves the module's `callKeep.setup()` promise, as the permission dialog does. */
  finishSetup: null as null | ((value: boolean) => void),
  appStateListeners: [] as Array<(next: string) => void>,
}

mock.module('react-native', () => ({
  Platform: { OS: 'android' },
  NativeModules: { RNCallKeep: {} },
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, listener: (next: string) => void) => {
      state.appStateListeners.push(listener)
      return { remove: () => {} }
    },
  },
}))

mock.module('react-native-callkeep', () => ({
  default: {
    CONSTANTS: { END_CALL_REASONS: { ANSWERED_ELSEWHERE: 4, DECLINED_ELSEWHERE: 2, MISSED: 6, REMOTE_ENDED: 2 } },
    setup: () =>
      new Promise<boolean>((resolve) => {
        state.finishSetup = resolve
      }),
    setAvailable: () => {},
    addEventListener: () => ({ remove: () => {} }),
    displayIncomingCall: () => {
      state.displayCallCount += 1
    },
    checkPhoneAccountEnabled: async () => state.accountEnabled,
    setCurrentCallActive: () => {},
    reportEndCallWithUUID: () => {},
    endAllCalls: () => {},
  },
}))

let uuid = 0
mock.module('expo-crypto', () => ({ randomUUID: () => `uuid-${++uuid}` }))
mock.module('../api', () => ({ api: { putVoipToken: async () => {} }, createHttpClient: () => ({}) }))
mock.module('../huddle-call', () => ({
  getHuddleCall: () => ({ status: 'idle' }),
  subscribeHuddleCall: () => () => {},
}))
mock.module('../notifications/huddle-call-prefs', () => ({ subscribeAnnounceHuddleCalls: () => () => {} }))
mock.module('../notifications/mobile-push-registration', () => ({ subscribePushToken: () => () => {} }))

const { canRingOnSystemCallScreen, showNativeIncomingCall } = await import('../native-call.native')

function ring(huddleId: string): NativeCallRing {
  return {
    huddleId,
    conversationId: 'conversation-1',
    workspaceId: 'workspace-1',
    kind: 'dm',
    from: { userId: 'user-1', name: 'Ada', image: null },
  }
}

test('a ring is dropped rather than silently swallowed while the phone account is unknown', () => {
  expect(showNativeIncomingCall(ring('huddle-before-setup'))).toBe(false)
  expect(state.displayCallCount).toBe(0)
})

test('setup() resolving reads the phone account, and an enabled account rings once', async () => {
  state.accountEnabled = true
  state.finishSetup?.(true)
  await new Promise((resolve) => setTimeout(resolve, 0))

  expect(showNativeIncomingCall(ring('huddle-enabled'))).toBe(true)
  expect(state.displayCallCount).toBe(1)
})

test('a disabled account makes the next ring fall back, without touching the call screen', async () => {
  state.accountEnabled = false
  expect(await canRingOnSystemCallScreen()).toBe(false)

  expect(showNativeIncomingCall(ring('huddle-disabled'))).toBe(false)
  expect(state.displayCallCount).toBe(1)
})

test('coming back to the app re-reads the account, so a ring uses the call screen again', async () => {
  state.accountEnabled = true
  for (const listener of state.appStateListeners) listener('active')
  await new Promise((resolve) => setTimeout(resolve, 0))

  expect(showNativeIncomingCall(ring('huddle-after-settings'))).toBe(true)
  expect(state.displayCallCount).toBe(2)
})

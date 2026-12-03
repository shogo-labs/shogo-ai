// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-660: a `huddle-ring` data push only reaches Android. When the phone account
 * is disabled the system call screen cannot ring, so the background task must
 * present the ordinary huddle-call notification instead — and the matching
 * `huddle-ring-cancel` must take it down again.
 */
import { expect, mock, test } from 'bun:test'

interface ScheduledRequest {
  identifier: string
  content: {
    title?: string
    body?: string
    data?: Record<string, unknown>
    channelId?: string
    categoryIdentifier?: string
  }
  trigger: null
}

interface PresentedNotification {
  request: { identifier: string; content: { data?: Record<string, unknown> } }
}

type TaskEvent = { data: { notification: null; data: Record<string, unknown> }; error: null }
type TaskFn = (event: TaskEvent) => Promise<string>

const state = {
  scheduled: [] as ScheduledRequest[],
  presented: [] as PresentedNotification[],
  dismissed: [] as string[],
  systemRings: [] as unknown[],
  /** Whether the phone account is enabled, as the real module would report it. */
  systemScreenReady: false,
  task: null as TaskFn | null,
}

mock.module('react-native', () => ({ Platform: { OS: 'android' } }))

mock.module('expo-notifications', () => ({
  BackgroundNotificationTaskResult: { Failed: 'failed', NoData: 'no-data', NewData: 'new-data' },
  registerTaskAsync: async () => {},
  scheduleNotificationAsync: async (request: ScheduledRequest) => {
    state.scheduled.push(request)
    return request.identifier
  },
  getPresentedNotificationsAsync: async () => state.presented,
  dismissNotificationAsync: async (identifier: string) => {
    state.dismissed.push(identifier)
  },
}))

mock.module('expo-task-manager', () => ({
  defineTask: (_name: string, task: TaskFn) => {
    state.task = task
  },
}))

mock.module('../native-call', () => ({
  canRingOnSystemCallScreen: async () => state.systemScreenReady,
  showNativeIncomingCall: (ring: unknown) => {
    state.systemRings.push(ring)
    return true
  },
  endNativeCall: () => {},
}))

await import('../native-call-background.native')

/** The task event expo-notifications builds: the remote payload's data keys sit under `data`. */
function taskEvent(push: Record<string, unknown>): TaskEvent {
  return { data: { notification: null, data: push }, error: null }
}

function ringPush(huddleId: string): Record<string, unknown> {
  return {
    type: 'huddle-ring',
    huddleId,
    conversationId: 'conversation-1',
    workspaceId: 'workspace-1',
    callerName: 'Ada',
  }
}

test('a ring on a phone with no enabled phone account becomes one call notification', async () => {
  state.systemScreenReady = false
  await state.task?.(taskEvent(ringPush('huddle-1')))

  expect(state.systemRings).toHaveLength(0)
  expect(state.scheduled).toHaveLength(1)
  const [alert] = state.scheduled
  expect(alert.identifier).toBe('huddle-call-huddle-1')
  expect(alert.content.channelId).toBe('huddle-calls')
  expect(alert.content.categoryIdentifier).toBe('huddle-call')
  expect(alert.content.title).toBe('Ada')
  expect(alert.content.body).toBe('is calling you')
  expect(alert.content.data).toMatchObject({
    huddleId: 'huddle-1',
    conversationId: 'conversation-1',
    workspaceId: 'workspace-1',
  })
  expect(alert.trigger).toBeNull()
})

test('a repeat push for the same huddle reuses the notification instead of stacking', async () => {
  state.systemScreenReady = false
  await state.task?.(taskEvent(ringPush('huddle-1')))

  expect(state.scheduled).toHaveLength(2)
  expect(state.scheduled[1].identifier).toBe('huddle-call-huddle-1')
})

test('an enabled phone account still rings on the call screen, with no notification', async () => {
  state.systemScreenReady = true
  await state.task?.(taskEvent(ringPush('huddle-2')))

  expect(state.systemRings).toHaveLength(1)
  expect(state.scheduled).toHaveLength(2)
})

test('the ring cancel for that huddle dismisses the notification', async () => {
  state.presented = [
    { request: { identifier: 'huddle-call-huddle-1', content: { data: { huddleId: 'huddle-1' } } } },
    { request: { identifier: 'some-chat-message', content: { data: { huddleId: 'huddle-9' } } } },
  ]
  await state.task?.(
    taskEvent({ type: 'huddle-ring-cancel', huddleId: 'huddle-1', conversationId: 'conversation-1', workspaceId: 'workspace-1' }),
  )

  expect(state.dismissed).toEqual(['huddle-call-huddle-1'])
})

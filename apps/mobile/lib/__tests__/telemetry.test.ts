// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The error reporter loads behind the boot (SHO-705 §D): importing
 * `@sentry/react-native` eagerly put ~1.5 MB of its module graph in `__common`,
 * so the module is imported on demand and an early report is replayed instead
 * of lost.
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { createReactNativeMock } from '../../test/react-native-mock'

process.env.EXPO_PUBLIC_SENTRY_DSN_WEB = 'https://abc123@o1.ingest.sentry.io/42'

mock.module('react-native', () =>
  createReactNativeMock({
    Platform: { OS: 'web', select: (spec: any) => spec.web ?? spec.default },
  } as any),
)

const calls: string[] = []

mock.module('@sentry/react-native', () => ({
  init: () => {
    calls.push('init')
  },
  captureException: () => {
    calls.push('exception')
  },
  captureMessage: () => {
    calls.push('message')
  },
  addBreadcrumb: () => {
    calls.push('breadcrumb')
  },
}))

const { loadTelemetry, captureException, captureMessage, addBreadcrumb } = await import('../telemetry')

beforeEach(() => {
  calls.length = 0
})

describe('SHO-705 — the SDK loads behind the boot', () => {
  test('a report made before it loads is replayed, in order, once it does', async () => {
    captureException(new Error('early'))
    captureMessage('early message')
    addBreadcrumb({ category: 'boot', message: 'early' })
    expect(calls).toEqual([])

    await loadTelemetry()
    expect(calls).toEqual(['init', 'exception', 'message', 'breadcrumb'])
  })

  test('a later report goes straight through', () => {
    captureException(new Error('late'))
    expect(calls).toEqual(['exception'])
  })

  test('loading twice starts the SDK once', async () => {
    await loadTelemetry()
    await loadTelemetry()
    expect(calls).toEqual([])
  })
})

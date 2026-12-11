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

const telemetry = await import('../telemetry')
const firstPaint = await import('../first-paint')
const { loadTelemetry, captureException, captureMessage, addBreadcrumb } = telemetry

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

describe('SHO-717 — the SDK waits for the first painted screen', () => {
  // The module-scope idle callback fired in the boot's first idle window,
  // before the screen's own route chunk was requested, so the ~1.6 MB SDK
  // chunk went out ahead of it and a cold channel open sat blank. Order
  // matters below: first paint is one-way for the whole module.
  const { loadTelemetryAfterFirstPaint } = telemetry
  const { markFirstPaint, hasPainted } = firstPaint
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms))
  let backstopped = 0

  test('a screen that never paints (sign-in) still gets it, from the backstop', async () => {
    expect(hasPainted()).toBe(false)
    loadTelemetryAfterFirstPaint(10, () => backstopped++)
    expect(backstopped).toBe(0)
    await tick(40)
    expect(backstopped).toBe(1)
  })

  test('first paint releases it before the backstop, and the backstop then stays quiet', async () => {
    expect(hasPainted()).toBe(false)
    let scheduled = 0
    loadTelemetryAfterFirstPaint(30, () => scheduled++)
    await tick(5)
    expect(scheduled).toBe(0)
    markFirstPaint()
    expect(scheduled).toBe(1)
    expect(backstopped).toBe(1)
    await tick(60)
    expect(scheduled).toBe(1)
  })

  test('after first paint it schedules at once, exactly once', async () => {
    let scheduled = 0
    loadTelemetryAfterFirstPaint(10, () => scheduled++)
    expect(scheduled).toBe(1)
    await tick(30)
    expect(scheduled).toBe(1)
  })
})

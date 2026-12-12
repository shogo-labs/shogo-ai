// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-717: a lazy route whose chunk is still downloading shows a spinner.
 *
 * `asyncRoutes: "production"` makes every screen its own chunk, and expo-router
 * suspends on it. Upstream's production fallback is `null`, so the first open
 * of a channel left the content pane blank while `[conversationId]` downloaded
 * and it read as broken. `patches/expo-router@57.0.24.patch` renders a centred
 * spinner instead, after a short delay so a cached chunk never flashes one.
 * This renders the patched fallback the way a production build does.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { act, cleanup, render } from '@testing-library/react'
import { createElement } from 'react'
import { createReactNativeMock } from '../../test/react-native-mock'

mock.module('react-native', () => createReactNativeMock())
// The dev-only "Bundling..." toast pulls in the navigator; production never renders it.
mock.module(require.resolve('expo-router/build/views/Toast'), () => ({ Toast: () => null, ToastWrapper: () => null }))

const g = globalThis as { __DEV__?: boolean }
const wasDev = g.__DEV__

afterEach(() => {
  cleanup()
  g.__DEV__ = wasDev
})

describe('SHO-717 — the lazy-route fallback in production', () => {
  test('shows a loading spinner, not an empty pane, while the route chunk downloads', async () => {
    g.__DEV__ = false
    const { SuspenseFallback } = require('expo-router/build/views/SuspenseFallback')
    const view = render(createElement(SuspenseFallback, { route: '(app)/c/[conversationId]' }))

    const pane = view.container.querySelector('[data-rn-shim="route-loading"]')
    expect(pane).not.toBeNull()
    expect(pane!.getAttribute('aria-label') ?? pane!.getAttribute('accessibilitylabel')).toBeTruthy()
    // Not yet: a chunk that resolves within a frame or two never flashes one.
    expect(pane!.childElementCount).toBe(0)

    await act(async () => {
      await new Promise((r) => setTimeout(r, 200))
    })
    expect(pane!.childElementCount).toBe(1)
  })
})

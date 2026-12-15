// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The canvas is where a build's outcome meets the person, so it is where
 * `build_succeeded` / `build_failed` are reported: a rebuild that produced new
 * output (`canvas-update-available`) or an error the preview threw
 * (`canvas-error`). A plain `canvas-ready` — an untouched template loading — is
 * not a build. The host's own `onCanvasError` still runs.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { act, cleanup, render } from '@testing-library/react'
import { createReactNativeMock } from '../../../test/react-native-mock'

mock.module('react-native', () => createReactNativeMock())
mock.module(require.resolve('../CanvasThemeContext'), () => ({
  useCanvasThemeOptional: () => null,
}))
mock.module(require.resolve('../../../lib/auth-client'), () => ({
  authClient: {},
  nativeSessionCookie: () => null,
}))

const captured: Array<{ event: string; properties: any }> = []
const fakePosthog = {
  capture: (event: string, properties: any) => {
    captured.push({ event, properties })
  },
}
mock.module(require.resolve('../../../contexts/posthog'), () => ({
  usePostHogSafe: () => fakePosthog,
}))

const { CanvasWebView } = await import('../CanvasWebView')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
;(window as any).happyDOM.settings.disableIframePageLoading = true

const AGENT_URL = 'http://localhost:8002/api/projects/p1/agent-proxy'
const CANVAS_BASE_URL = 'http://preview.invalid'

async function dispatchFromBridge(data: unknown) {
  await act(async () => {
    window.dispatchEvent(new MessageEvent('message', { data }))
  })
}

afterEach(() => {
  cleanup()
  captured.length = 0
})

describe('CanvasWebView build events', () => {
  test('a rebuild with new output is build_succeeded for this project; canvas-ready alone is not', async () => {
    render(<CanvasWebView agentUrl={AGENT_URL} canvasBaseUrl={CANVAS_BASE_URL} projectId="proj-built" />)

    await dispatchFromBridge({ type: 'canvas-ready' })
    expect(captured).toHaveLength(0)

    await dispatchFromBridge({ type: 'canvas-update-available' })
    expect(captured).toEqual([
      {
        event: 'build_succeeded',
        properties: { project_id: 'proj-built', first_build: true, after_failure: false },
      },
    ])
  })

  test('a preview error is build_failed, and the host still hears about it', async () => {
    const onCanvasError = mock(() => {})
    render(
      <CanvasWebView
        agentUrl={AGENT_URL}
        canvasBaseUrl={CANVAS_BASE_URL}
        projectId="proj-broken"
        onCanvasError={onCanvasError}
      />,
    )

    await dispatchFromBridge({ type: 'canvas-error', phase: 'runtime', error: 'Tabs is not defined' })

    expect(captured).toEqual([
      {
        event: 'build_failed',
        properties: { project_id: 'proj-broken', phase: 'runtime', error_head: 'Tabs is not defined', had_success: false },
      },
    ])
    expect(onCanvasError).toHaveBeenCalledTimes(1)
  })

  test('without a project id nothing is reported', async () => {
    render(<CanvasWebView agentUrl={AGENT_URL} canvasBaseUrl={CANVAS_BASE_URL} />)
    await dispatchFromBridge({ type: 'canvas-update-available' })
    await dispatchFromBridge({ type: 'canvas-error', phase: 'compile', error: 'x' })
    expect(captured).toHaveLength(0)
  })
})

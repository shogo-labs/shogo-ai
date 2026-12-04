// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-689 §B/AC2 — the workspace says when its machine is away.
 *
 * A hosted workspace's compute is a paired desktop. When it went away the
 * workspace looked completely normal — the runtime answered `503 host_offline`,
 * chat sends were queued with no reply, and no screen said why. The banner is
 * the only thing that tells the person, so it has to be precise about when it
 * appears: an offline host, a reconnecting host, the owner's "move to cloud"
 * line, and nothing at all for a cloud workspace or a machine that is up.
 *
 *   bun test apps/mobile/components/settings/__tests__/hosted-workspace-offline-banner.rtl.test.tsx
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { cleanup, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { createReactNativeMock } from '../../../test/react-native-mock'

let view: any = null

mock.module('react-native', () =>
  createReactNativeMock({
    Platform: { OS: 'web', select: (s: any) => s.web ?? s.default },
    // `testID` is what the app sets; DOM needs `data-testid` to find it.
    View: ({ children, testID, ...rest }: any) =>
      createElement('div', { ...rest, 'data-testid': testID }, children),
  } as any),
)
mock.module('lucide-react-native', () => ({
  WifiOff: () => createElement('i', { 'data-icon': 'wifi-off' }),
}))
mock.module('../../ui/text', () => ({
  Text: ({ children }: any) => createElement('span', null, children),
}))
mock.module('../../../hooks/useWorkspaceInView', () => ({
  useWorkspaceInView: () => view,
}))

const { HostedWorkspaceOfflineBanner } = await import('../HostedWorkspaceOfflineBanner')
const { formatOfflineSince } = await import('../../../lib/host-presence')

const LAST_SEEN = '2026-12-03T00:37:00.000Z'

function hosted(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ws-hosted',
    name: 'DrPathak Workspace',
    kind: 'team',
    host: 'machine',
    instanceId: 'inst-drpathak',
    hostPresence: 'offline',
    hostName: 'DrPathak',
    hostLastSeenAt: LAST_SEEN,
    hostIsOwner: false,
    ...overrides,
  }
}

beforeEach(() => {
  view = null
})

afterEach(() => {
  cleanup()
})

describe('HostedWorkspaceOfflineBanner', () => {
  test('says which machine the workspace runs on, and when it was last seen', () => {
    view = hosted()
    render(createElement(HostedWorkspaceOfflineBanner))

    const banner = screen.getByTestId('hosted-workspace-offline-banner')
    expect(banner).toBeTruthy()
    expect(banner.textContent).toContain('Runs on DrPathak')
    expect(banner.textContent).toContain(`offline since ${formatOfflineSince(LAST_SEEN)}`)
    expect(banner.textContent).toContain("This workspace's agents run on that computer.")
    expect(banner.textContent).toContain('Messages you send now wait and run')
  })

  test('the owner is told how to run it in the cloud; a teammate is not offered a move they cannot make', () => {
    view = hosted({ hostIsOwner: true })
    render(createElement(HostedWorkspaceOfflineBanner))
    expect(screen.getByTestId('hosted-workspace-offline-banner').textContent).toContain(
      'Move to cloud',
    )
    cleanup()

    view = hosted({ hostIsOwner: false })
    render(createElement(HostedWorkspaceOfflineBanner))
    expect(screen.getByTestId('hosted-workspace-offline-banner').textContent).not.toContain(
      'Move to cloud',
    )
  })

  test('a machine that is reconnecting gets one quiet line and no warning', () => {
    view = hosted({ hostPresence: 'heartbeat' })
    render(createElement(HostedWorkspaceOfflineBanner))

    expect(screen.getByTestId('hosted-workspace-reconnecting').textContent).toContain(
      'Reconnecting to DrPathak…',
    )
    expect(screen.queryByTestId('hosted-workspace-offline-banner')).toBeNull()
  })

  test('nothing for a cloud workspace, a machine that is up, or before the first answer', () => {
    for (const next of [
      { ...hosted(), host: 'cloud', instanceId: undefined },
      hosted({ hostPresence: 'online' }),
      hosted({ hostPresence: null }),
      null,
    ]) {
      view = next
      const { container } = render(createElement(HostedWorkspaceOfflineBanner))
      expect(container.firstChild).toBeNull()
      cleanup()
    }
  })
})

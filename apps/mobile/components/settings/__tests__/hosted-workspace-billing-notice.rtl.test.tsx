// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-689 §E/AC6 — the billing page says a plan does not move the compute.
 *
 * A hosted workspace's plan is charged to the workspace that pays for it, and
 * buying one does not bring an offline desktop back. The customer who hit this
 * bought Business expecting the latter and deleted his workspace.
 *
 *   bun test apps/mobile/components/settings/__tests__/hosted-workspace-billing-notice.rtl.test.tsx
 */

import { afterEach, describe, expect, mock, test } from 'bun:test'
import { cleanup, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { createReactNativeMock } from '../../../test/react-native-mock'

mock.module('react-native', () =>
  createReactNativeMock({
    Platform: { OS: 'web', select: (s: any) => s.web ?? s.default },
    View: ({ children, testID, ...rest }: any) =>
      createElement('div', { ...rest, 'data-testid': testID }, children),
  } as any),
)
mock.module('lucide-react-native', () => ({
  WifiOff: () => createElement('i', { 'data-icon': 'wifi-off' }),
  Info: () => createElement('i', { 'data-icon': 'info' }),
}))
mock.module('../../ui/text', () => ({
  Text: ({ children }: any) => createElement('span', null, children),
}))

const { HostedWorkspaceBillingNotice } = await import('../HostedWorkspaceBillingNotice')

afterEach(() => cleanup())

describe('HostedWorkspaceBillingNotice', () => {
  test('says where the workspace runs and that a plan does not move it', () => {
    render(
      createElement(HostedWorkspaceBillingNotice, { hostName: 'DrPathak', presence: 'online' }),
    )

    const notice = screen.getByTestId('hosted-workspace-billing-notice')
    expect(notice.textContent).toContain('This workspace runs on DrPathak.')
    expect(notice.textContent).toContain('not where it runs')
    expect(notice.textContent).toContain("upgrading won't bring it back")
    expect(notice.textContent).not.toContain('offline right now')
  })

  test('says so plainly while the machine is offline', () => {
    render(
      createElement(HostedWorkspaceBillingNotice, { hostName: 'DrPathak', presence: 'offline' }),
    )

    expect(screen.getByTestId('hosted-workspace-billing-notice').textContent).toContain(
      'This workspace runs on DrPathak — offline right now.',
    )
  })

  test('names the workspace that pays, and only when it is a different one', () => {
    render(
      createElement(HostedWorkspaceBillingNotice, {
        hostName: 'DrPathak',
        presence: 'online',
        payerName: "Tom's Personal",
      }),
    )
    expect(screen.getByTestId('hosted-workspace-billing-notice').textContent).toContain(
      "Billed to Tom's Personal",
    )
    cleanup()

    render(createElement(HostedWorkspaceBillingNotice, { hostName: 'DrPathak', presence: 'online' }))
    expect(screen.getByTestId('hosted-workspace-billing-notice').textContent).not.toContain('Billed to')
  })
})

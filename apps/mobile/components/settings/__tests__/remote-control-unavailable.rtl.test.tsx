// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Settings → Remote Control when remote access is off (SHO-755).
 *
 * The server refuses every remote-control route while its switch is off, so
 * the tab has to say so instead of offering a button that can only fail: the
 * "Remote access is unavailable" notice replaces Add Device and the remote
 * instance list. With the flag on, the tab is the one it always was.
 */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { createElement } from 'react'

let remoteAccess = false

const box = (tag = 'div') => (props: any) => createElement(tag, null, props?.children ?? null)

mock.module('mobx-react-lite', () => ({ observer: (component: unknown) => component }))
mock.module('../../../lib/platform-config', () => ({
  usePlatformConfig: () => ({
    localMode: false,
    configLoaded: true,
    features: { remoteAccess },
  }),
  isLocalMode: () => false,
}))
mock.module('../../../hooks/useActiveWorkspace', () => ({
  useActiveWorkspace: () => ({ id: 'ws-1', name: 'Personal' }),
}))
mock.module('../../../contexts/active-instance', () => ({
  useActiveInstance: () => ({
    instance: null,
    setInstance: () => {},
    clearInstance: () => {},
  }),
}))
mock.module('@shogo/shared-app/hooks', () => ({
  useInstancePicker: () => ({
    instances: [
      {
        id: 'inst-1',
        name: 'my-laptop',
        hostname: 'my-laptop',
        status: 'online',
        workspaceId: 'ws-1',
      },
    ],
    loading: false,
    connecting: null,
    connectError: null,
    isOpen: false,
    open: () => {},
    close: () => {},
    toggle: () => {},
    refresh: async () => {},
    select: async () => {},
    disconnect: () => {},
  }),
}))
mock.module('../MachineSyncSettings', () => ({
  MachineSyncSettings: () => createElement('div', null, 'machine sync'),
}))
mock.module('expo-router', () => ({ useRouter: () => ({ push: () => {} }) }))
mock.module('../../../lib/api', () => ({ API_URL: 'http://localhost:8002' }))
mock.module('@shogo/shared-ui/primitives', () => ({
  Card: box('div'),
  CardContent: box('div'),
  Button: box('div'),
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}))
mock.module('@/components/ui/Spin', () => ({ Spin: box('span') }))
mock.module('@/components/ui/spinner', () => ({ Spinner: () => createElement('span', null, 'spinner') }))
mock.module('@/components/ui/modal', () => ({
  Modal: (props: any) => (props?.isOpen ? createElement('div', null, props.children) : null),
  ModalBackdrop: () => null,
  ModalContent: box('div'),
  ModalHeader: box('div'),
  ModalBody: box('div'),
  ModalFooter: box('div'),
  ModalCloseButton: box('div'),
}))

const { RemoteControlTab } = await import('../RemoteControlTab')

afterEach(cleanup)

describe('RemoteControlTab — remote access switch', () => {
  test('shows the notice and hides Add Device / the remote list when the flag is off', () => {
    remoteAccess = false
    render(createElement(RemoteControlTab))

    expect(screen.getByText('Remote access is unavailable')).toBeTruthy()
    expect(screen.queryByText('Add Device')).toBeNull()
    expect(screen.queryByText('Remote Instances')).toBeNull()
    expect(screen.queryByText('my-laptop')).toBeNull()
  })

  test('is the usual tab when the flag is on', () => {
    remoteAccess = true
    render(createElement(RemoteControlTab))

    expect(screen.queryByText('Remote access is unavailable')).toBeNull()
    expect(screen.getByText('Add Device')).toBeTruthy()
    expect(screen.getByText('Remote Instances')).toBeTruthy()
    expect(screen.getByText('my-laptop')).toBeTruthy()
  })
})

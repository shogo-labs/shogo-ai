// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * "Run Agent On" picker when remote access is off (SHO-755).
 *
 * The server refuses remote-control requests while its switch is off, so the
 * composer picker has to say "Remote access is unavailable" instead of listing
 * machines that can only fail to connect. With the flag on it is the usual
 * Cloud + My Machines menu.
 */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { createElement } from 'react'
import { resolve } from 'node:path'

let remoteAccess = false
let configLoaded = true
let capturedOptions: any = null

const box = (tag = 'div') => (props: any) => createElement(tag, null, props?.children ?? null)

mock.module(resolve(import.meta.dir, '../../../lib/platform-config'), () => ({
  usePlatformConfig: () => ({
    localMode: false,
    configLoaded,
    features: { remoteAccess },
  }),
  isLocalMode: () => false,
}))
mock.module(resolve(import.meta.dir, '../../../lib/api'), () => ({
  API_URL: 'http://localhost:8002',
}))
mock.module(resolve(import.meta.dir, '../../../lib/auth-client'), () => ({
  nativeSessionCookie: () => null,
}))
mock.module(resolve(import.meta.dir, '../../../hooks/useActiveWorkspace'), () => ({
  useActiveWorkspace: () => ({ id: 'ws-1', name: 'Personal' }),
}))
mock.module(resolve(import.meta.dir, '../../../contexts/active-instance'), () => ({
  useActiveInstance: () => ({
    instance: null,
    setInstance: () => {},
    clearInstance: () => {},
  }),
}))
mock.module('@shogo/shared-app/hooks', () => ({
  useInstancePicker: (opts: any) => {
    capturedOptions = opts
    return {
      instances: [
        {
          id: 'inst-1',
          name: 'my-laptop',
          hostname: 'laptop-host',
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
    }
  },
}))
mock.module(resolve(import.meta.dir, '../ComposerPlusMenu'), () => ({
  useComposerPlusClose: () => undefined,
}))
mock.module(resolve(import.meta.dir, '../WebTooltip'), () => ({
  WebTooltip: (props: any) => createElement('div', null, props?.children ?? null),
}))
mock.module(resolve(import.meta.dir, '../../../lib/native-phone-layout'), () => ({
  useIsNativePhoneLayout: () => false,
}))
mock.module('@/components/ui/popover', () => ({
  Popover: box('div'),
  PopoverBackdrop: () => null,
  PopoverBody: box('div'),
  PopoverContent: box('div'),
}))
mock.module('@/components/ui/Spin', () => ({ Spin: box('span') }))
mock.module('@shogo/shared-ui/primitives', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}))
mock.module('lucide-react-native', () => {
  const Icon = () => createElement('span')
  return { Cloud: Icon, Laptop: Icon, Check: Icon, RefreshCw: Icon }
})

const { EnvironmentPicker } = await import('../EnvironmentPicker')

afterEach(cleanup)

describe('EnvironmentPicker — remote access switch', () => {
  test('shows the notice instead of the machine list when the flag is off', () => {
    configLoaded = true
    remoteAccess = false
    render(createElement(EnvironmentPicker, { presentation: 'list' }))

    expect(screen.getByText('Remote access is unavailable')).toBeTruthy()
    expect(screen.queryByText('My Machines')).toBeNull()
    expect(screen.queryByText('my-laptop')).toBeNull()
    expect(capturedOptions?.remoteAccessEnabled).toBe(false)
  })

  test('lists machines and passes the flag when remote access is on', () => {
    configLoaded = true
    remoteAccess = true
    render(createElement(EnvironmentPicker, { presentation: 'list' }))

    expect(screen.queryByText('Remote access is unavailable')).toBeNull()
    expect(screen.getByText('My Machines')).toBeTruthy()
    expect(screen.getByText('my-laptop')).toBeTruthy()
    expect(capturedOptions?.remoteAccessEnabled).toBe(true)
  })

  test('assumes remote access is on until /api/config has answered', () => {
    configLoaded = false
    remoteAccess = false
    render(createElement(EnvironmentPicker, { presentation: 'list' }))

    expect(screen.queryByText('Remote access is unavailable')).toBeNull()
    expect(screen.getByText('my-laptop')).toBeTruthy()
    expect(capturedOptions?.remoteAccessEnabled).toBe(true)
  })
})

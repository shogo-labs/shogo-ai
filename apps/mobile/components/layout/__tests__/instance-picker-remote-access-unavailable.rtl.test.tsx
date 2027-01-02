// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Sidebar instance picker when remote access is off (SHO-755).
 *
 * The picker keeps "This device" but replaces the remote instance list with
 * the "Remote access is unavailable" notice, and tells useInstancePicker the
 * flag is off so it never starts a connect poll that cannot succeed.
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
          hostname: 'my-laptop',
          status: 'online',
          workspaceId: 'ws-1',
        },
      ],
      loading: false,
      connecting: null,
      connectError: null,
      isOpen: true,
      open: () => {},
      close: () => {},
      toggle: () => {},
      refresh: async () => {},
      select: async () => {},
      disconnect: () => {},
    }
  },
}))
mock.module('@/components/ui/popover', () => ({
  Popover: (props: any) =>
    createElement(
      'div',
      null,
      typeof props?.trigger === 'function' ? props.trigger({}) : null,
      props?.children ?? null,
    ),
  PopoverBackdrop: () => null,
  PopoverBody: box('div'),
  PopoverContent: box('div'),
}))
mock.module('@/components/ui/spinner', () => ({
  Spinner: () => createElement('span', null, 'spinner'),
}))
mock.module('@shogo/shared-ui/primitives', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}))
mock.module('lucide-react-native', () => {
  const Icon = () => createElement('span')
  return { Monitor: Icon, Laptop: Icon, Check: Icon, ChevronDown: Icon, ChevronRight: Icon }
})

const { InstancePicker } = await import('../InstancePicker')

afterEach(cleanup)

describe('InstancePicker — remote access switch', () => {
  test('shows the notice instead of the remote instance list when the flag is off', () => {
    configLoaded = true
    remoteAccess = false
    render(createElement(InstancePicker, { workspaceId: 'ws-1' }))

    expect(screen.getByText('Remote access is unavailable')).toBeTruthy()
    expect(screen.queryByText('Remote instances')).toBeNull()
    expect(screen.queryByText('my-laptop')).toBeNull()
    expect(screen.getAllByText('This device').length).toBeGreaterThan(0)
    expect(capturedOptions?.remoteAccessEnabled).toBe(false)
  })

  test('lists remote instances and passes the flag when remote access is on', () => {
    configLoaded = true
    remoteAccess = true
    render(createElement(InstancePicker, { workspaceId: 'ws-1' }))

    expect(screen.queryByText('Remote access is unavailable')).toBeNull()
    expect(screen.getByText('Remote instances')).toBeTruthy()
    expect(screen.getByText('my-laptop')).toBeTruthy()
    expect(capturedOptions?.remoteAccessEnabled).toBe(true)
  })

  test('assumes remote access is on until /api/config has answered', () => {
    configLoaded = false
    remoteAccess = false
    render(createElement(InstancePicker, { workspaceId: 'ws-1' }))

    expect(screen.queryByText('Remote access is unavailable')).toBeNull()
    expect(screen.getByText('my-laptop')).toBeTruthy()
    expect(capturedOptions?.remoteAccessEnabled).toBe(true)
  })
})

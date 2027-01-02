// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// useInstancePicker when remote access is off (SHO-755). The picker must not
// fetch machines or start a connect poll while the server switch is off, and
// selecting a machine reports "Remote access is unavailable".
import { installHappyDom, restoreHappyDom } from './happy-dom-setup.ts'
import { describe, it, expect, afterAll, afterEach, mock } from 'bun:test'
import { renderHook, act, waitFor, cleanup } from '@testing-library/react'
import { useInstancePicker, type Instance } from '../useInstancePicker'

installHappyDom()

afterEach(() => {
  cleanup()
})

afterAll(() => {
  restoreHappyDom()
})

const machine: Instance = {
  id: 'inst-1',
  name: 'my-laptop',
  hostname: 'laptop-host',
  status: 'offline',
  workspaceId: 'ws-1',
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function baseOptions(fetchFn: typeof fetch, remoteAccessEnabled: boolean) {
  return {
    workspaceId: 'ws-1',
    apiUrl: 'http://localhost:8002',
    activeInstance: null,
    setInstance: () => {},
    clearInstance: () => {},
    fetchFn,
    remoteAccessEnabled,
  }
}

describe('useInstancePicker — remote access switch', () => {
  it('does not fetch or connect when remote access is off', async () => {
    const fetchMock = mock(async () => jsonResponse({ instances: [machine] }))
    const { result } = renderHook(() =>
      useInstancePicker(baseOptions(fetchMock as unknown as typeof fetch, false)),
    )

    await act(async () => {
      await result.current.refresh()
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.current.instances).toEqual([])

    await act(async () => {
      await result.current.select(machine)
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.current.connecting).toBeNull()
    expect(result.current.connectError).toBe('Remote access is unavailable')
  })

  it('lists machines when remote access is on', async () => {
    const fetchMock = mock(async () => jsonResponse({ instances: [machine] }))
    const { result } = renderHook(() =>
      useInstancePicker(baseOptions(fetchMock as unknown as typeof fetch, true)),
    )

    await act(async () => {
      await result.current.refresh()
    })
    await waitFor(() => expect(result.current.instances).toHaveLength(1))
    expect(result.current.instances[0].name).toBe('my-laptop')
  })
})

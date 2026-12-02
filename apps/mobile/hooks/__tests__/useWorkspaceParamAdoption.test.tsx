// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A cold `?workspace=` deep link must not ask for the list before the session
 * exists (SHO-645).
 *
 * `/agent?chatSessionId=X&workspace=Y` mounts the shell before local mode has
 * signed the browser in, so the adoption hook used to send `GET /api/workspaces`
 * with no session cookie. That 401 can land after the signed-in load, and then
 * the shell holds no workspaces and never asks again — the chat the link names
 * renders as an empty shell. These cases force the condition instead of loading
 * the page repeatedly and hoping: the session is absent when the hook mounts,
 * and the only thing that may start a load is the session arriving.
 */
import { resolve } from 'node:path'
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { renderHook, waitFor } from '@testing-library/react'

const modulePath = (path: string) => resolve(import.meta.dir, '../..', path)

let isAuthenticated: boolean
let params: { workspace?: string } = {}
let loadAllCalls = 0
let projectsLoadCalls: Array<Record<string, unknown>> = []
let adopted: string[] = []
let activeId: string | null = null

mock.module('expo-router', () => ({
  useGlobalSearchParams: () => params,
}))

mock.module(modulePath('contexts/auth'), () => ({
  useAuth: () => ({
    user: isAuthenticated ? { id: 'owner', email: 'owner@localhost', name: 'Owner' } : null,
    isLoading: false,
    isAuthenticated,
    refreshSession: async () => {},
  }),
}))

mock.module(modulePath('contexts/domain'), () => ({
  useWorkspaceCollection: () => ({
    all: [{ id: 'ws-1' }, { id: 'ws-2' }],
    loadAll: async () => {
      loadAllCalls += 1
      return [{ id: 'ws-1' }, { id: 'ws-2' }]
    },
  }),
  useProjectCollection: () => ({
    loadAll: async (filter: Record<string, unknown>) => {
      projectsLoadCalls.push(filter)
      return []
    },
  }),
}))

mock.module(modulePath('lib/workspace-store'), () => ({
  // The real matcher is covered in `lib/__tests__/workspace-store.test.ts`;
  // this file is about *when* the request goes out, so it answers the shape
  // the hook needs: a named workspace the account is in is adoptable.
  adoptableWorkspaceParam: (ownIds: string[], param: string | null) =>
    param && ownIds.includes(param) ? param : null,
  getActiveWorkspaceId: () => activeId,
  setActiveWorkspaceId: (id: string) => {
    activeId = id
    adopted.push(id)
  },
}))

const { useWorkspaceParamAdoption } = await import('../useWorkspaceParamAdoption')

beforeEach(() => {
  isAuthenticated = false
  params = {}
  loadAllCalls = 0
  projectsLoadCalls = []
  adopted = []
  activeId = null
})

describe('useWorkspaceParamAdoption', () => {
  test('a cold deep link asks for nothing while the session is still missing', async () => {
    params = { workspace: 'ws-2' }
    isAuthenticated = false

    const { rerender } = renderHook(() => useWorkspaceParamAdoption())
    // The exact state a cold `/agent?workspace=` load mounts in: the param is
    // there, the session is not. Nothing may leave the app unauthenticated.
    rerender()
    await new Promise((done) => setTimeout(done, 20))

    expect(loadAllCalls).toBe(0)
    expect(adopted).toEqual([])
  })

  test('the session arriving is what starts the load, once, and it adopts the link', async () => {
    params = { workspace: 'ws-2' }
    isAuthenticated = false

    const { rerender } = renderHook(() => useWorkspaceParamAdoption())
    await new Promise((done) => setTimeout(done, 20))
    expect(loadAllCalls).toBe(0)

    isAuthenticated = true
    rerender()

    await waitFor(() => expect(loadAllCalls).toBe(1))
    await waitFor(() => expect(adopted).toEqual(['ws-2']))
    expect(projectsLoadCalls).toEqual([{ workspaceId: 'ws-2' }])

    // A re-render with the same link must not send a second request.
    rerender()
    await new Promise((done) => setTimeout(done, 20))
    expect(loadAllCalls).toBe(1)
  })

  test('a signed-in session with no workspace param does not load either', async () => {
    params = {}
    isAuthenticated = true

    renderHook(() => useWorkspaceParamAdoption())
    await new Promise((done) => setTimeout(done, 20))

    expect(loadAllCalls).toBe(0)
    expect(adopted).toEqual([])
  })
})

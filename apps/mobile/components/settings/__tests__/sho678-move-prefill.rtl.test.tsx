// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-678 gate: the project menu's link preselects Move workspace.
 *
 * Opening a project's menu → "Move to a cloud workspace…" carries
 * `?tab=data&move=desktop_to_cloud&destination=existing&project=<id>`. What the
 * screen must do with it is preselect — Desktop → Cloud, an existing
 * destination, projects-only, that one project included — and nothing else:
 * the person still picks the target workspace and clicks Review → Start.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { createElement } from 'react'

mock.module('mobx-react-lite', () => ({ observer: (component: unknown) => component }))
mock.module('../../../hooks/useActiveWorkspace', () => ({
  useActiveWorkspace: () => ({ id: 'ws-desk-1', name: 'Local User Personal' }),
}))
mock.module('../../../lib/platform-config', () => ({
  usePlatformConfig: () => ({ localMode: true }),
  isLocalMode: () => true,
}))
mock.module('../../../hooks/useCloudSession', () => ({
  useCloudSession: () => ({
    cloud: { signedIn: true },
    pending: null,
    error: null,
    signIn: async () => true,
    signOut: async () => true,
  }),
}))
mock.module('../../../contexts/domain', () => ({ useDomainHttp: () => ({}) }))
mock.module('@shogo/shared-ui/primitives', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
  Card: ({ children }: any) => createElement('div', null, children),
  CardContent: ({ children }: any) => createElement('div', null, children),
  Button: ({ children, disabled, onPress }: any) =>
    createElement('button', { disabled: Boolean(disabled), onClick: disabled ? undefined : onPress }, children),
}))
mock.module('../account-sheet-chrome', () => ({
  Text: ({ children }: any) => createElement('span', null, children),
}))

const TARGET = 'ws-cloud-shogo-ai'
const options = {
  conversations: [{ id: 'c-1', name: 'general', kind: 'channel' }],
  projects: [
    { id: 'p-learn', name: 'Shogo Learn' },
    { id: 'p-bench', name: 'Shogo Bench' },
  ],
  desktop: { linked: true, name: 'Russells MacBook', lastSeenAt: null },
  targets: [
    {
      workspaceId: TARGET,
      name: 'Shogo AI',
      region: 'us-east-1',
      usedBytes: 100 * 1024 * 1024,
      limitBytes: 5 * 1024 * 1024 * 1024,
      kind: 'team',
    },
  ],
}

const optionCalls: any[] = []
const planCalls: any[] = []

mock.module('../../../lib/api', () => ({
  api: {
    getWorkspaceMoveOptions: async (_http: unknown, workspaceId: string, direction: string) => {
      optionCalls.push({ workspaceId, direction })
      return options
    },
    planWorkspaceMove: async (_http: unknown, input: any) => {
      planCalls.push(input)
      return {
        source: { workspaceId: 'ws-desk-1', name: 'Local User Personal' },
        target: { name: 'Shogo AI', workspaceId: TARGET, existing: true },
        totals: { models: 1, rows: 4, files: 2, bytes: 1024, filesIgnored: 0, bytesIgnored: 0 },
        projects: [{ id: 'p-learn', name: 'Shogo Learn', mode: 'copy', files: 2, bytes: 1024 }],
        ignores: { rules: [], files: 0, bytes: 0 },
        quota: { limitBytes: 5 * 1024 * 1024 * 1024, neededBytes: 1024, ok: true },
        credentials: [],
        warnings: [],
        handover: { schedules: 0, triggers: 0 },
        selection: { mode: 'selected', conversations: [], projects: [{ id: 'p-learn', name: 'Shogo Learn' }] },
      }
    },
    createWorkspaceMove: async () => {
      throw new Error('not used')
    },
    controlWorkspaceMove: async () => {},
    getWorkspaceMove: async () => null,
  },
}))

const { WorkspaceMoveSection } = await import('../WorkspaceMoveSection')

const button = (label: string) => screen.getByText(label).closest('button') as HTMLButtonElement

afterEach(() => {
  cleanup()
  optionCalls.length = 0
  planCalls.length = 0
})

const MENU_LINK = {
  direction: 'desktop_to_cloud' as const,
  destination: 'existing' as const,
  projectIds: ['p-learn'],
}

describe('SHO-678: the project menu preselection', () => {
  test('opens on Desktop → Cloud, an existing workspace, projects-only, with that project included', async () => {
    render(createElement(WorkspaceMoveSection, { initial: MENU_LINK }))
    await screen.findByText('Move workspace')

    // The direction the menu asked for is the one the API is asked about.
    await waitFor(() => expect(optionCalls[0]?.direction).toBe('desktop_to_cloud'))
    expect(optionCalls[0]?.workspaceId).toBe('ws-desk-1')

    // An existing destination means projects only — no channel picker.
    expect(screen.queryByText('Whole workspace')).toBeNull()
    expect(screen.queryByText('general')).toBeNull()
    expect(screen.getByText(/Projects only/)).toBeTruthy()

    // The project the menu was opened on is already in the selection, and only it.
    await screen.findByText('Shogo Learn')
    expect(screen.getByText('Shogo Learn')).toBeTruthy()
    const included = screen.getAllByText('included')
    expect(included.length).toBe(1)

    // Still a decision: nothing is planned or started until the person asks.
    expect(button('Review what will move').disabled).toBe(true)
    expect(planCalls.length).toBe(0)

    // Picking the target is all that is left before Review.
    fireEvent.click(screen.getByText('Shogo AI'))
    await waitFor(() => expect(button('Review what will move').disabled).toBe(false))

    fireEvent.click(button('Review what will move'))
    await waitFor(() => expect(planCalls.length).toBe(1))
    expect(planCalls[0]).toMatchObject({
      workspaceId: 'ws-desk-1',
      direction: 'desktop_to_cloud',
      targetKind: 'cloud',
      targetWorkspaceId: TARGET,
      selection: { mode: 'selected', conversationIds: [], projectIds: ['p-learn'] },
    })
  })

  test('a cloud → desktop link starts on that direction instead of the default', async () => {
    render(
      createElement(WorkspaceMoveSection, {
        initial: { direction: 'cloud_to_desktop', destination: 'new', projectIds: [] },
      }),
    )
    await screen.findByText('Move workspace')
    await waitFor(() => expect(optionCalls[0]?.direction).toBe('cloud_to_desktop'))
    // A new destination keeps the whole-workspace choice.
    expect(screen.getByText('Whole workspace')).toBeTruthy()
  })

  test('no link keeps today\'s defaults', async () => {
    render(createElement(WorkspaceMoveSection))
    await screen.findByText('Move workspace')
    await waitFor(() => expect(optionCalls[0]?.direction).toBe('desktop_to_cloud'))
    expect(screen.getByText('Whole workspace')).toBeTruthy()
    expect(screen.queryByText(/Projects only/)).toBeNull()
    // A new destination needs no project pick, so Review is usable as before.
    expect(button('Review what will move').disabled).toBe(false)
  })
})

// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-631 gate: Settings → Move workspace → "An existing workspace".
 *
 * The API side of this card is covered by the api acceptance specs; what was
 * left untested is the screen that has to make the choice usable:
 *
 *   - the destinations the API listed are the ones offered, by name and usage,
 *     and an empty list says why instead of silently offering nothing;
 *   - choosing an existing destination means projects only — no channel list,
 *     no whole-workspace mode;
 *   - "Review" is refused until a destination *and* a project are picked, and
 *     the id actually reaches the plan call;
 *   - a rename the plan reports is shown before anything is started.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { createElement } from 'react'

mock.module('mobx-react-lite', () => ({ observer: (component: unknown) => component }))
mock.module('../../../hooks/useActiveWorkspace', () => ({
  useActiveWorkspace: () => ({ id: 'ws-desk-1', name: 'Local User Personal' }),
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

const TARGET = 'ws-cloud-target'
const target = {
  workspaceId: TARGET,
  name: 'Studio Cloud',
  region: 'us-east-1',
  usedBytes: 100 * 1024 * 1024,
  limitBytes: 5 * 1024 * 1024 * 1024,
  kind: 'team',
}

const options = {
  conversations: [{ id: 'c-1', name: 'general', kind: 'channel' }],
  projects: [
    { id: 'p-learn', name: 'Shogo Learn' },
    { id: 'p-bench', name: 'Shogo Bench' },
  ],
  desktop: { linked: true, name: 'Russells MacBook', lastSeenAt: null },
  targets: [target],
}

let lists: typeof options = options
const planCalls: any[] = []

mock.module('../../../lib/api', () => ({
  api: {
    getWorkspaceMoveOptions: async () => lists,
    planWorkspaceMove: async (_http: unknown, input: any) => {
      planCalls.push(input)
      return {
        source: { workspaceId: 'ws-desk-1', name: 'Local User Personal' },
        target: { name: 'Studio Cloud', workspaceId: TARGET, existing: true },
        totals: { models: 3, rows: 12, files: 4, bytes: 2048, filesIgnored: 0, bytesIgnored: 0 },
        projects: [
          { id: 'p-learn', name: 'Shogo Learn', targetName: 'Shogo Learn (2)', mode: 'copy', files: 2, bytes: 1024 },
          { id: 'p-bench', name: 'Shogo Bench', mode: 'copy', files: 2, bytes: 1024 },
        ],
        ignores: { rules: [], files: 0, bytes: 0 },
        quota: { limitBytes: target.limitBytes, neededBytes: 2048, ok: true, usedBytes: target.usedBytes },
        credentials: [],
        warnings: [],
        handover: { schedules: 1, triggers: 0 },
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
  planCalls.length = 0
  lists = options
})

describe('SHO-631: Settings → Move workspace → an existing workspace', () => {
  test('the destinations the API listed are offered, and projects-only is enforced', async () => {
    render(createElement(WorkspaceMoveSection))
    await screen.findByText('Move workspace')

    // Nothing is offered until a destination is chosen; the new-workspace default
    // keeps the whole-workspace mode.
    expect(screen.queryByText('Studio Cloud')).toBeNull()
    expect(screen.getByText('Whole workspace')).toBeTruthy()

    fireEvent.click(screen.getByText('An existing workspace'))

    // The listing's own name and usage, and no empty-state.
    await screen.findByText('Studio Cloud')
    expect(screen.getByText(/us-east-1/)).toBeTruthy()
    expect(screen.queryByText(/No cloud workspace you own or administer was found/)).toBeNull()

    // Projects only: no channel list, no whole-workspace mode, and it says so.
    expect(screen.queryByText('Whole workspace')).toBeNull()
    expect(screen.queryByText('general')).toBeNull()
    expect(screen.getByText(/Projects only/)).toBeTruthy()
    expect(screen.getByText('Shogo Learn')).toBeTruthy()
  })

  test('Review waits for a destination and a project, then plans against that workspace', async () => {
    render(createElement(WorkspaceMoveSection))
    await screen.findByText('Move workspace')

    fireEvent.click(screen.getByText('An existing workspace'))
    await screen.findByText('Studio Cloud')

    // No destination yet: refused.
    expect(button('Review what will move').disabled).toBe(true)

    fireEvent.click(screen.getByText('Studio Cloud'))
    // Destination but no project: still refused — an empty selection is not a move.
    expect(button('Review what will move').disabled).toBe(true)

    fireEvent.click(screen.getByText('Shogo Learn'))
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

    // What the plan says lands under a different name is shown before starting.
    await screen.findByText(/Shogo Learn already exists there, so it lands as Shogo Learn \(2\)/)
    // ... and the schedules that arrive off are named too.
    expect(screen.getByText(/1 schedule\(s\).*arrive off/)).toBeTruthy()
  })

  test('a user with no cloud workspace to land in is told why, not offered a dead button', async () => {
    lists = { ...options, targets: [] }
    render(createElement(WorkspaceMoveSection))
    await screen.findByText('Move workspace')

    fireEvent.click(screen.getByText('An existing workspace'))

    await screen.findByText(/No cloud workspace you own or administer was found/)
    expect(button('Review what will move').disabled).toBe(true)
  })
})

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
// This screen is the desktop's: a move runs on the machine that holds the files,
// so the flow is only offered in local mode (SHO-682). The cloud-web case below
// flips this off, which is the whole point of the gate.
let localMode = true
mock.module('../../../lib/platform-config', () => ({
  usePlatformConfig: () => ({ localMode }),
  isLocalMode: () => localMode,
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
  localMode = true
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
    // The lookup ran and found nothing: that is the one case where "none found"
    // is the truth (SHO-682).
    lists = { ...options, targets: [], targetsError: null }
    render(createElement(WorkspaceMoveSection))
    await screen.findByText('Move workspace')

    fireEvent.click(screen.getByText('An existing workspace'))

    await screen.findByText(/No cloud workspace you own or administer was found/)
    expect(button('Review what will move').disabled).toBe(true)
  })

  test('a desktop that is not signed in to Shogo Cloud is offered the sign-in, not "none found"', async () => {
    lists = {
      ...options,
      targets: [],
      targetsError: {
        code: 'cloud_not_signed_in',
        message: 'Sign in to Shogo Cloud to see the workspaces you can move into.',
      },
    }
    render(createElement(WorkspaceMoveSection))
    await screen.findByText('Move workspace')

    fireEvent.click(screen.getByText('An existing workspace'))

    await screen.findByText('Connect to Shogo Cloud')
    expect(
      screen.getByText('Sign in to Shogo Cloud to see the workspaces you can move into.'),
    ).toBeTruthy()
    expect(screen.getByText('Sign in to Shogo Cloud')).toBeTruthy()
    // The empty-state copy is about a lookup that found nothing, and this one
    // never ran — so it must not appear.
    expect(screen.queryByText(/No cloud workspace you own or administer was found/)).toBeNull()
    expect(button('Review what will move').disabled).toBe(true)
  })

  test('a refused lookup shows what the cloud said, not a generic empty picker', async () => {
    lists = {
      ...options,
      targets: [],
      targetsError: {
        code: 'cloud_refused_targets',
        message: 'The other side refused /api/workspace-moves/targets: HTTP 401 — Authentication required',
      },
    }
    render(createElement(WorkspaceMoveSection))
    await screen.findByText('Move workspace')

    fireEvent.click(screen.getByText('An existing workspace'))

    await screen.findByText(/The other side refused .*HTTP 401/)
    expect(screen.queryByText(/No cloud workspace you own or administer was found/)).toBeNull()
  })

  test('on cloud web the card says where a move runs instead of offering a flow that cannot', async () => {
    localMode = false
    render(createElement(WorkspaceMoveSection))
    await screen.findByText('Move workspace')

    // A move starts on the machine that holds the files and the cloud cannot
    // reach it, so cloud web must not offer the picker at all (SHO-682).
    expect(screen.getByText(/runs in Shogo Desktop/)).toBeTruthy()
    expect(screen.queryByText('An existing workspace')).toBeNull()
    expect(screen.queryByText('Cloud → Desktop')).toBeNull()
    expect(screen.queryByText('Review what will move')).toBeNull()
  })
})

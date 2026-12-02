// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * An email sign-up has no name (SHO-613), so the API names its workspaces after
 * the "User" fallback: "User's Workspace" and "User Personal". The name step
 * must rename both after the name the user types, as it does for a local seed.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as ReactNativeWeb from 'react-native-web'
import * as apiStub from '../../../../test/stubs/api'

mock.module('react-native', () => ReactNativeWeb)

mock.module('@shogo/shared-ui/primitives', () => ({
  cn: (...args: any[]) => args.filter(Boolean).join(' '),
  Input: (props: any) => <input {...props} />,
  Button: ({ testID, onPress, disabled, children }: any) => (
    <button data-testid={testID} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}))

const replace = mock((_href: any) => {})
const push = mock((_href: any) => {})
mock.module('expo-router', () => ({
  useRouter: () => ({ replace, push, back: mock(() => {}) }),
}))

const prewarmWorkspaceRuntime = mock(async () => {})
const completeOnboarding = mock(async () => ({ ok: true }))
const createWorkspaceSession = mock(async () => ({ id: 'sess-1' }))
const getOnboardingIntent = mock(async () => null as any)
mock.module('../../../../lib/api', () => ({
  ...apiStub,
  api: new Proxy(
    { prewarmWorkspaceRuntime, completeOnboarding, createWorkspaceSession, getOnboardingIntent },
    { get: (target, key) => (key in target ? (target as any)[key] : async () => ({})) },
  ),
}))

let authUser: any = { id: 'u1', name: '' }
const updateUser = mock(async (_patch: any) => {})
mock.module('../../../../contexts/auth', () => ({
  useAuth: () => ({
    user: authUser,
    signOut: async () => {},
    updateUser,
  }),
}))

const updateWorkspace = mock(async (_id: string, _patch: any) => ({}))
const rows = { workspaces: [] as unknown[], members: [] as unknown[] }
const collection = (get: () => unknown[]) => ({
  get all() {
    return get()
  },
  loadAll: async () => get(),
})
mock.module('../../../../contexts/domain', () => ({
  useDomainHttp: () => ({}),
  useDomainActions: () => ({ createWorkspace: async () => ({}), updateWorkspace, sendInvitation: async () => ({}) }),
  useWorkspaceCollection: () => collection(() => rows.workspaces),
  useMemberCollection: () => collection(() => rows.members),
}))
mock.module('../../../../contexts/posthog', () => ({ usePostHogSafe: () => null }))
const tracked: Array<{ event: string; props: any }> = []
mock.module('../../../../lib/analytics', () => ({
  EVENTS: new Proxy({}, { get: (_t, k) => String(k) }),
  trackEvent: (_p: unknown, event: string, props: any) => tracked.push({ event, props }),
}))
mock.module('../../../../lib/workspace-store', () => ({ setActiveWorkspaceId: () => {} }))
mock.module('../../../../hooks/useChatPrefill', () => ({ setChatPrefill: () => {} }))
mock.module('../../../branding/ShogoWordmark', () => ({ ShogoWordmark: () => null }))
mock.module('../../steps/NameInput', () => ({
  NameInput: ({ value, onChange }: any) => (
    <input data-testid="name-input" value={value} onChange={(e: any) => onChange(e.target.value)} />
  ),
}))
mock.module('../../steps/AIConfigForm', () => ({ AIConfigForm: () => null }))
mock.module('../../steps/TeamSetupStep', () => ({ TeamSetupStep: () => <div data-testid="team-setup" /> }))
mock.module('../../cloud/JoinedStep', () => ({ JoinedStep: () => null }))
mock.module('../../cloud/SettingUp', () => ({ SettingUp: ({ message }: any) => <div data-testid="setting-up">{message}</div> }))

const { CloudOnboarding } = await import('../CloudOnboarding')

beforeEach(() => {
  window.localStorage.clear()
  updateUser.mockClear()
  updateWorkspace.mockClear()
  authUser = { id: 'u1', name: '', createdAt: new Date().toISOString() }
  rows.workspaces = [
    { id: 'w-personal', name: 'User Personal', kind: 'personal' },
    { id: 'w-team', name: "User's Workspace", kind: 'team' },
  ]
  rows.members = [{ workspaceId: 'w-team', role: 'owner', userId: 'u1' }]
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

describe('the name step of a nameless email sign-up', () => {
  test("renames \"User's Workspace\" and \"User Personal\" after the typed name", async () => {
    render(<CloudOnboarding />)
    await screen.findByText('What should we call you?')

    fireEvent.change(screen.getByTestId('name-input'), { target: { value: 'Grace Hopper' } })
    fireEvent.click(screen.getByTestId('onboarding-continue-name'))

    await waitFor(() => expect(updateUser).toHaveBeenCalledWith({ name: 'Grace Hopper' }))
    await waitFor(() => expect(updateWorkspace).toHaveBeenCalledTimes(2))
    expect(updateWorkspace).toHaveBeenCalledWith('w-team', { name: "Grace's Workspace" })
    expect(updateWorkspace).toHaveBeenCalledWith('w-personal', { name: 'Grace Hopper Personal' })
  })

  test('keeps a team name the user already chose', async () => {
    rows.workspaces = [
      { id: 'w-personal', name: 'User Personal', kind: 'personal' },
      { id: 'w-team', name: 'Acme Growth', kind: 'team' },
    ]
    render(<CloudOnboarding />)
    await screen.findByText('What should we call you?')

    fireEvent.change(screen.getByTestId('name-input'), { target: { value: 'Grace Hopper' } })
    fireEvent.click(screen.getByTestId('onboarding-continue-name'))

    await waitFor(() => expect(updateWorkspace).toHaveBeenCalledTimes(1))
    expect(updateWorkspace).toHaveBeenCalledWith('w-personal', { name: 'Grace Hopper Personal' })
  })
})

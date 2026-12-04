// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

// @ts-ignore -- Bun provides this at test runtime; mobile tsconfig lacks its types.
import { afterEach, expect, mock, test } from 'bun:test'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { createReactNativeMock } from '../../test/react-native-mock'

mock.module('react-native', () => createReactNativeMock({
  Platform: { OS: 'web', select: (values: any) => values.web ?? values.default },
  View: ({ children }: any) => createElement('div', null, children),
  Text: ({ children }: any) => createElement('span', null, children),
  ScrollView: ({ children }: any) => createElement('div', null, children),
  Pressable: ({ children, onPress }: any) => createElement('button', { onClick: onPress }, children),
  TextInput: ({ onChangeText, placeholder, value }: any) => createElement('input', {
    placeholder, value, onChange: (event: any) => onChangeText?.(event.target.value),
  }),
  useWindowDimensions: () => ({ width: 1024 }),
} as any))
mock.module('expo-crypto', () => ({ randomUUID: () => 'trial-test-id' }))

mock.module('expo-router', () => ({
  useRouter: () => ({ push: (...args: unknown[]) => routerPush(...args), replace: (...args: unknown[]) => routerReplace(...args) }),
  useLocalSearchParams: () => params,
}))
mock.module('../../contexts/auth', () => ({
  useAuth: () => ({ user: authUser, isLoading: authLoading, signOut: async () => { authUser = null } }),
}))
mock.module('../../lib/api', () => ({
  createHttpClient: () => ({}),
  api: {
    verifyCheckout: (...args: unknown[]) => verifyCheckout(...args),
    getWorkspacePlans: async () => ({ 'ws-1': { planId: 'business', status: 'trialing' } }),
    getWorkspacePlan: async () => ({ trialEndsAt: '2026-12-11T00:00:00.000Z' }),
    getBusinessTrialStatus: (...args: unknown[]) => getBusinessTrialStatus(...args),
    completeOnboarding: (...args: unknown[]) => completeOnboarding(...args),
    createCheckoutSession: (...args: unknown[]) => createCheckoutSession(...args),
    createWorkspaceCheckout: (...args: unknown[]) => createWorkspaceCheckout(...args),
  },
}))
const setActiveWorkspaceId = mock((..._args: unknown[]) => {})
mock.module('../../lib/workspace-store', () => ({ setActiveWorkspaceId: (...args: unknown[]) => setActiveWorkspaceId(...args) }))
mock.module('../../lib/billing-config', () => ({ PLAN_PRICING: { business: { monthly: 16 } } }))
mock.module('@shogo/shared-app/chat', () => ({ formatApiError: (error: Error) => error.message }))

let setupFails = true
let params: Record<string, string> = { checkout: 'success', workspace: 'ws-1', session_id: 'cs-1' }
const verifyCheckout = mock(async (..._args: unknown[]) => {
  if (checkoutError) throw checkoutError
  return { ok: true, workspaceId: 'ws-1', planId: 'business', trialing: true }
})
const completeOnboarding = mock(async (..._args: unknown[]) => {
  if (setupFails) throw new Error('Temporary setup error')
  return { ok: true }
})
const createCheckoutSession = mock(async (..._args: unknown[]) => ({ url: undefined }))
const createWorkspaceCheckout = mock(async (..._args: unknown[]) => ({ url: undefined }))
const getBusinessTrialStatus = mock(async (..._args: unknown[]) => {
  if (statusError) throw statusError
  return businessTrialStatus
})
let authUser: { id: string; email: string } | null = { id: 'u-1', email: 'ada@example.com' }
let authLoading = false
const routerPush = mock((..._args: unknown[]) => {})
const routerReplace = mock((..._args: unknown[]) => {})
let statusError: Error | null = null
let checkoutError: Error | null = null
let businessTrialStatus: any = { action: 'select_workspace', workspaces: [{ id: 'ws-1', name: 'Ada’s workspace', kind: 'team' }] }

const BusinessTrialScreen = (await import('../business-trial')).default

afterEach(() => {
  cleanup()
  verifyCheckout.mockClear()
  completeOnboarding.mockClear()
  createCheckoutSession.mockClear()
  createWorkspaceCheckout.mockClear()
  getBusinessTrialStatus.mockClear()
  routerPush.mockClear()
  routerReplace.mockClear()
  setActiveWorkspaceId.mockClear()
  setupFails = true
  authUser = { id: 'u-1', email: 'ada@example.com' }
  authLoading = false
  statusError = null
  checkoutError = null
  params = { checkout: 'success', workspace: 'ws-1', session_id: 'cs-1' }
  businessTrialStatus = { action: 'select_workspace', workspaces: [{ id: 'ws-1', name: 'Ada’s workspace', kind: 'team' }] }
})

test('an onboarding failure shows the actual trial state and retry finishes setup', async () => {
  render(createElement(BusinessTrialScreen))

  await waitFor(() => expect(screen.getByText(/Studio setup could not finish/)).toBeTruthy())
  expect(screen.getByText(/Temporary setup error/)).toBeTruthy()
  expect(completeOnboarding).toHaveBeenCalledTimes(1)

  setupFails = false
  fireEvent.click(screen.getByText('Try again'))

  await waitFor(() => expect(screen.getByText('Your Business trial is active.')).toBeTruthy())
  expect(completeOnboarding).toHaveBeenCalledTimes(2)
})

test('active-trial actions pass the workspace id instead of the press event', async () => {
  setupFails = false
  render(createElement(BusinessTrialScreen))

  await waitFor(() => expect(screen.getByText('Your Business trial is active.')).toBeTruthy())

  setActiveWorkspaceId.mockClear()
  fireEvent.click(screen.getByText('View plan and billing'))
  expect(setActiveWorkspaceId).toHaveBeenCalledWith('ws-1')
  expect(routerReplace).toHaveBeenCalledWith({ pathname: '/(app)/billing', params: { workspace: 'ws-1' } })

  setActiveWorkspaceId.mockClear()
  routerReplace.mockClear()
  fireEvent.click(screen.getByText('Start building in Studio'))
  expect(setActiveWorkspaceId).toHaveBeenCalledWith('ws-1')
  expect(routerReplace).toHaveBeenCalledWith('/(app)')
})

test('canceling Checkout retries the existing workspace', async () => {
  params = { checkout: 'canceled', workspace: 'ws-1' }
  render(createElement(BusinessTrialScreen))

  fireEvent.click(await screen.findByText('Start my free 7-day trial'))

  await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1))
  expect(createCheckoutSession.mock.calls[0]?.[1]).toMatchObject({ workspaceId: 'ws-1', requireTrial: true })
  expect(createWorkspaceCheckout).not.toHaveBeenCalled()
})

test('an account with an existing plan is sent to Billing instead of Checkout', async () => {
  params = {}
  businessTrialStatus = {
    action: 'manage_existing_plan',
    workspace: { id: 'ws-paid', name: 'Shogo team' },
    plan: { planId: 'business', status: 'active' },
  }
  render(createElement(BusinessTrialScreen))

  await screen.findByText('Continue with this email')
  expect(getBusinessTrialStatus).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Continue with this email'))

  await waitFor(() => expect(screen.getByText('You already have a Shogo plan.')).toBeTruthy())
  expect(getBusinessTrialStatus).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('Start my free 7-day trial')).toBeNull()
  expect(createCheckoutSession).not.toHaveBeenCalled()
  expect(createWorkspaceCheckout).not.toHaveBeenCalled()
})

test('a signed-in user can keep the current email or switch to another from either step', async () => {
  params = {}
  businessTrialStatus = {
    action: 'select_workspace',
    workspaces: [
      { id: 'ws-personal', name: 'User Personal', kind: 'personal' },
      { id: 'ws-team', name: "User's Workspace", kind: 'team' },
    ],
  }
  render(createElement(BusinessTrialScreen))

  expect(await screen.findByText('Current email: ada@example.com')).toBeTruthy()
  expect(screen.getByText('Continue with this email')).toBeTruthy()
  fireEvent.click(screen.getByText('Continue with this email'))

  expect(await screen.findByText('Your account has both personal and team workspaces. Choose whether this trial should be private to you or shared with your team.')).toBeTruthy()
  expect(screen.getByText('Personal workspace')).toBeTruthy()
  expect(screen.getByText('Team workspace')).toBeTruthy()
  expect(screen.getByText('Signed in as ada@example.com')).toBeTruthy()
  fireEvent.click(screen.getByText('Use another email'))

  expect(await screen.findByPlaceholderText('you@example.com')).toBeTruthy()
})

test('a visitor without an entered email is not checked for trial eligibility', async () => {
  params = {}
  authUser = null
  render(createElement(BusinessTrialScreen))

  expect(await screen.findByPlaceholderText('you@example.com')).toBeTruthy()
  expect(screen.queryByText('Already have an account? Sign in with an email code')).toBeNull()
  expect(getBusinessTrialStatus).not.toHaveBeenCalled()
})

test('an expired session offers sign-in instead of repeating the eligibility request', async () => {
  params = {}
  statusError = Object.assign(new Error('Your session has expired'), { status: 401 })
  render(createElement(BusinessTrialScreen))

  fireEvent.click(await screen.findByText('Continue with this email'))
  await waitFor(() => expect(screen.getByText('Sign in again')).toBeTruthy())
  expect(screen.queryByText('Try again')).toBeNull()

  fireEvent.click(screen.getByText('Sign in again'))
  expect(routerPush).toHaveBeenCalled()
})

test('a permanent trial refusal returns the person to their account instead of retrying Checkout', async () => {
  checkoutError = Object.assign(
    new Error('This card has already been used for a Shogo free trial. No payment was taken.'),
    { code: 'trial_not_eligible' },
  )
  render(createElement(BusinessTrialScreen))

  await waitFor(() => expect(screen.getByText(/already been used for a Shogo free trial/)).toBeTruthy())
  expect(screen.getByText('Return to your account')).toBeTruthy()
  expect(screen.queryByText('Try again')).toBeNull()

  fireEvent.click(screen.getByText('Return to your account'))
  expect(routerReplace).toHaveBeenCalledWith('/business-trial')
})

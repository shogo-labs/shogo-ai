// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The billing page must explain a summary it could not read (SHO-451 QA round 1).
 *
 * `useBillingSummary` returns an `error` for the two cases the plan called out:
 * a desktop install with no cloud link (`cloud_not_connected`, 401 from the
 * local bridge) and a Stripe outage (`stripe_error`, 502 from the service).
 * The page used to destructure only `summary` and `refetch`, so both rendered
 * as "You're on Free Plan" with no explanation — a paying customer told they
 * are on the free tier because a request failed.
 *
 * This renders the real screen with the data hooks stubbed and asserts the
 * banner appears with the server's own message, and that the summary card is
 * suppressed rather than claiming Free.
 *
 * Run: bun test apps/mobile/app/(app)/__tests__/billing-summary-error.rtl.test.tsx
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createElement } from 'react'
import { createReactNativeMock } from '../../../test/react-native-mock'

mock.module('react-native', () =>
  createReactNativeMock({
    Platform: { OS: 'web', select: (s: any) => s.web ?? s.default },
    View: ({ testID, children, ...rest }: any) =>
      createElement('div', { ...rest, 'data-testid': testID }, children),
    Text: ({ testID, children, ...rest }: any) =>
      createElement('span', { ...rest, 'data-testid': testID }, children),
    Pressable: ({ testID, children, onPress, ...rest }: any) =>
      createElement('button', { ...rest, 'data-testid': testID, onClick: onPress }, children),
    ScrollView: ({ children }: any) => createElement('div', null, children),
    TextInput: (props: any) => createElement('input', props),
    useWindowDimensions: () => ({ width: 1024, height: 768, scale: 1, fontScale: 1 }),
  } as any),
)

const passthrough = ({ children }: any) => createElement('div', null, children)
mock.module('@shogo/shared-ui/primitives', () => ({
  Card: ({ children, testID }: any) => createElement('div', { 'data-testid': testID }, children),
  CardContent: passthrough,
  Badge: passthrough,
  Skeleton: () => createElement('div', null, null),
  Input: (props: any) => createElement('input', props),
  Separator: () => createElement('hr', null, null),
  Switch: ({ checked, onCheckedChange }: any) =>
    createElement('input', { type: 'checkbox', checked, onChange: () => onCheckedChange?.(!checked) }),
  Progress: passthrough,
  Avatar: passthrough,
  Alert: passthrough,
  AlertTitle: passthrough,
  AlertDescription: passthrough,
  Checkbox: (props: any) => createElement('input', { type: 'checkbox', ...props }),
  PressableScale: ({ children, onPress, testID }: any) =>
    createElement('button', { 'data-testid': testID, onClick: onPress }, children),
  Button: ({ children, onPress, testID, disabled }: any) =>
    createElement(
      'button',
      { 'data-testid': testID, 'aria-disabled': disabled || undefined, onClick: disabled ? undefined : onPress },
      children,
    ),
  cn: (...a: unknown[]) => a.filter(Boolean).join(' '),
}))

// ── Leaf modules the screen imports but this test does not exercise ──────────
mock.module('expo-web-browser', () => ({ openBrowserAsync: async () => ({}) }))
mock.module('expo-linking', () => ({ createURL: () => '', openURL: async () => true }))
mock.module('expo-router', () => ({
  useRouter: () => ({ push: () => {}, back: () => {}, replace: () => {} }),
  useLocalSearchParams: () => params,
}))
mock.module('mobx-react-lite', () => ({ observer: (c: any) => c }))
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}))
mock.module('../../../contexts/auth', () => ({
  useAuth: () => ({ user: { id: 'u1' }, isLoading: false }),
}))
mock.module('../../../contexts/domain', () => ({
  useWorkspaceCollection: () => ({ all: [{ id: 'w1', name: 'Acme' }], isLoading: false }),
  useDomainHttp: () => ({}),
}))
mock.module('../../../lib/api', () => ({
  api: {
    listInvoices: async () => [],
    getRegionalPricing: async () => null,
    getSoloFounderState: async () => ({ eligible: false }),
    createSoloFounderCheckout: async () => ({}),
    createCheckoutSession: (...args: any[]) => createCheckoutSession(...args),
    createPortalSession: async () => ({}),
    endTrial: async () => ({}),
    setUsageBasedPricing: async () => ({}),
    redeemLicenseKey: async () => ({}),
    verifyAppleReceipt: async () => ({}),
    previewPlanChange: async () => ({}),
    changePlan: async () => ({}),
    cancelSubscription: async () => ({}),
    resumeSubscription: async () => ({}),
  },
}))
mock.module('../../../lib/stripe-checkout', () => ({
  checkoutRedirectBase: () => '',
  completeNativeCheckout: async () => ({}),
  redirectToCheckout: async () => {},
}))
mock.module('../../../lib/pending-license', () => ({ clearPendingLicenseCode: () => {} }))
mock.module('../../../lib/iap', () => ({
  purchaseSubscription: async () => ({}),
  finishPurchase: async () => ({}),
  restorePurchases: async () => ({}),
  initIapListeners: () => () => {},
  IapError: class IapError extends Error {},
  APP_STORE_SUBSCRIPTIONS_URL: 'https://apps.apple.com/account/subscriptions',
}))
mock.module('../../../lib/rewardful', () => ({ getRewardfulReferral: () => null }))
mock.module('../../../lib/native-active-shadow', () => ({ nativeActivePill: () => ({}) }))
mock.module('../../../lib/tracking', () => ({
  trackInitiateCheckout: () => {},
  trackPurchase: () => {},
  trackTrialStart: () => {},
  trackBillingView: () => {},
  trackPlanClick: () => {},
  trackPlanChange: () => {},
  trackCancel: () => {},
}))
mock.module('../../../lib/workspace-store', () => ({
  resolveActiveWorkspaceId: () => 'w1',
  setActiveWorkspaceId: () => {},
}))
mock.module('../../../hooks/useActiveWorkspace', () => ({
  useActiveWorkspace: () => ({ id: 'w1', name: 'Acme' }),
}))
mock.module('../../../lib/platform-config', () => ({
  usePlatformConfig: () => ({ localMode: false }),
}))
mock.module('@shogo/shared-app/chat', () => ({
  formatApiError: (e: any) => String(e?.message ?? e),
  fillErrorCodeMessage: () => '',
  ERROR_CODE_MESSAGES: {},
}))
// The seat picker, with a handle so a test can pick a seat count (SHO-692's
// "6+ seats is a paid upgrade" case needs more than the default 1).
let setSeats: ((next: number) => void) | null = null
mock.module('../../../components/billing/SeatCounter', () => ({
  SeatCounter: ({ value, onChange }: any) => {
    setSeats = onChange
    return createElement('span', { 'data-testid': 'seat-counter' }, String(value))
  },
}))
mock.module('../../../components/billing/BillingHistory', () => ({
  BillingHistory: () => null,
}))
mock.module('../../../components/ui/toast', () => ({
  useToast: () => ({ show: () => {} }),
  Toast: passthrough,
  ToastTitle: passthrough,
  ToastDescription: passthrough,
}))
mock.module('../../../components/ui/alert-dialog', () => ({
  AlertDialog: passthrough,
  AlertDialogBackdrop: passthrough,
  AlertDialogBody: passthrough,
  AlertDialogContent: passthrough,
  AlertDialogFooter: passthrough,
  AlertDialogHeader: passthrough,
}))
mock.module('../../../components/ui/heading', () => ({ Heading: passthrough }))
mock.module('../../../components/ui/text', () => ({ Text: passthrough }))
mock.module('../../../components/ui/button', () => ({
  Button: passthrough,
  ButtonText: passthrough,
}))

// ── The two data hooks under test ───────────────────────────────────────────
let summaryState: { summary: any; isLoading: boolean; error: string | null; refetch: () => void }
/** Search params the screen reads (`?trial=` / `?checkout=` are SHO-662's). */
let params: Record<string, string>
/** What `useBillingData` answers; mutable so a test can flip trial eligibility. */
let billingState: Record<string, any>
/** Checkout calls the page made — AC6 asserts a Back/reload creates none. */
const createCheckoutSession = mock(async (..._args: unknown[]) => ({}) as any)

mock.module('@shogo/shared-app/hooks', () => ({
  useBillingSummary: () => summaryState,
  useBillingData: () => billingState,
}))

const BillingPage = (await import('../billing')).default

beforeEach(() => {
  summaryState = {
    summary: null,
    isLoading: false,
    error: null,
    refetch: () => {},
  }
  params = {}
  setSeats = null
  createCheckoutSession.mockClear()
  billingState = {
    subscription: null,
    effectiveBalance: null,
    isLoading: false,
    refetchSubscription: () => {},
    refetchUsageWallet: () => {},
    planSource: 'free',
    usageWindows: null,
    shogoCredit: null,
    trialEligible: false,
    trialIneligibleReason: null,
    trialEndsAt: null,
    trialMaxSeats: 1,
  }
})

afterEach(() => cleanup())

describe('billing page — summary error', () => {
  test('a cloud_not_connected error is shown with the server message', () => {
    summaryState.error = 'Sign in to Shogo Cloud first.'

    render(createElement(BillingPage))

    const banner = screen.getByTestId('billing-summary-error')
    expect(banner).toBeTruthy()
    expect(banner.textContent).toContain("We couldn't load your plan details.")
    expect(banner.textContent).toContain('Sign in to Shogo Cloud first.')
    expect(screen.getByTestId('billing-summary-retry')).toBeTruthy()
  })

  test('a Stripe outage is shown, not swallowed', () => {
    summaryState.error = 'stripe is down'

    render(createElement(BillingPage))

    expect(screen.getByTestId('billing-summary-error').textContent).toContain('stripe is down')
  })

  test('the summary card is suppressed so it cannot claim Free Plan', () => {
    summaryState.error = 'Sign in to Shogo Cloud first.'

    render(createElement(BillingPage))

    // The card would otherwise render "You're on Free Plan" for a workspace we
    // simply could not read.
    expect(screen.queryByTestId('billing-summary')).toBeNull()
    expect(screen.queryByText("You're on Free Plan")).toBeNull()
  })

  test('no error means no banner and the card renders', () => {
    summaryState.summary = {
      planId: 'business',
      planSource: 'subscription',
      status: 'active',
      seats: 2,
      billingInterval: 'monthly',
      currentPeriodEnd: '2026-04-01T00:00:00.000Z',
      cancelAtPeriodEnd: false,
      trialEndsAt: null,
      nextInvoice: null,
      paymentMethod: null,
      pastDue: null,
    }

    render(createElement(BillingPage))

    expect(screen.queryByTestId('billing-summary-error')).toBeNull()
    expect(screen.getByTestId('billing-summary')).toBeTruthy()
    expect(screen.getByText("You're on Business Plan")).toBeTruthy()
  })
})

/**
 * SHO-662: an eligible account must see ONE primary action per plan card — the
 * $0 trial — with the paid checkout demoted to an "or pay now" link. Before
 * this, Business rendered a primary-styled "Upgrade to Business" next to the
 * trial, and 25 of 39 prod sessions since Nov 30 were full price.
 */
describe('billing page — trial is the one primary action when eligible', () => {
  test('each plan card offers the trial as its only button, paid as a link', () => {
    billingState.trialEligible = true

    render(createElement(BillingPage))

    expect(screen.getAllByText('Start 7-day free trial')).toHaveLength(2)
    expect(screen.getAllByText('or pay now')).toHaveLength(2)
    // The paid path is a link, not a second primary button.
    expect(screen.queryByText('Get Basic')).toBeNull()
    expect(screen.queryByText('Upgrade to Business')).toBeNull()
  })

  test('not eligible: the cards are unchanged', () => {
    billingState.trialEligible = false

    render(createElement(BillingPage))

    expect(screen.queryByText('Start 7-day free trial')).toBeNull()
    expect(screen.queryByText('or pay now')).toBeNull()
    expect(screen.getByText('Get Basic')).toBeTruthy()
    expect(screen.getByText('Upgrade to Business')).toBeTruthy()
  })

  test('?trial=business on an ineligible account explains itself and opens no checkout', () => {
    params = { trial: 'business' }
    billingState.trialEligible = false
    billingState.trialIneligibleReason = 'already_used'

    render(createElement(BillingPage))

    const notice = screen.getByTestId('trial-ineligible-notice')
    expect(notice.textContent).toContain('already used its free trial')
    expect(createCheckoutSession).not.toHaveBeenCalled()
  })

  test('?trial=business on an eligible account starts the trial checkout', () => {
    params = { trial: 'business' }
    billingState.trialEligible = true
    window.history.replaceState({}, '', '/billing?trial=business')

    render(createElement(BillingPage))

    expect(screen.queryByTestId('trial-ineligible-notice')).toBeNull()
    expect(createCheckoutSession).toHaveBeenCalledTimes(1)
    const [, body] = createCheckoutSession.mock.calls[0] as [string, any]
    expect(body.planId).toBe('business')
    expect(body.trial).toBe(true)
    // AC6: the params are stripped before Stripe opens, so a Back reload lands
    // on a plain billing page and cannot start a second Checkout.
    expect(window.location.pathname).toBe('/billing')
    expect(window.location.search).toBe('')
  })

  test('?checkout=business sends no `trial` field, so the server decides (SHO-692)', () => {
    params = { checkout: 'business' }
    billingState.trialEligible = true
    window.history.replaceState({}, '', '/billing?checkout=business')

    render(createElement(BillingPage))

    expect(createCheckoutSession).toHaveBeenCalledTimes(1)
    const [, body] = createCheckoutSession.mock.calls[0] as [string, any]
    expect(body.planId).toBe('business')
    expect('trial' in body).toBe(false)
  })

  test('"or pay now" is the one explicit opt-out: it posts `trial: false`', () => {
    billingState.trialEligible = true

    render(createElement(BillingPage))
    fireEvent.click(screen.getByTestId('plan-basic-pay-now'))

    expect(createCheckoutSession).toHaveBeenCalledTimes(1)
    const [, body] = createCheckoutSession.mock.calls[0] as [string, any]
    expect(body.planId).toBe('basic')
    expect(body.trial).toBe(false)
  })

  test('above the trial seat cap Business shows the paid upgrade, never a trial button', () => {
    billingState.trialEligible = true
    billingState.trialMaxSeats = 5

    render(createElement(BillingPage))
    // Six seats: the server would turn a default trial into a paid checkout, so
    // the card must say so instead of offering the trial (SHO-692 / SHO-422).
    act(() => setSeats!(6))

    const business = within(screen.getByTestId('plan-card-business'))
    expect(business.queryByText('Start 7-day free trial')).toBeNull()
    expect(business.queryByText('or pay now')).toBeNull()
    expect(business.getByText('Upgrade to Business')).toBeTruthy()

    fireEvent.click(business.getByText('Upgrade to Business'))
    const [, body] = createCheckoutSession.mock.calls[0] as [string, any]
    expect(body.seats).toBe(6)
    expect('trial' in body).toBe(false)
  })
})


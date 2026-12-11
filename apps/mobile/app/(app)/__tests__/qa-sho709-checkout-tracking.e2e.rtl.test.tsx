// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-709 §C — InitiateCheckout counts a real Checkout, not a button tap.
 *
 * Renders the real billing page with a mocked checkout API and drives the Basic
 * "or pay now" button:
 *
 *   1. the tap reports `PlanClick` at once,
 *   2. `InitiateCheckout` is NOT sent while the request is in flight,
 *   3. it is sent once the response carries a url + sessionId, with
 *      `eventID = sessionId` (the id the server's Conversions API event uses),
 *   4. a refused or failing checkout sends nothing at all.
 *
 * Run: bun test "apps/mobile/app/(app)/__tests__/qa-sho709-checkout-tracking.e2e.rtl.test.tsx"
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { createReactNativeMock } from '../../../test/react-native-mock'

// ── Platform mocks ──────────────────────────────────────────────────────────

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
    Alert: { alert: () => {} },
    useWindowDimensions: () => ({ width: 1024, height: 768, scale: 1, fontScale: 1 }),
  } as any),
)

const passthrough = ({ children }: any) => createElement('div', null, children)

mock.module('@shogo/shared-ui/primitives', () => ({
  Card: ({ children, testID, className }: any) =>
    createElement('div', { 'data-testid': testID, className }, children),
  CardContent: passthrough,
  Badge: passthrough,
  Skeleton: () => createElement('div', null, null),
  Button: ({ children, onPress, testID, disabled }: any) =>
    createElement('button', { 'data-testid': testID, onClick: onPress, 'aria-disabled': disabled }, children),
  cn: (...a: unknown[]) => a.filter(Boolean).join(' '),
}))
mock.module('@shogo/shared-app/chat', () => ({
  formatApiError: (e: any) => String(e?.message ?? e),
  fillErrorCodeMessage: () => null,
}))

mock.module('expo-web-browser', () => ({ openBrowserAsync: async () => ({}) }))
mock.module('expo-linking', () => ({ createURL: () => 'app://x', openURL: async () => true }))
mock.module('expo-router', () => ({
  useRouter: () => ({ push: () => {}, back: () => {}, replace: () => {} }),
  useLocalSearchParams: () => ({}),
}))
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}))
mock.module('lucide-react-native', () => ({
  ArrowLeft: () => null, Building2: () => null, Info: () => null, Sparkles: () => null,
  Crown: () => null, KeyRound: () => null, CreditCard: () => null, Check: () => null,
}))

mock.module('../../../contexts/auth', () => ({
  useAuth: () => ({ user: { id: 'u1' }, isLoading: false }),
}))
mock.module('../../../contexts/domain', () => ({
  useWorkspaceCollection: () => ({ all: [{ id: 'ws1', name: 'Acme' }], isLoading: false, loadAll: async () => {} }),
  useDomainHttp: () => ({}),
}))
mock.module('../../../hooks/useActiveWorkspace', () => ({
  useActiveWorkspace: () => ({ id: 'ws1', name: 'Acme' }),
}))
mock.module('../../../hooks/useWorkspaceInView', () => ({ useWorkspaceInView: () => null }))
mock.module('../../../lib/platform-config', () => ({ usePlatformConfig: () => ({ localMode: false }) }))
mock.module('../../../lib/workspace-store', () => ({
  resolveActiveWorkspaceId: () => 'ws1',
  setActiveWorkspaceId: () => {},
}))
mock.module('../../../lib/pending-license', () => ({ clearPendingLicenseCode: () => {} }))
mock.module('../../../lib/rewardful', () => ({ getRewardfulReferral: () => null }))
mock.module('../../../lib/native-active-shadow', () => ({ nativeActivePill: () => ({ className: '', style: {} }) }))
mock.module('../../../lib/open-external-link', () => ({ openExternalLink: () => {} }))
mock.module('../../../lib/stripe-checkout', () => ({
  checkoutRedirectBase: () => 'https://shogo.ai',
  completeNativeCheckout: async () => ({ checkout: 'cancel', sessionId: null, verifiedCheckout: null }),
  redirectToCheckout: () => {},
}))
mock.module('../../../lib/iap', () => ({
  purchaseSubscription: async () => ({}),
  finishPurchase: async () => ({}),
  restorePurchases: async () => ({}),
  initIapListeners: () => () => {},
  IapError: class IapError extends Error {},
  APP_STORE_SUBSCRIPTIONS_URL: 'https://apps.apple.com',
}))
mock.module('mobx-react-lite', () => ({ observer: (c: any) => c }))

// ── The spies under test ────────────────────────────────────────────────────

const trackPlanClick = mock((_p: any) => {})
const trackInitiateCheckout = mock((_p: any) => {})
mock.module('../../../lib/tracking', () => ({
  trackPlanClick,
  trackInitiateCheckout,
  trackPurchase: () => {},
  trackTrialStart: () => {},
  trackBillingView: () => {},
  trackPlanChange: () => {},
  trackCancel: () => {},
}))

// ── The mocked checkout API (resolved per test) ─────────────────────────────

let settle: { resolve: (v: any) => void; reject: (e: any) => void } | null = null
const createCheckoutSession = mock(
  (_http: unknown, _params: any) =>
    new Promise<any>((resolve, reject) => {
      settle = { resolve, reject }
    }),
)

let regionalResponse: any = null
mock.module('../../../lib/api', () => ({
  api: {
    createCheckoutSession,
    getRegionalPricing: async () => regionalResponse,
    listInvoices: async () => [],
    getWorkspacePlans: async () => ({}),
    createPortalSession: async () => ({}),
    getBillingWallet: async () => null,
  },
}))

mock.module('@shogo/shared-app/hooks', () => ({
  useBillingData: () => ({
    subscription: null,
    effectiveBalance: null,
    isLoading: false,
    refetchSubscription: () => {},
    refetchUsageWallet: () => {},
    planSource: null,
    usageWindows: [],
    shogoCredit: null,
    trialEligible: true,
    trialIneligibleReason: null,
    trialEndsAt: null,
    trialMaxSeats: 5,
    billingWorkspace: { id: 'ws1', name: 'Acme' },
    overagePayment: null,
  }),
  useBillingSummary: () => ({ summary: null, error: null, refetch: () => {} }),
}))

mock.module('../../../components/ui/toast', () => ({
  useToast: () => ({ show: () => {} }),
  Toast: passthrough,
  ToastTitle: passthrough,
  ToastDescription: passthrough,
}))
mock.module('../../../components/ui/alert-dialog', () => ({
  AlertDialog: passthrough,
  AlertDialogBackdrop: () => null,
  AlertDialogBody: passthrough,
  AlertDialogContent: passthrough,
  AlertDialogFooter: passthrough,
  AlertDialogHeader: passthrough,
}))
mock.module('../../../components/ui/heading', () => ({ Heading: passthrough }))
mock.module('../../../components/ui/text', () => ({ Text: passthrough }))
mock.module('../../../components/ui/button', () => ({ Button: passthrough, ButtonText: passthrough }))

for (const name of [
  'SeatCounter',
  'SoloFounderCard',
  'BillingHistory',
  'BillingSummaryCard',
  'RecurringCardNotice',
  'PaymentIssueBanner',
  'PlanChangeDialog',
  'CancelSubscriptionDialog',
  'PlanComparison',
  'SetSpendLimitDialog',
  'FeatureList',
  'UsageWindowBar',
]) {
  mock.module(`../../../components/billing/${name}`, () => ({ [name]: () => null }))
}
mock.module('../../../components/settings/HostedWorkspaceBillingNotice', () => ({
  HostedWorkspaceBillingNotice: () => null,
}))

// ── Lazy import AFTER every mock ────────────────────────────────────────────

const { default: BillingPage } = await import('../billing')
const { _resetRegionalPricingCacheForTests } = await import('../../../lib/regional-pricing')

const USD_PRICING = {
  country: 'US',
  currency: { code: 'USD', symbol: '$', name: 'US Dollar', symbolPosition: 'prefix', decimalPlaces: 2 },
  rate: 1,
  plans: { basic: { monthly: 8, annual: 78 }, business: { monthly: 16, annual: 156 } },
  notices: { recurringCardWarning: null },
}

beforeEach(() => {
  _resetRegionalPricingCacheForTests()
  regionalResponse = null
  trackPlanClick.mockClear()
  trackInitiateCheckout.mockClear()
  createCheckoutSession.mockClear()
  settle = null
})

afterEach(() => {
  cleanup()
  settle = null
  _resetRegionalPricingCacheForTests()
  regionalResponse = null
})

function renderPage() {
  render(createElement(BillingPage))
}

const payNowButton = () => screen.getByTestId('plan-basic-pay-now')

describe('billing checkout tracking (SHO-709 §C)', () => {
  test('PlanClick fires on the tap; InitiateCheckout only once the session exists', async () => {
    renderPage()
    const button = payNowButton()

    fireEvent.click(button)

    // The tap is reported immediately, before any Checkout exists.
    expect(trackPlanClick).toHaveBeenCalledTimes(1)
    expect(trackPlanClick.mock.calls[0][0]).toMatchObject({ planId: 'basic', action: 'checkout' })
    // Nothing has come back from the API yet, so nothing is counted as a checkout.
    await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1))
    expect(trackInitiateCheckout).not.toHaveBeenCalled()

    settle!.resolve({ sessionId: 'cs_test_709', url: 'https://checkout.stripe.com/c/pay/cs_test_709' })

    await waitFor(() => expect(trackInitiateCheckout).toHaveBeenCalledTimes(1))
    // One event, anchored on the session id — the same id the server's CAPI
    // event carries, so Meta dedupes them into one checkout.
    expect(trackInitiateCheckout.mock.calls[0][0]).toMatchObject({
      planId: 'basic',
      sessionId: 'cs_test_709',
    })
    expect(trackPlanClick).toHaveBeenCalledTimes(1)
  })

  test('a refused checkout (4xx, no session) fires no InitiateCheckout', async () => {
    renderPage()
    fireEvent.click(payNowButton())
    await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1))

    const refusal = Object.assign(new Error('Trial not available'), {
      details: { error: { code: 'trial_not_eligible', message: 'Trial not available' } },
    })
    settle!.reject(refusal)

    // The tap is still counted as intent…
    expect(trackPlanClick).toHaveBeenCalledTimes(1)
    // …but nothing was created, so no checkout is reported.
    await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 25))
    expect(trackInitiateCheckout).not.toHaveBeenCalled()
  })

  test('an erroring checkout fires no InitiateCheckout', async () => {
    renderPage()
    fireEvent.click(payNowButton())
    await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1))

    settle!.reject(new Error('network down'))

    await new Promise((r) => setTimeout(r, 25))
    expect(trackInitiateCheckout).not.toHaveBeenCalled()
  })

  test('a response with a sessionId but no url is not counted as a checkout', async () => {
    renderPage()
    fireEvent.click(payNowButton())
    await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1))

    settle!.resolve({ sessionId: 'cs_no_url', url: null })

    await new Promise((r) => setTimeout(r, 25))
    expect(trackInitiateCheckout).not.toHaveBeenCalled()
  })

  test('a USD visitor sees no "prices shown in USD" badge (unchanged from before)', async () => {
    regionalResponse = USD_PRICING
    renderPage()
    // Let the regional-pricing fetch land.
    await new Promise((r) => setTimeout(r, 25))
    expect(document.body.textContent ?? '').not.toContain('Prices shown in')
  })
})

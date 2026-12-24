// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-734 — an offer link never starts a StoreKit purchase on iOS.
 *
 * Apple in-app purchase cannot apply the Stripe intro coupon, and the billing
 * screen's iOS path goes straight to `purchaseSubscription`: so an iPhone user
 * on `billing?offer=india_intro` used to get a **full-price** App Store sheet
 * labelled as the offer. The auto-checkout effect now refuses to start for an
 * `?offer=` param (or an intro CTA) on iOS and leaves the page as normal.
 *
 * Trial deep links on iOS are untouched: `?trial=basic` still opens IAP.
 *
 * Run: bun test "apps/mobile/app/(app)/__tests__/sho734-billing-ios-offer-guard.e2e.rtl.test.tsx"
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { createReactNativeMock } from '../../../test/react-native-mock'

// ── Platform mocks ──────────────────────────────────────────────────────────

const platform = {
  OS: 'ios' as string,
  select: (s: any) => s.ios ?? s.default,
}

mock.module('react-native', () =>
  createReactNativeMock({
    Platform: platform,
    View: ({ testID, children, ...rest }: any) => createElement('div', { ...rest, 'data-testid': testID }, children),
    Text: ({ testID, children, ...rest }: any) => createElement('span', { ...rest, 'data-testid': testID }, children),
    Pressable: ({ testID, children, onPress, ...rest }: any) =>
      createElement('button', { ...rest, 'data-testid': testID, onClick: onPress }, children),
    ScrollView: ({ children }: any) => createElement('div', null, children),
    TextInput: (props: any) => createElement('input', props),
    Alert: { alert: () => {} },
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 1, fontScale: 1 }),
  } as any),
)

const passthrough = ({ children }: any) => createElement('div', null, children)

mock.module('@shogo/shared-ui/primitives', () => ({
  Card: ({ children, testID, className }: any) => createElement('div', { 'data-testid': testID, className }, children),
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

let routeParams: Record<string, string> = {}
mock.module('expo-router', () => ({
  useRouter: () => ({ push: () => {}, back: () => {}, replace: () => {} }),
  useLocalSearchParams: () => routeParams,
}))

mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 59, left: 0, right: 0 }),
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
  checkoutRedirectBase: () => 'app://billing',
  completeNativeCheckout: async () => ({ checkout: 'cancel', sessionId: null, verifiedCheckout: null }),
  redirectToCheckout: () => {},
}))

const purchaseSubscription = mock(async (_p: any) => ({
  productId: 'basic_monthly',
  transactionId: 'tx_sho734',
  transactionReceipt: 'receipt',
  appAccountToken: 'token',
}))
mock.module('../../../lib/iap', () => ({
  purchaseSubscription,
  finishPurchase: async () => ({}),
  restorePurchases: async () => [],
  initIapListeners: () => () => {},
  IapError: class IapError extends Error {},
  APP_STORE_SUBSCRIPTIONS_URL: 'https://apps.apple.com',
}))
mock.module('mobx-react-lite', () => ({ observer: (c: any) => c }))

mock.module('../../../lib/tracking', () => ({
  trackPlanClick: () => {},
  trackInitiateCheckout: () => {},
  trackPurchase: () => {},
  trackTrialStart: () => {},
  trackBillingView: () => {},
  trackPlanChange: () => {},
  trackCancel: () => {},
}))

const createCheckoutSession = mock(async (_http: unknown, _params: any) => ({
  sessionId: 'cs_sho734',
  url: 'https://checkout.stripe.com/c/pay/cs_sho734',
}))
mock.module('../../../lib/api', () => ({
  api: {
    createCheckoutSession,
    verifyAppleReceipt: async () => ({ ok: false }),
    getRegionalPricing: async () => null,
    listInvoices: async () => [],
    getWorkspacePlans: async () => ({}),
    createPortalSession: async () => ({}),
    getBillingWallet: async () => null,
  },
}))

interface IntroOfferPayload {
  key: string
  plan: string
  currency: string
  amount: number
  renewalAmount: number
  months: number
  disclosure: string
  eligible: boolean
  ineligibleReason: string | null
}

const INDIA_OFFER: IntroOfferPayload = {
  key: 'india_intro',
  plan: 'basic',
  currency: 'INR',
  amount: 99,
  renewalAmount: 699,
  months: 1,
  disclosure: '₹99/mo for your first month, then ₹699/mo. You are charged ₹99 today; there is no free trial.',
  eligible: true,
  ineligibleReason: null,
}

const billing = {
  subscription: null,
  effectiveBalance: null,
  isLoading: false,
  refetchSubscription: () => {},
  refetchUsageWallet: () => {},
  planSource: null,
  usageWindows: [],
  shogoCredit: null,
  trialEligible: true,
  introOffer: null as IntroOfferPayload | null,
  trialIneligibleReason: null,
  trialEndsAt: null,
  trialMaxSeats: 5,
  billingWorkspace: { id: 'ws1', name: 'Acme' },
  overagePayment: null,
}

mock.module('@shogo/shared-app/hooks', () => ({
  useBillingData: () => billing,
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

beforeEach(() => {
  platform.OS = 'ios'
  _resetRegionalPricingCacheForTests()
  routeParams = {}
  billing.introOffer = null
  billing.trialEligible = true
  createCheckoutSession.mockClear()
  purchaseSubscription.mockClear()
})

afterEach(() => {
  cleanup()
  platform.OS = 'ios'
  routeParams = {}
  billing.introOffer = null
  billing.trialEligible = true
})

function renderPage() {
  render(createElement(BillingPage))
}

describe('billing page on iOS · an offer never starts StoreKit (SHO-734)', () => {
  test('`?offer=india_intro` starts no purchase — neither IAP nor Stripe', async () => {
    routeParams = { offer: 'india_intro', entry: 'offer_link' }
    renderPage()

    // Give the auto-checkout effect every chance to run.
    await screen.findByTestId('plan-card-basic')
    await waitFor(() => expect(purchaseSubscription).not.toHaveBeenCalled())
    expect(createCheckoutSession).not.toHaveBeenCalled()
  })

  test('an India visitor with `?offer=india_intro` is not sold the Stripe offer on iOS', async () => {
    // Even when `/api/billing/workspace-plan` publishes the INR offer (the
    // server does not know the device is an iPhone).
    billing.introOffer = INDIA_OFFER
    routeParams = { offer: 'india_intro', entry: 'offer_link' }
    renderPage()

    await screen.findByTestId('plan-card-basic')
    await waitFor(() => expect(purchaseSubscription).not.toHaveBeenCalled())
    expect(createCheckoutSession).not.toHaveBeenCalled()
  })

  test('an offer next to a `?trial=` hand-off does not auto-start either', async () => {
    billing.introOffer = INDIA_OFFER
    routeParams = { offer: 'india_intro', trial: 'basic', entry: 'chat_usage_notice' }
    renderPage()

    await screen.findByTestId('plan-card-basic')
    await waitFor(() => expect(purchaseSubscription).not.toHaveBeenCalled())
    expect(createCheckoutSession).not.toHaveBeenCalled()
  })

  test('a plain iOS `?trial=basic` still opens the App Store purchase', async () => {
    routeParams = { trial: 'basic' }
    renderPage()

    await waitFor(() => expect(purchaseSubscription).toHaveBeenCalledTimes(1))
    expect(purchaseSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ plan: 'basic', workspaceId: 'ws1' }),
    )
    expect(createCheckoutSession).not.toHaveBeenCalled()
  })
})

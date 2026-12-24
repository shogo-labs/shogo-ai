// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-727 — the billing page routes an Indian visitor to the ₹99 INR checkout.
 *
 * Renders the real billing page with a mocked checkout API and drives the two
 * ways a visitor reaches it:
 *
 *   1. the Basic card — one primary action, the offer, labelled and priced from
 *      what `/api/billing/workspace-plan` said;
 *   2. a `?trial=` / `?checkout=` hand-off (onboarding, the pricing page, an
 *      older build) — which opens the same offer instead of the card-only trial
 *      nobody in India completes.
 *
 * A visitor the server sent no offer to (US, no country, desktop) must keep
 * exactly today's trial card and `trial: true` hand-off.
 *
 * Run: bun test "apps/mobile/app/(app)/__tests__/sho727-billing-intro-offer.e2e.rtl.test.tsx"
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { createReactNativeMock } from '../../../test/react-native-mock'

// ── Platform mocks ──────────────────────────────────────────────────────────

mock.module('react-native', () =>
  createReactNativeMock({
    Platform: { OS: 'web', select: (s: any) => s.web ?? s.default },
    View: ({ testID, children, ...rest }: any) => createElement('div', { ...rest, 'data-testid': testID }, children),
    Text: ({ testID, children, ...rest }: any) => createElement('span', { ...rest, 'data-testid': testID }, children),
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

const trackInitiateCheckout = mock((_p: any) => {})
mock.module('../../../lib/tracking', () => ({
  trackPlanClick: () => {},
  trackInitiateCheckout,
  trackPurchase: () => {},
  trackTrialStart: () => {},
  trackBillingView: () => {},
  trackPlanChange: () => {},
  trackCancel: () => {},
}))

// ── The checkout spy ───────────────────────────────────────────────────────

const createCheckoutSession = mock(async (_http: unknown, _params: any) => ({
  sessionId: 'cs_sho727',
  url: 'https://checkout.stripe.com/c/pay/cs_sho727',
}))
mock.module('../../../lib/api', () => ({
  api: {
    createCheckoutSession,
    getRegionalPricing: async () => null,
    listInvoices: async () => [],
    getWorkspacePlans: async () => ({}),
    createPortalSession: async () => ({}),
    getBillingWallet: async () => null,
  },
}))

// ── Billing data: the one thing each test changes ──────────────────────────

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
  _resetRegionalPricingCacheForTests()
  routeParams = {}
  billing.introOffer = null
  billing.trialEligible = true
  createCheckoutSession.mockClear()
})

afterEach(() => {
  cleanup()
  routeParams = {}
  billing.introOffer = null
  billing.trialEligible = true
})

function renderPage() {
  render(createElement(BillingPage))
}

const lastCheckoutParams = () => createCheckoutSession.mock.calls.at(-1)![1]

describe('billing page · the India offer replaces the trial (SHO-727)', () => {
  test('a US visitor keeps today’s trial card, with no offer anywhere on it', () => {
    renderPage()
    // Both plan cards offer the trial, exactly as before this card.
    expect(screen.getAllByText('Start 7-day free trial')).toHaveLength(2)
    expect(screen.getByTestId('plan-basic-pay-now')).toBeTruthy()
    expect(screen.queryByText(/Get Basic for ₹/)).toBeNull()
    expect(screen.queryByTestId('plan-basic-intro')).toBeNull()
  })

  test('an eligible Indian visitor gets one action — the ₹99 offer — priced from the API', () => {
    billing.introOffer = INDIA_OFFER
    renderPage()

    const button = screen.getByTestId('plan-basic-intro')
    expect(button.textContent).toContain('Get Basic for ₹99')
    expect(screen.getByText(/₹99 first month, then ₹699\/mo/)).toBeTruthy()
    // One primary action on the Basic card: no trial button and no "or pay now"
    // beside a charge. (The Business card keeps its own trial — the offer sells
    // Basic only.)
    expect(screen.getAllByText('Start 7-day free trial')).toHaveLength(1)
    expect(screen.queryByTestId('plan-basic-pay-now')).toBeNull()

    fireEvent.click(button)

    return waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1)).then(() => {
      expect(lastCheckoutParams()).toMatchObject({
        planId: 'basic',
        offer: 'india_intro',
        entry: 'billing_basic',
        billingInterval: 'monthly',
      })
    })
  })

  test('`?trial=basic` opens the offer, not the trial, for an Indian visitor', async () => {
    billing.introOffer = INDIA_OFFER
    routeParams = { trial: 'basic' }
    renderPage()

    await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1))
    const params = lastCheckoutParams()
    expect(params).toMatchObject({ planId: 'basic', offer: 'india_intro', entry: 'billing_deeplink' })
    // The request never asks for a trial: the offer is a charge today.
    expect(params.trial).toBeUndefined()
  })

  test('`?trial=business` lands on the offer too — it sells Basic, one seat', async () => {
    billing.introOffer = INDIA_OFFER
    routeParams = { trial: 'business' }
    renderPage()

    await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1))
    expect(lastCheckoutParams()).toMatchObject({ planId: 'basic', seats: 1, offer: 'india_intro' })
  })

  test('`?checkout=basic` (an older build, a pricing link) opens the offer as well', async () => {
    billing.introOffer = INDIA_OFFER
    routeParams = { checkout: 'basic' }
    renderPage()

    await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1))
    expect(lastCheckoutParams()).toMatchObject({ planId: 'basic', offer: 'india_intro', entry: 'billing_deeplink' })
  })

  test('the CTA named on the link is what the session records', async () => {
    billing.introOffer = INDIA_OFFER
    // The chat usage notice's own link, exactly as ChatPanel builds it.
    routeParams = { offer: 'india_intro', entry: 'chat_usage_notice' }
    renderPage()

    await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1))
    expect(lastCheckoutParams()).toMatchObject({ offer: 'india_intro', entry: 'chat_usage_notice' })
  })

  test('an entry point this build does not know is sent as a plain deep link', async () => {
    routeParams = { trial: 'basic', entry: 'not_a_cta' }
    renderPage()

    await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1))
    expect(lastCheckoutParams()).toMatchObject({ trial: true, entry: 'billing_deeplink' })
  })

  test('a US visitor’s `?trial=basic` is unchanged: a trial, tagged with the entry point', async () => {
    routeParams = { trial: 'basic' }
    renderPage()

    await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1))
    expect(lastCheckoutParams()).toMatchObject({ planId: 'basic', trial: true, entry: 'billing_deeplink' })
  })

  test('an ineligible Indian visitor keeps the trial card', () => {
    billing.introOffer = { ...INDIA_OFFER, eligible: false, ineligibleReason: 'already_customer' }
    renderPage()
    expect(screen.getAllByText('Start 7-day free trial')).toHaveLength(2)
    expect(screen.queryByTestId('plan-basic-intro')).toBeNull()
  })
})

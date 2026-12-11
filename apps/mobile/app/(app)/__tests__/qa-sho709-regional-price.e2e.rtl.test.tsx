// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-709 §B — the price on the plan card is the price Checkout will charge.
 *
 * Renders the real `new-workspace` page (real `useRegionalPricing` hook, real
 * `formatRegionalPrice`/`formatUsd`) against a mocked
 * `GET /api/billing/regional-pricing` and asserts the card shows:
 *   - nothing (`$`) but the USD price when the buyer's currency is USD,
 *   - the local figure at the API's fee-inclusive rate when it is not,
 *   - and the India recurring-card warning only when the API serves one.
 *
 * Run: bun test apps/mobile/app/(app)/__tests__/qa-sho709-regional-price.e2e.rtl.test.tsx
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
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
    KeyboardAvoidingView: ({ children }: any) => createElement('div', null, children),
    useWindowDimensions: () => ({ width: 1024, height: 768, scale: 1, fontScale: 1 }),
  } as any),
)

const passthrough = ({ children }: any) => createElement('div', null, children)

mock.module('@shogo/shared-ui/primitives', () => ({
  Card: ({ children, testID, className }: any) =>
    createElement('div', { 'data-testid': testID, className }, children),
  CardContent: passthrough,
  Badge: passthrough,
  Button: ({ children, onPress, testID, disabled }: any) =>
    createElement('button', { 'data-testid': testID, onClick: onPress, 'aria-disabled': disabled }, children),
  cn: (...a: unknown[]) => a.filter(Boolean).join(' '),
  Separator: () => createElement('hr', null, null),
  Input: (props: any) => createElement('input', props),
  Switch: ({ checked, onCheckedChange }: any) =>
    createElement('input', { type: 'checkbox', checked, onChange: () => onCheckedChange?.(!checked) }),
  PressableScale: ({ children, onPress, testID }: any) =>
    createElement('button', { 'data-testid': testID, onClick: onPress }, children),
  Skeleton: () => createElement('div', null, null),
  Progress: passthrough,
  Avatar: passthrough,
  Alert: passthrough,
  AlertTitle: passthrough,
  AlertDescription: passthrough,
  Checkbox: (props: any) => createElement('input', { type: 'checkbox', ...props }),
}))

mock.module('expo-web-browser', () => ({ openBrowserAsync: async () => ({}) }))
mock.module('expo-linking', () => ({ createURL: () => '', openURL: async () => true }))
mock.module('expo-router', () => ({
  useRouter: () => ({ push: () => {}, back: () => {}, replace: () => {} }),
  useLocalSearchParams: () => ({}),
}))
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}))
mock.module('lucide-react-native', () => ({
  ArrowLeft: () => null, Building2: () => null, Crown: () => null, CreditCard: () => null,
}))
mock.module('../../../contexts/auth', () => ({
  useAuth: () => ({ user: { id: 'u1' }, isLoading: false }),
}))
mock.module('../../../contexts/domain', () => ({
  useWorkspaceCollection: () => ({ all: [], isLoading: false, loadAll: async () => {} }),
  useDomainHttp: () => ({}),
}))
mock.module('../../../hooks/useActiveWorkspace', () => ({
  useActiveWorkspace: () => ({ workspace: { id: 'ws1', name: 'Acme' } }),
}))
mock.module('../../../hooks/usePooledWorkspaceCreation', () => ({
  usePooledWorkspaceCreation: () => ({
    parent: null,
    atCapParent: null,
    plans: {},
    createPooledWorkspace: async () => {},
  }),
}))

/** What `GET /api/billing/regional-pricing` answers — the only thing that varies. */
let regionalResponse: any = null
const createWorkspaceCheckout = mock(async (_http: unknown, _params: unknown) => ({
  sessionId: 'cs_ws_1',
  url: 'https://checkout.stripe.com/c/pay/cs_ws_1',
  workspaceId: 'ws-new',
}))

mock.module('../../../lib/api', () => ({
  api: {
    getRegionalPricing: async () => regionalResponse,
    createWorkspaceCheckout,
    createCheckoutSession: async () => ({}),
    createPortalSession: async () => ({}),
    listInvoices: async () => [],
    getWorkspacePlans: async () => ({}),
  },
}))
mock.module('../../../lib/rewardful', () => ({ getRewardfulReferral: () => null }))
mock.module('../../../lib/tracking', () => ({
  trackInitiateCheckout: () => {},
  trackPlanClick: () => {},
  trackPurchase: () => {},
  trackTrialStart: () => {},
}))
mock.module('@shogo/shared-app/hooks', () => ({
  useBillingData: () => ({ newWorkspaceTrialEligible: false, trialMaxSeats: 5 }),
}))
mock.module('../../../components/billing/SeatCounter', () => ({ SeatCounter: () => null }))
mock.module('../../../components/billing/FeatureList', () => ({ FeatureList: () => null }))
mock.module('../../../components/layout/sidebar/CreateWorkspaceModal', () => ({
  CreateWorkspaceModal: () => null,
}))
mock.module('../../../lib/open-external-link', () => ({ openExternalLink: () => {} }))
mock.module('mobx-react-lite', () => ({ observer: (c: any) => c }))

const { default: NewWorkspacePage } = await import('../new-workspace')
const { _resetRegionalPricingCacheForTests } = await import('../../../lib/regional-pricing')

/** The API's own shape for an Indian buyer: fee-inclusive rate, ready-made plans. */
const INR_PRICING = {
  country: 'IN',
  currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee', symbolPosition: 'prefix', decimalPlaces: 0 },
  // Stripe's fee-inclusive USD→INR rate (the figure Checkout presents at).
  rate: 93.39,
  plans: {
    free: { monthly: 0, annual: 0 },
    basic: { monthly: 747, annual: 7285 },
    pro: { monthly: 1868, annual: 18678 },
    business: { monthly: 1494, annual: 14569 },
  },
  notices: {
    recurringCardWarning:
      'Auto-renewing plans need a credit card or a card enabled for international recurring payments. Many Indian debit cards are declined.',
  },
}

const USD_PRICING = {
  country: 'US',
  currency: { code: 'USD', symbol: '$', name: 'US Dollar', symbolPosition: 'prefix', decimalPlaces: 2 },
  rate: 1,
  plans: {
    free: { monthly: 0, annual: 0 },
    basic: { monthly: 8, annual: 78 },
    pro: { monthly: 20, annual: 200 },
    business: { monthly: 16, annual: 156 },
  },
  notices: { recurringCardWarning: null },
}

beforeEach(() => {
  // The hook caches the response for the session; each test is a new session.
  _resetRegionalPricingCacheForTests()
})

afterEach(() => {
  cleanup()
  _resetRegionalPricingCacheForTests()
  regionalResponse = null
})

async function renderPage() {
  render(createElement(NewWorkspacePage))
  await screen.findByText((t) => t.includes('Business'), undefined, { timeout: 3000 })
}

/** Everything the buyer can read, once the pricing fetch has landed. */
const pageText = () => document.body.textContent ?? ''

describe('new-workspace shows the price Checkout charges (SHO-709 §B)', () => {
  test('an Indian buyer sees the local price, not the USD one', async () => {
    regionalResponse = INR_PRICING
    await renderPage()

    // $16/seat at Stripe's fee-inclusive 93.39 → ~₹1,494; the `~` stays because
    // Stripe rounds the presentment amount itself.
    await waitFor(() => expect(pageText()).toContain('~₹1,494'))
    expect(pageText()).toContain('~₹1,494/seat')
    // The USD figure must not survive beside it.
    expect(pageText()).not.toContain('$16')
  })

  test('a USD buyer sees exactly the dollars they saw before', async () => {
    regionalResponse = USD_PRICING
    await renderPage()

    const text = pageText()
    expect(text).toContain('$16')
    expect(text).toContain('$16/seat')
    expect(text).not.toContain('₹')
    // No country warning for US.
    expect(screen.queryByTestId('recurring-card-notice')).toBeNull()
  })

  test('the India recurring-card warning is served by the API and shown before the plan cards', async () => {
    regionalResponse = INR_PRICING
    await renderPage()

    const notice = await screen.findByTestId('recurring-card-notice', undefined, { timeout: 3000 })
    expect(notice.textContent).toContain('Many Indian debit cards are declined')

    // It sits above the plan cards, so it is read before a Subscribe button.
    const html = document.body.innerHTML
    expect(html.indexOf('recurring-card-notice')).toBeGreaterThan(-1)
    expect(html.indexOf('recurring-card-notice')).toBeLessThan(html.indexOf('Most Popular'))
  })

  test('no warning for a buyer whose country has none', async () => {
    regionalResponse = { ...USD_PRICING, country: 'DE', currency: { code: 'EUR', symbol: '€', name: 'Euro', symbolPosition: 'prefix', decimalPlaces: 2 }, rate: 0.92 }
    await renderPage()
    await waitFor(() => expect(pageText()).toContain('~€14.72'))
    expect(screen.queryByTestId('recurring-card-notice')).toBeNull()
  })
})

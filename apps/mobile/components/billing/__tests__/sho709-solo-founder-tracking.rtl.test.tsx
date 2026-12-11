// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-709 §C — the Solo Founder buy panel reports the same two events as every
 * other checkout on Billing, in the same order: `PlanClick` on the tap, and
 * `InitiateCheckout` only once a Stripe session exists, carrying its id as the
 * event id so the browser pixel and the server's Conversions API event dedupe.
 *
 * The regression this guards: the panel bought a subscription while reporting
 * nothing at all (QA round 1), and a refused checkout must never count.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { mock } from 'bun:test'
import { createReactNativeMock } from '../../../test/react-native-mock'

mock.module('react-native', () =>
  createReactNativeMock({
    Platform: { OS: 'web', select: (s: any) => s.web ?? s.default },
    Pressable: ({ testID, children, onPress, disabled }: any) =>
      createElement(
        'button',
        {
          'data-testid': testID,
          'aria-disabled': disabled || undefined,
          onClick: disabled ? undefined : onPress,
        },
        children,
      ),
    View: ({ testID, children }: any) => createElement('div', { 'data-testid': testID }, children),
  } as any),
)

const passthrough = ({ children }: any) => createElement('div', null, children)
mock.module('@shogo/shared-ui/primitives', () => ({
  Badge: passthrough,
  Card: passthrough,
  CardContent: passthrough,
  Button: ({ children, onPress, testID, disabled }: any) =>
    createElement(
      'button',
      { 'data-testid': testID, 'aria-disabled': disabled || undefined, onClick: disabled ? undefined : onPress },
      children,
    ),
  cn: (...a: unknown[]) => a.filter(Boolean).join(' '),
}))
mock.module('expo-router', () => ({ useRouter: () => ({ push: () => undefined }) }))
mock.module('../../../contexts/domain', () => ({ useDomainHttp: () => ({}) }))
mock.module('../../../lib/open-external-link', () => ({ openExternalLink: async () => undefined }))
mock.module('../../../lib/stripe-checkout', () => ({
  checkoutRedirectBase: () => 'https://studio.shogo.ai',
  redirectToCheckout: () => undefined,
  completeNativeCheckout: async () => ({ checkout: 'success' }),
}))

type Event = { name: string; params: Record<string, unknown> }
const planClicks: Event[] = []
const initiateCheckouts: Event[] = []
mock.module('../../../lib/tracking', () => ({
  trackPlanClick: (params: Record<string, unknown>) => planClicks.push({ name: 'PlanClick', params }),
  trackInitiateCheckout: (params: Record<string, unknown>) =>
    initiateCheckouts.push({ name: 'InitiateCheckout', params }),
}))

let checkoutResult: { url?: string; sessionId?: string } = {}
let checkoutError: Error | null = null
const checkoutCalls: Record<string, unknown>[] = []
const state = {
  ok: true,
  offer: 'solo_founder' as const,
  pricing: {
    businessAnnualUsd: 156,
    courseUsd: 99,
    firstYearDiscountUsd: 156,
    firstYearUsd: 99,
    renewalUsd: 156,
    overageCapUsd: 40,
  },
  enrolled: false,
  status: null,
  installStatus: null,
  installError: null,
  courseBoardId: null,
  courseChannelId: null,
  totalLessons: 20,
  completedLessons: [],
  completedAt: null,
  eligibility: { eligible: true as const },
}

mock.module('../../../lib/api', () => ({
  api: {
    getSoloFounderState: async () => state,
    createSoloFounderCheckout: async (_http: unknown, params: Record<string, unknown>) => {
      checkoutCalls.push(params)
      if (checkoutError) throw checkoutError
      return checkoutResult
    },
  },
}))

const { SoloFounderCard } = await import('../SoloFounderCard')

async function renderOffer() {
  render(createElement(SoloFounderCard, { workspaceId: 'ws-1' }))
  return (await screen.findByText('Get it — $99')) as HTMLElement
}

describe('SoloFounderCard checkout reporting (SHO-709 §C)', () => {
  beforeEach(() => {
    cleanup()
    planClicks.length = 0
    initiateCheckouts.length = 0
    checkoutCalls.length = 0
    checkoutError = null
    checkoutResult = { url: 'https://checkout.stripe.com/c/pay/cs_test_abc', sessionId: 'cs_test_abc' }
  })

  afterEach(() => cleanup())

  test('the tap reports PlanClick, and the session reports InitiateCheckout with its id', async () => {
    fireEvent.click(await renderOffer())

    await waitFor(() => expect(initiateCheckouts.length).toBe(1))
    expect(planClicks).toEqual([
      { name: 'PlanClick', params: { planId: 'solo_founder', action: 'offer', workspaceId: 'ws-1' } },
    ])
    // The offer's own first-year price, not the Business list price it discounts from.
    expect(initiateCheckouts[0].params).toMatchObject({
      planId: 'solo_founder',
      billingInterval: 'annual',
      value: 99,
      workspaceId: 'ws-1',
      sessionId: 'cs_test_abc',
    })
    expect(checkoutCalls[0]).toMatchObject({ workspaceId: 'ws-1', offer: 'solo_founder' })
  })

  test('a checkout that returns no url reports PlanClick and no InitiateCheckout', async () => {
    checkoutResult = {}
    fireEvent.click(await renderOffer())

    await waitFor(() => expect(checkoutCalls.length).toBe(1))
    expect(planClicks.length).toBe(1)
    expect(initiateCheckouts).toEqual([])
  })

  test('a refused checkout reports PlanClick and no InitiateCheckout', async () => {
    checkoutError = Object.assign(new Error('refused'), {
      details: { error: { code: 'offer_not_eligible', message: 'This offer is not available for this workspace.' } },
    })
    fireEvent.click(await renderOffer())

    await screen.findByText('This offer is not available for this workspace.')
    expect(planClicks.length).toBe(1)
    expect(initiateCheckouts).toEqual([])
  })
})

// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-688 — the delete dialog must say what happens to a paid plan, before the
 * owner types the workspace name.
 *
 * Renders the real component the settings screen uses. Before this, deleting a
 * Business annual workspace showed "This action cannot be undone" and silently
 * cancelled nothing in Stripe; now it names the plan, the renewal date and the
 * refund policy, and the confirm button reads "Cancel plan and delete".
 */
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { cleanup, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { createReactNativeMock } from '../../../test/react-native-mock'

mock.module('react-native', () =>
  createReactNativeMock({
    Platform: { OS: 'web', select: (s: any) => s.web ?? s.default },
    View: ({ testID, children, ...rest }: any) =>
      createElement('div', { ...rest, 'data-testid': testID }, children),
    Text: ({ testID, children, ...rest }: any) =>
      createElement('span', { ...rest, 'data-testid': testID }, children),
  } as any),
)

const {
  WorkspaceDeletionBillingNotice,
  workspaceDeletionConfirmLabel,
  billingSubscriptionSummary,
} = await import('../workspace-deletion-billing')

const businessPlan = {
  kind: 'plan' as const,
  label: 'Business plan',
  planId: 'business',
  seats: 3,
  billingInterval: 'annual' as const,
  status: 'active',
  currentPeriodEnd: '2027-12-03T00:00:00.000Z',
  cancelAtPeriodEnd: false,
  stripeSubscriptionId: 'sub_1UiTWk',
}

afterEach(() => cleanup())

describe('WorkspaceDeletionBillingNotice', () => {
  test('names the plan, interval, seats and renewal, and the refund policy', () => {
    render(createElement(WorkspaceDeletionBillingNotice, {
      billing: { subscriptions: [businessPlan], stripeConfigured: true },
    }))

    const block = screen.getByTestId('workspace-deletion-billing')
    expect(block.textContent).toContain('Business plan · annual · 3 seats · renews Dec 3, 2027')
    expect(block.textContent).toContain('cancels it now')
    expect(block.textContent).toContain('You will not be charged again')
    expect(block.textContent).toContain('not refunded automatically')
    expect(block.textContent).toContain('support@shogo.ai')
  })

  test('lists a second subscription (an add-on, course or pack) separately', () => {
    render(createElement(WorkspaceDeletionBillingNotice, {
      billing: {
        subscriptions: [
          businessPlan,
          {
            ...businessPlan,
            kind: 'instance',
            label: 'Instance add-on (large)',
            planId: null,
            seats: null,
            billingInterval: 'monthly',
            stripeSubscriptionId: 'sub_instance',
          },
        ],
        stripeConfigured: true,
      },
    }))

    expect(screen.getByTestId('workspace-deletion-billing-plan').textContent).toContain('Business plan')
    expect(screen.getByTestId('workspace-deletion-billing-instance').textContent).toContain(
      'Instance add-on (large) · monthly',
    )
  })

  test('a trial says it ends now and nothing is charged', () => {
    render(createElement(WorkspaceDeletionBillingNotice, {
      billing: { subscriptions: [{ ...businessPlan, status: 'trialing' }], stripeConfigured: true },
    }))

    const block = screen.getByTestId('workspace-deletion-billing')
    expect(block.textContent).toContain('Business plan · annual · 3 seats · trial')
    expect(block.textContent).toContain('ends your trial now')
    expect(block.textContent).toContain('You will not be charged')
  })

  test('a desktop with no Stripe key warns that the delete will be refused', () => {
    render(createElement(WorkspaceDeletionBillingNotice, {
      billing: { subscriptions: [businessPlan], stripeConfigured: false },
    }))

    expect(screen.getByTestId('workspace-deletion-billing-unavailable').textContent).toContain(
      'Cancel the plan in Billing',
    )
  })

  test('renders nothing on the free tier', () => {
    const { container } = render(createElement(WorkspaceDeletionBillingNotice, {
      billing: { subscriptions: [], stripeConfigured: true },
    }))
    expect(container.textContent).toBe('')
  })

  test('renders nothing before the preview has loaded', () => {
    const { container } = render(createElement(WorkspaceDeletionBillingNotice, { billing: undefined }))
    expect(container.textContent).toBe('')
  })
})

describe('workspaceDeletionConfirmLabel', () => {
  test('reads "Cancel plan and delete" when a plan would be cancelled', () => {
    expect(workspaceDeletionConfirmLabel({ subscriptions: [businessPlan], stripeConfigured: true })).toBe(
      'Cancel plan and delete',
    )
  })

  test('reads "Delete workspace" with nothing to cancel', () => {
    expect(workspaceDeletionConfirmLabel({ subscriptions: [], stripeConfigured: true })).toBe(
      'Delete workspace',
    )
    expect(workspaceDeletionConfirmLabel(undefined)).toBe('Delete workspace')
  })
})

describe('billingSubscriptionSummary', () => {
  test('leaves out the seat count for a single seat', () => {
    expect(billingSubscriptionSummary({ ...businessPlan, seats: 1 })).toBe(
      'Business plan · annual · 1 seat · renews Dec 3, 2027',
    )
  })

  test('says so when the plan is already set to cancel', () => {
    expect(billingSubscriptionSummary({ ...businessPlan, cancelAtPeriodEnd: true })).toContain(
      'already set to cancel',
    )
  })
})

// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The card that offers a pricing-trial visitor their trial when their first
 * build finishes (SHO-662). Copy and CTA are the contract: a trial-eligible
 * sign-up must see "Start 7-day free trial", and a plan-only (or already
 * ineligible) one must see "Continue to <Plan>" — never a trial it cannot get.
 */
// @ts-ignore Bun resolves this module at test runtime; app tsconfig does not include Bun ambient types.
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import * as React from 'react'
import { createReactNativeMock } from '../../../../test/react-native-mock'

const Host = React.forwardRef<HTMLElement, Record<string, unknown>>(function Host(
  { accessibilityLabel, children, onPress, ...props },
  ref,
) {
  return React.createElement(
    'button',
    { ...props, 'aria-label': accessibilityLabel, onClick: onPress, ref },
    children as React.ReactNode,
  )
})
mock.module('react-native', () => createReactNativeMock({ Pressable: Host }))
mock.module('lucide-react-native', () => {
  const Icon = () => React.createElement('i')
  return { Sparkles: Icon }
})

const { TrialOfferCard } = await import('../TrialOfferCard')

const onStart = mock(() => {})
const onDismiss = mock(() => {})

beforeEach(() => {
  onStart.mockClear()
  onDismiss.mockClear()
})
afterEach(cleanup)

function renderCard(props: Partial<React.ComponentProps<typeof TrialOfferCard>> = {}) {
  render(
    React.createElement(TrialOfferCard, {
      plan: 'business',
      trial: true,
      onStart,
      onDismiss,
      ...props,
    }),
  )
}

describe('TrialOfferCard', () => {
  test('offers the trial of the plan the visitor tapped', () => {
    renderCard()
    expect(screen.getByText('Your first build is done.')).toBeTruthy()
    expect(screen.getByText(/7-day free trial of Business/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Start the 7-day free Business trial' }))
    expect(onStart).toHaveBeenCalledTimes(1)
  })

  test('a plan-only offer hands off to the paid plan instead of a trial', () => {
    renderCard({ trial: false })
    expect(screen.queryByText(/free trial/i)).toBeNull()
    expect(screen.getByText(/Continue to Business whenever/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Business' }))
    expect(onStart).toHaveBeenCalledTimes(1)
  })

  test('an offer link sells the intro price, never the trial', () => {
    renderCard({ plan: 'basic', trial: true, offer: 'basic_intro' })
    expect(screen.queryByText(/free trial/i)).toBeNull()
    expect(screen.getByText(/\$3\/mo for your first 3 months, then \$8\/mo/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Get Basic for $3 a month' }))
    expect(onStart).toHaveBeenCalledTimes(1)
  })

  test('an Indian visitor gets the ₹99 offer from the server, never a trial', () => {
    renderCard({
      plan: 'basic',
      trial: true,
      introCta: {
        kind: 'intro',
        offer: 'india_intro',
        label: 'Get Basic for ₹99',
        action: 'get Basic for ₹99',
        sub: '₹99 first month, then ₹699/mo. Pay with UPI or card. Cancel anytime.',
        keepGoing: 'Get Basic for ₹99 for your first month (then ₹699/mo), pay with UPI or card, to keep going now.',
        renewalNote: 'then ₹699/mo · pay with UPI',
        disclosure: '₹99/mo for your first month, then ₹699/mo.',
      },
    })
    expect(screen.queryByText(/free trial/i)).toBeNull()
    expect(screen.getByText(/₹99 first month, then ₹699\/mo/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Get Basic for ₹99' }))
    expect(onStart).toHaveBeenCalledTimes(1)
  })

  test('names Basic when that is the plan on offer', () => {
    renderCard({ plan: 'basic' })
    expect(screen.getByText(/7-day free trial of Basic/)).toBeTruthy()
  })

  test('"Not now" dismisses without starting anything', () => {
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(onStart).not.toHaveBeenCalled()
  })
})

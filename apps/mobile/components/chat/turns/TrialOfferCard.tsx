// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The trial a pricing-trial visitor was promised, offered at the end of their
 * first build (SHO-662).
 *
 * Build-first onboarding sends someone who tapped "Start 7-day trial" straight
 * into the build, so the offer has to follow them into the chat rather than sit
 * in front of it. This card is that offer: it appears once the first turn has
 * completed in the session onboarding created, and it is the only place the
 * trial is mentioned until then.
 *
 * It renders the same on every surface (RN primitives only); the caller owns
 * the decision to show it and the two actions.
 */
import { Pressable, Text, View } from 'react-native'
import { Sparkles } from 'lucide-react-native'
import { getPlanDisplayName } from '@/lib/billing-config'
import type { IntroCta } from '@/lib/intro-offer-cta'

export interface TrialOfferCardProps {
  /** The plan tapped on the pricing page. */
  plan: 'basic' | 'business'
  /** Offer the 7-day trial (`?trial=1`, and the account is still eligible). */
  trial: boolean
  /** An offer link (`basic_intro`): sell the intro price instead of the trial. */
  offer?: 'basic_intro'
  /**
   * The checkout that replaces the trial for this visitor (SHO-727), from
   * `/api/billing/workspace-plan`. Its label and prices come from the server,
   * so the card cannot promise a different amount than Checkout charges.
   */
  introCta?: IntroCta | null
  /** Opens the trial checkout, or the paid one when there is no trial to give. */
  onStart: () => void
  /** "Not now" — clears the offer for good. */
  onDismiss: () => void
  /** The checkout is opening; both actions are inert meanwhile. */
  busy?: boolean
}

export function TrialOfferCard({ plan, trial, offer, introCta, onStart, onDismiss, busy }: TrialOfferCardProps) {
  const planName = getPlanDisplayName(plan)
  const introPrice = plan === 'business' ? 11 : 3
  const listPrice = plan === 'business' ? 16 : 8
  return (
    <View
      className="mx-1 my-2 rounded-2xl border border-border/60 bg-secondary/60 p-3.5 gap-2.5"
      testID="trial-offer-card"
    >
      <View className="flex-row items-center gap-2">
        <View className="h-6 w-6 items-center justify-center rounded-full bg-primary/10">
          <Sparkles size={14} className="text-primary" />
        </View>
        <Text className="flex-1 text-sm font-semibold text-foreground">
          Your first build is done.
        </Text>
      </View>
      <Text className="text-xs text-muted-foreground">
        {introCta
          ? introCta.sub
          : offer
          ? `Get ${planName} for $${introPrice}/mo for your first 3 months, then $${listPrice}/mo. Cancel anytime.`
          : trial
          ? `Start your 7-day free trial of ${planName}. $0 today, card required, cancel anytime.`
          : `Your workspace is still on Free. Continue to ${planName} whenever you're ready.`}
      </Text>
      <View className="flex-row items-center gap-2">
        <Pressable
          onPress={onStart}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={introCta ? introCta.label : offer ? `Get ${planName} for $${introPrice} a month` : trial ? `Start the 7-day free ${planName} trial` : `Continue to ${planName}`}
          className="rounded-md bg-primary px-3 py-2 active:bg-primary/80"
          style={busy ? { opacity: 0.5 } : undefined}
        >
          <Text className="text-xs font-medium text-primary-foreground">
            {introCta ? introCta.label : offer ? `Get ${planName} for $${introPrice}/mo` : trial ? 'Start 7-day free trial' : `Continue to ${planName}`}
          </Text>
        </Pressable>
        <Pressable
          onPress={onDismiss}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel="Not now"
          className="rounded-md px-3 py-2 active:bg-muted"
        >
          <Text className="text-xs font-medium text-muted-foreground">Not now</Text>
        </Pressable>
      </View>
    </View>
  )
}

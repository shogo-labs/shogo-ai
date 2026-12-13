// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * What a "Start trial" CTA actually does, for the visitor looking at it
 * (SHO-727).
 *
 * The trial checkout is card + Link only on purpose (`trial.service.ts`, card
 * fingerprints stop repeat trials), and in India it converts nobody: 74 trial
 * intents in 48h produced 0 trials, while an INR checkout offers UPI. So the
 * server decides — it publishes `introOffer` on `/api/billing/workspace-plan`
 * when a country-scoped offer should stand in for the trial — and this one pure
 * function turns that into a label and a destination. Every entry point uses
 * it, so the billing card, the `?trial=` hand-off, the chat usage notice, the
 * post-build offer card and the sidebar cannot drift apart.
 *
 * It never invents a price: the label and the sentence under it are formatted
 * from the offer's own `amount` / `renewalAmount` / `currency`, and a branch
 * that is not `intro` keeps today's copy exactly.
 */
import type { IntroOffer } from "@shogo/shared-app/intro-offer"

import { getPlanDisplayName } from "./billing-config"

/** The visitor buys the intro offer now, at the price the server quoted. */
export interface IntroCta {
  kind: "intro"
  /** `offer` on `POST /api/billing/checkout` — never guessed, always the API's. */
  offer: string
  /** Primary button label, e.g. `Get Basic for ₹99`. */
  label: string
  /** The same thing mid-sentence, e.g. `get Basic for ₹99`. */
  action: string
  /** The line under the button: first price, renewal, how to pay. */
  sub: string
  /**
   * The sentence that replaces a "start the free trial" promise where the
   * surface cannot show a sub-line (the chat usage notice).
   */
  keepGoing: string
  /** The one-line note a sidebar tile has room for, e.g. `then ₹699/mo · pay with UPI`. */
  renewalNote: string
  /** The API's disclosure — what Checkout prints under its pay button. */
  disclosure: string
}

/**
 * `trial`: the card trial as it is today. `upgrade`: no trial on offer (already
 * subscribed, or used it) — the plain paid checkout.
 */
export type TrialCta = IntroCta | { kind: "trial" } | { kind: "upgrade" }

/** `₹99`, `$3`, `$8.50` — the API's amount, in the API's currency. */
function formatOfferAmount(amount: number, currency: string): string {
  const code = (currency || "USD").toUpperCase()
  const whole = Number.isInteger(amount)
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(amount)
  } catch {
    return `${code} ${amount}`
  }
}

export function trialCta(input: {
  /** `introOffer` from `/api/billing/workspace-plan`; null outside its country. */
  introOffer: IntroOffer | null | undefined
  /** The account can still start the card trial. */
  trialEligible: boolean
  /** A grant-conferred plan has no Stripe customer; a subscription blocks Checkout. */
  hasStripeSubscription: boolean
  /** `Platform.OS`. iOS keeps IAP, so the intro offer never applies there. */
  platform: string
}): TrialCta {
  if (input.hasStripeSubscription) return { kind: "upgrade" }

  const offer = input.introOffer
  if (offer?.eligible && input.platform !== "ios") {
    const planName = getPlanDisplayName(offer.plan)
    const price = formatOfferAmount(offer.amount, offer.currency)
    const renewal = formatOfferAmount(offer.renewalAmount, offer.currency)
    const period = offer.months === 1 ? "first month" : `first ${offer.months} months`
    const action = `get ${planName} for ${price}`
    const label = `Get ${planName} for ${price}`
    return {
      kind: "intro",
      offer: offer.key,
      label,
      action,
      sub: `${price} ${period}, then ${renewal}/mo. Pay with UPI or card. Cancel anytime.`,
      keepGoing: `${label} for your ${period} (then ${renewal}/mo), pay with UPI or card, to keep going now.`,
      renewalNote: `then ${renewal}/mo · pay with UPI`,
      disclosure: offer.disclosure,
    }
  }

  return input.trialEligible ? { kind: "trial" } : { kind: "upgrade" }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Balance-check contract shared by `billing.service.ts` and the local-mode
 * `billing-runtime.ts` seam. Kept free of the Stripe-backed billing service so
 * the local API bundle can import it; the only dependency is the shared hold
 * copy in `lib/signup-trust.ts`, which must be the single source of the ban
 * text (SHO-713).
 */
import { SIGNUP_TRUST_MESSAGES } from '../lib/signup-trust'

/**
 * Why a balance check failed, in enough detail for the HTTP layer to return
 * an accurate error code/message instead of the one-size-fits-all
 * `usage_limit_reached`:
 *
 *   - `entitlement_expired`: `usage_wallets.overageEnabled` is still `true`
 *     (the user turned on / has on-demand usage) but the paid entitlement
 *     backing it (Stripe subscription or grant) has lapsed. This is the
 *     "user sees on-demand enabled but still gets blocked" bug — see
 *     `resolveEffectivePlan`'s `paidTier` doc comment for why the column
 *     alone can't be trusted (incident 2026-08-06 / 2026-09-02).
 *   - `overage_cap_reached`: overage is genuinely active, but the
 *     workspace's own spending cap (`overageHardLimitUsd`) is exhausted.
 *   - `overage_payment_pending`: overage is active, but the current overage
 *     block is invoiced and unpaid (or due to be invoiced). Overage resumes
 *     once that invoice is paid.
 *   - `email_verification_required` / `account_review_required`: the account
 *     itself is held (a high-risk signup that has not verified, or one that
 *     verified and is still clustered). A held account gets no free allowance
 *     at all — see `lib/signup-trust.ts`. Paid tiers are never held.
 *   - `overage_requires_paid_plan`: overage is on and the plan is paid, but the
 *     subscription cannot be billed for it yet (SHO-694): still trialing, not
 *     `active`, no paid invoice on the card, or no payment method on file.
 *     Overage is a paid-account feature; see `resolveOverageEligibility`.
 *   - `overage_requires_payment` (legacy): the pre-SHO-694 string for the same
 *     refusal. No longer emitted, still recognised so an older server or
 *     desktop build reads the same copy.
 *   - `shogo_credit_hoshi_only`: the windows are spent, the call's model is not
 *     a Hoshi model, overage does not apply, and the workspace still has Shogo
 *     credit. The credit is real money but it pays for Hoshi only (SHO-572), so
 *     the accurate answer is "switch to Hoshi", not "upgrade your plan".
 *   - `usage_limit_reached`: the generic case — no overage configured at
 *     all (or an uncapped/free wallet was never found), so the window is
 *     just the hard stop.
 */
export type UsageBlockReason =
  | 'entitlement_expired'
  | 'overage_cap_reached'
  | 'overage_payment_pending'
  | 'email_verification_required'
  | 'account_review_required'
  | 'account_banned'
  | 'overage_requires_paid_plan'
  /** @deprecated Pre-SHO-694 string for `overage_requires_paid_plan`; never emitted now. */
  | 'overage_requires_payment'
  | 'shogo_credit_hoshi_only'
  | 'trial_seat_pending'
  | 'usage_limit_reached'

/**
 * Why an otherwise-paid workspace cannot spend overage right now (SHO-694).
 * Ordered by where `resolveOverageEligibility` gives up.
 */
export type OverageBlockedReason =
  /** The Stripe subscription is still `trialing` (its first invoice is $0). */
  | 'trialing'
  /** A subscription row exists but is not `active` (past_due, canceled, …). */
  | 'subscription_not_active'
  /** `Subscription.firstPaidAt` is null: this card has never paid an invoice. */
  | 'no_paid_invoice'
  /** No default payment method on the subscription or the customer. */
  | 'no_payment_method'
  /** An overage block is invoiced and still unpaid (open / void / uncollectible). */
  | 'unpaid_overage_invoice'

/**
 * The one-line, user-facing explanation for a blocked overage reason. Shown by
 * the billing UI next to the (disabled) on-demand control and returned by
 * `POST /api/billing/usage-based-pricing` on a 409, so the client never invents
 * its own copy.
 */
export function overageBlockedReasonMessage(reason: OverageBlockedReason | null | undefined): string {
  switch (reason) {
    case 'trialing':
      return 'On-demand usage starts once your trial ends and your first payment clears.'
    case 'subscription_not_active':
      return 'On-demand usage needs an active paid subscription. Reactivate your plan to switch it on.'
    case 'no_paid_invoice':
      return 'On-demand usage starts after your first payment. Add or verify a payment method to enable it now.'
    case 'no_payment_method':
      return 'Add a payment method in Billing to enable on-demand usage.'
    case 'unpaid_overage_invoice':
      return "Pay your open on-demand usage invoice to keep using on-demand usage. Contact support if the invoice was voided."
    default:
      return 'On-demand usage needs an active paid plan with a payment method on file.'
  }
}

export interface BalanceCheck {
  ok: boolean
  /** Only set when `ok` is `false`. */
  reason?: UsageBlockReason
  /** Spendable Shogo credit when `reason` is `shogo_credit_hoshi_only`. */
  shogoCreditUsd?: number
}

/**
 * The `shogo_credit_hoshi_only` message, with the balance when the caller knows
 * it. The amount is the point: "$2 of credit you cannot use here" is what makes
 * switching models the obvious move.
 */
export function shogoCreditHoshiOnlyMessage(shogoCreditUsd?: number): string {
  const balance = shogoCreditUsd != null && shogoCreditUsd > 0
    ? `Your $${shogoCreditUsd.toFixed(2)} Shogo credit`
    : 'Your Shogo credit'
  return (
    `You're out of included usage. ${balance} pays for Hoshi models only. ` +
    'Switch to Hoshi to keep going, or wait for your limit to reset.'
  )
}

/**
 * Map a balance-check failure reason to the HTTP error code/message/status the
 * client should see. Centralized so every route (chat, AI proxy, public API,
 * voice) reports the same accurate reason instead of the generic "Enable
 * usage-based pricing" message even when the user already has on-demand usage
 * turned on.
 *
 * `status` is 403 for `account_banned` (a refusal, not a payment problem) so a
 * banned member's call does not count against the 402 usage-limit rate nor get
 * retried as a billing hiccup (SHO-713). Every other refusal stays 402.
 */
export function usageLimitErrorPayload(
  reason: UsageBlockReason | undefined,
  opts?: { shogoCreditUsd?: number },
): { code: string; message: string; status: 402 | 403 } {
  const { code, message } = usageLimitBody(reason, opts)
  return { code, message, status: code === 'account_banned' ? 403 : 402 }
}

function usageLimitBody(
  reason: UsageBlockReason | undefined,
  opts?: { shogoCreditUsd?: number },
): { code: string; message: string } {
  switch (reason) {
    case 'entitlement_expired':
      return {
        code: 'entitlement_expired',
        message:
          "Your on-demand billing entitlement has expired. Reactivate your subscription or license key to continue using on-demand usage.",
      }
    case 'overage_cap_reached':
      return {
        code: 'overage_cap_reached',
        message:
          "You've reached your on-demand spending cap for this period. Raise your cap in Billing settings to continue.",
      }
    case 'overage_payment_pending':
      return {
        code: 'overage_payment_pending',
        message:
          "Your latest on-demand usage charge hasn't been paid yet. Pay or confirm the open invoice in Billing settings to continue.",
      }
    case 'email_verification_required':
      return {
        code: 'email_verification_required',
        message:
          'Verify your email to start using AI. Check your inbox for the verification link, or resend it from Settings.',
      }
    case 'account_review_required':
      return {
        code: 'account_review_required',
        message: 'Your account is under review. Contact support if you think this is a mistake.',
      }
    case 'account_banned':
      return {
        code: 'account_banned',
        // One text for every ban surface (SHO-713).
        message: SIGNUP_TRUST_MESSAGES.account_banned,
      }
    case 'overage_requires_paid_plan':
    case 'overage_requires_payment':
      return {
        code: 'overage_requires_paid_plan',
        message:
          "On-demand usage needs an active paid plan with a payment method on file. It starts once your trial ends and your first payment clears — add or verify a payment method in Billing to enable it now.",
      }
    case 'trial_seat_pending':
      return {
        code: 'trial_seat_pending',
        message: "Teammates' AI usage starts with your first payment.",
      }
    case 'shogo_credit_hoshi_only':
      return {
        code: 'shogo_credit_hoshi_only',
        message: shogoCreditHoshiOnlyMessage(opts?.shogoCreditUsd),
      }
    default:
      return {
        code: 'usage_limit_reached',
        message: "You've reached your usage limit. Enable usage-based pricing or upgrade your plan to continue.",
      }
  }
}

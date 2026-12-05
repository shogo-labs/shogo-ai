// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Balance-check contract shared by `billing.service.ts` and the local-mode
 * `billing-runtime.ts` seam. Kept dependency-free so the local API bundle can
 * import it without pulling in the Stripe-backed billing service.
 */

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
 *   - `overage_requires_payment`: overage is on and the plan is paid, but the
 *     card has never been charged (a trialing subscription whose first invoice
 *     is $0). Overage starts after the first real payment.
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
  | 'overage_requires_payment'
  | 'shogo_credit_hoshi_only'
  | 'trial_seat_pending'
  | 'usage_limit_reached'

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
 * Map a balance-check failure reason to the HTTP error code/message the
 * client should see. Centralized so every route (chat, AI proxy, public
 * API, voice) reports the same accurate reason instead of the generic
 * "Enable usage-based pricing" message even when the user already has
 * on-demand usage turned on.
 */
export function usageLimitErrorPayload(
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
        message: 'Your account has been suspended. Contact support if you think this is a mistake.',
      }
    case 'overage_requires_payment':
      return {
        code: 'overage_requires_payment',
        message:
          "On-demand usage starts after your first payment. Your trial includes your plan's usage limits and Shogo credit — add or verify a payment method to enable on-demand usage now.",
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

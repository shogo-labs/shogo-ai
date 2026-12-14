// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { ERROR_CODE_MESSAGES, parseUsageLimitError } from "@shogo/shared-app/chat"
import type { IntroCta } from "@/lib/intro-offer-cta"

/**
 * What the primary button does. Carried separately from the label since
 * SHO-727: an intro offer's button reads `Get Basic for ₹99` and opens that
 * checkout, so a surface cannot infer the action from the copy any more.
 *
 * - `trial` — open the trial checkout (or, in India, the offer that replaces it)
 * - `upgrade` — open Billing
 * - `verify` — open the verification screen
 * - `support` — open the support mail link
 */
export type UsageLimitPrimaryAction = "trial" | "upgrade" | "verify" | "support"

export interface UsageLimitNotice {
  /** `blocked`: the API refused the message (402). `stopped`: the runtime ended a turn partway. */
  variant: "blocked" | "stopped"
  title: string
  body: string
  /**
   * Button text. `Upgrade` / `Open billing` open Billing, `Start free trial`
   * opens Billing with the trial selected, and an intro-offer visitor gets the
   * offer's own label (`Get Basic for ₹99`) from the server's price.
   */
  primaryLabel: string
  /** What `primaryLabel` does — never inferred from the text. */
  primaryAction: UsageLimitPrimaryAction
  /**
   * `Retry` re-sends the refused message; `Continue` resumes the stopped turn.
   * `null` when retrying cannot help (a banned account), so no second button is
   * shown (SHO-713).
   */
  secondaryLabel: "Retry" | "Continue" | null
}

const defaultFormatResetsAt = (d: Date) =>
  d.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })

function resetSentence(resetsAt: string | undefined, format: (d: Date) => string): string {
  if (!resetsAt) return ""
  const d = new Date(resetsAt)
  return Number.isNaN(d.getTime()) ? "" : ` Your usage resets ${format(d)}.`
}

/**
 * The at-the-block copy: the exact reset time first, then the one way out.
 * Leading with the reset makes a hard limit read as temporary instead of as an
 * error.
 *
 * Free before paid (SHO-614): while the sign-up email is unverified and credit
 * is waiting behind it, verifying is the free way out, so it takes the place of
 * the paid sentence — which is dropped entirely here, because it would point at
 * a button this notice doesn't show. A user who has never had a trial gets the
 * trial (card required, $0 today); everyone else gets Upgrade.
 */
function capBody(
  resetsAt: string | undefined,
  format: (d: Date) => string,
  trialEligible: boolean,
  tail: string,
  verifyForCredit: string | null,
  introCta: IntroCta | null,
): string {
  const reset = resetSentence(resetsAt, format).trim()
  if (verifyForCredit) return [reset, verifyForCredit, tail].filter(Boolean).join(" ")
  // Where the trial is not the checkout a local buyer can complete (SHO-727),
  // the sentence names the offer instead — never "free trial" for a charge.
  const cta = introCta
    ? introCta.keepGoing
    : trialEligible
      ? "Start the 7-day free Business trial to keep going now."
      : "Upgrade to keep going now."
  return [reset, cta, tail].filter(Boolean).join(" ")
}

/** `$8` for whole dollars, `$8.50` otherwise — the amount is never hardcoded. */
function formatUsd(usd: number): string {
  return `$${usd % 1 === 0 ? usd.toFixed(0) : usd.toFixed(2)}`
}

/**
 * "Verify your email to unlock $8 more credit." — only when the account's
 * email is unverified and credit is actually waiting behind it. The dollar
 * figure comes from the plan (`promoCredit.pendingVerificationUsd`), never a
 * constant, so a pricing change can't leave the copy lying.
 */
function verifyForCreditSentence(input: {
  promoPendingUsd?: number
  emailVerified?: boolean
}): string | null {
  const pending = input.promoPendingUsd ?? 0
  if (!(pending > 0) || input.emailVerified !== false) return null
  return `Verify your email to unlock ${formatUsd(pending)} more credit.`
}

export function usageLimitNoticeFor(input: {
  /** Message of the chat request error, if any. */
  error: string | null | undefined
  errorDismissed: boolean
  /** Set by a `data-usage-limit` frame. */
  stoppedTurn: { sessionId: string | null; resetsAt?: string } | null
  currentSessionId: string | null | undefined
  /** From `GET /api/billing/workspace-plan`: the user can still start a trial. */
  trialEligible?: boolean
  /**
   * The offer that replaces the trial here (SHO-727), from the same response.
   * When set it owns the button label and the "keep going now" sentence.
   */
  introCta?: IntroCta | null
  /** `promoCredit.pendingVerificationUsd` — credit that unlocks on verification. */
  promoPendingUsd?: number
  /** `promoCredit.emailVerified`. */
  emailVerified?: boolean
  formatResetsAt?: (d: Date) => string
}): UsageLimitNotice | null {
  const format = input.formatResetsAt ?? defaultFormatResetsAt
  const trialEligible = input.trialEligible === true
  const introCta = input.introCta ?? null
  const verifyForCredit = verifyForCreditSentence(input)
  const primaryAction: UsageLimitPrimaryAction = verifyForCredit
    ? "verify"
    : introCta || trialEligible
      ? "trial"
      : "upgrade"
  const primaryLabel: string = verifyForCredit
    ? "Verify email"
    : introCta
      ? introCta.label
      : trialEligible
        ? "Start free trial"
        : "Upgrade"

  const blocked = input.error && !input.errorDismissed ? parseUsageLimitError(input.error) : null
  if (blocked) {
    if (blocked.code === "usage_limit_reached") {
      return {
        variant: "blocked",
        title: "Usage limit reached",
        body: capBody(
          blocked.resetsAt,
          format,
          trialEligible,
          "Your message wasn't sent; tap Retry after it resets.",
          verifyForCredit,
          introCta,
        ),
        primaryLabel,
        primaryAction,
        secondaryLabel: "Retry",
      }
    }
    // A held account (SHO-416): the way out is verifying the email, not paying.
    // Leading with billing here would send a real person to a checkout page
    // that cannot help them.
    if (blocked.code === "email_verification_required") {
      return {
        variant: "blocked",
        title: "Verify your email",
        body: `${ERROR_CODE_MESSAGES[blocked.code]} Your message wasn't sent; tap Retry once you've verified.`,
        primaryLabel: "Verify email",
        primaryAction: "verify",
        secondaryLabel: "Retry",
      }
    }
    // A banned account (SHO-713): the API answers 403 `account_banned` on every
    // path, nothing in the app lifts it, and a retry just earns another 403 —
    // so the one action is contacting support.
    if (blocked.code === "account_banned") {
      return {
        variant: "blocked",
        title: "Account suspended",
        body: ERROR_CODE_MESSAGES[blocked.code],
        primaryLabel: "Contact support",
        primaryAction: "support",
        secondaryLabel: null,
      }
    }
    if (blocked.code === "account_review_required") {
      return {
        variant: "blocked",
        title: "Account under review",
        body: `${ERROR_CODE_MESSAGES[blocked.code]} Your message wasn't sent; tap Retry once that's sorted.`,
        primaryLabel: "Contact support",
        primaryAction: "support",
        secondaryLabel: "Retry",
      }
    }
    // Windows are spent and the workspace holds Shogo credit it cannot spend
    // here (SHO-572): the credit is Hoshi-only, so switching models is free and
    // is the way out. Leading with billing would sell a plan for a problem the
    // user can fix themselves in the composer.
    if (blocked.code === "shogo_credit_hoshi_only") {
      return {
        variant: "blocked",
        title: "Switch to Hoshi",
        body: `${ERROR_CODE_MESSAGES[blocked.code]} Switch the model to Hoshi and tap Retry, or ${
          introCta ? introCta.action : trialEligible ? "start the 7-day free Business trial" : "upgrade"
        } to keep using this one.`,
        primaryLabel,
        primaryAction,
        secondaryLabel: "Retry",
      }
    }
    return {
      variant: "blocked",
      title: "Billing needs attention",
      body: `${ERROR_CODE_MESSAGES[blocked.code]} Your message wasn't sent; tap Retry once that's sorted.`,
      primaryLabel: "Open billing",
      primaryAction: "upgrade",
      secondaryLabel: "Retry",
    }
  }

  const stopped = input.stoppedTurn
  if (stopped && stopped.sessionId === (input.currentSessionId ?? null)) {
    return {
      variant: "stopped",
      title: "Usage limit reached",
      // Lead with the way out. Telling people to "tap Continue" made a hard
      // limit look like a stalled turn (SHO-121); work resumes on its own once
      // the window resets, and upgrading is what continues it now.
      body: capBody(
        stopped.resetsAt,
        format,
        trialEligible,
        "The agent stopped partway through; completed work is saved and picks up exactly where it stopped once your usage resets.",
        verifyForCredit,
        introCta,
      ),
      primaryLabel,
      primaryAction,
      secondaryLabel: "Continue",
    }
  }
  return null
}

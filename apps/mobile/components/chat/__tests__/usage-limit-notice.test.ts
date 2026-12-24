// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The usage-limit dock in ChatPanel. A 402 that refuses a message before the
 * turn starts used to fall through to the generic "Error" dock with only a
 * Retry button; it now gets the same Upgrade dock as a limit hit mid-turn.
 *
 * Run: bun test apps/mobile/components/chat/__tests__/usage-limit-notice.test.ts
 */
// @ts-ignore Bun resolves this module at test runtime; app tsconfig does not include Bun ambient types.
import { describe, expect, test } from "bun:test"
import { usageLimitNoticeFor } from "../usage-limit-notice"
import type { IntroCta } from "../../../lib/intro-offer-cta"

const formatResetsAt = (d: Date) => d.toISOString()

describe("usageLimitNoticeFor", () => {
  test("a refused message shows Upgrade and Retry, with the reset time", () => {
    const notice = usageLimitNoticeFor({
      error: JSON.stringify({
        error: {
          code: "usage_limit_reached",
          message: "You've reached your usage limit.",
          resetsAt: "2099-01-01T00:00:00.000Z",
        },
      }),
      errorDismissed: false,
      stoppedTurn: null,
      currentSessionId: "s-1",
      formatResetsAt,
    })
    expect(notice).toMatchObject({
      variant: "blocked",
      title: "Usage limit reached",
      primaryLabel: "Upgrade",
      secondaryLabel: "Retry",
    })
    expect(notice!.body).toContain("wasn't sent")
    expect(notice!.body).toContain("2099-01-01T00:00:00.000Z")
    // The reset time leads, so a hard limit reads as temporary.
    expect(notice!.body.indexOf("resets")).toBeLessThan(notice!.body.indexOf("Upgrade"))
  })

  test("offers the free Business trial at the block when the user is still eligible", () => {
    const notice = usageLimitNoticeFor({
      error: JSON.stringify({
        error: {
          code: "usage_limit_reached",
          message: "You've reached your usage limit.",
          resetsAt: "2099-01-01T00:00:00.000Z",
        },
      }),
      errorDismissed: false,
      stoppedTurn: null,
      currentSessionId: "s-1",
      trialEligible: true,
      formatResetsAt,
    })
    expect(notice).toMatchObject({ primaryLabel: "Start free trial", secondaryLabel: "Retry" })
    expect(notice!.body).toContain("7-day free Business trial")
    expect(notice!.body).not.toContain("Upgrade to keep going")
  })

  test("an ineligible user keeps the Upgrade CTA", () => {
    const notice = usageLimitNoticeFor({
      error: JSON.stringify({ error: { code: "usage_limit_reached" } }),
      errorDismissed: false,
      stoppedTurn: null,
      currentSessionId: "s-1",
      trialEligible: false,
      formatResetsAt,
    })
    expect(notice!.primaryLabel).toBe("Upgrade")
  })

  test("billing problems point at Billing rather than an upgrade", () => {
    for (const code of ["entitlement_expired", "overage_cap_reached", "overage_payment_pending"]) {
      const notice = usageLimitNoticeFor({
        error: JSON.stringify({ error: { code } }),
        errorDismissed: false,
        stoppedTurn: null,
        currentSessionId: "s-1",
        formatResetsAt,
      })
      expect(notice).toMatchObject({ variant: "blocked", primaryLabel: "Open billing", secondaryLabel: "Retry" })
    }
  })

  test("a limit hit mid-turn leads with billing, not with Continue", () => {
    const notice = usageLimitNoticeFor({
      error: null,
      errorDismissed: false,
      stoppedTurn: { sessionId: "s-1", resetsAt: "2099-01-01T00:00:00.000Z" },
      currentSessionId: "s-1",
      formatResetsAt,
    })
    expect(notice).toMatchObject({ variant: "stopped", primaryLabel: "Upgrade", secondaryLabel: "Continue" })
    expect(notice!.body).toContain("completed work is saved")
    expect(notice!.body).toContain("2099-01-01T00:00:00.000Z")
    // No copy anywhere may tell the user to type "continue" (SHO-121).
    expect(notice!.body.toLowerCase()).not.toContain("tap continue")
    expect(notice!.body.toLowerCase()).not.toContain('type "continue"')
  })

  // SHO-713: a ban is a hard stop — the API answers 403 account_banned on every
  // path, so the notice offers support and no retry (a retry earns another 403).
  describe("a banned account (SHO-713)", () => {
    test("offers Contact support only, never an upgrade or a retry", () => {
      const notice = usageLimitNoticeFor({
        error: JSON.stringify({
          error: {
            code: "account_banned",
            message: "Account suspended. Contact support@shogo.ai.",
          },
        }),
        errorDismissed: false,
        stoppedTurn: null,
        currentSessionId: "s-1",
        trialEligible: true,
        promoPendingUsd: 8,
        emailVerified: false,
        formatResetsAt,
      })
      expect(notice).toMatchObject({
        variant: "blocked",
        title: "Account suspended",
        primaryLabel: "Contact support",
        secondaryLabel: null,
      })
      expect(notice!.body).toContain("suspended")
      expect(notice!.body).toContain("support@shogo.ai")
      expect(notice!.body).not.toMatch(/upgrade/i)
      expect(notice!.body).not.toMatch(/trial/i)
      expect(notice!.body).not.toMatch(/verify your email/i)
    })
  })

  test("nothing for other errors, dismissed errors, or another session's limit", () => {
    const base = { stoppedTurn: null, currentSessionId: "s-1", formatResetsAt }
    expect(usageLimitNoticeFor({ ...base, error: '{"error":{"code":"pod_unavailable"}}', errorDismissed: false })).toBeNull()
    expect(usageLimitNoticeFor({ ...base, error: '{"error":{"code":"usage_limit_reached"}}', errorDismissed: true })).toBeNull()
    expect(
      usageLimitNoticeFor({ ...base, error: null, errorDismissed: false, stoppedTurn: { sessionId: "s-2" } }),
    ).toBeNull()
  })

  // SHO-614: a first build can hit the cap before it finishes, and the free way
  // out for a brand-new account is verifying the email, not paying.
  describe("verify for credit (SHO-614)", () => {
    const unverified = { promoPendingUsd: 8, emailVerified: false }

    test("leads with the reset, then verify-for-$8, and drops the paid sentence", () => {
      const notice = usageLimitNoticeFor({
        error: JSON.stringify({
          error: {
            code: "usage_limit_reached",
            message: "You've reached your usage limit.",
            resetsAt: "2099-01-01T00:00:00.000Z",
          },
        }),
        errorDismissed: false,
        stoppedTurn: null,
        currentSessionId: "s-1",
        trialEligible: true,
        ...unverified,
        formatResetsAt,
      })
      expect(notice).toMatchObject({
        variant: "blocked",
        primaryLabel: "Verify email",
        secondaryLabel: "Retry",
      })
      // Reset sentence first, then the free way out, then the tail (plan §D).
      expect(notice!.body.startsWith("Your usage resets")).toBe(true)
      expect(notice!.body).toContain("Verify your email to unlock $8 more credit.")
      expect(notice!.body.indexOf("resets")).toBeLessThan(
        notice!.body.indexOf("Verify your email"),
      )
      // The reset time and retry still explain what happened.
      expect(notice!.body).toContain("wasn't sent")
    })

    test("the verify branch never points at a trial or an upgrade", () => {
      const cases = [
        // blocked, and offering the trial to an otherwise eligible user
        {
          error: JSON.stringify({ error: { code: "usage_limit_reached" } }),
          errorDismissed: false,
          stoppedTurn: null,
          currentSessionId: "s-1",
          trialEligible: true,
        },
        // stopped mid-turn
        {
          error: null,
          errorDismissed: false,
          stoppedTurn: { sessionId: "s-1", resetsAt: "2099-01-01T00:00:00.000Z" },
          currentSessionId: "s-1",
          trialEligible: false,
        },
      ]
      for (const base of cases) {
        const notice = usageLimitNoticeFor({ ...base, ...unverified, formatResetsAt })
        expect(notice).not.toBeNull()
        expect(notice!.primaryLabel).toBe("Verify email")
        // The only buttons are Verify email / Retry, so no sentence may name a
        // control that isn't on the notice (Planner decision, QA round 1).
        expect(notice!.body).not.toMatch(/trial/i)
        expect(notice!.body).not.toMatch(/upgrade/i)
      }
    })

    test("leads the stopped copy the same way", () => {
      const notice = usageLimitNoticeFor({
        error: null,
        errorDismissed: false,
        stoppedTurn: { sessionId: "s-1", resetsAt: "2099-01-01T00:00:00.000Z" },
        currentSessionId: "s-1",
        ...unverified,
        formatResetsAt,
      })
      expect(notice).toMatchObject({ variant: "stopped", primaryLabel: "Verify email" })
      expect(notice!.body.startsWith("Your usage resets")).toBe(true)
      expect(notice!.body).toContain("Verify your email to unlock $8 more credit.")
      expect(notice!.body).toContain("completed work is saved")
    })

    test("uses the amount from the plan, not a hardcoded 8", () => {
      const notice = usageLimitNoticeFor({
        error: JSON.stringify({ error: { code: "usage_limit_reached" } }),
        errorDismissed: false,
        stoppedTurn: null,
        currentSessionId: "s-1",
        promoPendingUsd: 12.5,
        emailVerified: false,
        formatResetsAt,
      })
      expect(notice!.body).toContain("unlock $12.50 more credit")
    })

    test("a verified email keeps the trial/upgrade copy unchanged", () => {
      const notice = usageLimitNoticeFor({
        error: JSON.stringify({ error: { code: "usage_limit_reached" } }),
        errorDismissed: false,
        stoppedTurn: null,
        currentSessionId: "s-1",
        trialEligible: true,
        promoPendingUsd: 8,
        emailVerified: true,
        formatResetsAt,
      })
      expect(notice).toMatchObject({ primaryLabel: "Start free trial" })
      expect(notice!.body).not.toContain("Verify your email")
    })

    test("no pending credit means no verify copy, even when unverified", () => {
      const notice = usageLimitNoticeFor({
        error: JSON.stringify({ error: { code: "usage_limit_reached" } }),
        errorDismissed: false,
        stoppedTurn: null,
        currentSessionId: "s-1",
        promoPendingUsd: 0,
        emailVerified: false,
        formatResetsAt,
      })
      expect(notice).toMatchObject({ primaryLabel: "Upgrade" })
      expect(notice!.body).not.toContain("Verify your email")
    })
  })
})

describe("usageLimitNoticeFor · the offer that replaces the trial (SHO-727)", () => {
  const introCta: IntroCta = {
    kind: "intro",
    offer: "india_intro",
    label: "Get Basic for ₹99",
    action: "get Basic for ₹99",
    sub: "₹99 first month, then ₹699/mo. Pay with UPI or card. Cancel anytime.",
    keepGoing: "Get Basic for ₹99 for your first month (then ₹699/mo), pay with UPI or card, to keep going now.",
    renewalNote: "then ₹699/mo · pay with UPI",
    disclosure: "₹99/mo for your first month, then ₹699/mo.",
  }

  const blocked = (extra: Record<string, unknown> = {}) =>
    usageLimitNoticeFor({
      error: JSON.stringify({
        error: {
          code: "usage_limit_reached",
          message: "You've reached your usage limit.",
          resetsAt: "2099-01-01T00:00:00.000Z",
        },
      }),
      errorDismissed: false,
      stoppedTurn: null,
      currentSessionId: "s-1",
      trialEligible: true,
      introCta,
      formatResetsAt,
      ...extra,
    })

  test("the button is the offer, and the sentence is a charge rather than a free trial", () => {
    const notice = blocked()!
    expect(notice.primaryLabel).toBe("Get Basic for ₹99")
    // Behaviour is carried separately, so no surface has to match on the copy.
    expect(notice.primaryAction).toBe("trial")
    expect(notice.body).toContain("Get Basic for ₹99 for your first month")
    expect(notice.body).toContain("pay with UPI or card")
    expect(notice.body).not.toContain("7-day free Business trial")
    expect(notice.body).not.toMatch(/free trial/i)
  })

  test("a stopped turn gets the same offer copy and Continue", () => {
    const notice = usageLimitNoticeFor({
      error: null,
      errorDismissed: false,
      stoppedTurn: { sessionId: "s-1", resetsAt: "2099-01-01T00:00:00.000Z" },
      currentSessionId: "s-1",
      introCta,
      formatResetsAt,
    })!
    expect(notice).toMatchObject({ variant: "stopped", primaryLabel: "Get Basic for ₹99", primaryAction: "trial" })
    expect(notice.body).toContain("Get Basic for ₹99")
    expect(notice.body).not.toMatch(/free trial/i)
  })

  test("verifying the email still wins: it is the free way out", () => {
    const notice = blocked({ promoPendingUsd: 8, emailVerified: false })!
    expect(notice).toMatchObject({ primaryLabel: "Verify email", primaryAction: "verify" })
    expect(notice.body).toContain("unlock $8 more credit")
    expect(notice.body).not.toContain("UPI")
  })

  test("without an offer the trial copy is exactly as before", () => {
    const notice = blocked({ introCta: null })!
    expect(notice).toMatchObject({ primaryLabel: "Start free trial", primaryAction: "trial" })
    expect(notice.body).toContain("7-day free Business trial")
  })
})

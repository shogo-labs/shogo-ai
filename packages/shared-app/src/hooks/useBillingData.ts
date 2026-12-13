// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * useBillingData Hook (shared)
 *
 * Provides billing data from the SDK domain store. All values are in USD.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from "react"
import { useSDKDomain, useSDKHttp } from "../domain"
import type { IDomainStore } from "@shogo/domain-stores"
import { resolveUsageWindows } from "./usage-windows"
import { subscribeAppActivity } from "../lib/app-activity"
import type { IntroOffer } from "../lib/intro-offer"

/**
 * Why a paid workspace cannot spend overage right now (SHO-694), as reported by
 * the server. Mirrors `OverageBlockedReason` in the API's `usage-limits.ts`.
 */
export type OverageBlockedReason =
  | "trialing"
  | "subscription_not_active"
  | "no_paid_invoice"
  | "no_payment_method"
  | "unpaid_overage_invoice"

export interface EffectiveBalance {
  dailyIncludedUsd: number
  monthlyIncludedUsd: number
  monthlyIncludedAllocationUsd: number
  overageAccumulatedUsd: number
  /**
   * Raw persisted wallet preference — what the user last set the on-demand
   * toggle to. Prefer `overageActive` for "is on-demand usage actually in
   * effect right now": this can be stale (`true`) after a subscription
   * lapses or a license grant expires, since nothing walks the column back
   * automatically (see `billingService.checkUsageBalance` server-side).
   */
  overageEnabled: boolean
  /**
   * Whether on-demand usage will actually apply the next time a rolling
   * window is exhausted. This is the server's own answer (SHO-694), so the UI
   * never shows on-demand as "on" while every request is actually blocked —
   * e.g. while the subscription is still trialing.
   */
  overageActive: boolean
  /**
   * Why a paid workspace cannot spend overage right now, or `null` when it
   * can. Drives the one-line explanation shown next to the on-demand control.
   */
  overageBlockedReason: OverageBlockedReason | null
  /**
   * Whether the next dollar of overage is still prepaid (SHO-694 §E): no block
   * has ever been paid, so the first one is charged before it is used.
   */
  overagePrepayRequired: boolean
  /** Whether a live paid entitlement (subscription or grant) backs the workspace right now. */
  paidTier: boolean
  overageHardLimitUsd: number | null
  total: number
}

export type PlanSource = "subscription" | "grant" | "free"

/**
 * Why the 7-day trial cannot be started on this workspace (SHO-662). The
 * server collapses every risk rule into `risk_review`; the internal `detail`
 * never leaves the API.
 */
export type TrialIneligibleReason =
  | "plan_not_eligible"
  | "already_used"
  | "existing_subscription"
  | "risk_review"

/** An invoiced-but-unpaid on-demand usage block (overage is paused until it's paid). */
export interface OveragePaymentPending {
  amountUsd: number
  /** Stripe's hosted invoice page: pay it or confirm a bank-required authentication. */
  invoiceUrl: string | null
}

/** One rolling usage window as surfaced to the client. */
export interface UsageWindowView {
  kind: "five_hour" | "weekly"
  usedUsd: number
  /** `null` when the plan is uncapped (enterprise). */
  limitUsd: number | null
  /** 0..1 (0 for uncapped plans). */
  utilization: number
  /** ISO timestamp the window next resets, or `null` if not yet opened. */
  resetsAt: string | null
}

export interface UsageWindows {
  fiveHour: UsageWindowView
  weekly: UsageWindowView
}

/**
 * Credit-balance fields. Named for the promo balance this used to be; the money
 * is Shogo credit now (see `ShogoCreditView`) and this name only survives as the
 * deprecated `promoCredit` alias's type.
 */
export interface PromoCreditView {
  /** Spendable now. 0 once expired. */
  availableUsd: number
  /** Total granted to this workspace, net of admin revokes. */
  grantedUsd: number
  /** ISO timestamp when unspent credit expires, or null. */
  expiresAt: string | null
  /** Whether the signup's email address has been verified. */
  emailVerified: boolean
  /** Credit that unlocks on email verification (0 when verified or none held). */
  pendingVerificationUsd: number
}

/**
 * Shogo credit: the workspace's bonus usage credit (SHO-572). It replaced the
 * signup-only promo balance — the $10 signup credit and learn.shogo.ai rewards
 * are the same money now — and it pays for **Hoshi models only**.
 */
export interface ShogoCreditView extends PromoCreditView {
  /**
   * True when the credit can only be spent on Hoshi models. Always true today;
   * read it rather than hardcoding the rule in a component.
   */
  hoshiOnly?: boolean
}

export interface BillingDataState {
  subscription: any | undefined
  usageWallet: any | undefined
  effectiveBalance: EffectiveBalance | undefined
  usageEvents: any[]
  /** True while the *next* page of usage events is being fetched. */
  isLoadingMoreUsageEvents: boolean
  /** Whether the server reports more usage events beyond what's loaded. */
  hasMoreUsageEvents: boolean
  /** Server-reported total count of usage events for the workspace. */
  usageEventsTotal: number
  /** Fetch and append the next page of usage events (no-op if none left). */
  loadMoreUsageEvents: () => void
  hasActiveSubscription: boolean
  hasAdvancedModelAccess: boolean
  /** workspace-plan failed: the plan is unknown (not Free), so models aren't locked. */
  planLookupFailed: boolean
  daysRemaining: number | undefined
  isLoading: boolean
  error: Error | null
  refetchSubscription: () => void
  refetchUsageWallet: () => void
  refetchUsageEvents: () => void
  // The plan the workspace is effectively on right now. A paid Stripe
  // subscription wins; otherwise an active super-admin grant's `planId`
  // confers a tier; otherwise 'free'.
  effectivePlanId: string
  // Where the effective plan came from. Lets callers distinguish a grant
  // upgrade (no Stripe customer to send to portal) from a real subscription.
  planSource: PlanSource
  // Rolling 5-hour + weekly usage windows (time-gated "unlimited"). Undefined
  // until the workspace-plan endpoint resolves.
  usageWindows: UsageWindows | undefined
  /** Shogo credit. Undefined until workspace-plan resolves. */
  shogoCredit: ShogoCreditView | undefined
  /**
   * @deprecated Alias of `shogoCredit`, kept for callers written before the
   * rename. Read `shogoCredit`.
   */
  promoCredit: PromoCreditView | undefined
  /** The workspace can start the 7-day free trial (card required). */
  trialEligible: boolean
  /**
   * The checkout that replaces the trial for this visitor, priced and
   * eligibility-checked by the server (SHO-727). Null outside its country (most
   * visitors), which is when `trialEligible` above is what the CTAs read. When
   * set, the CTAs label and route themselves from it — never with a price typed
   * on the client.
   */
  introOffer: IntroOffer | null
  /**
   * A workspace created now would start on the 7-day trial (SHO-692), from the
   * user-level eligibility check. The New workspace page labels its button with
   * this. `false` until workspace-plan resolves.
   */
  newWorkspaceTrialEligible: boolean
  /**
   * Why the trial is unavailable — `already_used`, `existing_subscription`,
   * `risk_review` or `plan_not_eligible` (SHO-662). Null while eligible.
   */
  trialIneligibleReason: TrialIneligibleReason | null
  /** When the current trial ends (ISO), only while `status === 'trialing'`. */
  trialEndsAt: string | null
  /**
   * Most seats a free trial may hold (SHO-422), from the server so the client
   * never hardcodes it. Undefined until workspace-plan resolves.
   */
  trialMaxSeats: number | undefined
  /** An invoiced-but-unpaid overage block; overage stays paused until paid. */
  overagePayment: OveragePaymentPending | null
  /**
   * The workspace this one's plan and wallet are actually charged to, when it
   * is not itself — a workspace hosted on a paired desktop bills through the
   * host owner's paid workspace (SHO-689). Null otherwise.
   */
  billingWorkspace: { id: string; name: string } | null
  /**
   * Per-attachment cap for agent-chat uploads, in bytes (SHO-370). Free is a
   * hard 100 MB; paid tiers get 500 MB. `null` until `/api/billing/workspace-plan`
   * answers (or when billing is off / local mode): the client never claims a
   * cap the API has not confirmed, so a composer that sees `null` lets the pick
   * through and the server refuses it with its own limit message (SHO-702).
   */
  chatAttachmentBytes: number | null
}

/** Usage events are fetched one page at a time via the collection's offset/limit. */
const USAGE_EVENTS_PAGE_SIZE = 50

export interface UseBillingDataOptions {
  /**
   * Whether to fetch the workspace's recent usage-event rows into
   * `usageEvents`. Off by default: nothing in the app reads `usageEvents`
   * today, and the fetch was firing on every screen that mounts this hook
   * (including project open) for data that was never rendered. Opt in only
   * from a screen that actually displays the raw event list.
   */
  loadUsageEvents?: boolean
}

export function useBillingData(
  workspaceId: string | undefined,
  options?: UseBillingDataOptions,
): BillingDataState {
  const loadUsageEvents = options?.loadUsageEvents ?? false
  const store = useSDKDomain() as IDomainStore
  const http = useSDKHttp()

  const [isLoadingSubscription, setIsLoadingSubscription] = useState(false)
  const [isLoadingUsageWallet, setIsLoadingUsageWallet] = useState(false)
  const [isLoadingUsageEvents, setIsLoadingUsageEvents] = useState(false)
  const [isLoadingMoreUsageEvents, setIsLoadingMoreUsageEvents] = useState(false)
  const [error, setError] = useState<Error | null>(null)

  const [subscriptionRefetchCounter, setSubscriptionRefetchCounter] = useState(0)
  const [usageWalletRefetchCounter, setUsageWalletRefetchCounter] = useState(0)
  const [usageEventsRefetchCounter, setUsageEventsRefetchCounter] = useState(0)

  // The /api/billing/workspace-plan endpoint resolves the *effective* plan
  // for the workspace: a paid Stripe subscription wins, otherwise an active
  // super-admin grant's `planId` confers the tier, otherwise 'free'. We
  // fetch it alongside the store-backed Subscription row because grants
  // are not persisted as Subscription rows but still need to surface in the
  // UI as the current plan.
  const [effectivePlan, setEffectivePlan] = useState<{ planId: string; source: PlanSource } | null>(null)
  const [usageWindows, setUsageWindows] = useState<UsageWindows | undefined>(undefined)
  const [shogoCredit, setShogoCredit] = useState<ShogoCreditView | undefined>(undefined)
  // Plan-gated chat attachment cap (SHO-370). `undefined` until the plan
  // resolves; callers fall back to the paid cap so a slow fetch never blocks.
  const [chatAttachmentBytes, setChatAttachmentBytes] = useState<number | undefined>(undefined)
  const [trial, setTrial] = useState<{ eligible: boolean; endsAt: string | null }>({ eligible: false, endsAt: null })
  // The trial-replacement offer this visitor may buy (SHO-727). `null` until the
  // plan resolves, and for everyone outside its country.
  const [introOffer, setIntroOffer] = useState<IntroOffer | null>(null)
  // Why the trial is refused, when it is (SHO-662). `undefined` until the plan
  // resolves; null when eligible.
  const [trialIneligibleReason, setTrialIneligibleReason] = useState<TrialIneligibleReason | null>(null)
  // Most seats a trial may hold (SHO-422). `undefined` until the plan resolves.
  const [trialMaxSeats, setTrialMaxSeats] = useState<number | undefined>(undefined)
  // The workspace the plan is charged to, when it is not this one (SHO-689).
  const [billingWorkspace, setBillingWorkspace] = useState<{ id: string; name: string } | null>(null)
  // Whether a workspace created now would start on a trial (SHO-692), from the
  // server's user-level check. `false` until the plan resolves.
  const [newWorkspaceTrialEligible, setNewWorkspaceTrialEligible] = useState(false)
  // `null` = not yet loaded. Kept separate from `effectivePlan` so callers
  // can distinguish "still loading" from "definitely not paid" and avoid a
  // flash of "entitlement expired" before the first fetch resolves.
  const [paidTier, setPaidTier] = useState<boolean | null>(null)
  // An on-demand usage block that's invoiced but unpaid pauses overage until
  // the customer pays (or confirms, for bank-required authentication) on
  // Stripe's hosted invoice page.
  const [overagePayment, setOveragePayment] = useState<OveragePaymentPending | null>(null)
  // The server's overage verdict (SHO-694). `null` until the plan resolves, so
  // the UI can fall back to the raw wallet flag instead of flashing a false
  // "expired" state on load.
  const [overageActiveFromServer, setOverageActiveFromServer] = useState<boolean | null>(null)
  const [overageBlockedReason, setOverageBlockedReason] = useState<OverageBlockedReason | null>(null)
  // The first overage block is prepaid (SHO-694 §E): the UI promises the
  // charge before it happens instead of calling the first block free.
  const [overagePrepayRequired, setOveragePrepayRequired] = useState(false)
  // workspace-plan failed or answered without a plan: the plan is unknown,
  // which is not the same as Free.
  const [planLookupFailed, setPlanLookupFailed] = useState(false)
  // Epoch-ms timestamp when the last workspace-plan fetch settled (success or
  // failure). Used to throttle foreground-triggered refetches to one per 60s
  // so a rapid series of focus events (e.g. command-tab back and forth) does
  // not hammer the endpoint.
  const lastPlanFetchAt = useRef(0)

  useEffect(() => {
    if (!workspaceId || !store?.subscriptionCollection) { setIsLoadingSubscription(false); return }
    let cancelled = false
    setIsLoadingSubscription(true)
    setError(null)
    setPlanLookupFailed(false)
    // Load the Prisma Subscription row (Stripe-backed) AND the effective
    // plan resolver in parallel. The effective resolver is the only place
    // grant-conferred tiers (planId set on workspace_grants) become visible
    // to the client.
    Promise.all([
      store.subscriptionCollection.loadAll({ workspaceId }),
      http
        .get<{
          ok?: boolean
          planId?: string
          source?: PlanSource
          usageWindows?: UsageWindows
          shogoCredit?: ShogoCreditView
          /** Deprecated alias of `shogoCredit`. */
          promoCredit?: PromoCreditView
          limits?: { chatAttachmentBytes?: number; trialMaxSeats?: number }
          trialEligible?: boolean
          introOffer?: IntroOffer | null
          newWorkspaceTrialEligible?: boolean
          trialIneligibleReason?: TrialIneligibleReason | null
          trialEndsAt?: string | null
          paidTier?: boolean
          overageActive?: boolean
          overageBlockedReason?: OverageBlockedReason | null
          overagePrepayRequired?: boolean
          overagePaymentPending?: boolean
          overageOutstandingUsd?: number
          overageOutstandingInvoiceUrl?: string | null
          billingWorkspace?: { id: string; name: string } | null
        }>(
          `/api/billing/workspace-plan?workspaceId=${encodeURIComponent(workspaceId)}`,
        )
        .then((res) => {
          if (cancelled) return
          const data = (res as any)?.data ?? res
          if (data && data.ok && typeof data.planId === "string") {
            setEffectivePlan({
              planId: data.planId,
              source: (data.source as PlanSource) ?? (data.planId === "free" ? "free" : "subscription"),
            })
            if (data.usageWindows) setUsageWindows(data.usageWindows as UsageWindows)
            // `shogoCredit` is the current field; `promoCredit` is the
            // one-release alias an older API still sends.
            const credit = data.shogoCredit ?? data.promoCredit
            if (credit) setShogoCredit(credit as ShogoCreditView)
            if (typeof data.limits?.chatAttachmentBytes === "number") {
              setChatAttachmentBytes(data.limits.chatAttachmentBytes)
            }
            if (typeof data.limits?.trialMaxSeats === "number") {
              setTrialMaxSeats(data.limits.trialMaxSeats)
            }
            setTrial({ eligible: !!data.trialEligible, endsAt: data.trialEndsAt ?? null })
            setIntroOffer(data.introOffer ?? null)
            setNewWorkspaceTrialEligible(!!data.newWorkspaceTrialEligible)
            setTrialIneligibleReason(data.trialEligible ? null : data.trialIneligibleReason ?? null)
            if (typeof data.paidTier === "boolean") setPaidTier(data.paidTier)
            setBillingWorkspace(data.billingWorkspace ?? null)
            if (typeof data.overageActive === "boolean") setOverageActiveFromServer(data.overageActive)
            setOverageBlockedReason(
              typeof data.overageBlockedReason === "string"
                ? (data.overageBlockedReason as OverageBlockedReason)
                : null,
            )
            if (typeof data.overagePrepayRequired === "boolean") {
              setOveragePrepayRequired(data.overagePrepayRequired)
            }
            setOveragePayment(
              data.overagePaymentPending
                ? { amountUsd: data.overageOutstandingUsd ?? 0, invoiceUrl: data.overageOutstandingInvoiceUrl ?? null }
                : null,
            )
          } else {
            console.warn("[billing] workspace-plan answered without a plan; plan unknown, not locking models:", data)
            setPlanLookupFailed(true)
          }
        })
        .catch((err: unknown) => {
          // Grant plans only arrive through this endpoint. Record the failure
          // so model access isn't inferred as Free from a missing answer.
          if (cancelled) return
          console.warn("[billing] workspace-plan failed; plan unknown, not locking models:", err)
          setPlanLookupFailed(true)
        }),
    ])
      .catch((err: any) => { if (!cancelled) setError(err instanceof Error ? err : new Error("Failed to load subscription")) })
      .finally(() => { if (!cancelled) { lastPlanFetchAt.current = Date.now(); setIsLoadingSubscription(false) } })
    return () => { cancelled = true }
  }, [workspaceId, store, subscriptionRefetchCounter, http])

  // Re-fetch the workspace plan whenever the app comes to the foreground
  // (native: AppState -> 'active'; web: visibilitychange/focus). Throttled to
  // at most once per 60s so rapid focus events don't hammer the endpoint.
  // `subscriptionRefetchCounter` is the existing mechanism that re-runs the
  // plan effect above — bumping it here re-uses that path without duplicating
  // the fetch logic.
  useEffect(() => {
    const THROTTLE_MS = 60_000
    return subscribeAppActivity(() => {
      if (Date.now() - lastPlanFetchAt.current >= THROTTLE_MS) {
        setSubscriptionRefetchCounter((c) => c + 1)
      }
    })
  }, [])

  useEffect(() => {
    const wallet = (store as any)?.usageWalletCollection
    if (!workspaceId || !wallet) { setIsLoadingUsageWallet(false); return }
    let cancelled = false
    setIsLoadingUsageWallet(true)
    wallet.loadAll({ workspaceId })
      .catch((err: any) => { if (!cancelled) setError(err instanceof Error ? err : new Error("Failed to load usage wallet")) })
      .finally(() => { if (!cancelled) setIsLoadingUsageWallet(false) })
    return () => { cancelled = true }
  }, [workspaceId, store, usageWalletRefetchCounter])

  // First page (offset 0). `loadPage` clears the collection on the first page,
  // so this also acts as the reset when the workspace changes or a refetch is
  // requested. Subsequent pages are appended via `loadMoreUsageEvents`.
  useEffect(() => {
    if (!loadUsageEvents || !workspaceId || !store?.usageEventCollection) { setIsLoadingUsageEvents(false); return }
    let cancelled = false
    setIsLoadingUsageEvents(true)
    setIsLoadingMoreUsageEvents(false)
    store.usageEventCollection.loadPage({ workspaceId, orderBy: "createdAt:desc" }, { limit: USAGE_EVENTS_PAGE_SIZE, offset: 0 })
      .catch((err: any) => { if (!cancelled) setError(err instanceof Error ? err : new Error("Failed to load usage events")) })
      .finally(() => { if (!cancelled) setIsLoadingUsageEvents(false) })
    return () => { cancelled = true }
  }, [loadUsageEvents, workspaceId, store, usageEventsRefetchCounter])

  const refetchSubscription = useCallback(() => setSubscriptionRefetchCounter((c) => c + 1), [])
  const refetchUsageWallet = useCallback(() => setUsageWalletRefetchCounter((c) => c + 1), [])
  const refetchUsageEvents = useCallback(() => setUsageEventsRefetchCounter((c) => c + 1), [])

  // Fetch the next page and append it. Offset is the number of this-workspace
  // rows already loaded (the server orders by createdAt desc and paginates on
  // that same ordering, so this yields the next-oldest slice with no gaps).
  const loadMoreUsageEvents = useCallback(() => {
    const coll = store?.usageEventCollection as any
    if (!workspaceId || !coll) return
    if (coll.isLoading || coll.isLoadingMore || !coll.hasMore) return
    const offset = coll.all.filter((e: any) => e.workspaceId === workspaceId).length
    setIsLoadingMoreUsageEvents(true)
    coll.loadPage({ workspaceId, orderBy: "createdAt:desc" }, { limit: USAGE_EVENTS_PAGE_SIZE, offset })
      .catch((err: any) => setError(err instanceof Error ? err : new Error("Failed to load usage events")))
      .finally(() => setIsLoadingMoreUsageEvents(false))
  }, [workspaceId, store])

  const subsLength = store?.subscriptionCollection?.all?.length ?? 0
  const realSubscription = useMemo(() => {
    if (!workspaceId || !store?.subscriptionCollection) return undefined
    try {
      return store.subscriptionCollection.all.filter((s: any) => s.workspaceId === workspaceId)[0]
    } catch { return undefined }
  }, [workspaceId, store, isLoadingSubscription, subsLength])

  // When a super-admin grant confers a paid plan but no Stripe subscription
  // exists, synthesize a subscription-shaped object so the rest of the UI
  // (which everywhere uses `subscription?.planId`, `subscription?.seats`,
  // etc.) lights up correctly. The synthetic record is clearly marked with
  // `source: 'grant'` and lacks Stripe-specific fields (no stripeCustomerId,
  // no currentPeriodEnd) so portal/checkout buttons can opt-out cleanly.
  const subscription = useMemo<any | undefined>(() => {
    if (realSubscription) return realSubscription
    if (!workspaceId) return undefined
    if (!effectivePlan || effectivePlan.source !== "grant") return undefined
    return {
      workspaceId,
      planId: effectivePlan.planId,
      status: "active",
      seats: 1,
      billingInterval: null,
      source: "grant" as const,
    }
  }, [realSubscription, workspaceId, effectivePlan])

  const walletLength = (store as any)?.usageWalletCollection?.all?.length ?? 0
  const usageWallet = useMemo(() => {
    const coll = (store as any)?.usageWalletCollection
    if (!workspaceId || !coll) return undefined
    try {
      return coll.all.find((w: any) => w.workspaceId === workspaceId)
    } catch { return undefined }
  }, [workspaceId, store, isLoadingUsageWallet, walletLength])

  // Track mutable wallet fields so downstream memos recompute when the
  // MobX model is updated in-place (same reference, new property values).
  const walletUpdatedAt = usageWallet?.updatedAt ?? 0
  const walletOverageHardLimitUsd = usageWallet?.overageHardLimitUsd
  const walletOverageEnabled = usageWallet?.overageEnabled
  const walletOverageAccumulatedUsd = usageWallet?.overageAccumulatedUsd
  const walletFiveHourUsedUsd = usageWallet?.fiveHourUsedUsd
  const walletWeeklyUsedUsd = usageWallet?.weeklyUsedUsd
  const walletFiveHourWindowStart = usageWallet?.fiveHourWindowStart
  const walletWeeklyWindowStart = usageWallet?.weeklyWindowStart

  const effectiveBalance = useMemo<EffectiveBalance | undefined>(() => {
    if (!usageWallet) return undefined
    try {
      const lastReset = usageWallet.lastDailyReset ? new Date(usageWallet.lastDailyReset).toDateString() : ''
      const needsReset = lastReset !== new Date().toDateString()
      // The daily allowance is free-tier only. When the wallet hasn't
      // reset for today yet, show the optimistic post-reset amount so
      // the UI matches what `consumeUsage` will dispense — $1 for free,
      // $0 for paid plans.
      const planId = (effectivePlan?.planId ?? '').toLowerCase()
      const isFreeTier = planId === '' || planId.startsWith('free')
      const optimisticDaily = isFreeTier ? 1 : 0
      const daily = needsReset ? optimisticDaily : (usageWallet.dailyIncludedUsd ?? 0)
      const monthly = usageWallet.monthlyIncludedUsd ?? 0
      const monthlyAllocation = usageWallet.monthlyIncludedAllocationUsd ?? 0
      const overageAccumulated = usageWallet.overageAccumulatedUsd ?? 0
      const overageEnabled = usageWallet.overageEnabled === true
      const overageHardLimit = typeof usageWallet.overageHardLimitUsd === 'number' ? usageWallet.overageHardLimitUsd : null
      // While the workspace-plan fetch hasn't resolved yet, don't claim the
      // entitlement is gone — fall back to the raw flag so the UI doesn't
      // flash a false "expired" state on load. Once resolved, the server's
      // `overageActive` is the authoritative "is on-demand usage actually on".
      const overageActive = overageActiveFromServer ?? (overageEnabled && (paidTier ?? true))
      return {
        dailyIncludedUsd: daily,
        monthlyIncludedUsd: monthly,
        monthlyIncludedAllocationUsd: monthlyAllocation,
        overageAccumulatedUsd: overageAccumulated,
        overageEnabled,
        overageActive,
        overageBlockedReason,
        overagePrepayRequired,
        paidTier: paidTier ?? overageEnabled,
        overageHardLimitUsd: overageHardLimit,
        total: daily + monthly,
      }
    } catch { return undefined }
  }, [usageWallet, effectivePlan, paidTier, overageActiveFromServer, overageBlockedReason, overagePrepayRequired, walletUpdatedAt, walletOverageHardLimitUsd, walletOverageEnabled, walletOverageAccumulatedUsd])

  // Live-derive the rolling windows so the usage bars refresh on every
  // `refetchUsageWallet()` (e.g. after each completed chat message) instead of
  // only when the workspace-plan endpoint is re-fetched. On a paid plan the
  // allowance is metered per seat on the server, so the snapshot wins outright;
  // see `resolveUsageWindows` for why merging the wallet there is wrong.
  const meteredPerSeat = useMemo(() => {
    const planId = (effectivePlan?.planId ?? "").toLowerCase()
    return paidTier === true || (planId !== "" && !planId.startsWith("free"))
  }, [paidTier, effectivePlan])

  const liveUsageWindows = useMemo<UsageWindows | undefined>(
    () => resolveUsageWindows({ wallet: usageWallet, windows: usageWindows, meteredPerSeat }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      usageWallet,
      usageWindows,
      meteredPerSeat,
      walletUpdatedAt,
      walletFiveHourUsedUsd,
      walletWeeklyUsedUsd,
      walletFiveHourWindowStart,
      walletWeeklyWindowStart,
    ],
  )

  const usageEvents = useMemo(() => {
    if (!workspaceId || !store?.usageEventCollection) return []
    try {
      return store.usageEventCollection.all
        .filter((e: any) => e.workspaceId === workspaceId)
        .sort((a: any, b: any) => b.createdAt - a.createdAt)
    } catch { return [] }
  }, [workspaceId, store, isLoadingUsageEvents, isLoadingMoreUsageEvents])

  const hasMoreUsageEvents = useMemo(() => {
    try { return !!(store as any)?.usageEventCollection?.hasMore } catch { return false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, isLoadingUsageEvents, isLoadingMoreUsageEvents])

  const usageEventsTotal = useMemo(() => {
    try { return (store as any)?.usageEventCollection?.total ?? 0 } catch { return 0 }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, isLoadingUsageEvents, isLoadingMoreUsageEvents])

  // Resolve the effective plan + source once, with the synthetic
  // subscription (if any) and the server's effective resolver as fallbacks.
  const effectivePlanId = effectivePlan?.planId ?? subscription?.planId ?? "free"
  const planSource: PlanSource =
    effectivePlan?.source ?? (realSubscription ? "subscription" : "free")

  const hasActiveSubscription = subscription?.status === 'active' || subscription?.status === 'trialing'
  // When the plan can't be resolved, don't lock: the AI proxy enforces model
  // tiers on every request, so a wrong "unlocked" costs a clear 403 while a
  // wrong "locked" strands every paying grant workspace (SHO-459 outage).
  const hasAdvancedModelAccess =
    (hasActiveSubscription && subscription?.planId !== 'basic') ||
    (planLookupFailed && !realSubscription)

  return {
    subscription,
    usageWallet,
    effectiveBalance,
    overagePayment,
    usageEvents,
    isLoadingMoreUsageEvents,
    hasMoreUsageEvents,
    usageEventsTotal,
    loadMoreUsageEvents,
    hasActiveSubscription,
    hasAdvancedModelAccess,
    planLookupFailed,
    daysRemaining: subscription?.daysRemaining,
    isLoading: isLoadingSubscription || isLoadingUsageWallet || isLoadingUsageEvents,
    error,
    refetchSubscription,
    refetchUsageWallet,
    refetchUsageEvents,
    effectivePlanId,
    planSource,
    usageWindows: liveUsageWindows,
    shogoCredit,
    promoCredit: shogoCredit,
    chatAttachmentBytes: chatAttachmentBytes ?? null,
    trialEligible: trial.eligible,
    introOffer,
    newWorkspaceTrialEligible,
    trialIneligibleReason,
    trialEndsAt: trial.endsAt,
    trialMaxSeats,
    billingWorkspace,
  }
}

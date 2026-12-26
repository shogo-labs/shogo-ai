// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Billing Service — USD usage wallet + Stripe metered overage.
 *
 * The product sells flat per-seat plans modeled on Cursor.com:
 *   - Basic    $8/mo ($78/yr) single user, $10 of usage included
 *   - Pro      $20/seat/mo legacy, $20 of usage included per seat
 *   - Business $16/seat/mo ($156/yr), $20 of usage included per seat
 * A Business seat still on the pre-v2.5.0 $40 price keeps its $40 allowance
 * until its next renewal moves it (`getPlanAllowance` in `usage-plans.ts`).
 * Every action charges `provider_raw_cost * MARKUP_MULTIPLIER` (1.20).
 * Deduction order: daily included -> monthly included -> overage.
 *
 * Overage is opt-in per workspace. When enabled, marked-up USD beyond
 * monthly included accrues to `overageAccumulatedUsd` and is reported to
 * a Stripe metered subscription item (created lazily on the first overage
 * event). It is invoiced at period end by Stripe.
 */

import { prisma, Prisma, SubscriptionStatus, BillingInterval } from '../lib/prisma';
import { notifyOverageCharged, evaluateUsageAlerts } from './billing-alerts.service';
import { sendDuplicateSubscriptionRefundEmail } from './email.service';
import { getFrontendUrl } from '../lib/cloud-urls';
import {
  LIVE_SUBSCRIPTION_STATUSES,
  LIVE_DB_SUBSCRIPTION_STATUSES,
  isLiveSubscriptionStatus,
  normalizeSubscriptionStatus,
} from '../config/subscription-statuses';
import {
  FREE_DAILY_INCLUDED_USD,
  PLAN_INCLUDED_USD,
  PLAN_RANK,
  FIVE_HOUR_MS,
  SEVEN_DAY_MS,
  comparePlanRank,
  getAlwaysOnAllowance,
  getDailyIncludedForPlan,
  getGrantAllowance,
  getMonthlyIncludedForPlan,
  getMonthlyIncludedForPlanAndPrice,
  getPlanAllowance,
  getWindowLimitsForPlan,
  normalizePlanId,
  TRIAL_MAX_SEATS,
  type WindowLimits,
} from '../config/usage-plans';
import { getOveragePriceConfig } from '../config/stripe-prices';
import type { BilledUsageActionType } from '../config/usage-action-types';
import { RAW_REGION_ID, PRIMARY_REGION, getPeer } from '../lib/region';
import { callPeerInternal } from '../lib/region-peer-proxy';
import {
  overageBlockedReasonMessage,
  usageLimitErrorPayload,
  type BalanceCheck,
  type OverageBlockedReason,
  type UsageBlockReason,
} from './usage-limits';
import { getBillingWorkspaceTrustHold, SIGNUP_TRUST_MESSAGES } from '../lib/signup-trust';
import { recordLocalUsage } from './billing-local';
import { invalidateAnalyticsCache } from '../lib/analytics-cache';
import { invalidateAgentReplyCapacity } from './agent-reply-capacity';
import {
  availableShogoCredit,
  ensureShogoCreditModelData,
  isShogoCreditModel,
  resolveShogoCreditSource,
  spendShogoCredit,
  type ShogoCreditSource,
} from './shogo-credit.service';
export { usageLimitErrorPayload, overageBlockedReasonMessage, type BalanceCheck, type UsageBlockReason, type OverageBlockedReason };
const isLocalMode = process.env.SHOGO_LOCAL_MODE === 'true'

/**
 * Local mode read at call time, for decisions that must follow the env as it
 * is *now* rather than as it was at import. `isLocalMode` above caches the
 * import-time value, which is right for the process-lifetime gates but wrong
 * for anything a test flips mid-run: `mail.integration.test.ts` boots with
 * `SHOGO_LOCAL_MODE=true` and then deletes it to exercise the cloud gating,
 * and a cached `true` made `getPlanStamp` answer "desktop" there (SHO-508).
 */
function localModeNow(): boolean {
  return process.env.SHOGO_LOCAL_MODE === 'true'
}

/**
 * USD source a usage event was charged against. Mirrors the DB enum.
 * `window` = charged against a rolling usage window (the time-gated
 * "unlimited" path); `overage` = beyond the window, metered to Stripe.
 * `daily`/`monthly` are retained for legacy events and local mode.
 * `refused` = the provider already charged us but the debit was refused, so
 * the row carries the real cost with `billedUsd: 0` (SHO-599).
 */
export type UsageSource = 'daily' | 'monthly' | 'overage' | 'window' | 'promo' | 'refused'

/**
 * The spend the usage gate admits on: any window room at or above this much.
 * `checkUsageBalance` and the debit's "a window is exhausted" branch must agree
 * on it, or a call the gate admits is refused — and a refused debit never moves
 * the window counters, so the next call is admitted and refused again forever
 * (SHO-599).
 */
const USAGE_GATE_MINIMUM_USD = 0.001

/** Identifies which rolling window gated a request. */
export type UsageWindowKind = 'five_hour' | 'weekly'

/**
 * Get subscription for a workspace
 */
export async function getSubscription(workspaceId: string) {
  return prisma.subscription.findFirst({
    where: { workspaceId },
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Get all subscriptions for a workspace
 */
export async function getSubscriptions(workspaceId: string) {
  return prisma.subscription.findMany({
    where: { workspaceId },
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Resolve the workspace whose billing primitives (subscription, usage wallet,
 * grants, seats) actually govern `workspaceId`.
 *
 * Three cases beyond the workspace itself:
 *
 * 1. **Child workspace** (`parentWorkspaceId` set): pools the parent's plan,
 *    wallet and seats — it has no subscription/wallet of its own.
 *
 * 2. **Desktop-hosted workspace** (`hostInstanceId` set, SHO-285): the
 *    workspace's compute runs on a paired desktop. The desktop registers as an
 *    `Instance` whose `workspaceId` is the owner's cloud workspace (which
 *    carries the actual subscription or grant). Without this branch a hosted
 *    workspace always resolves to Free even when the host desktop has a paid
 *    entitlement, locking every non-economy model for mobile users.
 *    Safety guard: we only follow the hop when the instance's `userId` is a
 *    member of the hosted workspace AND a current owner or billing admin of
 *    the paying workspace (SEC-29), so an unpaired or reassigned machine, a
 *    plain member, or an ex-member cannot lend that plan and wallet out.
 *
 * 3. **Personal workspace** (`kind: 'personal'`): never a billing entity of
 *    its own. Every account has exactly one paid-or-free Team workspace and a
 *    Personal one beside it (`auth.ts` sign-up), and the plan, seats and usage
 *    wallet belong to the Team. Personal therefore always bills to the owner's
 *    Team workspace, so an upgrade started from either space lands on the Team
 *    and both show the same plan. Before this, a buyer who paid from Personal
 *    saw Free in their Team workspace (the one holding their projects), hit the
 *    cap and started a second checkout — two of the three India ₹99 buyers did
 *    exactly that in Dec 2026.
 *
 * Hierarchy is intentionally a single level (never recurse): only
 * Business/Enterprise workspaces may have children, and a hosted workspace
 * always lives under a cloud workspace that has a subscription/grant directly.
 */
export async function resolveBillingWorkspaceId(workspaceId: string): Promise<string> {
  if (isLocalMode) return workspaceId
  if (workspaceId === SYSTEM_WORKSPACE_ID) return workspaceId
  const ws = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { parentWorkspaceId: true, hostInstanceId: true, kind: true, personalOwnerId: true },
  });
  if (!ws) return workspaceId;

  // Case 1: child workspace pools the parent.
  if (ws.parentWorkspaceId) return ws.parentWorkspaceId;

  // Case 2: desktop-hosted workspace — inherit the host desktop's entitlement.
  if (ws.hostInstanceId) {
    const instance = await prisma.instance.findUnique({
      where: { id: ws.hostInstanceId },
      select: { workspaceId: true, userId: true },
    });
    // Only lend the host's plan when the instance owner is a member of the
    // hosted workspace, and when the host workspace differs from the workspace
    // itself (guards against trivial self-references).
    if (
      instance?.userId &&
      instance.workspaceId !== workspaceId
    ) {
      const membership = await prisma.member.findFirst({
        where: { workspaceId, userId: instance.userId, projectId: null },
        select: { id: true },
      });
      // SEC-29: being a member of the hosted workspace is not enough. The plan
      // and wallet being lent belong to the paying workspace, so its holder
      // must still be an owner or billing admin there; a plain member, or
      // someone since removed, cannot hand them to outside workspaces.
      if (membership) {
        const payer = await prisma.member.findFirst({
          where: { workspaceId: instance.workspaceId, userId: instance.userId, projectId: null },
          select: { role: true, isBillingAdmin: true },
        });
        if (payer && (payer.role === 'owner' || payer.isBillingAdmin)) return instance.workspaceId;
      }
    }
  }

  // Case 3: a Personal workspace is never billable — it uses the owner's Team
  // workspace, which is the one plan an account has.
  if (ws.kind === 'personal') {
    const teamId = await ownerTeamWorkspaceId(workspaceId, ws.personalOwnerId ?? null)
    if (teamId) {
      return (await personalSubscriptionStillBilling(workspaceId, teamId)) ? workspaceId : teamId
    }
  }

  return workspaceId;
}

const OWNER_TEAM_TTL_MS = 5 * 60_000
const ownerTeamCache = new Map<string, { teamId: string | null; expiresAt: number }>()

/** Test seam: drop the memoised Personal→Team lookups. */
export function clearOwnerTeamCache() {
  ownerTeamCache.clear()
}

/**
 * The Team workspace that holds `personalWorkspaceId`'s billing: the owner's
 * first top-level owned team, the same workspace `resolveShogoCreditSource`
 * lends sign-up credit from and that the free-workspace limit lets an account
 * have exactly one of. Memoised because the pair only changes when someone
 * creates or transfers a workspace.
 */
async function ownerTeamWorkspaceId(
  personalWorkspaceId: string,
  personalOwnerId: string | null,
): Promise<string | null> {
  const cached = ownerTeamCache.get(personalWorkspaceId)
  if (cached && cached.expiresAt > Date.now()) return cached.teamId

  const ownerId = personalOwnerId ?? (await prisma.member.findFirst({
    where: { workspaceId: personalWorkspaceId, role: 'owner', projectId: null },
    select: { userId: true },
    orderBy: { createdAt: 'asc' },
  }))?.userId ?? null

  const owned = ownerId
    ? await prisma.member.findFirst({
        where: {
          userId: ownerId,
          role: 'owner',
          projectId: null,
          workspace: { kind: 'team', parentWorkspaceId: null },
        },
        select: { workspaceId: true },
        orderBy: { createdAt: 'asc' },
      })
    : null

  let teamId = owned?.workspaceId && owned.workspaceId !== personalWorkspaceId ? owned.workspaceId : null

  // A desktop-hosted Team workspace bills to its host (case 2), so it is not a
  // billing source and must not be followed here: when it is the account's only
  // team, Personal and hosted would point at each other forever. Desktop users
  // keep the SHO-689 shape — the hosted workspace bills to its cloud workspace,
  // Personal or not.
  if (teamId) {
    const team = await prisma.workspace.findUnique({
      where: { id: teamId },
      select: { hostInstanceId: true },
    })
    if (team?.hostInstanceId) teamId = null
  }

  ownerTeamCache.set(personalWorkspaceId, { teamId, expiresAt: Date.now() + OWNER_TEAM_TTL_MS })
  return teamId
}

/**
 * True while a subscription bought *before* Personal stopped being billable
 * still sits on the Personal workspace and the Team has no plan of its own.
 *
 * Transitional: `scripts/backfill-personal-subscriptions.ts` moves those rows
 * to the Team, after which this returns false for everyone. Until then it keeps
 * those buyers served instead of leaving them charged for a plan nothing reads.
 */
async function personalSubscriptionStillBilling(personalWorkspaceId: string, teamId: string): Promise<boolean> {
  const live = await prisma.subscription.findMany({
    where: {
      workspaceId: { in: [personalWorkspaceId, teamId] },
      status: { in: LIVE_DB_SUBSCRIPTION_STATUSES },
    },
    select: { workspaceId: true },
  })
  const onPersonal = live.some((s) => s.workspaceId === personalWorkspaceId)
  const onTeam = live.some((s) => s.workspaceId === teamId)
  return onPersonal && !onTeam
}

/** The reads `resolveShogoCreditSource` needs live in `shogo-credit.service`. */

/**
 * Get USD usage wallet for a workspace. Child workspaces resolve to the
 * parent's wallet (pooled billing).
 */
export async function getUsageWallet(workspaceId: string) {
  const billingWorkspaceId = await resolveBillingWorkspaceId(workspaceId);
  return prisma.usageWallet.findUnique({
    where: { workspaceId: billingWorkspaceId },
  });
}

/**
 * Sum the active super-admin-managed credit grants for a workspace.
 * "Active" means `startsAt <= now AND (expiresAt IS NULL OR expiresAt > now)`.
 * Multiple grants are summed so an admin can stack (e.g. a base 5 free
 * seats grant plus a one-off $500 promo).
 *
 * `planId` is the *highest* tier among any active grants that declared
 * one (via `comparePlanRank`). It's the plan the workspace should be
 * treated as on when there is no active paid subscription; the caller
 * is responsible for skipping it when a paid sub exists. `null` when
 * no grant has a planId — preserving the legacy "additive credit only"
 * semantics for callers that don't care about plan upgrades.
 */
export async function getActiveGrantsForWorkspace(
  workspaceId: string,
  now: Date = new Date(),
): Promise<{
  freeSeats: number
  monthlyIncludedUsd: number
  planId: string | null
  rowCount: number
}> {
  const rows = await prisma.workspaceGrant.findMany({
    where: {
      workspaceId,
      startsAt: { lte: now },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    select: { freeSeats: true, monthlyIncludedUsd: true, planId: true },
  })
  let freeSeats = 0
  let monthlyIncludedUsd = 0
  let planId: string | null = null
  for (const r of rows) {
    freeSeats += r.freeSeats
    monthlyIncludedUsd += r.monthlyIncludedUsd
    if (r.planId && comparePlanRank(r.planId, planId) > 0) {
      planId = r.planId
    }
  }
  return { freeSeats, monthlyIncludedUsd, planId, rowCount: rows.length }
}

/**
 * The plan a workspace is on, plus whether the *install itself* is uncapped.
 *
 * `planId` is `null` only on desktop (`SHOGO_LOCAL_MODE`) with no linked cloud
 * plan to report — "we don't know", which is not the same as `'free'` and must
 * never be stamped as one (SHO-508). Keyed like `PLAN_RANK`, so
 * `free|basic|pro|business|enterprise` in cloud mode.
 */
export interface PlanStamp {
  planId: keyof typeof PLAN_RANK | null
  /**
   * Desktop has no plan limits at all (channel rule, SHO-43): every gate next
   * to this one (`hasPaidSubscription`, `hasAdvancedModelAccess`,
   * `canPublishSubdomain`, ...) already short-circuits on `isLocalMode`. This
   * flag is how a caller that only needs the *plan id* can still tell
   * "unlimited desktop" from "free workspace".
   */
  desktopUnlimited: boolean
}

/**
 * Resolve the plan a workspace is on, as one value, for everything that shows
 * it to a user or an agent.
 *
 * In cloud mode: the highest tier from the active paid subscription (if any)
 * and active grants, normalized via `normalizePlanId`. A paid subscription
 * always wins over a grant's `planId` (the subscription is what Stripe is
 * actually billing); the grant only meaningfully upgrades workspaces without a
 * paid sub.
 *
 * On desktop: there is no `Subscription` row and no grant, so the local rows
 * can only ever answer `free` — which is a lie when the install is signed into
 * a paid Shogo Cloud account, and the lie is what made agents refuse working
 * features (`lib/stamp-workspace-plan.ts` stamped it into the system prompt,
 * SHO-508). The linked cloud workspace is the only source of truth, so this
 * reads that instead. Not linked, or the cloud knows no plan: `planId: null`
 * with `desktopUnlimited: true`.
 */
export async function getPlanStamp(
  workspaceId: string,
  now: Date = new Date(),
): Promise<PlanStamp> {
  if (localModeNow()) {
    const { getLinkedCloudPlanId } = await import('../lib/linked-cloud-plan')
    return { planId: await getLinkedCloudPlanId(), desktopUnlimited: true }
  }
  // Child workspaces pool the parent's plan tier.
  const billingWorkspaceId = await resolveBillingWorkspaceId(workspaceId)
  const sub = await prisma.subscription.findFirst({
    where: { workspaceId: billingWorkspaceId, status: { in: ['active', 'trialing'] } },
    select: { planId: true },
  })
  if (sub) {
    return { planId: normalizePlanId(sub.planId) ?? 'free', desktopUnlimited: false }
  }
  const grant = await getActiveGrantsForWorkspace(billingWorkspaceId, now)
  return { planId: normalizePlanId(grant.planId) ?? 'free', desktopUnlimited: false }
}

/**
 * Resolve the "effective" plan id for a workspace. Same resolution as
 * `getPlanStamp`, flattened to a `PLAN_RANK` key for the gates that compare
 * ranks: on desktop the linked cloud plan, falling back to `'free'` only
 * because this signature has no way to say "unknown". Callers that must not
 * mistake desktop for free (anything that stamps the plan into a prompt) use
 * `getPlanStamp` instead.
 */
export async function getEffectivePlanId(
  workspaceId: string,
  now: Date = new Date(),
): Promise<keyof typeof PLAN_RANK> {
  const stamp = await getPlanStamp(workspaceId, now)
  return stamp.planId ?? 'free'
}

/**
 * Allocate free-tier wallet for a new workspace (daily included, no monthly).
 * If active super-admin grants exist for the workspace, their summed
 * `monthlyIncludedUsd` seeds the wallet on day one.
 *
 * Overage is explicitly disabled for free wallets. The schema default for
 * `overageEnabled` is `true` (so paid plans created via `allocateMonthlyIncluded`
 * / `applyGrantMonthlyAllocation` keep working past included usage), but free
 * accounts have no payment method on file, so any spend beyond their rolling
 * window would be uncollectable loss. The window is the gate for free tier;
 * once it's exhausted the request is refused rather than billed to overage.
 */
export async function allocateFreeWallet(workspaceId: string) {
  const routed = await routeWalletProvision(workspaceId, { op: 'allocateFreeWallet' })
  if (routed.handled) return routed.wallet
  return allocateFreeWalletLocal(workspaceId)
}

export async function allocateFreeWalletLocal(workspaceId: string) {
  const now = new Date();

  // Child workspaces never get their own wallet — they pool the parent's.
  // Resolve here so any caller (lazy allocation, checkout) is pooling-safe.
  workspaceId = await resolveBillingWorkspaceId(workspaceId);

  const existing = await prisma.usageWallet.findUnique({
    where: { workspaceId },
  });
  if (existing) return existing;

  const grant = await getActiveGrantsForWorkspace(workspaceId, now)

  // A workspace can reach here with an active *paid* grant (e.g. a redeemed
  // license key) if this is the first wallet-touching call in this region
  // and it races ahead of the post-redemption `applyGrantMonthlyAllocation`
  // call (or that call landed in a different home region — see
  // `routeWalletProvision`). Provisioning a free-tier wallet in that case
  // would strand the workspace on free limits — sometimes permanently, since
  // the monthly refill cron skips wallets whose `lastMonthlyReset` already
  // falls in the current month. Delegate to the grant-aware path instead so
  // the very first wallet ever created here is already shaped correctly
  // (incident 2026-08-06).
  const grantPlan = normalizePlanId(grant.planId)
  if (grantPlan && PLAN_RANK[grantPlan] >= PLAN_RANK.basic) {
    return applyGrantMonthlyAllocationLocal(workspaceId, now)
  }

  const monthlyIncludedUsd = PLAN_INCLUDED_USD.free + grant.monthlyIncludedUsd

  return prisma.usageWallet.create({
    data: {
      workspaceId,
      monthlyIncludedUsd,
      monthlyIncludedAllocationUsd: monthlyIncludedUsd,
      dailyIncludedUsd: FREE_DAILY_INCLUDED_USD,
      anniversaryDay: now.getDate(),
      lastDailyReset: now,
      lastMonthlyReset: now,
      overageEnabled: false,
    },
  });
}

/**
 * Sentinel workspace id embedded in the API server's own internal AI-proxy
 * token (see `lib/internal-proxy-config.ts`). Server-initiated LLM surfaces
 * (analytics digest, title generation) route through the metered proxy and
 * attribute their non-billable usage to this workspace.
 *
 * Historically this had no `Workspace` row, so the proxy had to be careful to
 * skip every workspace-FK'd write for it. That is fragile: a single missed tag
 * surfaces as `Foreign key constraint violated on ... credit_ledgers_workspaceId_fkey`
 * (the legacy constraint name for `usage_wallets.workspaceId`), and internal
 * cost-tracking `usage_events` were silently dropped. Ensuring a real row makes
 * the sentinel FK-valid everywhere.
 */
export const SYSTEM_WORKSPACE_ID = 'system'

let systemWorkspaceEnsured: Promise<void> | null = null

/**
 * Idempotently ensure the `system` sentinel Workspace row exists so internal
 * usage recording (and any wallet allocation that races the internal tag) does
 * not hit a foreign-key violation. Memoized after the first success; resets on
 * failure so a transient error can be retried. No-op in local/SQLite mode.
 */
export async function ensureSystemWorkspace(): Promise<void> {
  if (isLocalMode) return
  if (systemWorkspaceEnsured) return systemWorkspaceEnsured
  systemWorkspaceEnsured = (async () => {
    try {
      await prisma.workspace.upsert({
        where: { id: SYSTEM_WORKSPACE_ID },
        update: {},
        create: {
          id: SYSTEM_WORKSPACE_ID,
          name: 'System (internal)',
          slug: SYSTEM_WORKSPACE_ID,
        },
      })
    } catch (err) {
      console.warn('[billing] Failed to ensure system workspace row:', (err as any)?.message ?? err)
      systemWorkspaceEnsured = null
    }
  })()
  return systemWorkspaceEnsured
}

/**
 * Overage hard cap applied to paid plans conferred purely by a
 * `WorkspaceGrant` (license key redemption, admin comp) with no active
 * Stripe subscription backing them. There is no payment method on file
 * for these workspaces — `chargeOverageBlocks` requires an active
 * subscription's `stripeCustomerId` and silently defers otherwise (see
 * that function) — so leaving `overageHardLimitUsd` uncapped lets a
 * grant-only workspace run unbounded, uncollectable compute cost past
 * its included window. Real paying subscribers (`allocateMonthlyIncluded`,
 * driven by the Stripe webhook) are unaffected and stay uncapped by
 * default, same as before.
 *
 * $5 is a small buffer past the window (matches roughly one Pro 5-hour
 * window's worth of headroom) so a grant recipient isn't hard-blocked the
 * instant their window fills, while capping worst-case exposure per
 * grant-only workspace. Tune operationally if needed.
 */
export const GRANT_ONLY_OVERAGE_HARD_LIMIT_USD = 5

/**
 * Refill a workspace's wallet from its active super-admin grants. Used by
 * the monthly-refill cron and by `consumeUsage` as a safety net for free
 * workspaces that wouldn't otherwise receive a Stripe invoice. Paid
 * workspaces normally pick up grants via `allocateMonthlyIncluded` on the
 * Stripe webhook; this function is intentionally idempotent and safe to
 * call repeatedly.
 *
 * Behavior:
 * - Resolves the wallet's plan tier from the highest active grant
 *   `planId` (falling back to `free`), then computes monthly USD as
 *   `getMonthlyIncludedForPlan(plan, max(1, freeSeats)) +
 *   grant.monthlyIncludedUsd`. For grants with no `planId` this reduces
 *   to `PLAN_INCLUDED_USD.free + grant.monthlyIncludedUsd` — the legacy
 *   behavior.
 * - Resets `dailyUsedThisMonthUsd`, `overageAccumulatedUsd`,
 *   `overageBilledUsd` so the new period starts clean.
 * - Advances `lastMonthlyReset` to `now`. When a grant confers a paid
 *   plan we also turn `overageEnabled` on so trust-first overage applies
 *   the same as for paid Stripe plans — but capped at
 *   `GRANT_ONLY_OVERAGE_HARD_LIMIT_USD` unless the workspace also has an
 *   active paid Stripe subscription (which has a real payment method and
 *   is left uncapped, matching `allocateMonthlyIncluded`).
 */
export async function applyGrantMonthlyAllocation(
  workspaceId: string,
  now: Date = new Date(),
) {
  const routed = await routeWalletProvision(workspaceId, { op: 'applyGrantMonthlyAllocation' })
  if (routed.handled) return routed.wallet
  return applyGrantMonthlyAllocationLocal(workspaceId, now)
}

export async function applyGrantMonthlyAllocationLocal(
  workspaceId: string,
  now: Date = new Date(),
) {
  const [grant, activeSub] = await Promise.all([
    getActiveGrantsForWorkspace(workspaceId, now),
    prisma.subscription.findFirst({
      where: { workspaceId, status: { in: ['active', 'trialing'] } },
      select: { id: true },
    }),
  ])
  const plan = normalizePlanId(grant.planId) ?? 'free'
  // Grant-conferred seats count toward the plan's per-seat included USD.
  // Free seats default to 1 so a plan-only grant still allocates at
  // least one seat's worth of USD.
  const grantSeats = Math.max(1, grant.freeSeats || 0)
  const monthlyIncludedUsd =
    getMonthlyIncludedForPlan(plan, grantSeats) + grant.monthlyIncludedUsd
  // Trust-first overage matches the paid-plan path only for grants that
  // actually confer a paid tier. Pure additive credit grants on free
  // workspaces stay on the prior `overageEnabled` value (handled below).
  const isPaidGrant = PLAN_RANK[plan] >= PLAN_RANK.basic
  // No Stripe subscription backing this grant -> no payment method on
  // file -> cap overage instead of leaving it open-ended.
  const grantOnlyOverageCap = isPaidGrant && !activeSub ? GRANT_ONLY_OVERAGE_HARD_LIMIT_USD : null

  return prisma.usageWallet.upsert({
    where: { workspaceId },
    create: {
      workspaceId,
      monthlyIncludedUsd,
      monthlyIncludedAllocationUsd: monthlyIncludedUsd,
      dailyIncludedUsd: getDailyIncludedForPlan(plan),
      anniversaryDay: now.getDate(),
      lastDailyReset: now,
      lastMonthlyReset: now,
      overageEnabled: isPaidGrant,
      overageHardLimitUsd: grantOnlyOverageCap,
    },
    update: {
      monthlyIncludedUsd,
      monthlyIncludedAllocationUsd: monthlyIncludedUsd,
      dailyUsedThisMonthUsd: 0,
      overageAccumulatedUsd: 0,
      overageBilledUsd: 0,
      lastMonthlyReset: now,
      ...(isPaidGrant ? { overageEnabled: true } : {}),
      // Only touch the hard limit for the grant-only case; leave it alone
      // when a real subscription is present so an admin's manual
      // `setUsageBasedPricing` override isn't clobbered here.
      ...(isPaidGrant && !activeSub ? { overageHardLimitUsd: grantOnlyOverageCap } : {}),
    },
  })
}


/**
 * Paid-trust overage ladder. A block is both the invoice size and the most
 * unpaid overage a workspace can carry: once `overageBlockUsd` of overage is
 * unbilled, it is invoiced and further overage pauses until that invoice is
 * paid. Trust only grows with *paid* blocks (lifetime, never reset):
 *
 *   paid blocks 0–3 → $25, 4 → $100, 5 → $200, 6 → $300, 7 → $400, 8+ → $500
 */
export const OVERAGE_STARTER_BLOCK_USD = 25
export const OVERAGE_STARTER_BLOCKS = 4
export const OVERAGE_BLOCK_STEP_USD = 100
export const OVERAGE_BLOCK_MAX_USD = 500

/**
 * Stripe's minimum chargeable amount. A cap/final invoice below this is not
 * worth a Stripe call — the remainder keeps carrying forward instead.
 */
export const OVERAGE_MIN_INVOICE_USD = 0.5

/**
 * Why an overage invoice is being raised:
 *   `block`  — a full block of unbilled overage (the normal path).
 *   `cap`    — the spend cap was reached, so invoice whatever is unbilled
 *              (up to one block) instead of carrying it forward forever.
 *   `final`  — the subscription ended, so invoice the sub-block remainder.
 *   `prepay` — the workspace's very first block, billed before it is used
 *              (SHO-694 §E). Nothing has accrued yet; the invoice is the
 *              credit the next dollars of overage spend.
 */
export type OverageChargeReason = 'block' | 'cap' | 'final' | 'prepay'

export function overageBlockUsd(paidBlocks: number): number {
  const paid = Math.max(0, Math.floor(paidBlocks || 0))
  if (paid < OVERAGE_STARTER_BLOCKS) return OVERAGE_STARTER_BLOCK_USD
  return Math.min(OVERAGE_BLOCK_MAX_USD, OVERAGE_BLOCK_STEP_USD * (paid - OVERAGE_STARTER_BLOCKS + 1))
}

function toCents(usd: number): number {
  return Math.round(usd * 100)
}

/** Wallet fields the prepay decision reads. */
interface OveragePrepayWallet {
  overagePaidBlocks: number
  overageHardLimitUsd: number | null
  overageAccumulatedUsd: number
  overageBilledUsd: number
}

/**
 * Whether the workspace's first overage block is still prepaid (SHO-694 §E).
 *
 * `applies` is false once any block has been paid (`overagePaidBlocks > 0`) or
 * while prepaid credit is left over (`overageBilledUsd > overageAccumulatedUsd`,
 * i.e. billed ahead of use) — raising a second invoice for money already on
 * account is the whole thing this avoids.
 *
 * `amountUsd` is the remaining spend-cap room when that is below one block, and
 * `null` when there is nothing billable at all (cap at or near zero), in which
 * case the cap — not a prepay — is the stop.
 */
function overagePrepay(
  wallet: OveragePrepayWallet,
  cardBacked: boolean,
): { applies: boolean; amountUsd: number | null } {
  // Grant-only overage (no subscription, no card) is post-paid and capped, as
  // before §E: there is nothing to charge in advance.
  if (!cardBacked) return { applies: false, amountUsd: null }
  if (wallet.overagePaidBlocks > 0) return { applies: false, amountUsd: null }
  if (toCents(wallet.overageBilledUsd) > toCents(wallet.overageAccumulatedUsd)) {
    return { applies: false, amountUsd: null }
  }
  const blockUsd = overageBlockUsd(0)
  const capRoom = wallet.overageHardLimitUsd == null
    ? Number.POSITIVE_INFINITY
    : Math.max(0, wallet.overageHardLimitUsd - wallet.overageAccumulatedUsd)
  const amountUsd = Math.floor(Math.min(blockUsd, capRoom) * 100) / 100
  return { applies: true, amountUsd: amountUsd >= OVERAGE_MIN_INVOICE_USD ? amountUsd : null }
}

/**
 * Overage bookkeeping carried into a new period. Whatever was accumulated but
 * not yet invoiced rolls forward instead of being forgiven, and — since the
 * first block is prepaid (SHO-694 §E) — the reverse gap (billed ahead of use)
 * rolls forward as credit. Dropping it would wipe a prepaid $25 block at every
 * renewal and charge the customer for it twice.
 */
function carryOverageIntoNewPeriod(wallet: { overageAccumulatedUsd: number; overageBilledUsd: number }) {
  const net = wallet.overageAccumulatedUsd - wallet.overageBilledUsd
  return {
    overageAccumulatedUsd: Math.max(0, net),
    overageBilledUsd: Math.max(0, -net),
  }
}

/**
 * Allocate the monthly included USD for a subscription plan and seat count.
 * `seats` is the number of *paying* seats on the Stripe subscription
 * (Pro/Business are per-seat plans; Basic is always 1). Starts a new overage
 * period, carrying any not-yet-invoiced overage forward.
 *
 * Super-admin grants stack on top: free-seat counts contribute their
 * per-seat plan-included USD (Pro/Business only) and the grant's flat
 * `monthlyIncludedUsd` is added on top.
 */
export async function allocateMonthlyIncluded(
  workspaceId: string,
  planId: string,
  seats: number = 1,
  stripePriceId?: string | null,
) {
  const routed = await routeWalletProvision(workspaceId, {
    op: 'allocateMonthlyIncluded',
    planId,
    seats,
    stripePriceId,
  })
  if (routed.handled) return routed.wallet
  return allocateMonthlyIncludedLocal(workspaceId, planId, seats, stripePriceId)
}

export async function allocateMonthlyIncludedLocal(
  workspaceId: string,
  planId: string,
  seats: number = 1,
  stripePriceId?: string | null,
) {
  const now = new Date();
  const [grant, existing] = await Promise.all([
    getActiveGrantsForWorkspace(workspaceId, now),
    prisma.usageWallet.findUnique({
      where: { workspaceId },
      select: { overageHardLimitUsd: true, overageAccumulatedUsd: true, overageBilledUsd: true },
    }),
  ])
  // Allowances follow the price. Callers that know the price pass it; the rest
  // (grant refills, seat syncs, the AI proxy) read it off the subscription row
  // so no path can accidentally hand a legacy Business seat the smaller
  // allowance. `undefined` means "look it up"; an explicit `null` is honoured.
  const priceId = stripePriceId === undefined
    ? (await prisma.subscription.findFirst({
        where: { workspaceId, status: { in: ['active', 'trialing'] } },
        select: { stripePriceId: true },
      }))?.stripePriceId ?? null
    : stripePriceId
  // Free seats from a grant get the same per-seat plan included USD.
  const totalSeats = Math.max(1, Math.floor(seats || 1)) + grant.freeSeats
  const monthlyIncludedUsd =
    getMonthlyIncludedForPlanAndPrice(planId, totalSeats, priceId) + grant.monthlyIncludedUsd;

  return prisma.usageWallet.upsert({
    where: { workspaceId },
    create: {
      workspaceId,
      monthlyIncludedUsd,
      monthlyIncludedAllocationUsd: monthlyIncludedUsd,
      dailyIncludedUsd: getDailyIncludedForPlan(planId),
      anniversaryDay: now.getDate(),
      lastDailyReset: now,
      lastMonthlyReset: now,
      // Trust-first: paid plans default to overage on. The hard cap is
      // optional and still respected.
      overageEnabled: true,
    },
    update: {
      monthlyIncludedUsd,
      monthlyIncludedAllocationUsd: monthlyIncludedUsd,
      ...(existing
        ? carryOverageIntoNewPeriod(existing)
        : { overageAccumulatedUsd: 0, overageBilledUsd: 0 }),
      // Clear the proactive-alert dedupe ledger so threshold notifications
      // (approaching included / spend cap) can fire again next period. An
      // empty object resets it cleanly under both PG (Json) and SQLite (TEXT).
      alertsSentThisPeriod: {},
      // Re-enable trust-first on plan refresh so anyone who got a `false`
      // from the legacy default before the migration starts the next period
      // billed correctly.
      overageEnabled: true,
      // A workspace that reached a paid plan via a grant/license key carries
      // the grant-only overage cap (no card on file). Now that a real
      // subscription is backing it, release that cap — but only when it is
      // exactly the value we auto-applied, so a deliberate customer/admin
      // spend limit is preserved.
      ...(existing?.overageHardLimitUsd === GRANT_ONLY_OVERAGE_HARD_LIMIT_USD
        ? { overageHardLimitUsd: null }
        : {}),
      lastMonthlyReset: now,
    },
  });
}

/**
 * Check if workspace has an active paid plan (pro, business, enterprise).
 * Either an active Stripe subscription or a super-admin `WorkspaceGrant`
 * with a `planId` qualifies — grants are first-class plan upgrades, not
 * just additive credits. Free users have neither.
 *
 * In local mode we treat all workspaces as paid so devs can use any model.
 */
export async function hasPaidSubscription(workspaceId: string): Promise<boolean> {
  if (isLocalMode) return true
  const plan = await getEffectivePlanId(workspaceId)
  return PLAN_RANK[plan] >= PLAN_RANK.basic
}

/**
 * Check if workspace has a plan that grants access to advanced (non-economy) models.
 * Returns true for Pro, Business, Enterprise (whether granted via a paid
 * subscription or via a super-admin grant's `planId`). Returns false for
 * Basic and free.
 * In local mode returns true so all features are accessible during development.
 */
export async function hasAdvancedModelAccess(workspaceId: string): Promise<boolean> {
  if (isLocalMode) return true
  const plan = await getEffectivePlanId(workspaceId)
  return PLAN_RANK[plan] >= PLAN_RANK.pro
}

/**
 * Check if workspace may publish to a subdomain (`{subdomain}.shogo.one`).
 * Gated to Pro, Business, Enterprise (via paid subscription or a super-admin
 * grant's `planId`). Returns false for Basic and free.
 * In local mode returns true so publishing works during development.
 */
export async function canPublishSubdomain(workspaceId: string): Promise<boolean> {
  if (isLocalMode) return true
  const plan = await getEffectivePlanId(workspaceId)
  return PLAN_RANK[plan] >= PLAN_RANK.pro
}

/**
 * Check if a workspace may ship a native app to the App Store / Google Play.
 *
 * Paid plans only (Russell, 2026-11-06): Free is refused with an upgrade
 * message. The reason is the same one `canPublishSubdomain` has — a build on
 * Shogo's Expo account costs real money and cannot be reclaimed — but the floor
 * is `basic`, not `pro`.
 *
 * Local mode is unlimited (channel rule, SHO-43), and `byok` is not gated at all
 * because the user pays Expo themselves; `release.service` only calls this in
 * `cloud` and `relay`.
 */
export async function canUseNativeRelease(workspaceId: string): Promise<boolean> {
  if (isLocalMode) return true
  const plan = await getEffectivePlanId(workspaceId)
  return PLAN_RANK[plan] >= PLAN_RANK.basic
}

/**
 * Check if workspace has a Business or Enterprise plan, whether via
 * Stripe subscription or super-admin grant. Returns false for Pro,
 * free, or unconfigured workspaces.
 * In local mode returns true so all features are accessible during development.
 */
export async function isBusinessOrHigherPlan(workspaceId: string): Promise<boolean> {
  if (isLocalMode) return true
  const plan = await getEffectivePlanId(workspaceId)
  return PLAN_RANK[plan] >= PLAN_RANK.business
}

/**
 * Total always-on published-app slots a workspace is entitled to, pooled
 * across all its published projects. Resolves the effective plan + entitled
 * seats (paid Stripe seats + granted free seats, min 1) and applies the
 * per-seat allowance from `ALWAYS_ON_SLOTS_PER_SEAT`. Returns `Infinity` for
 * uncapped plans (enterprise) and `Infinity` in local mode.
 */
export async function getAlwaysOnAllowanceForWorkspace(workspaceId: string): Promise<number> {
  if (isLocalMode) return Infinity
  const now = new Date()
  // Child workspaces inherit the parent's plan + pooled seats for entitlement.
  const billingWorkspaceId = await resolveBillingWorkspaceId(workspaceId)
  const [plan, sub, grant] = await Promise.all([
    getEffectivePlanId(billingWorkspaceId, now),
    prisma.subscription.findFirst({
      where: { workspaceId: billingWorkspaceId, status: { in: ['active', 'trialing'] } },
      select: { seats: true },
    }),
    getActiveGrantsForWorkspace(billingWorkspaceId, now),
  ])
  const seats = Math.max(1, (sub?.seats ?? 0) + (grant.freeSeats ?? 0))
  return getAlwaysOnAllowance(plan, seats)
}

/**
 * Count a workspace's currently-consumed always-on slots: live published
 * projects with `publishedAlwaysOn = true`. Pass `excludeProjectId` to omit
 * the project being toggled (so a no-op re-enable doesn't count itself).
 */
export async function countAlwaysOnUsed(
  workspaceId: string,
  excludeProjectId?: string,
): Promise<number> {
  return prisma.project.count({
    where: {
      workspaceId,
      publishedAlwaysOn: true,
      publishStatus: 'live',
      ...(excludeProjectId ? { id: { not: excludeProjectId } } : {}),
    },
  })
}

/**
 * Decide whether `projectId` may enable always-on. Returns the decision plus
 * the numbers the UI/route need to render an accurate message:
 *   - `planAllows`  — the plan grants any always-on slots at all (pro+)
 *   - `allowed`     — there is a free slot remaining for this project
 *   - `allowance`   — total pooled slots (Infinity = unlimited)
 *   - `used`        — slots consumed by *other* live projects
 */
export async function canEnableAlwaysOn(
  workspaceId: string,
  projectId: string,
): Promise<{ allowed: boolean; planAllows: boolean; allowance: number; used: number }> {
  if (isLocalMode) return { allowed: true, planAllows: true, allowance: Infinity, used: 0 }
  const [allowance, used] = await Promise.all([
    getAlwaysOnAllowanceForWorkspace(workspaceId),
    countAlwaysOnUsed(workspaceId, projectId),
  ])
  return { allowed: used < allowance, planAllows: allowance > 0, allowance, used }
}

/** Snapshot of one rolling usage window for the usage endpoint / UI. */
export interface UsageWindowSnapshot {
  kind: UsageWindowKind
  usedUsd: number
  /** `null` when the plan is uncapped (enterprise). */
  limitUsd: number | null
  /** 0..1; always 0 for uncapped plans. */
  utilization: number
  /** When the window next resets, or `null` if it hasn't opened yet. */
  resetsAt: Date | null
}

/** How long a payment-method-on-file answer is trusted before asking Stripe again. */
const OVERAGE_PAYMENT_METHOD_TTL_MS = 10 * 60 * 1000
const overagePaymentMethodCache = new Map<string, { at: number; paymentMethodId: string | null }>()

/** Test/ops seam: forget cached payment-method answers. */
export function clearOverageEligibilityCache(): void {
  overagePaymentMethodCache.clear()
}

/** Whether a workspace may spend overage right now, and why not when it may not. */
export interface OverageEligibility {
  eligible: boolean
  reason: OverageBlockedReason | null
  /**
   * Whether this workspace's overage is card-backed, i.e. the first block must
   * be prepaid (SHO-694 §E). Only a Stripe subscription can be charged before
   * use: a grant-only paid workspace (no subscription, no card) and desktop keep
   * the old post-paid behaviour, so the prepay step must not fire for them.
   */
  prepayBlock: boolean
}

/**
 * The card on file, asked of Stripe at most once per billing workspace per
 * {@link OVERAGE_PAYMENT_METHOD_TTL_MS}. Only called from
 * `evaluateOverageEligibility`, i.e. when a decision actually depends on it, so
 * ordinary requests and windowed usage never make a Stripe call.
 */
async function resolvePaymentMethodOnFile(
  billingWorkspaceId: string,
  sub: { stripeCustomerId: string; stripeSubscriptionId: string },
  now: Date,
): Promise<string | null> {
  const cached = overagePaymentMethodCache.get(billingWorkspaceId)
  if (cached && now.getTime() - cached.at < OVERAGE_PAYMENT_METHOD_TTL_MS) {
    return cached.paymentMethodId
  }

  const stripeKey = process.env.STRIPE_SECRET_KEY
  if (!stripeKey) {
    // Nothing to bill against, so overage stays off. Not cached: once Stripe is
    // configured the very next check must be able to succeed.
    console.warn(`[billing] STRIPE_SECRET_KEY unset; treating ${billingWorkspaceId} as having no payment method`)
    return null
  }

  let paymentMethodId: string | null = null
  try {
    const { default: Stripe } = await import('stripe') as unknown as {
      default: new (key: string, opts?: unknown) => any
    }
    paymentMethodId = await resolveDefaultPaymentMethod(new Stripe(stripeKey), sub)
  } catch (err: any) {
    // Fail closed: an unreachable Stripe is not a card on file.
    console.warn('[billing] payment method lookup failed; overage stays off:', err?.message ?? err)
    paymentMethodId = null
  }
  overagePaymentMethodCache.set(billingWorkspaceId, { at: now.getTime(), paymentMethodId })
  return paymentMethodId
}

/**
 * The single predicate behind every overage decision (SHO-694). A workspace
 * with a Stripe subscription may spend overage only when the subscription is
 * `active` (a trial's first invoice is $0 — it must not front a real charge),
 * the card has paid a real invoice (`firstPaidAt`), a payment method is on
 * file, and no overage block is invoiced but unpaid.
 *
 * No subscription at all (a grant-only paid workspace, or the free tier) keeps
 * today's behaviour: grant-only overage is already capped at
 * `GRANT_ONLY_OVERAGE_HARD_LIMIT_USD`, and the free tier never reaches overage
 * because `paidTier` gates it first.
 */
async function evaluateOverageEligibility(
  billingWorkspaceId: string,
  wallet: { overageOutstandingInvoiceId: string | null } | null,
  now: Date,
): Promise<OverageEligibility> {
  if (localModeNow()) return { eligible: true, reason: null, prepayBlock: false }

  const sub = await prisma.subscription.findFirst({
    where: { workspaceId: billingWorkspaceId },
    orderBy: { createdAt: 'desc' },
    select: { status: true, firstPaidAt: true, stripeCustomerId: true, stripeSubscriptionId: true },
  })
  // No subscription: a grant-only paid workspace. Exempt from the prepay too —
  // there is no card to charge before use.
  if (!sub) return { eligible: true, reason: null, prepayBlock: false }
  // An unpaid block is the user's most actionable refusal: pay it. Checked
  // first so a workspace that defaulted is told to pay, not to re-subscribe.
  if (wallet?.overageOutstandingInvoiceId) {
    return { eligible: false, reason: 'unpaid_overage_invoice', prepayBlock: false }
  }
  if (sub.status !== 'active') {
    return {
      eligible: false,
      reason: sub.status === 'trialing' ? 'trialing' : 'subscription_not_active',
      prepayBlock: false,
    }
  }
  if (sub.firstPaidAt == null) return { eligible: false, reason: 'no_paid_invoice', prepayBlock: false }
  if (!await resolvePaymentMethodOnFile(billingWorkspaceId, sub, now)) {
    return { eligible: false, reason: 'no_payment_method', prepayBlock: false }
  }
  return { eligible: true, reason: null, prepayBlock: true }
}

/**
 * Public form of {@link evaluateOverageEligibility} for callers that hold only a
 * workspace id (the usage gate, the toggle route, the plan payload).
 */
export async function resolveOverageEligibility(
  workspaceId: string,
  now: Date = new Date(),
): Promise<OverageEligibility> {
  const billingWorkspaceId = await resolveBillingWorkspaceId(workspaceId)
  const wallet = await prisma.usageWallet.findUnique({
    where: { workspaceId: billingWorkspaceId },
    select: { overageOutstandingInvoiceId: true },
  })
  return evaluateOverageEligibility(billingWorkspaceId, wallet, now)
}

/**
 * How long a request waits for the prepay invoice to be raised and paid before
 * giving up. Long enough for one off-session Stripe charge, short enough that a
 * stuck card processor cannot hold a chat turn open.
 */
const OVERAGE_PREPAY_TIMEOUT_MS = 5_000

/**
 * Raise and pay the workspace's first overage block before any overage accrues
 * (SHO-694 §E), and report whether the request may now fall through to overage.
 *
 * Prepaid billing only works if the money is taken first: `chargeOverageBlocks`
 * records the amount as `overageBilledUsd` when the invoice is raised and
 * `markOverageInvoicePaidLocal` clears the hold once it is paid, so a paid
 * invoice leaves the wallet with credit and no hold. Anything else — a decline,
 * 3DS, a Stripe error, the timeout — leaves the hold set and the request is
 * refused `overage_payment_pending`; the `invoice.payment_succeeded` webhook
 * lets it through later without the user retrying.
 *
 * The wallet snapshot is read again rather than trusting the charge's return
 * value: a concurrent request may have raised the same (idempotent) invoice.
 */
async function prepayFirstOverageBlock(
  billingWorkspaceId: string,
  before: { overageBilledUsd: number },
): Promise<boolean> {
  // Snapshot the amount before the charge: a caller's wallet object is not
  // guaranteed to stay put across the await.
  const billedBefore = toCents(before.overageBilledUsd)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), OVERAGE_PREPAY_TIMEOUT_MS)
  })
  try {
    await Promise.race([chargeOverageBlocks(billingWorkspaceId, { reason: 'prepay' }), timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }

  const after = await prisma.usageWallet.findUnique({
    where: { workspaceId: billingWorkspaceId },
    select: { overageOutstandingInvoiceId: true, overageBilledUsd: true },
  })
  if (!after || after.overageOutstandingInvoiceId) return false
  // A partial prepay (the cap is below one block) pays without advancing the
  // paid-block ladder, so the recorded amount is the proof, not `paidBlocks`.
  return toCents(after.overageBilledUsd) > billedBefore
}

/**
 * Make sure a workspace that is trying to spend overage has its first block on
 * an invoice. `checkUsageBalance` raises and pays it inline; a path that never
 * preflights would otherwise refuse overage forever with nothing for the user
 * to pay, so the refusal arms it here instead. Never raises usage or accrues
 * anything — only the invoice.
 */
function armOveragePrepay(billingWorkspaceId: string): void {
  void (async () => {
    const wallet = await prisma.usageWallet.findUnique({
      where: { workspaceId: billingWorkspaceId },
      select: {
        overageAccumulatedUsd: true,
        overageBilledUsd: true,
        overagePaidBlocks: true,
        overageHardLimitUsd: true,
        overageOutstandingInvoiceId: true,
      },
    })
    if (!wallet || wallet.overageOutstandingInvoiceId) return
    const prepay = overagePrepay(wallet, true)
    if (!prepay.applies || prepay.amountUsd == null) return
    await chargeOverageBlocks(billingWorkspaceId, { reason: 'prepay' })
  })().catch((err) => {
    console.error('[billing] failed to arm overage prepay:', err)
  })
}

/**
 * On-demand ("overage") usage status for a workspace, resolved the same
 * way `checkUsageBalance` gates a request. Callers that only read
 * `usage_wallets.overageEnabled` directly (e.g. the workspace-plan API)
 * report a stale "on" state once the paid entitlement backing it lapses or
 * the account cannot be billed — see `resolveEffectivePlan`'s `paidTier` doc
 * comment. Use this instead so the client shows the same on/off state the
 * backend actually enforces.
 */
export async function getOverageStatus(
  workspaceId: string,
  now: Date = new Date(),
): Promise<{
  /** Raw persisted preference — what the user last set the toggle to. */
  overageEnabled: boolean
  /** Whether the workspace currently has a live paid entitlement (active
   * Stripe subscription or unexpired paid-tier grant) backing overage. */
  paidTier: boolean
  /** `overageEnabled && paidTier && eligible` — whether overage will
   * actually apply the next time a rolling window is exhausted. This is the
   * value the UI should treat as "is on-demand usage on". */
  overageActive: boolean
  /** Why a paid workspace cannot spend overage right now, or `null`. */
  overageBlockedReason: OverageBlockedReason | null
  /** Stripe's hosted page for the unpaid block holding overage, if any. */
  overageOutstandingInvoiceUrl: string | null
  /**
   * Whether the next dollar of overage is still prepaid (SHO-694 §E): the
   * workspace has never paid a block, so the first one is charged to the card
   * before it is used. The UI says so instead of promising free overage.
   */
  overagePrepayRequired: boolean
}> {
  const billingWorkspaceId = await resolveBillingWorkspaceId(workspaceId)
  const [wallet, { paidTier }] = await Promise.all([
    prisma.usageWallet.findUnique({
      where: { workspaceId: billingWorkspaceId },
      select: {
        overageEnabled: true,
        overageOutstandingInvoiceId: true,
        overageOutstandingInvoiceUrl: true,
        overagePaidBlocks: true,
        overageHardLimitUsd: true,
        overageAccumulatedUsd: true,
        overageBilledUsd: true,
      },
    }),
    resolveEffectivePlan(prisma, billingWorkspaceId, now),
  ])
  const overageEnabled = wallet?.overageEnabled ?? false
  const eligibility = await evaluateOverageEligibility(billingWorkspaceId, wallet, now)
  const prepay = wallet
    ? overagePrepay(wallet, eligibility.prepayBlock)
    : { applies: false, amountUsd: null }
  const prepayRequired =
    overageEnabled && paidTier && eligibility.eligible && prepay.applies && prepay.amountUsd != null
  return {
    overageEnabled,
    paidTier,
    overageActive: overageEnabled && paidTier && eligibility.eligible,
    overageBlockedReason: paidTier ? eligibility.reason : null,
    overageOutstandingInvoiceUrl: wallet?.overageOutstandingInvoiceUrl ?? null,
    overagePrepayRequired: prepayRequired,
  }
}

/**
 * Compute the current state of a workspace's rolling windows, applying the
 * same lazy reset semantics as `consumeUsage` (without persisting). Returns
 * `null` per-window limit for uncapped plans.
 *
 * `memberId` (a userId) reports the caller's own seat allowance, which is what
 * the customer UI shows on a paid plan — the allowance is per seat and never
 * pooled. Without it the pooled allowance (paid) or the free wallet allowance
 * is reported, matching what `checkUsageBalance` enforces for the same caller.
 */
export async function getUsageWindows(
  workspaceId: string,
  memberId?: string,
): Promise<{ fiveHour: UsageWindowSnapshot; weekly: UsageWindowSnapshot }> {
  const now = new Date()
  // Child workspaces read the parent's pooled wallet/windows.
  const billingWorkspaceId = await resolveBillingWorkspaceId(workspaceId)
  let wallet = await prisma.usageWallet.findUnique({ where: { workspaceId: billingWorkspaceId } })
  if (!wallet) wallet = await allocateFreeWallet(billingWorkspaceId)

  const { limits, counters } = await resolveMeter(prisma, {
    workspaceId,
    billingWorkspaceId,
    memberId,
    now,
    wallet,
  })
  const five = rollWindow(counters?.fiveHourWindowStart, counters?.fiveHourUsedUsd ?? 0, now, FIVE_HOUR_MS)
  const week = rollWindow(counters?.weeklyWindowStart, counters?.weeklyUsedUsd ?? 0, now, SEVEN_DAY_MS)

  const fiveOpened = !!counters?.fiveHourWindowStart && five.start.getTime() === new Date(counters.fiveHourWindowStart).getTime()
  const weekOpened = !!counters?.weeklyWindowStart && week.start.getTime() === new Date(counters.weeklyWindowStart).getTime()

  const snapshot = (
    kind: UsageWindowKind,
    state: RollingWindowState,
    limitUsd: number | null,
    durationMs: number,
    opened: boolean,
  ): UsageWindowSnapshot => ({
    kind,
    usedUsd: opened ? state.used : 0,
    limitUsd,
    utilization: limitUsd && limitUsd > 0 ? Math.min(1, (opened ? state.used : 0) / limitUsd) : 0,
    resetsAt: opened ? new Date(state.start.getTime() + durationMs) : null,
  })

  return {
    fiveHour: snapshot('five_hour', five, limits?.fiveHourUsd ?? null, FIVE_HOUR_MS, fiveOpened),
    weekly: snapshot('weekly', week, limits?.weeklyUsd ?? null, SEVEN_DAY_MS, weekOpened),
  }
}

/**
 * Best-effort, fire-and-forget clear of a wallet's stale `overageEnabled`
 * flag once we've determined the entitlement behind it is gone. Nothing
 * else walks this column back (see `resolveEffectivePlan`), so without this
 * the wallet snapshot returned to the client (`GET /api/billing/workspace-plan`)
 * would keep reporting on-demand usage as "on" forever, even though every
 * request will keep getting blocked. Not awaited by callers — it must never
 * add latency or failure modes to the balance-check hot path.
 */
function healStaleOverageFlag(billingWorkspaceId: string): void {
  prisma.usageWallet
    .update({ where: { workspaceId: billingWorkspaceId }, data: { overageEnabled: false } })
    .catch((err) => {
      console.warn(
        `[billing] healStaleOverageFlag: failed to clear stale overageEnabled for ${billingWorkspaceId}:`,
        (err as any)?.message ?? err,
      )
    })
}

/**
 * Opt-in for Shogo credit on one balance check / debit (SHO-572).
 *
 * `hoshi` = a model call: credit applies only when `shogoCreditModel` is Hoshi.
 * `turn` = a chat turn whose model is not known yet: any credit balance admits
 * it, and the per-call check inside the turn still enforces Hoshi-only.
 */
export interface ShogoCreditOpts {
  shogoCredit?: 'hoshi' | 'turn'
  /** The model the user asked for (never the backing id behind an alias). */
  shogoCreditModel?: string | null
}

/**
 * Check if workspace can spend at least `minimumRequiredUsd`, with the
 * reason when it can't. True when either rolling window still has room,
 * when the plan is uncapped, or when metered overage is enabled and within
 * its hard cap *and* the paid entitlement behind it is still live.
 *
 * One rule, shared with the debit: a call this gate admits is debited, even
 * when the call is bigger than the room left. `_consumeUsageTransaction`'s
 * last-window-absorbs rule charges the whole call to the binding window and
 * lets it go past the limit, so the next gate call sees no room and refuses.
 * That covers every path this gate can admit on: this function returns on
 * `windowRoom >= minimumRequiredUsd` *before* it looks at overage at all, so
 * an admitted call whose overage cap is consumed or whose overage payment is
 * pending is absorbed by the window too, not refused (SHO-747). Without that
 * agreement the gate admitted on a fraction of the call, the debit refused it,
 * and — because a refused debit never moves the counters — every following
 * call was admitted and refused again forever (SHO-599).
 *
 * Overage that has room for the call still accrues to overage (billable, and
 * preferred); only window room below `minimumRequiredUsd`, where this gate
 * refuses as well, refuses on the debit side.
 *
 * `memberId` (a userId) selects the caller's own seat: on a paid plan the
 * allowance is per member, so the preflight must gate against that member's
 * windows rather than the workspace wallet. Omit it when there is no seat
 * behind the request (internal / unattributed usage) and the pooled allowance
 * (paid) or the free wallet allowance applies.
 *
 * `opts.shogoCredit` opts this call in to Shogo credit (SHO-572). It is
 * **opt-in, never default**: with no opts the credit is ignored entirely, so
 * voice, media, published apps, VM/storage jobs and the hourly jobs can never
 * spend it and need no change of their own.
 *   - `'hoshi'`: an AI-model call. Spends credit only when
 *     `opts.shogoCreditModel` is a Hoshi model.
 *   - `'turn'`: a chat turn that starts before its model is known. Admitted on
 *     any Shogo credit balance; each model call inside the turn is gated again
 *     with `'hoshi'`, so a non-Hoshi call in that turn is still refused.
 */
/**
 * Whether this caller is a teammate on a trial workspace that has not paid yet
 * (SHO-693 §D). Only the account that redeemed the trial gets the trial's one
 * seat; everyone else is refused with `trial_seat_pending` until the first
 * paid invoice, when per-seat windows return.
 *
 * `system` and a request with no member are never refused: that is the
 * workspace's own agent or unattributed usage, not a teammate spending a seat.
 */
async function isTrialSeatPending(
  billingWorkspaceId: string,
  memberId: string | null | undefined,
): Promise<boolean> {
  if (!memberId || memberId === 'system') return false
  try {
    const sub = await prisma.subscription.findFirst({
      where: { workspaceId: billingWorkspaceId, status: 'trialing' },
      select: { id: true, firstPaidAt: true },
    })
    if (!sub || sub.firstPaidAt != null) return false

    const redemption = await prisma.trialRedemption.findFirst({
      where: { workspaceId: billingWorkspaceId },
      select: { userId: true },
    })
    const redeemerUserId =
      redemption?.userId ??
      (
        await prisma.member.findFirst({
          where: { workspaceId: billingWorkspaceId, role: 'owner', projectId: null },
          select: { userId: true },
          orderBy: { createdAt: 'asc' },
        })
      )?.userId
    if (!redeemerUserId) return false
    return memberId !== redeemerUserId
  } catch (err) {
    // This runs on every AI request. A lookup failure must not read as "this
    // teammate is pending" and block a paying workspace's usage; the window
    // check below is the authoritative gate.
    console.warn(
      `[billing] trial-seat check failed for workspace ${billingWorkspaceId}; allowing the request:`,
      (err as any)?.message ?? err,
    )
    return false
  }
}

export async function checkUsageBalance(
  workspaceId: string,
  minimumRequiredUsd = USAGE_GATE_MINIMUM_USD,
  memberId?: string,
  opts?: ShogoCreditOpts,
): Promise<BalanceCheck> {
  if (isLocalMode) return { ok: true }

  // Child workspaces draw against the parent's pooled wallet.
  const billingWorkspaceId = await resolveBillingWorkspaceId(workspaceId);
  let wallet = await prisma.usageWallet.findUnique({ where: { workspaceId: billingWorkspaceId } });
  if (!wallet) {
    try {
      wallet = await allocateFreeWallet(billingWorkspaceId);
    } catch (err) {
      // A non-existent / synthetic workspace (e.g. the API server's own
      // internal proxy token uses the `system` sentinel workspace, which has no
      // Workspace row) makes `allocateFreeWallet` throw on the workspace FK
      // (`credit_ledgers_workspaceId_fkey`). Treat it as "no balance" instead
      // of throwing a 500 out of the AI-proxy balance preflight — the request
      // gets a clean usage-limit response rather than a hard error.
      console.warn(
        `[billing] hasBalance: could not allocate wallet for workspace ${workspaceId}:`,
        (err as any)?.message ?? err,
      )
      logUsageRefused({
        workspaceId,
        billingWorkspaceId,
        memberId,
        scope: 'free',
        reason: 'usage_limit_reached',
      })
      return { ok: false, reason: 'usage_limit_reached' };
    }
  }
  if (!wallet) {
    logUsageRefused({
      workspaceId,
      billingWorkspaceId,
      memberId,
      scope: 'free',
      reason: 'usage_limit_reached',
    })
    return { ok: false, reason: 'usage_limit_reached' };
  }

  const now = new Date();
  const meter = await resolveMeter(prisma, {
    workspaceId,
    billingWorkspaceId,
    memberId,
    now,
    wallet,
  });
  const { limits, paidTier, counters, scope, seat } = meter;

  // Uncapped plan (enterprise): always has balance.
  if (limits == null) return { ok: true }

  const five = rollWindow(counters.fiveHourWindowStart, counters.fiveHourUsedUsd, now, FIVE_HOUR_MS);
  const week = rollWindow(counters.weeklyWindowStart, counters.weeklyUsedUsd, now, SEVEN_DAY_MS);
  const fiveRoom = limits.fiveHourUsd - five.used;
  const weekRoom = limits.weeklyUsd - week.used;
  const windowRoom = Math.min(fiveRoom, weekRoom);

  // The window that actually blocks, for the refusal log.
  const bindingWindow: UsageWindowKind = fiveRoom <= weekRoom ? 'five_hour' : 'weekly';
  const refuse = (reason: UsageBlockReason, shogoCreditUsd?: number): BalanceCheck => {
    logUsageRefused({
      workspaceId,
      billingWorkspaceId,
      memberId,
      scope,
      seatId: seat?.id ?? null,
      reason,
      window: bindingWindow,
      usedUsd: bindingWindow === 'five_hour' ? five.used : week.used,
      limitUsd: bindingWindow === 'five_hour' ? limits.fiveHourUsd : limits.weeklyUsd,
    });
    return { ok: false, reason, ...(shogoCreditUsd != null ? { shogoCreditUsd } : {}) };
  };

  // A teammate on a trial that has not paid yet gets nothing (SHO-693 §D).
  if (await isTrialSeatPending(billingWorkspaceId, memberId)) {
    return refuse('trial_seat_pending')
  }

  // A held signup gets no free allowance at all (SHO-416): the included
  // windows and Shogo credit are for real users. Checked before the window
  // room so a fresh bot account is refused on its first call, not after it has
  // drained a window. Paid tiers are never held — a held account can't have one.
  if (!paidTier) {
    const hold = await getBillingWorkspaceTrustHold(billingWorkspaceId, memberId);
    if (hold) return refuse(hold);
  }

  if (windowRoom >= minimumRequiredUsd) return { ok: true };

  // Windows exhausted — Shogo credit is next, but only for the calls that
  // opted in, and (for a known model) only when it is a Hoshi model. Which
  // models a plan may use is the separate tier gate in ai-proxy; credit does
  // not change it. A personal workspace can draw the owner's credit, which is
  // granted on their team workspace.
  const ownCreditUsd =
    opts?.shogoCredit ? await availableShogoCredit(prisma, billingWorkspaceId, now) : 0;
  const creditSource = opts?.shogoCredit
    ? await resolveShogoCreditSource(prisma, billingWorkspaceId, ownCreditUsd, now)
    : null;
  const shogoCreditUsd = creditSource?.availableUsd ?? 0;
  // The snapshots `isShogoCreditModel` reads may not be loaded yet (the desktop
  // never primes them), and an empty registry would answer "not Hoshi" for a
  // Hoshi call sent as its model-definition id.
  if (opts?.shogoCredit === 'hoshi') await ensureShogoCreditModelData(opts.shogoCreditModel);
  const creditCanPay =
    opts?.shogoCredit === 'turn' || (opts?.shogoCredit === 'hoshi' && isShogoCreditModel(opts.shogoCreditModel));
  if (creditCanPay && shogoCreditUsd >= minimumRequiredUsd) return { ok: true };

  // Credit is sitting there but this call cannot use it (a non-Hoshi model).
  // Say that instead of a generic limit — "switch to Hoshi" is actionable and
  // "enable usage-based pricing" is not.
  const refuseSpend = (fallback: UsageBlockReason): BalanceCheck =>
    shogoCreditUsd > 0 && opts?.shogoCredit === 'hoshi'
      ? refuse('shogo_credit_hoshi_only', shogoCreditUsd)
      : refuse(fallback);

  // Overage is the fallback when enabled and uncapped,
  // and only while the paid entitlement behind it is still live.
  if (!wallet.overageEnabled) return refuseSpend('usage_limit_reached');
  if (!paidTier) {
    healStaleOverageFlag(billingWorkspaceId);
    return refuseSpend('entitlement_expired');
  }
  // Overage is a paid-account feature (SHO-694): an active subscription that
  // has actually paid an invoice, a card on file, and no unpaid block. A trial
  // must never front its first real charge. The user's `overageEnabled` setting
  // is left alone: it switches on by itself once the account is eligible.
  const eligibility = await evaluateOverageEligibility(billingWorkspaceId, wallet, now);
  if (!eligibility.eligible) {
    if (eligibility.reason === 'unpaid_overage_invoice') {
      reconcileOutstandingOverage(billingWorkspaceId, wallet.overageOutstandingInvoiceId!).catch((err) =>
        console.error('[billing] failed to reconcile outstanding overage invoice:', err),
      )
      return refuse('overage_payment_pending');
    }
    return refuseSpend('overage_requires_paid_plan');
  }
  // The first block is prepaid (SHO-694 §E): a workspace that has never paid an
  // overage block is charged for $25 (or the cap room, when smaller) *before*
  // any overage accrues, and only a paid invoice lets this request through.
  // `overagePaidBlocks === 0` is what makes it the first block; once it lands,
  // the ladder below runs unchanged.
  const prepay = overagePrepay(wallet, eligibility.prepayBlock)
  if (prepay.applies) {
    if (prepay.amountUsd == null) {
      // Nothing billable (the cap is at or near zero): the cap is the stop.
      return refuse('overage_cap_reached');
    }
    const prepaid = await prepayFirstOverageBlock(billingWorkspaceId, wallet);
    if (!prepaid) return refuse('overage_payment_pending');
  }
  if (wallet.overageAccumulatedUsd - wallet.overageBilledUsd >= overageBlockUsd(wallet.overagePaidBlocks)) {
    // A full block is unbilled — normally the charge is already in flight
    // from the debit that crossed it; kick it again in case that attempt failed.
    chargeOverageBlocks(billingWorkspaceId).catch((err) =>
      console.error('[billing] failed to charge overage blocks:', err),
    )
    return refuse('overage_payment_pending');
  }
  if (wallet.overageHardLimitUsd == null) return { ok: true };
  const overageRoom = Math.max(0, wallet.overageHardLimitUsd - wallet.overageAccumulatedUsd);
  if (overageRoom >= minimumRequiredUsd) return { ok: true };
  // The cap is reached: invoice whatever is unbilled (up to one block) so a
  // cap at or below the block size can't carry the remainder forward forever.
  // A repeat kick with nothing unbilled is a no-op.
  chargeOverageBlocks(billingWorkspaceId, { reason: 'cap' }).catch((err) =>
    console.error('[billing] failed to charge overage at the cap:', err),
  )
  return refuse('overage_cap_reached');
}

/**
 * Check if workspace can spend at least `minimumRequiredUsd`. Thin boolean
 * wrapper over `checkUsageBalance` for call sites that don't need to
 * distinguish *why* the balance check failed.
 *
 * `memberId` (a userId) meters the caller's own seat, exactly as the debit
 * will; omit it only when the debit is unattributed too.
 */
export async function hasBalance(
  workspaceId: string,
  minimumRequiredUsd = 0.001,
  memberId?: string,
): Promise<boolean> {
  return (await checkUsageBalance(workspaceId, minimumRequiredUsd, memberId)).ok
}

function isNewMonth(now: Date, lastMonthlyReset: Date): boolean {
  return now.getUTCMonth() !== lastMonthlyReset.getUTCMonth() ||
         now.getUTCFullYear() !== lastMonthlyReset.getUTCFullYear()
}

const FK_RETRY_DELAYS = [1000, 2000, 4000]

function isFkConstraintError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'code' in err) {
    const prismaErr = err as { code: string; meta?: { field_name?: string } }
    return prismaErr.code === 'P2003' && prismaErr.meta?.field_name === 'usage_events_projectId_fkey'
  }
  return false
}

export interface ConsumeUsageParams {
  workspaceId: string
  /**
   * Workspace whose wallet/windows are actually debited. For a child
   * workspace this is its parent (pooled billing); defaults to `workspaceId`
   * resolved via `resolveBillingWorkspaceId`. The recorded `UsageEvent` always
   * keeps the real `workspaceId` so per-child usage attribution is preserved.
   */
  billingWorkspaceId?: string
  /**
   * The workspace whose billing relationship decides the wallet, when the event
   * is recorded against a different one (SHO-590). A paired desktop's forwarded
   * call is recorded against the hosted workspace the turn ran in but paid for
   * by the workspace that owns the device key — so the wallet is resolved with
   * `resolveBillingWorkspaceId()` from here, and that workspace's own parent or
   * host hop still applies, exactly as it did when the event was recorded
   * against it. Defaults to `workspaceId`, which is every other caller.
   *
   * Unlike `billingWorkspaceId` this is a *basis*, not a resolved id: leave it
   * unset rather than passing the workspace you think pays.
   */
  payerWorkspaceId?: string
  projectId: string | null
  memberId: string
  /**
   * The member whose seat this debit meters, when that is not the member the
   * event records (SHO-590). A paired desktop's forwarded call is *attributed*
   * to the person who sent the turn, but it is *paid for* by the device key's
   * holder — the seat, the trust hold and the per-member limits must all resolve
   * to that seat, exactly as they did before attribution moved. Defaults to
   * `memberId`, which is every other caller.
   */
  seatMemberId?: string
  /**
   * Must be registered in `config/usage-action-types.ts`. Typing it here is what
   * makes a new billed type fail typecheck until it is added to the dashboard
   * registry (SHO-355).
   */
  actionType: BilledUsageActionType
  /** Raw provider cost in USD (no markup). Optional — falls back to billedUsd. */
  rawUsd?: number
  /** Marked-up USD to charge the workspace. */
  billedUsd: number
  actionMetadata?: Record<string, unknown>
  /**
   * The model the user asked for (never the backing id behind a public alias).
   * Shogo credit is spent **only** when this is a Hoshi model, and only on the
   * call sites that pass it — voice, media, published apps, VM/storage jobs and
   * the hourly jobs pass nothing and so can never spend credit (SHO-572).
   */
  shogoCreditModel?: string | null
  /**
   * Upper bound on how much of this debit Shogo credit may cover. A chat-turn
   * debit bundles token cost with any images/video generated in the same turn;
   * credit is Hoshi *model* credit, so the caller caps it at the token portion
   * and the media part falls through to overage (or the plan's window).
   */
  shogoCreditMaxUsd?: number
}

export interface ConsumeUsageResult {
  success: boolean
  error?: string
  /** Machine-readable reason for a failure; see `UsageBlockReason`. */
  reason?: UsageBlockReason
  /**
   * Remaining USD before the gating limit after the debit. For the window
   * path this is the smaller of the two windows' remaining room; for overage
   * it reflects remaining included room (0 once windows are exhausted).
   */
  remainingIncludedUsd?: number
  /** How much of the debit hit overage (USD). */
  overageChargedUsd?: number
  /** Source of the deduction. */
  source?: UsageSource
  /**
   * When a request is blocked (or fell through to overage) because a rolling
   * window is exhausted, the UTC time the blocking window next resets.
   */
  resetsAt?: Date
  /** Which window was exhausted, when `resetsAt` is set. */
  window?: UsageWindowKind
}

/**
 * Rollout gate for routing wallet mutations to `workspace.homeRegion`.
 *   - `off`     (default): always write the wallet in the serving region.
 *   - `shadow`: log the would-route decision but still write locally.
 *   - `enforce`: route the debit to the home region (single-writer).
 */
export type UsageWalletHomeWriterMode = 'off' | 'shadow' | 'enforce'

export function getUsageWalletHomeWriterMode(): UsageWalletHomeWriterMode {
  const v = (process.env.USAGE_WALLET_HOME_WRITER || 'off').toLowerCase()
  return v === 'shadow' || v === 'enforce' ? v : 'off'
}

/**
 * The region that owns (is the sole writer for) a billing workspace's wallet.
 * A null `homeRegion` (legacy rows) is owned by the primary region, matching
 * `home-region-router.ts`.
 */
async function resolveWorkspaceHomeRegion(billingWorkspaceId: string): Promise<string> {
  const ws = await prisma.workspace.findUnique({
    where: { id: billingWorkspaceId },
    select: { homeRegion: true },
  })
  return ws?.homeRegion || PRIMARY_REGION
}

/**
 * A wallet-provisioning mutation to (potentially) route to the home region.
 * Mirrors the four provisioning entry points below.
 */
type WalletProvisionOp =
  | { op: 'allocateFreeWallet' }
  | { op: 'allocateMonthlyIncluded'; planId: string; seats: number; stripePriceId?: string | null }
  | { op: 'applyGrantMonthlyAllocation' }
  | { op: 'setUsageBasedPricing'; overageEnabled: boolean; overageHardLimitUsd: number | null }
  | { op: 'markOverageInvoicePaid'; invoiceId: string; invoiceUrl?: string }
  | { op: 'releaseOverageInvoice'; invoiceId: string }
  | { op: 'setOverageHold'; invoiceId: string; amountUsd: number; invoiceUrl: string | null }
  | { op: 'chargeOverage'; reason: OverageChargeReason }

/**
 * Route a wallet-provisioning write to `workspace.homeRegion` so the wallet has
 * a single writer, the same way `consumeUsage` routes debits. Stripe webhooks
 * (and the admin/grant paths) terminate in whatever region the request lands —
 * usually the US primary — so without this a paid subscription for an EU-home
 * workspace would provision the wallet in the wrong region and never reach the
 * one the app actually reads (incident 2026-07-07).
 *
 * Returns `{ handled: true, wallet }` when the write was performed in the home
 * region via RPC; `{ handled: false }` means the caller should write locally
 * (mode off/shadow, already home, no peer, local mode, or RPC failure — we fall
 * back to local so provisioning never silently drops).
 */
async function routeWalletProvision(
  workspaceId: string,
  opts: WalletProvisionOp,
): Promise<{ handled: true; wallet: any } | { handled: false }> {
  if (isLocalMode) return { handled: false }
  const mode = getUsageWalletHomeWriterMode()
  if (mode === 'off' || !RAW_REGION_ID) return { handled: false }

  let billingWorkspaceId: string
  try {
    billingWorkspaceId = await resolveBillingWorkspaceId(workspaceId)
  } catch {
    return { handled: false }
  }
  const homeRegion = await resolveWorkspaceHomeRegion(billingWorkspaceId)
  if (homeRegion === RAW_REGION_ID) return { handled: false }

  const peer = getPeer(homeRegion)
  if (!peer) {
    console.warn('[billing] wallet provision: home region has no peer; writing locally', {
      billingWorkspaceId,
      homeRegion,
      from: RAW_REGION_ID,
      op: opts.op,
    })
    return { handled: false }
  }
  if (mode === 'shadow') {
    console.log('[billing] wallet provision would-route to home region', {
      billingWorkspaceId,
      homeRegion,
      from: RAW_REGION_ID,
      op: opts.op,
    })
    return { handled: false }
  }

  try {
    const res = await callPeerInternal<any>(homeRegion, '/api/internal/billing/provision', {
      ...opts,
      workspaceId: billingWorkspaceId,
    })
    if (res.ok && res.data) return { handled: true, wallet: res.data }
    console.error('[billing] wallet provision RPC non-ok; falling back to local', {
      status: res.status,
      homeRegion,
      op: opts.op,
    })
  } catch (err) {
    console.error('[billing] wallet provision RPC failed; falling back to local', {
      homeRegion,
      op: opts.op,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  return { handled: false }
}

/**
 * Consume USD for an action, writing the wallet in its home region.
 *
 * `usage_wallets` is a running counter that logical replication's
 * last-update-wins cannot merge, so it must have exactly one writer per row.
 * When `USAGE_WALLET_HOME_WRITER=enforce` and the serving region is not the
 * workspace's `homeRegion`, the debit is routed to the home region via an
 * internal RPC; the home region runs the transaction against its authoritative
 * wallet and its `usage_events` row (which DOES replicate) carries the ledger
 * back to every region. Otherwise the debit is applied locally.
 *
 * On any routing failure we fall back to a local write so delivered usage is
 * never lost (a rare path; the reconcile/watchdog collapses divergence).
 */
export async function consumeUsage(
  params: ConsumeUsageParams,
): Promise<ConsumeUsageResult> {
  if (isLocalMode) return consumeUsageLocal(params)

  const mode = getUsageWalletHomeWriterMode()
  if (mode !== 'off' && RAW_REGION_ID) {
    const billingWorkspaceId =
      params.billingWorkspaceId ??
      (await resolveBillingWorkspaceId(params.payerWorkspaceId ?? params.workspaceId))
    const homeRegion = await resolveWorkspaceHomeRegion(billingWorkspaceId)

    if (homeRegion !== RAW_REGION_ID) {
      const peer = getPeer(homeRegion)
      if (!peer) {
        console.warn('[billing] usage-wallet home region has no peer; writing locally', {
          billingWorkspaceId,
          homeRegion,
          from: RAW_REGION_ID,
        })
      } else if (mode === 'shadow') {
        console.log('[billing] usage-wallet would-route to home region', {
          billingWorkspaceId,
          homeRegion,
          from: RAW_REGION_ID,
        })
      } else {
        // enforce: the home region is the single writer for this wallet.
        try {
          const res = await callPeerInternal<ConsumeUsageResult>(
            homeRegion,
            '/api/internal/billing/consume',
            { ...params, billingWorkspaceId },
          )
          if (res.ok && res.data) return res.data
          console.error('[billing] home-region consume RPC non-ok; falling back to local', {
            status: res.status,
            homeRegion,
          })
        } catch (err) {
          console.error('[billing] home-region consume RPC failed; falling back to local', {
            homeRegion,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }

    return consumeUsageLocal({ ...params, billingWorkspaceId })
  }

  return consumeUsageLocal(params)
}

/**
 * Apply a usage debit against the LOCAL wallet in this region. Callers must
 * ensure this runs in the wallet's home region (either directly in the home
 * region, or via the `/api/internal/billing/consume` endpoint the home-region
 * router forwards to) — see `consumeUsage`.
 *
 * Deduction order: daily included -> monthly included -> overage (if enabled).
 * Retries on projectId FK constraint violations (race with project creation).
 */
export async function consumeUsageLocal(
  params: ConsumeUsageParams,
): Promise<ConsumeUsageResult> {
  const { workspaceId, projectId, memberId, actionType, billedUsd, actionMetadata } = params
  const rawUsd = params.rawUsd ?? null

  if (isLocalMode) return recordLocalUsage(params)

  // Resolve the workspace whose wallet is actually debited (parent for a
  // child workspace). Overage charging and usage alerts operate on that
  // pooled wallet, not the child. `payerWorkspaceId` keeps that resolution
  // anchored on the paying workspace when the event is recorded against
  // another one (SHO-590).
  const billingWorkspaceId =
    params.billingWorkspaceId ??
    (await resolveBillingWorkspaceId(params.payerWorkspaceId ?? workspaceId))

  // Only a call that named a model can spend Shogo credit, and only a Hoshi one
  // actually does. The sync snapshots behind `isShogoCreditModel` may still be
  // empty on a cold process (the desktop never primes them), so load them
  // before the decision — outside the debit transaction, never inside it.
  if (params.shogoCreditModel) await ensureShogoCreditModelData(params.shogoCreditModel)

  for (let attempt = 0; ; attempt++) {
    try {
      const { absorbedOverageBlock, ...result } = await _consumeUsageTransaction({ ...params, billingWorkspaceId })
      if (result.success) {
        if (absorbedOverageBlock === 'overage_payment_pending') {
          // The window absorbed a call the overage branch would have refused,
          // so the refusal that arms the first prepaid block never happened —
          // and the block must exist before any overage accrues (§E). This is
          // the only trigger on a path with no preflight (the AI proxy meters
          // after the response). Outside the transaction: a debit never
          // invoices from inside it.
          armOveragePrepay(billingWorkspaceId)
        } else if (absorbedOverageBlock === 'overage_cap_reached') {
          // Same for the cap: the refusal that invoices whatever is unbilled
          // (up to one block) is gone, so kick it here.
          chargeOverageBlocks(billingWorkspaceId, { reason: 'cap' }).catch((err) =>
            console.error('[billing] failed to charge overage at the cap:', err),
          )
        }
        if ((result.overageChargedUsd ?? 0) > 0) {
          // Fire-and-forget block charging once a full block is unbilled.
          chargeOverageBlocks(billingWorkspaceId).catch((err) =>
            console.error('[billing] failed to charge overage blocks:', err),
          )
        }
        // Proactive, deduped usage/overage threshold alerts (approaching
        // included exhaustion, approaching spend cap, cap reached). The dedupe
        // ledger makes repeat calls a single cheap read once a threshold has
        // fired. Fire-and-forget so alerting never blocks usage recording.
        evaluateUsageAlerts(billingWorkspaceId).catch((err) =>
          console.error('[billing] failed to evaluate usage alerts:', err),
        )
      } else if (result.reason === 'overage_payment_pending') {
        // Refused because overage is paused — normally an unpaid block, but on a
        // path with no preflight (the AI proxy meters after the response) the
        // first block may never have been raised. Arm it so the refusal always
        // has an invoice behind it, outside the transaction.
        armOveragePrepay(billingWorkspaceId)
      } else if (result.reason === 'overage_cap_reached') {
        // The debit that would cross the spend cap was refused. Invoice
        // whatever is unbilled (up to one block) so a cap at or below the
        // block size can't carry the remainder forward forever.
        chargeOverageBlocks(billingWorkspaceId, { reason: 'cap' }).catch((err) =>
          console.error('[billing] failed to charge overage at the cap:', err),
        )
      }
      return result
    } catch (err) {
      if (projectId && isFkConstraintError(err) && attempt < FK_RETRY_DELAYS.length) {
        console.warn(`[billing] Project ${projectId} not found yet, retrying in ${FK_RETRY_DELAYS[attempt]}ms (attempt ${attempt + 1}/${FK_RETRY_DELAYS.length})`)
        await new Promise(r => setTimeout(r, FK_RETRY_DELAYS[attempt]))
        continue
      }
      throw err
    }
  }
}

/**
 * Legacy-compatible positional shim. Prefer `consumeUsage` above.
 * Treats `creditCost` as a raw credit amount and converts at $0.10/credit
 * to maintain wire compatibility during the rollout. New callers should
 * pass `billedUsd` directly via `consumeUsage`.
 *
 * @deprecated
 */
export async function consumeCredits(
  workspaceId: string,
  projectId: string | null,
  memberId: string,
  actionType: string,
  creditCost: number,
  actionMetadata?: Record<string, unknown>,
): Promise<{ success: boolean; error?: string; remainingCredits?: number }> {
  const billedUsd = creditCost * 0.10
  const res = await consumeUsage({
    workspaceId,
    projectId,
    memberId,
    // Legacy shim: callers still pass arbitrary strings (`'chat'`, tests pass
    // `'x'`). Route it through the one registry at the type level without
    // pretending those values are registered.
    actionType: actionType as BilledUsageActionType,
    billedUsd,
    actionMetadata,
  })
  return {
    success: res.success,
    error: res.error,
    remainingCredits: res.remainingIncludedUsd != null ? res.remainingIncludedUsd / 0.10 : undefined,
  }
}

/**
 * Record provider spend we deliberately do not charge: a debit the wallet
 * refused, or a partial turn that was discarded.
 *
 * The proxy and the session closer debit only after the upstream request has
 * finished, so a refusal there used to leave no trace of real spend: Anthropic
 * billed $17,266 for a month in which `usage_events` held $12,140 (SHO-599).
 * The row charges nothing — `billedUsd: 0`, balances and window counters
 * untouched — and carries the real cost in `rawUsd`, so admin cost analytics
 * still count it.
 *
 * Written on the outer client, never the debit transaction: a refusal must
 * stay a clean refusal even if this insert fails (a synthetic workspace has no
 * row to satisfy the FK), and a failed statement inside an interactive
 * transaction would poison the whole debit.
 */
export async function recordUnbilledUsageEvent(
  params: ConsumeUsageParams,
  reason: UsageBlockReason | 'discarded_partial',
  extra?: Record<string, unknown>,
): Promise<void> {
  try {
    await prisma.usageEvent.create({
      data: {
        workspaceId: params.workspaceId,
        projectId: params.projectId,
        memberId: params.memberId,
        actionType: params.actionType,
        actionMetadata: {
          ...(params.actionMetadata ?? {}),
          refused: true,
          refusalReason: reason,
          attemptedBilledUsd: params.billedUsd,
          ...extra,
        },
        // The provider cost is the whole point of the row, so fall back to the
        // price we would have charged when a caller passed no separate cost:
        // `rawUsd` null would still let the spend disappear from cost analytics.
        rawUsd: params.rawUsd ?? params.billedUsd,
        billedUsd: 0,
        source: 'refused',
        balanceBefore: 0,
        balanceAfter: 0,
      },
    })
    invalidateAnalyticsCache({ workspaceId: params.workspaceId, projectId: params.projectId })
  } catch (err) {
    console.error(
      '[billing] failed to record refused usage event:',
      (err as any)?.message ?? err,
    )
  }
}

/**
 * The debit transaction's result, plus what its caller has to do *outside* the
 * transaction. Invoicing never happens inside it, so a path that decided to
 * charge rather than refuse still has to hand the block reason out — see
 * `consumeUsageLocal`. Never returned to the API caller.
 */
type DebitTransactionResult = ConsumeUsageResult & {
  /**
   * Set when overage blocked and the window absorbed the call instead, so the
   * refusal that would have armed/charged the overage block never happened.
   */
  absorbedOverageBlock?: 'overage_payment_pending' | 'overage_cap_reached'
}

async function _consumeUsageTransaction(
  params: ConsumeUsageParams,
): Promise<DebitTransactionResult> {
  const { workspaceId, projectId, memberId, actionType, billedUsd, actionMetadata } = params
  const rawUsd = params.rawUsd ?? null
  // Who pays and who is recorded can differ: a desktop-forwarded call is
  // attributed to the person who sent the turn but metered to the device key
  // holder's seat (SHO-590). Every path below uses `seatMemberId` for the meter,
  // the trust hold and the seat counters, and `memberId` for the event.
  const seatMemberId = params.seatMemberId ?? memberId
  // Wallet/windows are pooled to the billing workspace (parent for children);
  // the UsageEvent below is still attributed to the real `workspaceId`.
  const billingWorkspaceId = params.billingWorkspaceId ?? workspaceId

  // Resolved before the transaction: one cached lookup, and a held account must
  // not open a wallet or write a usage row (SHO-416). Whether it applies still
  // depends on `paidTier`, which only the meter inside the transaction knows.
  const trustHold = await getBillingWorkspaceTrustHold(billingWorkspaceId, seatMemberId)

  return prisma.$transaction(async (tx) => {
    let wallet = await tx.usageWallet.findUnique({
      where: { workspaceId: billingWorkspaceId },
    });

    if (!wallet) {
      try {
        // Already routed to the home region by consumeUsage (or a deliberate
        // local fallback), so write the wallet locally — never re-route from
        // inside the debit transaction.
        await allocateFreeWalletLocal(billingWorkspaceId);
        wallet = await tx.usageWallet.findUnique({ where: { workspaceId: billingWorkspaceId } });
      } catch {
        // allocation failed, fall through
      }
      if (!wallet) {
        await recordUnbilledUsageEvent(params, 'usage_limit_reached', {
          refusalDetail: 'no_usage_wallet',
        })
        return { success: false, error: 'No usage wallet found for workspace' }
      }
    }

    const now = new Date();

    // Which counters this debit lands on and with what limits — the same
    // resolver the preflight and the usage display use (SHO-343). `limits`
    // `null` means uncapped (enterprise): usage is unbounded within the windows.
    const meter = await resolveMeter(tx, {
      workspaceId,
      billingWorkspaceId,
      memberId: seatMemberId,
      now,
      wallet,
    })
    const { limits, paidTier, seat, counters, scope } = meter

    // A held signup gets no free allowance (SHO-416). Paid tiers are never
    // held, so this only ever refuses the free windows and Shogo credit.
    if (!paidTier && trustHold) {
      logUsageRefused({
        workspaceId,
        billingWorkspaceId,
        memberId,
        scope,
        seatId: seat?.id ?? null,
        reason: trustHold,
      })
      await recordUnbilledUsageEvent(params, trustHold)
      return {
        success: false,
        error: SIGNUP_TRUST_MESSAGES[trustHold],
        reason: trustHold,
        remainingIncludedUsd: 0,
      }
    }

    // Which wallet pays and how much it holds when a window is exhausted:
    // this one, or (for a personal workspace) the owner's team workspace.
    // Resolved only on that path — the common windowed debit costs no query.
    let shogoSource: ShogoCreditSource | null = null;

    // Lazy window reset: a window "opens" on the first action and resets once
    // its full duration has elapsed (fixed-window-from-first-event).
    //
    // Paid plans meter the caller's OWN seat: the allowance is per member and
    // one seat can never spend another's (SHO-312). The workspace wallet holds
    // the counters for the free tier and for usage with no seat behind it
    // (`system`, project-only members), which on a paid plan is metered against
    // the pooled allowance (per-seat × seats), never one seat's worth.
    const five = rollWindow(counters.fiveHourWindowStart, counters.fiveHourUsedUsd, now, FIVE_HOUR_MS);
    const week = rollWindow(counters.weeklyWindowStart, counters.weeklyUsedUsd, now, SEVEN_DAY_MS);

    // Monthly boundary still governs overage bookkeeping. The included USD
    // pools are no longer drained — the rolling windows are the gate — so we
    // only roll overage accounting here (unbilled overage carries forward).
    const needsMonthlyReset = isNewMonth(now, wallet.lastMonthlyReset);
    // Both halves of the carry matter now: the unbilled remainder rolls forward,
    // and so does prepaid credit (`billed` ahead of `accumulated`, §E) — wiping
    // the credit at the boundary would charge the customer for it twice.
    const carried = needsMonthlyReset ? carryOverageIntoNewPeriod(wallet) : null;
    let overageAccumulatedUsd = carried ? carried.overageAccumulatedUsd : wallet.overageAccumulatedUsd;

    let source: UsageSource;
    let balanceBefore: number;
    let balanceAfter: number;
    let overageCharged = 0;
    let promoCharged = 0;
    let chargedToWindows = false;
    let absorbedOverageBlock: 'overage_payment_pending' | 'overage_cap_reached' | undefined;

    if (limits == null) {
      // Uncapped plan: always allowed, but still accrue window usage so the
      // usage endpoint can surface consumption.
      source = 'window';
      balanceBefore = Number.POSITIVE_INFINITY;
      balanceAfter = Number.POSITIVE_INFINITY;
      chargedToWindows = true;
    } else {
      const fiveRoom = limits.fiveHourUsd - five.used;
      const weekRoom = limits.weeklyUsd - week.used;
      const fitsFive = fiveRoom >= billedUsd;
      const fitsWeek = weekRoom >= billedUsd;

      // The gate admits on any window room at or above its minimum, even when
      // the call is bigger than that room, so the last of the room has to
      // absorb the whole call — past the limit — rather than refuse a call the
      // provider has already charged for. Every branch that would otherwise
      // refuse for a window reason charges the call through this one helper,
      // so the rule cannot drift from `checkUsageBalance` a third time
      // (SHO-599, SHO-747).
      const windowRoom = Math.min(fiveRoom, weekRoom)
      const windowAbsorb = () => ({
        balanceBefore: windowRoom,
        balanceAfter: windowRoom - billedUsd,
      })

      if (fitsFive && fitsWeek) {
        source = 'window';
        balanceBefore = Math.min(fiveRoom, weekRoom);
        balanceAfter = balanceBefore - billedUsd;
        chargedToWindows = true;
      } else {
        // A window is exhausted. Compute which window blocks and when it
        // resets so the caller can surface a "resets in X" message.
        const { window, resetsAt } = blockingWindow(
          fitsFive,
          fitsWeek,
          five.start,
          week.start,
        );

        // Order after the windows: Shogo credit first (already paid for, and
        // it can expire), then metered overage, then the hard limit. Credit is
        // Hoshi-only and opt-in: `shogoCreditModel` is the model the user
        // asked for, and a call that is not Hoshi leaves it untouched.
        // Opt-in: a caller that names no model (voice, media, published apps,
        // hourly jobs) can never spend Shogo credit, so the balance is not even
        // read — and an unrelated charge is never refused with a Hoshi-only
        // message just because credit happens to sit in the wallet.
        const creditOptedIn = params.shogoCreditModel != null;
        const creditSource = creditOptedIn
          ? await resolveShogoCreditSource(
              tx,
              billingWorkspaceId,
              await availableShogoCredit(tx, billingWorkspaceId, now),
              now,
            )
          : null;
        const hoshiOnlyBlocked = creditOptedIn && !isShogoCreditModel(params.shogoCreditModel) && (creditSource?.availableUsd ?? 0) > 0;
        shogoSource = isShogoCreditModel(params.shogoCreditModel) ? creditSource : null;
        // Credit covers at most the caller's cap (the token part of a turn that
        // also generated media), never more than the live balance.
        const promoAvailableUsd = Math.min(
          shogoSource?.availableUsd ?? 0,
          params.shogoCreditMaxUsd ?? Number.POSITIVE_INFINITY,
        );
        const overageDue = Math.max(0, billedUsd - promoAvailableUsd);
        // Overage is a paid-account feature (SHO-694). Resolved only on the
        // exhausted-window path, and cached inside the predicate, so ordinary
        // debits never touch Stripe.
        const overageEligibility = wallet.overageEnabled && paidTier
          ? await evaluateOverageEligibility(billingWorkspaceId, wallet, now)
          : null;
        const overageApplies = overageEligibility?.eligible === true;
        let overageBlock: 'overage_payment_pending' | 'overage_cap_reached' | null = null;
        if (overageApplies && overageDue > 0) {
          if (wallet.overageOutstandingInvoiceId) {
            overageBlock = 'overage_payment_pending';
          } else if (overagePrepay(wallet, overageEligibility?.prepayBlock === true).applies) {
            // The first block is prepaid before any overage accrues (§E). The
            // preflight raises and pays it, so a debit that arrives here first
            // must not accrue — and a debit must never invoice Stripe from
            // inside this transaction.
            overageBlock = 'overage_payment_pending';
          } else {
            const overageRoom = wallet.overageHardLimitUsd == null
              ? Number.POSITIVE_INFINITY
              : Math.max(0, wallet.overageHardLimitUsd - overageAccumulatedUsd);
            if (overageRoom < overageDue) overageBlock = 'overage_cap_reached';
          }
        }

        if (promoAvailableUsd > 0 && (overageDue === 0 || !overageApplies || overageBlock)) {
          // Shogo credit covers the call. When nothing billable sits behind it,
          // the last of the balance absorbs the whole call: `checkUsageBalance`
          // already admitted it on any positive balance, and a refused debit
          // would leave the balance untouched and the call free, repeatedly.
          source = 'promo';
          promoCharged = Math.min(promoAvailableUsd, billedUsd);
          balanceBefore = promoAvailableUsd;
          balanceAfter = promoAvailableUsd - promoCharged;
        } else if (overageApplies) {
          if (overageBlock && windowRoom >= USAGE_GATE_MINIMUM_USD) {
            // The gate admits on window room alone and returns before it looks
            // at overage, so a call it admitted is debited even when overage is
            // the branch that would refuse it. Refusing here moved no counter,
            // so the next call was admitted on the same room and refused again
            // — ~5,500 times, ~$37 of provider spend unbilled (SHO-747). Only
            // window room below the gate's minimum, where the gate refuses
            // too, is refused below.
            const absorbed = windowAbsorb()
            source = 'window'
            balanceBefore = absorbed.balanceBefore
            balanceAfter = absorbed.balanceAfter
            chargedToWindows = true
            // The refusal that used to follow this branch is what armed the
            // first prepay block (`armOveragePrepay`) and kicked the cap
            // charge. Carry the reason out so the success path can do both
            // outside this transaction — a block must still be raised before
            // any overage accrues (§E).
            absorbedOverageBlock = overageBlock
          } else if (overageBlock === 'overage_payment_pending') {
            logUsageRefused({
              workspaceId,
              billingWorkspaceId,
              memberId,
              scope,
              seatId: seat?.id ?? null,
              reason: 'overage_payment_pending',
              window,
              usedUsd: window === 'five_hour' ? five.used : week.used,
              limitUsd: window === 'five_hour' ? limits.fiveHourUsd : limits.weeklyUsd,
            })
            await recordUnbilledUsageEvent(params, 'overage_payment_pending')
            return {
              success: false,
              error: 'Overage payment pending',
              reason: 'overage_payment_pending',
              remainingIncludedUsd: 0,
              source: 'overage',
              window,
              resetsAt,
            };
          } else if (overageBlock === 'overage_cap_reached') {
            logUsageRefused({
              workspaceId,
              billingWorkspaceId,
              memberId,
              scope,
              seatId: seat?.id ?? null,
              reason: 'overage_cap_reached',
              window,
              usedUsd: window === 'five_hour' ? five.used : week.used,
              limitUsd: window === 'five_hour' ? limits.fiveHourUsd : limits.weeklyUsd,
            })
            await recordUnbilledUsageEvent(params, 'overage_cap_reached')
            return {
              success: false,
              error: 'Usage hard limit reached',
              reason: 'overage_cap_reached',
              remainingIncludedUsd: 0,
              source: 'overage',
              window,
              resetsAt,
            };
          } else {
            // Beyond-window usage is metered to overage and does NOT accrue to
            // the windows (the window is already full). Any remaining Shogo
            // credit pays for the first part of the call.
            source = 'overage';
            promoCharged = promoAvailableUsd;
            balanceBefore = overageAccumulatedUsd;
            overageAccumulatedUsd += overageDue;
            balanceAfter = overageAccumulatedUsd;
            overageCharged = overageDue;
          }
        } else {
          // The gate admitted this call on any positive window room, so the
          // last of that room absorbs the whole call — even past the limit —
          // instead of refusing a call the provider has already charged for.
          // See `checkUsageBalance`'s doc: the two must agree, or a refused
          // call leaves the counters untouched and every following call is
          // admitted and refused again (SHO-599).
          if (windowRoom >= USAGE_GATE_MINIMUM_USD) {
            const absorbed = windowAbsorb()
            source = 'window'
            balanceBefore = absorbed.balanceBefore
            balanceAfter = absorbed.balanceAfter
            chargedToWindows = true
          } else {
            // `wallet.overageEnabled` alone doesn't mean overage actually
            // applies — see `resolveEffectivePlan`'s `paidTier` doc comment.
            // Capture the reason *before* self-healing below: the update
            // mutates this same in-memory `wallet` record (the mock and
            // Prisma's own row cache both do), so reading `overageEnabled`
            // after the write would always see the just-cleared `false`.
            const isStaleOverageFlag = wallet.overageEnabled && !paidTier;
            // Overage is on and the plan is paid, but the account cannot be
            // billed for it yet (still trialing, no paid invoice, no card on
            // file, or an unpaid block). Refuse without clearing the flag: the
            // user's setting stays and switches on by itself once the account
            // becomes eligible (SHO-694).
            const overageBlockedElsewhere: UsageBlockReason | null =
              wallet.overageEnabled && paidTier && overageEligibility && !overageEligibility.eligible
                ? (overageEligibility.reason === 'unpaid_overage_invoice'
                    ? 'overage_payment_pending'
                    : 'overage_requires_paid_plan')
                : null;
            if (isStaleOverageFlag) {
              // When the flag is stale (entitlement lapsed) clear it in the
              // same transaction so the wallet snapshot returned to clients
              // stops lying about on-demand usage being on.
              await tx.usageWallet.update({
                where: { workspaceId: billingWorkspaceId },
                data: { overageEnabled: false },
              });
            }
            const reason: UsageBlockReason = isStaleOverageFlag
              ? (hoshiOnlyBlocked ? 'shogo_credit_hoshi_only' : 'entitlement_expired')
              : overageBlockedElsewhere
                ? (hoshiOnlyBlocked ? 'shogo_credit_hoshi_only' : overageBlockedElsewhere)
                : hoshiOnlyBlocked
                  ? 'shogo_credit_hoshi_only'
                  : 'usage_limit_reached'
            logUsageRefused({
              workspaceId,
              billingWorkspaceId,
              memberId,
              scope,
              seatId: seat?.id ?? null,
              reason,
              window,
              usedUsd: window === 'five_hour' ? five.used : week.used,
              limitUsd: window === 'five_hour' ? limits.fiveHourUsd : limits.weeklyUsd,
            })
            await recordUnbilledUsageEvent(params, reason)
            return {
              success: false,
              error: 'Usage limit reached',
              reason,
              remainingIncludedUsd: 0,
              window,
              resetsAt,
            };
          }
        }
      }
    }

    if (chargedToWindows) {
      five.used += billedUsd;
      week.used += billedUsd;
    }

    // Shogo credit is debited from the grants themselves — the wallet's legacy
    // `promoCredit*` columns are no longer written. `spendShogoCredit` is the
    // conditional-update walk that makes concurrent debits safe.
    let shogoCreditGrantIds: string[] = [];
    if (promoCharged > 0 && shogoSource) {
      const spend = await spendShogoCredit(tx, shogoSource.workspaceId, promoCharged, now);
      promoCharged = spend.spentUsd;
      shogoCreditGrantIds = spend.grantIds;
    }

    await tx.usageWallet.update({
      where: { workspaceId: billingWorkspaceId },
      data: {
        // Window counters belong to the seat on a paid plan, not the wallet.
        ...(seat
          ? {}
          : {
              fiveHourWindowStart: five.start,
              fiveHourUsedUsd: five.used,
              weeklyWindowStart: week.start,
              weeklyUsedUsd: week.used,
            }),
        overageAccumulatedUsd,
        ...(carried
          ? { lastMonthlyReset: now, overageBilledUsd: carried.overageBilledUsd }
          : {}),
      },
    });

    if (seat) {
      await tx.member.update({
        where: { id: seat.id },
        data: {
          fiveHourWindowStart: five.start,
          fiveHourUsedUsd: five.used,
          weeklyWindowStart: week.start,
          weeklyUsedUsd: week.used,
        },
      })
    }

    await tx.usageEvent.create({
      data: {
        workspaceId,
        projectId,
        memberId,
        actionType,
        // `source: 'promo'` stays the analytics bucket for credit spend; the
        // grant ids say which credit it was.
        actionMetadata: (shogoCreditGrantIds.length > 0
          ? { ...(actionMetadata ?? {}), shogoCreditGrantIds, shogoCreditUsd: promoCharged }
          : actionMetadata ?? null) as Prisma.InputJsonValue,
        rawUsd,
        billedUsd,
        source,
        balanceBefore: Number.isFinite(balanceBefore) ? balanceBefore : 0,
        balanceAfter: Number.isFinite(balanceAfter) ? balanceAfter : 0,
      },
    });
    // The new Analytics dashboard caches one grouped scan for a short TTL; a
    // fresh event must be on the next open, not up to a minute later.
    invalidateAnalyticsCache({ workspaceId, projectId })

    const remainingIncludedUsd = limits == null
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.min(limits.fiveHourUsd - five.used, limits.weeklyUsd - week.used));

    return {
      success: true,
      remainingIncludedUsd,
      overageChargedUsd: overageCharged,
      source,
      ...(absorbedOverageBlock ? { absorbedOverageBlock } : {}),
    };
  });
}

/** Mutable rolling-window state used inside the consume transaction. */
interface RollingWindowState {
  start: Date
  used: number
}

/**
 * Apply the lazy reset for a single rolling window. If the window has never
 * opened (`start == null`) or its duration has fully elapsed, it reopens at
 * `now` with zero usage; otherwise the existing start/used are preserved.
 */
function rollWindow(
  start: Date | null | undefined,
  used: number,
  now: Date,
  durationMs: number,
): RollingWindowState {
  if (!start || now.getTime() - new Date(start).getTime() >= durationMs) {
    return { start: now, used: 0 }
  }
  return { start: new Date(start), used }
}

/**
 * One seat's rolling-window counters. Paid plans keep these on `Member` — the
 * allowance is per seat and can never be pooled — while the free tier keeps its
 * single shared allowance on the workspace `UsageWallet`.
 */
interface SeatWindowCounters {
  id: string
  fiveHourWindowStart: Date | null
  fiveHourUsedUsd: number
  weeklyWindowStart: Date | null
  weeklyUsedUsd: number
}

/**
 * Load the caller's own allowance counters. `UsageEvent.memberId` is a userId,
 * so the seat is the workspace-scoped `Member` row for that user (project
 * members are a different scope and hold no allowance).
 *
 * A member of a child workspace is a seat of the parent (SHO-343): billing
 * already counts the whole family as paid seats, so the lookup walks the
 * family — the billing workspace first, then the request workspace, then any
 * child of the billing workspace (earliest `createdAt`). One seat per user per
 * billing account: a user who is a member of both the parent and a child is
 * metered on the parent row only.
 *
 * Returns `null` when there is no seat — unattributed (`system`) usage, a
 * project-only member, or a user that has left — and callers fall back to the
 * pooled allowance (paid) or the free wallet allowance.
 */
async function findSeatWindow(
  client: { member: { findFirst: typeof prisma.member.findFirst } },
  memberId: string | null | undefined,
  billingWorkspaceId: string,
  workspaceId?: string,
): Promise<SeatWindowCounters | null> {
  if (!memberId || memberId === 'system') return null
  const select = {
    id: true,
    fiveHourWindowStart: true,
    fiveHourUsedUsd: true,
    weeklyWindowStart: true,
    weeklyUsedUsd: true,
  }
  try {
    const inBilling = await client.member.findFirst({
      where: { userId: memberId, workspaceId: billingWorkspaceId, projectId: null },
      select,
    })
    if (inBilling) return inBilling

    if (workspaceId && workspaceId !== billingWorkspaceId) {
      const inRequest = await client.member.findFirst({
        where: { userId: memberId, workspaceId, projectId: null },
        select,
      })
      if (inRequest) return inRequest
    }

    return await client.member.findFirst({
      where: {
        userId: memberId,
        projectId: null,
        workspace: { parentWorkspaceId: billingWorkspaceId },
      },
      select,
      orderBy: { createdAt: 'asc' },
    })
  } catch (err) {
    // The balance preflight runs on every AI request; a lookup failure must not
    // turn into a 500 for the caller. Returning null falls back to the pooled
    // allowance on a paid plan (never one seat's worth for the whole
    // workspace) or the free wallet allowance.
    console.warn(
      `[billing] findSeatWindow failed for member ${memberId} in workspace ${billingWorkspaceId}; falling back to the pooled allowance:`,
      (err as any)?.message ?? err,
    )
    return null
  }
}

/**
 * Determine which window blocked the request and when it next resets.
 * When both windows are full, the later reset wins (the request needs both
 * to clear), and we attribute it to the weekly window as the longer pole.
 */
function blockingWindow(
  fitsFive: boolean,
  fitsWeek: boolean,
  fiveStart: Date,
  weekStart: Date,
): { window: UsageWindowKind; resetsAt: Date } {
  const fiveResetsAt = new Date(fiveStart.getTime() + FIVE_HOUR_MS)
  const weekResetsAt = new Date(weekStart.getTime() + SEVEN_DAY_MS)
  if (!fitsFive && !fitsWeek) {
    return weekResetsAt.getTime() >= fiveResetsAt.getTime()
      ? { window: 'weekly', resetsAt: weekResetsAt }
      : { window: 'five_hour', resetsAt: fiveResetsAt }
  }
  if (!fitsWeek) return { window: 'weekly', resetsAt: weekResetsAt }
  return { window: 'five_hour', resetsAt: fiveResetsAt }
}

interface EffectivePlan {
  /**
   * Rolling-window limits for ONE seat; `null` for uncapped (enterprise)
   * plans. Pooled usage multiplies these by `seatCount` — see `resolveMeter`.
   */
  limits: WindowLimits | null
  /**
   * Whether the workspace is on a paid tier *as of `now`* — an active Stripe
   * subscription, or an unexpired grant conferring a paid plan.
   *
   * Overage is gated on this rather than on `usage_wallets.overageEnabled`
   * alone, because that column is a persisted snapshot that nothing walks
   * back when the entitlement behind it goes away: a lapsed subscription or
   * an expired license-key grant would otherwise keep metering usage into
   * `overageAccumulatedUsd` forever, and with no payment method on file that
   * balance can never be invoiced (`chargeOverageBlocks` defers it).
   * Deriving it here means expiry takes effect the moment it happens,
   * without a downgrade job to keep in sync (incident 2026-08-06).
   */
  paidTier: boolean
  /**
   * Entitled seats: paid Stripe seats plus granted free seats, min 1. This is
   * the multiplier for the pooled allowance that seatless usage meters
   * against (SHO-343). Always 1 on the free tier, which keeps its single
   * shared allowance.
   */
  seatCount: number
}

/**
 * Per-window maximum of two allowance sources. `undefined` means "this source
 * is absent"; `null` means uncapped and wins over any finite limits.
 */
function maxWindowLimits(
  a: WindowLimits | null | undefined,
  b: WindowLimits | null | undefined,
): WindowLimits | null | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  if (a === null || b === null) return null
  return {
    fiveHourUsd: Math.max(a.fiveHourUsd, b.fiveHourUsd),
    weeklyUsd: Math.max(a.weeklyUsd, b.weeklyUsd),
  }
}

/**
 * Resolve a workspace's effective plan: per-seat rolling-window limits, the
 * entitled seat count, and whether the plan is a paid tier.
 *
 * The subscription and the grant both count and the higher one wins per
 * window (SHO-343): a workspace with a $4.60/wk Business subscription and a
 * $2000/mo Business grant is entitled to the grant's allowance, and a grant
 * that confers enterprise makes the workspace uncapped. A grant has no price,
 * so its allowance comes from `getGrantAllowance` (legacy Business allowance
 * plus the `monthlyIncludedUsd` floor). With neither source the free tier's
 * single allowance applies.
 *
 * Reads are issued through the surrounding transaction client where possible
 * to stay consistent with the wallet read.
 */
async function resolveEffectivePlan(
  tx: { subscription: { findFirst: typeof prisma.subscription.findFirst } },
  workspaceId: string,
  now: Date,
): Promise<EffectivePlan> {
  const [sub, grant] = await Promise.all([
    tx.subscription.findFirst({
      where: { workspaceId, status: { in: ['active', 'trialing'] } },
      select: { planId: true, seats: true, stripePriceId: true, firstPaidAt: true, status: true },
    }),
    getActiveGrantsForWorkspace(workspaceId, now),
  ])

  const subPlan = sub ? normalizePlanId(sub.planId) ?? 'free' : null
  const grantPlan = grant.rowCount > 0 ? normalizePlanId(grant.planId) ?? 'free' : null

  // Allowances follow the price: a Business seat still on the legacy $40 price
  // keeps $9.90/week until its next renewal moves it (SHO-339).
  const subLimits = sub
    ? getPlanAllowance(subPlan, sub.stripePriceId).windowLimits
    : undefined
  const grantLimits = grantPlan
    ? getGrantAllowance(grantPlan, {
        freeSeats: grant.freeSeats,
        monthlyIncludedUsd: grant.monthlyIncludedUsd,
      }).windowLimits
    : undefined

  const combined = maxWindowLimits(subLimits, grantLimits)
  const limits = combined === undefined ? getWindowLimitsForPlan('free') : combined

  const paidTier =
    (subPlan != null && PLAN_RANK[subPlan] >= PLAN_RANK.basic) ||
    (grantPlan != null && PLAN_RANK[grantPlan] >= PLAN_RANK.basic)

  // Free tier keeps exactly one allowance; only a paid tier pools by seat.
  // A trial pools nothing (SHO-693): until the first paid invoice the workspace
  // gets the redeemer's one seat, so adding teammates to a trial workspace
  // cannot buy extra rolling windows. The status decides, not `firstPaidAt`
  // alone: an `active` subscription without it (a comp, a manually created
  // Stripe sub, a missed `invoice.payment_succeeded`) is a paying workspace and
  // keeps its per-seat pools (qa-sho343).
  const trialing =
    sub != null &&
    sub.firstPaidAt == null &&
    (sub.status === 'trialing' || sub.status === 'past_due')
  const seatCount = trialing
    ? 1
    : paidTier
      ? Math.max(1, (sub?.seats ?? 0) + (grant.freeSeats ?? 0))
      : 1

  // Whether overage may apply is decided once, by `resolveOverageEligibility`
  // (SHO-694): this resolver only answers *which tier and allowance* applies.
  return { limits, paidTier, seatCount }
}

/** Which counters a request is metered against. */
type MeterScope = 'seat' | 'pooled' | 'free'

/** The rolling-window counters a request reads and writes. */
interface MeterCounters {
  fiveHourWindowStart: Date | null
  fiveHourUsedUsd: number
  weeklyWindowStart: Date | null
  weeklyUsedUsd: number
}

interface Meter {
  /** Limits for the counters in `counters`; `null` = uncapped. */
  limits: WindowLimits | null
  paidTier: boolean
  /** The member row the debit writes to, when the request has a seat. */
  seat: SeatWindowCounters | null
  counters: MeterCounters
  scope: MeterScope
}

/**
 * The one place that decides which counters a request is metered against and
 * with what limits (SHO-343). Preflight (`checkUsageBalance`), debit
 * (`_consumeUsageTransaction`) and display (`getUsageWindows`) all go through
 * this, so they can never disagree about the row or the allowance.
 *
 *   - `seat`   — the caller has a Member row in the billing family; the
 *                allowance is that one seat's.
 *   - `pooled` — a paid workspace with no seat behind the request (agent /
 *                schedule / trigger turns, `system`, a user with no Member
 *                row, a seat lookup error). The wallet is metered against
 *                `perSeatLimits × seatCount`, never one seat's worth.
 *   - `free`   — the free tier's single shared wallet allowance.
 */
async function resolveMeter(
  client: {
    subscription: { findFirst: typeof prisma.subscription.findFirst }
    member: { findFirst: typeof prisma.member.findFirst }
  },
  opts: {
    workspaceId: string
    billingWorkspaceId: string
    memberId?: string | null
    now: Date
    wallet: MeterCounters | null
  },
): Promise<Meter> {
  const wallet: MeterCounters = opts.wallet ?? {
    fiveHourWindowStart: null,
    fiveHourUsedUsd: 0,
    weeklyWindowStart: null,
    weeklyUsedUsd: 0,
  }
  const { limits: perSeatLimits, paidTier, seatCount } = await resolveEffectivePlan(
    client,
    opts.billingWorkspaceId,
    opts.now,
  )
  const seat = paidTier
    ? await findSeatWindow(client, opts.memberId, opts.billingWorkspaceId, opts.workspaceId)
    : null

  if (seat) {
    return { limits: perSeatLimits, paidTier, seat, counters: seat, scope: 'seat' }
  }
  if (!paidTier) {
    return { limits: perSeatLimits, paidTier, seat: null, counters: wallet, scope: 'free' }
  }
  return {
    limits:
      perSeatLimits == null
        ? null
        : {
            fiveHourUsd: perSeatLimits.fiveHourUsd * seatCount,
            weeklyUsd: perSeatLimits.weeklyUsd * seatCount,
          },
    paidTier,
    seat: null,
    counters: wallet,
    scope: 'pooled',
  }
}

/**
 * One structured line whenever a request is refused for usage, so the next
 * regression can be measured instead of guessed (SHO-343).
 */
function logUsageRefused(fields: {
  workspaceId: string
  billingWorkspaceId: string
  memberId?: string | null
  scope: MeterScope
  seatId?: string | null
  reason: UsageBlockReason
  window?: UsageWindowKind
  usedUsd?: number
  limitUsd?: number | null
}): void {
  console.warn('[billing] usage refused', {
    workspaceId: fields.workspaceId,
    billingWorkspaceId: fields.billingWorkspaceId,
    memberId: fields.memberId ?? null,
    scope: fields.scope,
    seatId: fields.seatId ?? null,
    reason: fields.reason,
    window: fields.window ?? null,
    usedUsd: fields.usedUsd ?? null,
    limitUsd: fields.limitUsd ?? null,
  })
}

/**
 * Invoice and charge the next overage block once a full block of overage is
 * unbilled (see `overageBlockUsd` for the paid-trust ladder).
 *
 *   `overageAccumulatedUsd` is the marked-up USD consumed beyond included
 *   usage; `overageBilledUsd` is how much of it has been invoiced this
 *   period. Exactly one invoice is outstanding at a time and recorded as the
 *   wallet's outstanding invoice; overage stays paused until it is paid
 *   (here, or later via the `invoice.payment_succeeded` webhook after
 *   Stripe's retries / the customer paying the hosted invoice).
 *
 * `opts.reason` decides how much is invoiced:
 *   `block` (default) — a full block, only once `unbilled >= block`.
 *   `prepay`          — the workspace's first block, before any overage has
 *                       accrued (SHO-694 §E). Paid immediately off-session;
 *                       the amount becomes prepaid credit (`overageBilledUsd`
 *                       ahead of `overageAccumulatedUsd`).
 *   `cap` / `final`   — whatever is unbilled, up to one block, floored to
 *                       cents. This is what stops a spend cap at or below the
 *                       block size (and a sub-block remainder at subscription
 *                       end) from carrying forward forever. Below
 *                       `OVERAGE_MIN_INVOICE_USD` nothing is invoiced and the
 *                       remainder keeps carrying forward.
 *
 * The invoice is charged to the subscription's default payment method —
 * Checkout stores the card there, not on the customer, so an invoice
 * without it has nothing to charge. `final` reads the workspace's
 * subscription row whatever its status (it is `@@unique(workspaceId)`), so a
 * canceled subscription still yields its customer.
 *
 * Returns the number of invoices raised (0 or 1). Best effort: logs and
 * swallows errors; the preflight retries while a full block is unbilled.
 */
export async function chargeOverageBlocks(
  workspaceId: string,
  opts: { reason?: OverageChargeReason } = {},
): Promise<number> {
  const reason = opts.reason ?? 'block'
  const stripeKey = process.env.STRIPE_SECRET_KEY
  if (!stripeKey) {
    console.warn('[billing] STRIPE_SECRET_KEY unset; skipping overage block charge')
    return 0
  }

  const wallet = await prisma.usageWallet.findUnique({
    where: { workspaceId },
    select: {
      id: true,
      overageAccumulatedUsd: true,
      overageBilledUsd: true,
      overagePaidBlocks: true,
      overageHardLimitUsd: true,
      overageOutstandingInvoiceId: true,
    },
  })
  if (!wallet || wallet.overageOutstandingInvoiceId) return 0

  const blockUsd = overageBlockUsd(wallet.overagePaidBlocks)
  const unbilledUsd = wallet.overageAccumulatedUsd - wallet.overageBilledUsd

  let amountUsd: number
  if (reason === 'prepay') {
    // The first block, billed ahead of use (§E). The shared helper is the one
    // definition of "the first block is still prepaid", so the preflight and
    // this charge can never disagree about whether to raise it.
    // Reaching here needs a Stripe customer and a paid invoice below, which a
    // grant-only workspace has neither of, so this is the card-backed path.
    const prepay = overagePrepay(wallet, true)
    if (!prepay.applies || prepay.amountUsd == null) return 0
    amountUsd = prepay.amountUsd
  } else if (reason === 'block') {
    if (unbilledUsd < blockUsd) return 0
    amountUsd = blockUsd
  } else {
    // Cap / final: invoice the unbilled amount, up to one block.
    amountUsd = Math.floor(Math.min(unbilledUsd, blockUsd) * 100) / 100
    if (amountUsd < OVERAGE_MIN_INVOICE_USD) return 0
  }
  const amountCents = Math.round(amountUsd * 100)
  const partial = amountCents < Math.round(blockUsd * 100)

  const sub = await prisma.subscription.findFirst({
    where: reason === 'final'
      ? { workspaceId }
      : { workspaceId, status: { in: ['active', 'trialing'] } },
    select: { stripeCustomerId: true, stripeSubscriptionId: true, firstPaidAt: true },
  })
  if (!sub?.stripeCustomerId) {
    console.warn(`[billing] no Stripe customer for workspace ${workspaceId}; deferring overage charge (${reason})`)
    return 0
  }
  // Belt-and-braces with `resolveOverageEligibility`: never let an overage block
  // be the first real charge on a card. A trialing subscription has never been
  // charged (its first invoice is $0), so an overage invoice here would be the
  // first thing the card sees — and for the fraud trials of Nov 2026 it failed.
  if (sub.firstPaidAt == null) {
    console.warn(`[billing] workspace ${workspaceId} has no paid invoice yet; deferring overage block charge`)
    return 0
  }

  const { default: Stripe } = await import('stripe') as unknown as {
    default: new (key: string, opts?: unknown) => any
  }
  const stripe = new Stripe(stripeKey)

  // Idempotency: keyed on (workspace, paid-trust level, billed snapshot), so a
  // retry from the same wallet state reuses the same Stripe invoice. A partial
  // appends the amount, so a retry after the unbilled amount grew can't collide
  // with a key Stripe already saw with different params.
  const baseKey =
    `overage:${workspaceId}:${wallet.overagePaidBlocks}:${Math.round(wallet.overageBilledUsd * 100)}`
  const idempotencyKey = partial ? `${baseKey}:p${amountCents}` : baseKey
  const expectedCents = amountCents
  const metadata = {
    workspaceId,
    kind: 'overage_block',
    blockUsd: String(blockUsd),
    reason,
    partial: partial ? 'true' : 'false',
  }
  const itemDescription = partial
    ? `Usage overage ($${amountUsd.toFixed(2)})`
    : `Usage overage block ($${blockUsd})`

  try {
    const paymentMethod = await resolveDefaultPaymentMethod(stripe, sub)

    // Create the invoice first with `pending_invoice_items_behavior: 'exclude'`
    // and attach the item to it explicitly; otherwise Stripe holds a pending
    // item for a subscription customer's next cycle and this invoice
    // finalizes at $0.
    const invoice = await stripe.invoices.create(
      {
        customer: sub.stripeCustomerId,
        // Stripe only retries collection (Smart Retries / dunning) on
        // auto-advancing invoices.
        auto_advance: true,
        collection_method: 'charge_automatically',
        pending_invoice_items_behavior: 'exclude',
        ...(paymentMethod ? { default_payment_method: paymentMethod } : {}),
        description: 'Usage overage',
        metadata,
      },
      { idempotencyKey: `${idempotencyKey}:invoice` },
    )

    await stripe.invoiceItems.create(
      {
        customer: sub.stripeCustomerId,
        invoice: invoice.id,
        amount: expectedCents, // cents
        currency: 'usd',
        description: itemDescription,
        metadata,
      },
      { idempotencyKey: `${idempotencyKey}:item` },
    )

    const finalized = await stripe.invoices.finalizeInvoice(invoice.id)

    // Only record the charge once the invoice actually carries the amount we
    // intended; otherwise bail so the next call retries.
    if (typeof finalized?.total === 'number' && finalized.total !== expectedCents) {
      console.error('[billing] overage invoice total mismatch; not recording charge', {
        workspaceId,
        invoiceId: finalized.id,
        expectedCents,
        actualCents: finalized.total,
      })
      return 0
    }

    // Claim the charge: conditional on the snapshot we read, so a concurrent
    // call that got the same (idempotent) invoice can't record it twice.
    const claimed = await prisma.usageWallet.updateMany({
      where: { workspaceId, overageOutstandingInvoiceId: null, overageBilledUsd: wallet.overageBilledUsd },
      data: {
        overageBilledUsd: { increment: amountUsd },
        overageOutstandingInvoiceId: finalized.id,
        overageOutstandingUsd: amountUsd,
        overageOutstandingInvoiceUrl: finalized.hosted_invoice_url ?? null,
      },
    })
    if (claimed.count === 0) return 0

    let paid = finalized?.status === 'paid'
    if (!paid) {
      try {
        const payResult = await stripe.invoices.pay(finalized.id, {
          ...(paymentMethod ? { payment_method: paymentMethod } : {}),
          off_session: true,
        })
        paid = payResult?.status === 'paid'
      } catch (payErr: any) {
        console.warn('[billing] overage invoice pay attempt failed (Stripe will retry; overage paused):', {
          workspaceId,
          invoiceId: finalized.id,
          error: payErr?.message ?? payErr,
        })
      }
    }

    console.log('[billing] Invoiced overage:', {
      workspaceId,
      reason,
      amountUsd,
      partial,
      blockUsd,
      paidBlocks: wallet.overagePaidBlocks,
      invoiceId: finalized.id,
      paid,
    })

    if (paid) {
      await markOverageInvoicePaidLocal(workspaceId, finalized.id, finalized.hosted_invoice_url ?? undefined)
    }
    return 1
  } catch (err: any) {
    console.error('[billing] chargeOverageBlocks failed:', err?.message ?? err)
    return 0
  }
}

/**
 * Routed wrapper around `chargeOverageBlocks` for callers that may not be in
 * the wallet's home region (the `customer.subscription.deleted` webhook lands
 * in whichever region serves it). The wallet has one writer.
 */
export async function chargeOverage(
  workspaceId: string,
  reason: OverageChargeReason = 'block',
): Promise<number> {
  const routed = await routeWalletProvision(workspaceId, { op: 'chargeOverage', reason })
  if (routed.handled) return Number(routed.wallet?.invoiced ?? 0)
  return chargeOverageBlocks(workspaceId, { reason })
}

async function resolveDefaultPaymentMethod(
  stripe: any,
  sub: { stripeCustomerId: string; stripeSubscriptionId: string },
): Promise<string | null> {
  const idOf = (pm: unknown) => (typeof pm === 'string' ? pm : (pm as { id?: string } | null)?.id ?? null)
  try {
    const stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId)
    const fromSub = idOf(stripeSub?.default_payment_method)
    if (fromSub) return fromSub
  } catch (err: any) {
    console.warn('[billing] could not read subscription payment method:', err?.message ?? err)
  }
  try {
    const customer = await stripe.customers.retrieve(sub.stripeCustomerId)
    return idOf(customer?.invoice_settings?.default_payment_method)
  } catch (err: any) {
    console.warn('[billing] could not read customer payment method:', err?.message ?? err)
    return null
  }
}

/**
 * Settle the wallet's outstanding overage block: clears the pause, bumps the
 * lifetime paid-block count (raising the next block size), and notifies the
 * billing admins. Idempotent — only the call that actually clears the
 * matching invoice id has any effect, so the sync pay path and the
 * `invoice.payment_succeeded` webhook can both call it. Routed to the
 * wallet's home region (webhooks land in whichever region serves them).
 */
export async function markOverageInvoicePaid(
  workspaceId: string,
  invoiceId: string,
  invoiceUrl?: string,
): Promise<boolean> {
  const routed = await routeWalletProvision(workspaceId, { op: 'markOverageInvoicePaid', invoiceId, invoiceUrl })
  if (routed.handled) return Boolean(routed.wallet?.settled)
  return markOverageInvoicePaidLocal(workspaceId, invoiceId, invoiceUrl)
}

export async function markOverageInvoicePaidLocal(
  workspaceId: string,
  invoiceId: string,
  invoiceUrl?: string,
): Promise<boolean> {
  const wallet = await prisma.usageWallet.findUnique({
    where: { workspaceId },
    select: { overageOutstandingUsd: true, overagePaidBlocks: true },
  })
  // Only a full block advances the paid-trust ladder. A partial (cap / final)
  // invoice must not: four $0.50 cap invoices would otherwise earn a $100
  // block. `overagePaidBlocks` cannot change while an invoice is outstanding,
  // so the block size read here is the one the invoice was raised against.
  const fullBlock =
    wallet != null &&
    wallet.overageOutstandingUsd >= overageBlockUsd(wallet.overagePaidBlocks) - 0.005
  const settled = await prisma.usageWallet.updateMany({
    where: { workspaceId, overageOutstandingInvoiceId: invoiceId },
    data: {
      overageOutstandingInvoiceId: null,
      overageOutstandingUsd: 0,
      overageOutstandingInvoiceUrl: null,
      ...(fullBlock ? { overagePaidBlocks: { increment: 1 } } : {}),
    },
  })
  if (settled.count === 0) return false

  const updated = await prisma.usageWallet.findUnique({
    where: { workspaceId },
    select: { overageAccumulatedUsd: true },
  })
  void notifyOverageCharged(workspaceId, {
    blockAmountUsd: wallet?.overageOutstandingUsd ?? 0,
    periodOverageUsd: updated?.overageAccumulatedUsd ?? 0,
    invoiceId,
    invoiceUrl,
  })
  return true
}

/**
 * Release the wallet's outstanding overage block without counting it as
 * paid (invoice voided / marked uncollectible). Overage resumes, but the
 * trust ladder does not advance.
 */
export async function releaseOverageInvoice(workspaceId: string, invoiceId: string): Promise<boolean> {
  const routed = await routeWalletProvision(workspaceId, { op: 'releaseOverageInvoice', invoiceId })
  if (routed.handled) return Boolean(routed.wallet?.released)
  return releaseOverageInvoiceLocal(workspaceId, invoiceId)
}

export async function releaseOverageInvoiceLocal(workspaceId: string, invoiceId: string): Promise<boolean> {
  const released = await prisma.usageWallet.updateMany({
    where: { workspaceId, overageOutstandingInvoiceId: invoiceId },
    data: { overageOutstandingInvoiceId: null, overageOutstandingUsd: 0, overageOutstandingInvoiceUrl: null },
  })
  return released.count > 0
}

/**
 * Put an overage hold back on a wallet that has none (SHO-694). Used by
 * `scripts/restore-overage-holds.ts` to retroactively pause workspaces whose
 * block was voided or marked uncollectible before the hold survived a default,
 * and by any future repair. Idempotent: a wallet that already holds an invoice
 * is left alone. Routed to the wallet's home region.
 */
export async function setOverageHold(
  workspaceId: string,
  hold: { invoiceId: string; amountUsd: number; invoiceUrl: string | null },
): Promise<boolean> {
  const routed = await routeWalletProvision(workspaceId, { op: 'setOverageHold', ...hold })
  if (routed.handled) return Boolean(routed.wallet?.held)
  return setOverageHoldLocal(workspaceId, hold)
}

export async function setOverageHoldLocal(
  workspaceId: string,
  hold: { invoiceId: string; amountUsd: number; invoiceUrl: string | null },
): Promise<boolean> {
  const held = await prisma.usageWallet.updateMany({
    where: { workspaceId, overageOutstandingInvoiceId: null },
    data: {
      overageOutstandingInvoiceId: hold.invoiceId,
      overageOutstandingUsd: hold.amountUsd,
      overageOutstandingInvoiceUrl: hold.invoiceUrl,
    },
  })
  return held.count > 0
}

const OVERAGE_RECONCILE_INTERVAL_MS = 60_000
const overageReconcileLastCheck = new Map<string, number>()

/**
 * Settle a paused wallet straight from Stripe's view of its outstanding
 * invoice. Webhooks only reach the region that serves them, so without this a
 * wallet in another region would stay paused after the customer pays.
 * Throttled per workspace; called from the balance preflight.
 *
 * A `void` or `uncollectible` invoice keeps the hold (SHO-694): releasing it
 * would let a defaulted workspace run up another block. Only payment clears it
 * here; a voided invoice is released by a super-admin.
 */
export async function reconcileOutstandingOverage(workspaceId: string, invoiceId: string): Promise<boolean> {
  const stripeKey = process.env.STRIPE_SECRET_KEY
  if (!stripeKey) return false
  const last = overageReconcileLastCheck.get(workspaceId) ?? 0
  if (Date.now() - last < OVERAGE_RECONCILE_INTERVAL_MS) return false
  overageReconcileLastCheck.set(workspaceId, Date.now())

  const { default: Stripe } = await import('stripe') as unknown as {
    default: new (key: string, opts?: unknown) => any
  }
  const invoice = await new Stripe(stripeKey).invoices.retrieve(invoiceId)
  if (invoice?.status === 'paid') {
    return markOverageInvoicePaidLocal(workspaceId, invoiceId, invoice.hosted_invoice_url ?? undefined)
  }
  if (invoice?.status === 'void' || invoice?.status === 'uncollectible') {
    console.warn('[billing] overage invoice defaulted; hold kept, overage stays paused:', {
      workspaceId,
      invoiceId,
      status: invoice.status,
    })
    return false
  }
  return false
}

/**
 * @deprecated Overage now charges in paid-trust blocks via
 * `chargeOverageBlocks`. The Stripe Meter Events path is kept as a no-op
 * shim for callers that still import this symbol; it will be removed in a
 * follow-up after migration data is verified.
 */
export async function reportOverageToStripe(
  workspaceId: string,
  _amountUsd: number,
) {
  await chargeOverageBlocks(workspaceId)
}

/**
 * Re-exported from `config/subscription-statuses` so every billing caller keeps
 * finding them here, while the checkout guard and the abandoned-checkout
 * service can import the same list without pulling this service in (SHO-687).
 */
export {
  LIVE_SUBSCRIPTION_STATUSES,
  LIVE_DB_SUBSCRIPTION_STATUSES,
  isLiveSubscriptionStatus,
  normalizeSubscriptionStatus,
}

/**
 * A write would replace a live subscription on a workspace with a different
 * one, leaving the first one billing with nothing pointing at it (SHO-687).
 */
export class DuplicateSubscriptionError extends Error {
  readonly code = 'duplicate_subscription'
  constructor(
    readonly workspaceId: string,
    readonly currentSubscriptionId: string,
    readonly incomingSubscriptionId: string,
  ) {
    super(
      `Workspace ${workspaceId} already has live subscription ${currentSubscriptionId}; ` +
        `refusing to replace it with ${incomingSubscriptionId} without an explicit supersede`,
    )
    this.name = 'DuplicateSubscriptionError'
  }
}

/** The Stripe surface these helpers need, so they stay testable without Stripe. */
export type SupersedeStripe = {
  subscriptions: {
    retrieve: (id: string, params?: any) => Promise<any>
    cancel: (id: string, params?: any) => Promise<any>
  }
  invoices: { list: (params: any) => Promise<{ data: any[] }> }
  refunds: { create: (params: any, options?: any) => Promise<any> }
  invoicePayments?: { list: (params: any) => Promise<{ data: any[] }> }
}

/** What Stripe's own object tells us about the subscription a checkout produced. */
export interface IncomingSubscription {
  id: string
  customer: string | null
  /** Unix seconds, as Stripe sends it. Newest wins when two subs are live. */
  created: number
  status: string
  planId?: string | null
}

export interface SupersedeResult {
  /**
   * `none`: nothing to supersede. `kept-incoming`: the row's older live sub was
   * retired, so the caller may write the incoming one. `kept-existing`: the
   * incoming sub is the loser, so the caller must NOT write it.
   */
  action: 'none' | 'kept-incoming' | 'kept-existing'
  /** The row's sub id the caller is replacing — pass it as `supersedes`. */
  supersededSubscriptionId: string | null
  cancelledSubscriptionId: string | null
  refundId: string | null
  refundAmountCents: number
}

/**
 * Retire a subscription we are about to stop tracking, so one workspace never
 * pays for two plans (SHO-687).
 *
 * Called from every path that provisions a subscription (verify-checkout,
 * `checkout.session.completed`, `customer.subscription.created|updated`) before
 * `syncFromStripe`, because the 409 guard in `/api/billing/checkout` only runs
 * when a session is *created*: a session paid later (two tabs, a slow webhook,
 * Stripe's own abandoned-checkout recovery link) never passes it again.
 *
 * The most recently created subscription wins — it is the person's latest
 * purchase, and it is the one their plan should follow. The loser is cancelled
 * immediately (`prorate: false`, so Stripe adds no credit of its own) and the
 * unused share of its latest paid invoice is refunded to the original charge,
 * which is what a proper upgrade would have credited anyway.
 *
 * The refund carries `supersede:<loserSubId>` as its idempotency key, so a
 * replayed webhook returns the same refund instead of sending the money twice.
 */
export async function supersedeDuplicateSubscription(params: {
  stripe: SupersedeStripe
  workspaceId: string
  incoming: IncomingSubscription
}): Promise<SupersedeResult> {
  const nothing: SupersedeResult = {
    action: 'none',
    supersededSubscriptionId: null,
    cancelledSubscriptionId: null,
    refundId: null,
    refundAmountCents: 0,
  }
  const row = await prisma.subscription.findUnique({
    where: { workspaceId: params.workspaceId },
    select: { stripeSubscriptionId: true, status: true, planId: true },
  })
  if (!row || row.stripeSubscriptionId === params.incoming.id) return nothing

  // A subscription that is not live (an `incomplete` checkout, or a replay of
  // an event for one already cancelled) must never displace anything: nothing
  // has been charged for it. Checked before the row, so a replay of the loser's
  // own checkout event is a no-op rather than a write the row later refuses.
  //
  // Stripe is the source of truth, not the event payload: a redelivery, a retry
  // or an out-of-order delivery describes the subscription as it was when the
  // event was generated, so an event for a sub we already retired keeps saying
  // `active` forever. Reading only the payload meant a stale
  // `customer.subscription.updated` cancelled, refunded and emailed a second
  // time for one retirement (SHO-687 QA round 1, F2).
  const incomingNow = await readSubscriptionState(params.stripe, params.incoming)
  if (!incomingNow.live) {
    return { ...nothing, action: 'kept-existing' }
  }

  // The row can be stale (a cancellation whose webhook has not landed), so the
  // sub it names is re-read before we decide anything about it.
  const current = await retrieveStripeSubscription(params.stripe, row.stripeSubscriptionId)
  if (!current || !isLiveSubscriptionStatus(current.status)) {
    return { ...nothing, action: 'kept-incoming', supersededSubscriptionId: row.stripeSubscriptionId }
  }

  const incomingWins = incomingNow.created >= (Number(current.created) || 0)
  const loser = incomingWins
    ? { id: row.stripeSubscriptionId, planId: row.planId }
    : { id: params.incoming.id, planId: params.incoming.planId ?? null }

  const retired = await cancelAndRefundSubscription(params.stripe, loser.id)

  console.log('[Billing] duplicate subscription superseded', {
    workspaceId: params.workspaceId,
    kept: incomingWins ? params.incoming.id : row.stripeSubscriptionId,
    keptCustomer: (incomingWins ? params.incoming.customer : current.customer) ?? null,
    cancelled: loser.id,
    cancelledCustomer: (incomingWins ? current.customer : params.incoming.customer) ?? null,
    cancelledPlanId: loser.planId,
    refundId: retired.refundId,
    refundAmountCents: retired.refundAmountCents,
  })

  await notifyDuplicateSubscriptionRetired({
    workspaceId: params.workspaceId,
    planId: loser.planId,
    refundId: retired.refundId,
    refundAmountCents: retired.refundAmountCents,
  })

  return incomingWins
    ? {
        action: 'kept-incoming',
        supersededSubscriptionId: row.stripeSubscriptionId,
        cancelledSubscriptionId: loser.id,
        refundId: retired.refundId,
        refundAmountCents: retired.refundAmountCents,
      }
    : {
        action: 'kept-existing',
        supersededSubscriptionId: null,
        cancelledSubscriptionId: loser.id,
        refundId: retired.refundId,
        refundAmountCents: retired.refundAmountCents,
      }
}

/**
 * The workspace's live subscription as Stripe sees it, including the statuses
 * our row cannot store (`unpaid`, `incomplete`). Null when the workspace has
 * never reached Stripe, so a first checkout makes no API call at all.
 */
export async function findLiveStripeSubscription(params: {
  stripe: { subscriptions: { list: (p: any) => Promise<{ data: any[] }> } }
  workspaceId: string
}): Promise<{ id: string; status: string; planId: string | null } | null> {
  const customerId = await findStripeCustomerId(params.workspaceId)
  if (!customerId) return null
  const subs = await params.stripe.subscriptions.list({
    customer: customerId,
    status: 'all',
    limit: 20,
  })
  const live = (subs.data ?? []).filter((sub: any) => isLiveSubscriptionStatus(sub?.status))
  const newest = live.sort((a: any, b: any) => (Number(b.created) || 0) - (Number(a.created) || 0))[0]
  return newest
    ? { id: newest.id, status: newest.status, planId: newest.metadata?.planId ?? null }
    : null
}

/** Any customer we have ever billed this workspace on, newest row first. */
export async function findStripeCustomerId(workspaceId: string): Promise<string | null> {
  const account = await prisma.billingAccount.findUnique({
    where: { workspaceId },
    select: { stripeCustomerId: true },
  })
  if (account?.stripeCustomerId) return account.stripeCustomerId
  const row = await prisma.subscription.findUnique({
    where: { workspaceId },
    select: { stripeCustomerId: true },
  })
  const customerId = row?.stripeCustomerId ?? null
  // `apple:` and `debug_` ids are ours, not Stripe's.
  return customerId && !customerId.startsWith('apple:') && !customerId.startsWith('debug_')
    ? customerId
    : null
}

/**
 * What Stripe holds now for the subscription an event describes — the payload
 * only for ids Stripe does not own (`apple:`, `debug_`).
 *
 * Webhook payloads are a snapshot from when the event was generated, so they
 * cannot decide whether money has already been moved for a subscription
 * (SHO-687 QA round 1, F2).
 */
async function readSubscriptionState(
  stripe: SupersedeStripe,
  incoming: IncomingSubscription,
): Promise<{ live: boolean; created: number }> {
  if (incoming.id.startsWith('apple:') || incoming.id.startsWith('debug_')) {
    return { live: isLiveSubscriptionStatus(incoming.status), created: incoming.created }
  }
  const sub = await retrieveStripeSubscription(stripe, incoming.id)
  if (!sub) return { live: false, created: incoming.created }
  return {
    live: isLiveSubscriptionStatus(sub.status),
    created: Number(sub.created) || incoming.created,
  }
}

async function retrieveStripeSubscription(
  stripe: SupersedeStripe,
  subscriptionId: string,
): Promise<any | null> {
  try {
    return await stripe.subscriptions.retrieve(subscriptionId)
  } catch (err: any) {
    // A sub that no longer exists is simply not live; anything else is a
    // transient Stripe failure and must not be read as "the row is stale".
    if (err?.code === 'resource_missing' || err?.statusCode === 404) return null
    console.error('[Billing] could not re-read subscription before a supersede:', subscriptionId, err?.message ?? err)
    throw err
  }
}

/** Cancel the losing subscription and refund the unused share of its last invoice. */
export async function retireDuplicateSubscription(
  stripe: SupersedeStripe,
  subscriptionId: string,
): Promise<{ refundId: string | null; refundAmountCents: number }> {
  return cancelAndRefundSubscription(stripe, subscriptionId)
}

/** Cancel the losing subscription and refund the unused share of its last invoice. */
async function cancelAndRefundSubscription(
  stripe: SupersedeStripe,
  subscriptionId: string,
): Promise<{ refundId: string | null; refundAmountCents: number }> {
  try {
    // `prorate: false`: the credit is the refund below, never a Stripe proration
    // item on a subscription we are about to delete.
    await stripe.subscriptions.cancel(subscriptionId, { prorate: false })
  } catch (err: any) {
    // Retried by the next delivery: a cancel that failed leaves the sub live,
    // and the caller still writes the winner, so the row is honest either way.
    console.error('[Billing] could not cancel the superseded subscription:', subscriptionId, err?.message ?? err)
  }
  return refundUnusedShare(stripe, subscriptionId)
}

/**
 * Refund the unused portion of a subscription's latest paid invoice.
 *
 * Unused = what is left of the invoice's own service period. Idempotent: the
 * idempotency key is the subscription, so a webhook replay returns the same
 * refund object rather than refunding twice.
 */
async function refundUnusedShare(
  stripe: SupersedeStripe,
  subscriptionId: string,
): Promise<{ refundId: string | null; refundAmountCents: number }> {
  const none = { refundId: null, refundAmountCents: 0 }
  try {
    const invoices = await stripe.invoices.list({ subscription: subscriptionId, status: 'paid', limit: 1 })
    const invoice: any = invoices.data?.[0]
    if (!invoice || !invoice.amount_paid || invoice.amount_paid <= 0) return none

    const now = Math.floor(Date.now() / 1000)
    const start = Number(invoice.period_start) || 0
    const end = Number(invoice.period_end) || 0
    const periodSeconds = end - start
    if (!periodSeconds || end <= now) return none
    const unusedShare = Math.min(1, Math.max(0, (end - now) / periodSeconds))
    const amount = Math.floor(Number(invoice.amount_paid) * unusedShare)
    if (amount <= 0) return none

    const target = await resolveInvoicePaymentTarget(stripe, invoice)
    if (!target) {
      console.warn('[Billing] superseded invoice has no charge or payment intent to refund:', invoice.id)
      return none
    }
    const refund = await stripe.refunds.create(
      { ...target, amount, reason: 'duplicate' },
      { idempotencyKey: `supersede:${subscriptionId}` },
    )
    return { refundId: refund?.id ?? null, refundAmountCents: amount }
  } catch (err: any) {
    // The subscription is already cancelled; the money is what is left to fix.
    console.error('[Billing] refund of the superseded subscription failed:', subscriptionId, err?.message ?? err)
    return none
  }
}

/**
 * Where to send a refund for an invoice. `Invoice.charge`/`payment_intent` were
 * removed in the 2025+ API versions; the payment now lives on the invoice's
 * `invoice_payments`. Both shapes are tried so the pinned API version can move
 * without silently refunding nothing.
 */
async function resolveInvoicePaymentTarget(
  stripe: SupersedeStripe,
  invoice: any,
): Promise<{ charge: string } | { payment_intent: string } | null> {
  const idOf = (value: any): string | null =>
    typeof value === 'string' ? value : value?.id ?? null

  const legacyCharge = idOf(invoice.charge)
  if (legacyCharge) return { charge: legacyCharge }
  const legacyIntent = idOf(invoice.payment_intent)
  if (legacyIntent) return { payment_intent: legacyIntent }

  if (typeof stripe.invoicePayments?.list !== 'function') return null
  try {
    const payments = await stripe.invoicePayments.list({ invoice: invoice.id, status: 'paid', limit: 1 })
    const payment: any = payments.data?.[0]?.payment
    const charge = idOf(payment?.charge)
    if (charge) return { charge }
    const intent = idOf(payment?.payment_intent)
    if (intent) return { payment_intent: intent }
  } catch (err: any) {
    console.error('[Billing] could not read the invoice payment to refund:', invoice.id, err?.message ?? err)
  }
  return null
}

/**
 * The owner's short notice: which plan went, and what came back. Also used by
 * the sweep script's `--apply`, so a retirement is never silent.
 */
export async function notifyDuplicateSubscriptionRetired(params: {
  workspaceId: string
  planId: string | null
  refundId: string | null
  refundAmountCents: number
}): Promise<void> {
  try {
    const workspace = await prisma.workspace.findUnique({
      where: { id: params.workspaceId },
      select: {
        name: true,
        members: {
          where: { role: 'owner', projectId: null },
          select: { user: { select: { email: true } } },
          orderBy: { createdAt: 'asc' },
          take: 1,
        },
      },
    })
    const email = workspace?.members?.[0]?.user?.email
    if (!email || !workspace) return
    await sendDuplicateSubscriptionRefundEmail({
      to: email,
      workspaceName: workspace.name,
      cancelledPlanName: displayPlanName(params.planId),
      refundedAmount: params.refundId
        ? `$${(params.refundAmountCents / 100).toFixed(2)}`
        : null,
      dashboardUrl: `${getFrontendUrl()}/billing`,
    })
  } catch (err: any) {
    console.error('[Billing] duplicate-subscription notice failed:', err?.message ?? err)
  }
}

function displayPlanName(planId: string | null): string {
  if (!planId) return 'previous'
  return planId.charAt(0).toUpperCase() + planId.slice(1)
}

/**
 * Sync subscription from Stripe webhook data.
 * One row per workspace (@@unique(workspaceId)); upsert updates stripeSubscriptionId when it changes.
 *
 * That swap is the dangerous part (SHO-687): the id is the only pointer to the
 * subscription we bill against, so replacing it silently orphans the old one —
 * it keeps charging the card while the row, the plan and the portal all follow
 * the new one. A live row is therefore only swapped with an explicit
 * `supersedes`, and the caller that sets it has already retired (cancelled and
 * refunded) the subscription it names — see `supersedeDuplicateSubscription`.
 */
export async function syncFromStripe(data: {
  stripeSubscriptionId: string;
  stripeCustomerId: string;
  workspaceId: string;
  planId: string;
  /** Number of paying seats. Defaults to 1. Basic is always 1. */
  seats?: number;
  /**
   * Price id of the licensed (plan) item. Omitted by callers that do not know
   * it (mobile IAP, admin repair) — omission leaves any stored value intact
   * rather than clearing it.
   */
  stripePriceId?: string | null;
  status: SubscriptionStatus;
  billingInterval: BillingInterval;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd?: boolean;
}, options: {
  /**
   * The live subscription id this write is deliberately replacing. Only
   * `supersedeDuplicateSubscription`'s callers, the debug override and Apple
   * IAP pass it; everything else is refused rather than losing a live sub.
   */
  supersedes?: string | null;
} = {}) {
  const seats = Math.max(1, Math.floor(data.seats ?? 1));
  const priceFields =
    data.stripePriceId === undefined ? {} : { stripePriceId: data.stripePriceId };
  const status = normalizeSubscriptionStatus(data.status);
  const existing = await prisma.subscription.findUnique({
    where: { workspaceId: data.workspaceId },
    select: { stripeSubscriptionId: true, status: true },
  });
  if (
    existing &&
    existing.stripeSubscriptionId !== data.stripeSubscriptionId &&
    LIVE_DB_SUBSCRIPTION_STATUSES.includes(existing.status) &&
    options.supersedes !== existing.stripeSubscriptionId
  ) {
    throw new DuplicateSubscriptionError(
      data.workspaceId,
      existing.stripeSubscriptionId,
      data.stripeSubscriptionId,
    );
  }
  const subscription = await prisma.subscription.upsert({
    where: { workspaceId: data.workspaceId },
    create: {
      workspaceId: data.workspaceId,
      stripeSubscriptionId: data.stripeSubscriptionId,
      stripeCustomerId: data.stripeCustomerId,
      planId: data.planId,
      stripePriceId: data.stripePriceId ?? null,
      seats,
      status,
      billingInterval: data.billingInterval,
      currentPeriodStart: data.currentPeriodStart,
      currentPeriodEnd: data.currentPeriodEnd,
      cancelAtPeriodEnd: data.cancelAtPeriodEnd ?? false,
    },
    update: {
      stripeSubscriptionId: data.stripeSubscriptionId,
      stripeCustomerId: data.stripeCustomerId,
      planId: data.planId,
      ...priceFields,
      seats,
      status,
      billingInterval: data.billingInterval,
      currentPeriodStart: data.currentPeriodStart,
      currentPeriodEnd: data.currentPeriodEnd,
      cancelAtPeriodEnd: data.cancelAtPeriodEnd ?? false,
    },
  });
  // A new plan changes the agent-reply ceiling, and the queue must not wait out its cache.
  invalidateAgentReplyCapacity(data.workspaceId);
  return subscription;
}

/**
 * Record that a customer's card has paid a real invoice (SHO-409). Called from
 * `invoice.payment_succeeded`; a $0 trial invoice must never call it. Idempotent
 * under webhook retries: only rows still null are touched, so a re-subscribe on
 * the same customer keeps the paid history. Returns the number of rows updated.
 */
export async function markSubscriptionFirstPaid(
  stripeCustomerId: string,
  amountPaidCents: number,
): Promise<number> {
  if (!stripeCustomerId || amountPaidCents <= 0) return 0
  const res = await prisma.subscription.updateMany({
    where: { stripeCustomerId, firstPaidAt: null },
    data: { firstPaidAt: new Date() },
  })
  return res.count
}

/**
 * Get usage events for a workspace
 */
export async function getUsageEvents(
  workspaceId: string,
  options?: {
    projectId?: string;
    memberId?: string;
    limit?: number;
    offset?: number;
  }
) {
  return prisma.usageEvent.findMany({
    where: {
      workspaceId,
      ...(options?.projectId ? { projectId: options.projectId } : {}),
      ...(options?.memberId ? { memberId: options.memberId } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: options?.limit ?? 100,
    skip: options?.offset ?? 0,
  });
}

/**
 * Get billing account for a workspace
 */
export async function getBillingAccount(workspaceId: string) {
  return prisma.billingAccount.findUnique({
    where: { workspaceId },
  });
}

/**
 * Create or update billing account
 */
export async function upsertBillingAccount(
  workspaceId: string,
  data: {
    stripeCustomerId?: string;
    taxId?: string;
  }
) {
  return prisma.billingAccount.upsert({
    where: { workspaceId },
    create: {
      workspaceId,
      stripeCustomerId: data.stripeCustomerId,
      taxId: data.taxId,
    },
    update: {
      stripeCustomerId: data.stripeCustomerId,
      taxId: data.taxId,
    },
  });
}

/**
 * Count the distinct active workspace-level members (excludes project-only
 * memberships and pending invites). This is the denominator for active-seat
 * billing.
 */
export async function countActiveWorkspaceMembers(workspaceId: string): Promise<number> {
  // Seats are pooled across a workspace "family": the billing (parent)
  // workspace plus all of its children. A user who belongs to several
  // workspaces in the same family counts once.
  const billingWorkspaceId = await resolveBillingWorkspaceId(workspaceId)
  const children = await prisma.workspace.findMany({
    where: { parentWorkspaceId: billingWorkspaceId },
    select: { id: true },
  })
  const familyWorkspaceIds = [billingWorkspaceId, ...children.map((c: any) => c.id)]
  const rows = await prisma.member.findMany({
    where: { workspaceId: { in: familyWorkspaceIds }, projectId: null },
    select: { userId: true },
  })
  const unique = new Set(rows.map((r: any) => r.userId))
  return Math.max(1, unique.size)
}

/**
 * Whether `workspaceId` may add `adding` more seats right now (SHO-422).
 *
 * A trialing subscription never holds more than `TRIAL_MAX_SEATS` seats: the
 * card is not charged until the trial ends, so a large trial is a large charge
 * to a card we cannot collect on. Resolves the *billing* workspace, so a child
 * workspace counts against its parent's pooled seats.
 *
 * Every seat-increasing path calls this one function — trial checkout, member
 * joins, invitations, invite links — and none of them does its own check.
 * Any status other than `trialing` is unaffected.
 */
export async function assertTrialSeatRoom(
  workspaceId: string,
  adding = 1,
): Promise<{ ok: boolean; code?: 'trial_seat_limit'; maxSeats?: number }> {
  if (isLocalMode) return { ok: true }
  const billingWorkspaceId = await resolveBillingWorkspaceId(workspaceId)
  const sub = await prisma.subscription.findFirst({
    where: { workspaceId: billingWorkspaceId, status: { in: ['trialing'] } },
    select: { id: true },
  })
  if (!sub) return { ok: true }
  const [members, grant] = await Promise.all([
    countActiveWorkspaceMembers(billingWorkspaceId),
    getActiveGrantsForWorkspace(billingWorkspaceId),
  ])
  if (members + adding - grant.freeSeats > TRIAL_MAX_SEATS) {
    return { ok: false, code: 'trial_seat_limit', maxSeats: TRIAL_MAX_SEATS }
  }
  return { ok: true }
}

/**
 * Whether a workspace member may change billing for the workspace: the owner,
 * an admin, or a member explicitly granted billing admin. Used by the routes
 * that spend money on the workspace's card (checkout, portal, end-trial).
 */
export function canManageBilling(
  member: { role?: string | null; isBillingAdmin?: boolean | null } | null | undefined,
): boolean {
  if (!member) return false
  return member.role === 'owner' || member.role === 'admin' || member.isBillingAdmin === true
}

/**
 * Sync the Stripe seat quantity for a workspace's subscription so it matches
 * the count of distinct active workspace-level members.
 *
 * - Pro/Business plans: updates the existing per-seat subscription item with
 *   `proration_behavior: 'always_invoice'`, so additions are billed
 *   immediately (Cursor-style active seats) and removals appear as account
 *   credit on the next invoice.
 * - Basic plan: no-op (single user only).
 * - No active subscription: no-op (free tier; seats not billed).
 *
 * Returns `{ ok, planId, seats }` on success or `{ ok: false, reason }`
 * when the sync was skipped. Errors are caught and logged, never thrown.
 */
export async function syncSeatsFromMembership(
  workspaceId: string,
): Promise<{ ok: boolean; planId?: string; seats?: number; reason?: string }> {
  if (isLocalMode) return { ok: false, reason: 'local_mode' }

  try {
    // A child workspace has no subscription of its own — its members count
    // against the parent's pooled seats, so sync the parent's subscription.
    const billingWorkspaceId = await resolveBillingWorkspaceId(workspaceId)

    const sub = await prisma.subscription.findFirst({
      where: { workspaceId: billingWorkspaceId, status: { in: ['active', 'trialing'] } },
    })
    if (!sub) return { ok: false, reason: 'no_active_subscription' }

    const planId = sub.planId.toLowerCase()
    if (planId === 'basic' || planId.startsWith('basic')) {
      return { ok: false, reason: 'basic_plan_single_seat' }
    }

    const totalMembers = await countActiveWorkspaceMembers(billingWorkspaceId)
    const grant = await getActiveGrantsForWorkspace(billingWorkspaceId)
    // v1: enforce a minimum of 1 paid Stripe seat. If a grant exceeds the
    // member count we still bill 1 seat so the Stripe subscription stays
    // active. Revisit later by pausing the seat item entirely when a
    // grant fully covers all members.
    let desiredStripeSeats = Math.max(1, totalMembers - grant.freeSeats)
    // Backstop for the trial seat cap (SHO-422): a trialing subscription never
    // pushes a quantity above `TRIAL_MAX_SEATS`, whatever path added the
    // members (import, move, machine-sync). The join paths refuse first; this
    // catches the ones that do not go through them.
    if (sub.status === 'trialing' && desiredStripeSeats > TRIAL_MAX_SEATS) {
      console.warn('[billing] clamping trial seats to TRIAL_MAX_SEATS', {
        workspaceId: billingWorkspaceId,
        wanted: desiredStripeSeats,
        maxSeats: TRIAL_MAX_SEATS,
        totalMembers,
      })
      desiredStripeSeats = TRIAL_MAX_SEATS
    }
    // The wallet's included USD reflects total *entitled* seats: the paid
    // Stripe seats plus the granted free seats. Using `totalMembers` here was
    // a bug — when a grant's free seats exceed the member count (e.g. a 5-seat
    // grant on a 1-member personal workspace) it dropped the granted seats'
    // included usage entirely, and clobbered the larger allocation that
    // `allocateMonthlyIncluded` had just written. This keeps the two functions
    // in agreement: `desiredStripeSeats + grant.freeSeats` always equals
    // `allocateMonthlyIncluded`'s `seats + grant.freeSeats`.
    const includedUsd =
      getMonthlyIncludedForPlan(sub.planId, desiredStripeSeats + grant.freeSeats) +
      grant.monthlyIncludedUsd

    if (desiredStripeSeats === sub.seats) {
      // Already in sync — still ensure the wallet allocation matches.
      await prisma.usageWallet.updateMany({
        where: { workspaceId: billingWorkspaceId },
        data: {
          monthlyIncludedUsd: includedUsd,
          monthlyIncludedAllocationUsd: includedUsd,
        },
      })
      return { ok: true, planId: sub.planId, seats: desiredStripeSeats }
    }

    const stripeKey = process.env.STRIPE_SECRET_KEY
    if (!stripeKey) {
      console.warn('[billing] STRIPE_SECRET_KEY unset; updating local seats only')
      await prisma.subscription.update({
        where: { id: sub.id },
        data: { seats: desiredStripeSeats },
      })
      await prisma.usageWallet.updateMany({
        where: { workspaceId: billingWorkspaceId },
        data: {
          monthlyIncludedUsd: includedUsd,
          monthlyIncludedAllocationUsd: includedUsd,
        },
      })
      return { ok: true, planId: sub.planId, seats: desiredStripeSeats, reason: 'stripe_unconfigured' }
    }

    const { default: Stripe } = await import('stripe') as unknown as {
      default: new (key: string, opts?: unknown) => any
    }
    const stripe = new Stripe(stripeKey)

    // Find the per-seat licensed subscription item — it's the one whose price
    // is not the metered overage price. We avoid hard-coding the price id so
    // monthly/annual swaps don't break sync.
    const stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId)
    const overageCfg = getOveragePriceConfig()
    const seatItem = stripeSub.items?.data?.find(
      (it: any) => it.price?.id !== overageCfg.priceId
        && it.price?.recurring?.usage_type !== 'metered',
    )
    if (!seatItem) {
      console.warn(`[billing] no seat item found on subscription ${sub.stripeSubscriptionId}`)
      return { ok: false, reason: 'no_seat_item' }
    }

    await stripe.subscriptionItems.update(seatItem.id, {
      quantity: desiredStripeSeats,
      // Bill the difference immediately on add, credit on remove. This matches
      // Cursor-style "billing adjusts immediately" behavior and avoids
      // surprise lump sums at period end.
      proration_behavior: 'always_invoice',
    })

    await prisma.subscription.update({
      where: { id: sub.id },
      data: { seats: desiredStripeSeats },
    })

    await prisma.usageWallet.updateMany({
      where: { workspaceId: billingWorkspaceId },
      data: {
        monthlyIncludedUsd: includedUsd,
        monthlyIncludedAllocationUsd: includedUsd,
      },
    })

    console.log('[billing] Synced seats from membership:', {
      workspaceId: billingWorkspaceId,
      planId: sub.planId,
      previousSeats: sub.seats,
      newStripeSeats: desiredStripeSeats,
      totalMembers,
      grantedFreeSeats: grant.freeSeats,
    })
    return { ok: true, planId: sub.planId, seats: desiredStripeSeats }
  } catch (err: any) {
    console.error('[billing] syncSeatsFromMembership failed:', err?.message ?? err)
    return { ok: false, reason: 'error' }
  }
}

/**
 * Toggle usage-based pricing (overage) and optional hard limit for a workspace.
 */
export async function setUsageBasedPricing(
  workspaceId: string,
  options: { overageEnabled: boolean; overageHardLimitUsd?: number | null },
) {
  const routed = await routeWalletProvision(workspaceId, {
    op: 'setUsageBasedPricing',
    overageEnabled: options.overageEnabled,
    overageHardLimitUsd: options.overageHardLimitUsd ?? null,
  })
  if (routed.handled) return routed.wallet
  return setUsageBasedPricingLocal(workspaceId, options)
}

/** Thrown when a workspace without a payment method tries to enable overage. */
export const OVERAGE_REQUIRES_SUBSCRIPTION = 'overage_requires_subscription'

/** Thrown when an otherwise-paid workspace cannot be billed for overage yet (SHO-694). */
export const OVERAGE_REQUIRES_PAID_PLAN = 'overage_requires_paid_plan'

/**
 * The refusal for turning overage on before the account can pay for it. Carries
 * the specific `reason` so the route can send the matching one-line message.
 */
export class OverageRequiresPaidPlanError extends Error {
  readonly reason: OverageBlockedReason

  constructor(reason: OverageBlockedReason) {
    super(OVERAGE_REQUIRES_PAID_PLAN)
    this.name = 'OverageRequiresPaidPlanError'
    this.reason = reason
  }
}

export async function setUsageBasedPricingLocal(
  workspaceId: string,
  options: { overageEnabled: boolean; overageHardLimitUsd?: number | null },
) {
  const now = new Date()
  workspaceId = await resolveBillingWorkspaceId(workspaceId)

  // Enabling overage commits the workspace to paying for usage beyond its
  // included windows, so it requires something to bill against. Without an
  // active subscription `chargeOverageBlocks` can only defer, so the balance
  // accrues uncollectably — gate on the entitlement rather than trusting the
  // caller (incident 2026-08-06).
  let hardLimitUsd = options.overageHardLimitUsd ?? null
  if (options.overageEnabled) {
    const [activeSub, grant, current] = await Promise.all([
      prisma.subscription.findFirst({
        where: { workspaceId, status: { in: ['active', 'trialing'] } },
        select: { id: true },
      }),
      getActiveGrantsForWorkspace(workspaceId, now),
      prisma.usageWallet.findUnique({
        where: { workspaceId },
        select: { overageEnabled: true, overageOutstandingInvoiceId: true },
      }),
    ])
    if (!activeSub) {
      const grantPlan = normalizePlanId(grant.planId)
      const hasPaidGrant = !!grantPlan && PLAN_RANK[grantPlan] >= PLAN_RANK.basic
      if (!hasPaidGrant) throw new Error(OVERAGE_REQUIRES_SUBSCRIPTION)
      // Grant-conferred paid plan with no card on file: the workspace may
      // tighten the cap but never raise or remove it.
      hardLimitUsd = Math.min(
        hardLimitUsd ?? GRANT_ONLY_OVERAGE_HARD_LIMIT_USD,
        GRANT_ONLY_OVERAGE_HARD_LIMIT_USD,
      )
    } else if (!current?.overageEnabled) {
      // Turning it on (not editing the cap of an already-on setting): the
      // subscription must be active, have paid an invoice, have a card on file
      // and have no unpaid block (SHO-694).
      const eligibility = await evaluateOverageEligibility(workspaceId, current ?? null, now)
      if (!eligibility.eligible) throw new OverageRequiresPaidPlanError(eligibility.reason ?? 'no_payment_method')
    }
  }

  return prisma.usageWallet.upsert({
    where: { workspaceId },
    create: {
      workspaceId,
      monthlyIncludedUsd: 0,
      // Overage is a paid-plan feature, so seed with $0 here. The free-tier
      // daily allowance is applied via `allocateFreeWallet` for free
      // workspaces (which run that path before they'd hit this one).
      dailyIncludedUsd: 0,
      overageEnabled: options.overageEnabled,
      overageHardLimitUsd: hardLimitUsd,
      anniversaryDay: now.getDate(),
      lastDailyReset: now,
      lastMonthlyReset: now,
    },
    update: {
      overageEnabled: options.overageEnabled,
      overageHardLimitUsd: hardLimitUsd,
    },
  });
}

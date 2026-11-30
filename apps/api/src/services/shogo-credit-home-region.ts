// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Only a workspace's home region may write its Shogo credit.
 *
 * `shogo_credit_grants` and `usage_wallets` are home-region owned: they are
 * running balances, not a ledger logical replication can merge, so two regions
 * writing the same workspace's rows diverge (last write wins) instead of
 * settling on one answer. `grantShogoCredit` / `revokeShogoCredit` therefore
 * refuse to write outside the home region, and the writers that can terminate
 * anywhere — the LinkedIn reward callback (a GET, so the router skips it), the
 * email-verification hook (`/api/auth` is skipped), admin approve/revoke and
 * ban (pinned to the primary) — forward the write here over
 * `routeToHomeRegion` → `POST /api/internal/shogo-credit`.
 *
 * A caller must NEVER fall back to a local write when the home region is
 * unreachable: that collision is the bug this module exists to remove. Ask the
 * sender to retry instead.
 */

import { homeWorkspaceIds } from '../lib/region'
import { routeToHomeRegion } from '../lib/home-region-route'

/** The internal endpoint that performs a Shogo credit write in the home region. */
export const SHOGO_CREDIT_FORWARD_PATH = '/api/internal/shogo-credit'

/** The operations `/api/internal/shogo-credit` accepts. */
export type ShogoCreditForwardOp = 'learn_reward' | 'signup_grant' | 'signup_approve' | 'signup_revoke'

/** A credit write that would have landed outside the workspace's home region. */
export class ShogoCreditNotInHomeRegionError extends Error {
  readonly code = 'shogo_credit_not_in_home_region'
  constructor(readonly workspaceId: string) {
    super(`Shogo credit for workspace ${workspaceId} may only be written in its home region`)
    this.name = 'ShogoCreditNotInHomeRegionError'
  }
}

/** The home region was known but could not take the write; nothing was written. */
export class ShogoCreditHomeRegionUnavailableError extends Error {
  readonly code = 'shogo_credit_home_region_unavailable'
  constructor(readonly workspaceId: string) {
    super(`The home region for workspace ${workspaceId} is unavailable; no credit was written`)
    this.name = 'ShogoCreditHomeRegionUnavailableError'
  }
}

/** The home region understood the write and refused it. Definitive: do not retry. */
export class ShogoCreditHomeRegionRejectedError extends Error {
  readonly code = 'shogo_credit_home_region_rejected'
  constructor(
    readonly workspaceId: string,
    readonly status: number,
    readonly detail: unknown,
  ) {
    super(`The home region for workspace ${workspaceId} refused the credit write (${status})`)
    this.name = 'ShogoCreditHomeRegionRejectedError'
  }
}

/** True when `err` says the write did not happen because the home region was down. */
export function isShogoCreditHomeRegionUnavailable(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'shogo_credit_home_region_unavailable'
}

/**
 * Throw unless this region is the single writer for `workspaceId`'s credit.
 *
 * `homeWorkspaceIds` answers `null` in single-region / local / desktop mode
 * (every workspace is ours) without touching the database, so those modes pay
 * nothing and keep working as before.
 */
export async function assertShogoCreditHomeRegion(workspaceId: string): Promise<void> {
  const home = await homeWorkspaceIds([workspaceId])
  if (home && !home.has(workspaceId)) throw new ShogoCreditNotInHomeRegionError(workspaceId)
}

/**
 * Run a credit write in `workspaceId`'s home region.
 *
 * `local` performs the write here; it only ever runs when this region IS the
 * home region (or there is only one). Every other outcome either returns the
 * home region's own reply or throws — never a local write, which is what would
 * let two regions write the same balance.
 */
export async function runInCreditHomeRegion<T>(
  workspaceId: string,
  op: ShogoCreditForwardOp,
  body: Record<string, unknown>,
  local: () => Promise<T>,
): Promise<T> {
  const res = await routeToHomeRegion<T>(workspaceId, SHOGO_CREDIT_FORWARD_PATH, {
    op,
    workspaceId,
    ...body,
  })
  if (res.outcome === 'local') return local()
  if (res.outcome === 'forwarded') {
    // A 2xx with no reply cannot be read as success: retrying is safe (every op
    // is idempotent), claiming a grant that may not exist is not.
    if (res.data === null || res.data === undefined) {
      throw new ShogoCreditHomeRegionUnavailableError(workspaceId)
    }
    return res.data
  }
  if (res.outcome === 'rejected') {
    throw new ShogoCreditHomeRegionRejectedError(workspaceId, res.status ?? 500, res.error)
  }
  throw new ShogoCreditHomeRegionUnavailableError(workspaceId)
}

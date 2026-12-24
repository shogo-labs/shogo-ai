// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Sentinel ids embedded in the API server's own proxy token
 * (`internal-proxy-config.ts`). Title generation is tagged internal +
 * non-billable, so these never debit a wallet or accumulate into a billing
 * session regardless of whether they map to real rows.
 *
 * They are also the proxy's test for "this call is the API server itself": only
 * a token carrying both may mark a completion non-billable with
 * `x-shogo-usage-tag` (`routes/ai-proxy.ts` `resolveInternalUsage`). A token
 * naming either one is signed with its own key and lives at most
 * `MAX_SYSTEM_TOKEN_LIFETIME_SEC` (`ai-proxy-token.ts`).
 */
export const SYSTEM_PROJECT_ID = 'system'
export const SYSTEM_WORKSPACE_ID = 'system'

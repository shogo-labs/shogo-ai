// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Preflight checks for the e2e test-user sweep (`scripts/cleanup-e2e-test-users.ts`).
 *
 * The nightly `E2E Cleanup` workflow failed every run with a Prisma
 * `ECONNREFUSED` because `secrets.DATABASE_URL` does not exist in any scope it
 * can select (#2384): GitHub resolves a missing secret to "", and the Postgres
 * driver then falls back to `localhost:5432`. These checks turn that into an
 * explicit "the secret is missing" before the first query.
 *
 * Kept free of Prisma so it can be exercised without a database.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

/** Flags the sweep used to take and no longer honours. */
export const REMOVED_CLEANUP_FLAGS = ['--email-pattern'] as const

function isCi(env: Record<string, string | undefined>): boolean {
  const ci = env.CI?.trim().toLowerCase()
  return !!ci && ci !== 'false' && ci !== '0'
}

/**
 * Why the sweep must not touch the database, or null when it may go on.
 *
 *   - Local mode runs on the desktop SQLite file, so there is no URL to check.
 *   - A blank URL is always refused: it means the secret was never created.
 *   - A loopback URL is refused only in CI, where the job has no local
 *     database; on a laptop it is the normal dev setup.
 *
 * A URL that does not parse is left for Prisma to report.
 */
export function e2eCleanupDatabaseRefusal(
  url: string | undefined,
  env: Record<string, string | undefined>,
): string | null {
  if (env.SHOGO_LOCAL_MODE === 'true') return null
  if (!url || !url.trim()) {
    return (
      'DATABASE_URL is not set (or is empty). In CI this means the secret is missing ' +
      'from the selected GitHub environment; refusing to fall back to localhost.'
    )
  }
  if (!isCi(env)) return null

  let host: string
  try {
    host = new URL(url.trim()).hostname.replace(/^\[|\]$/g, '').toLowerCase()
  } catch {
    return null
  }
  if (LOOPBACK_HOSTS.has(host)) {
    return `DATABASE_URL points at ${host} inside CI, where the cleanup job has no local database.`
  }
  return null
}

/**
 * Refuses a flag the sweep no longer honours, so a manual run never silently
 * widens to every e2e account. `--email-pattern` only fed the old `contains`
 * pre-filter, which matched no real e2e address; the sweep now matches exactly
 * what `isE2eTestEmail` accepts (`e2e-*@mailnull.com`).
 */
export function removedCleanupFlagRefusal(args: readonly string[]): string | null {
  for (const flag of REMOVED_CLEANUP_FLAGS) {
    if (args.some((a) => a === flag || a.startsWith(`${flag}=`))) {
      return `${flag} was removed: the sweep matches e2e-*@mailnull.com (isE2eTestEmail) only. Drop the flag.`
    }
  }
  return null
}

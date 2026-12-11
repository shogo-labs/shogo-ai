// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Host-supplied App database for a single-project ("hosted App") runtime.
 *
 * A host (e.g. Odin's App builder) can hand one running App its own Postgres
 * database through {@link HOSTED_APP_DATABASE_URL_ENV}. The host owns that
 * database's schema — one schema per App with a DML-only role — so the runtime
 * hands the URL to the App's API sidecar and to `shogo generate`, and never
 * pushes a schema to it.
 *
 * This must NOT reuse `SHOGO_APP_DATABASE_URL`: that name already belongs to
 * the desktop app's own `shogo.db` (set in
 * `apps/desktop/src/local-server.ts`), which the API runs on and every agent
 * runtime inherits. Pointing a hosted App at `SHOGO_APP_DATABASE_URL` would
 * make the App server open the desktop's database.
 */
import { isWorkspaceRuntimeMode } from './workspace-runtime-mode'

/** The env var a host sets to give a single-project runtime its App database. */
export const HOSTED_APP_DATABASE_URL_ENV = 'SHOGO_HOSTED_APP_DATABASE_URL'

/**
 * The host-supplied App database URL in `env`, or null when unset/blank.
 *
 * Unconditional: a caller that must restrict this to a single-project runtime
 * should use {@link runtimeHostedAppDatabaseUrl} instead.
 */
export function hostedAppDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = (env[HOSTED_APP_DATABASE_URL_ENV] ?? '').trim()
  return url.length > 0 ? url : null
}

/**
 * The host database THIS runtime must serve, or null.
 *
 * Only a single-project runtime takes one: a workspace runtime hands each
 * attached project its own connection string through `WORKSPACE_DATABASE_URLS`
 * and must never fall back to one shared host database.
 */
export function runtimeHostedAppDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  if (isWorkspaceRuntimeMode(env)) return null
  return hostedAppDatabaseUrl(env)
}

/**
 * Wording shared by every surface that reports a skipped schema push, so the
 * sync result, `server_sync` and the system prompt never drift.
 */
export const HOST_OWNS_SCHEMA_NOTE =
  'Schema regenerated but not pushed: the host owns this database schema and must apply the change.'

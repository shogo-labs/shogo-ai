// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Heuristic that decides whether a published app needs a SERVER-BACKED publish
 * (a running `server.tsx` pod fronting `/api/*`) or can ship as a purely static
 * export to Object Storage.
 *
 * Pulled into its own pure module so the rule is unit-testable without booting
 * the whole runtime. Consumed by the `/agent/server-info` route in server.ts
 * (which reads the files) and by the publish flow via that endpoint.
 *
 * An app is server-backed when ANY of:
 *   - its Prisma schema declares at least one `model` (it has a DB the app
 *     reads/writes at runtime), OR
 *   - `custom-routes.ts` registers any Hono route (`app.get/post/...`), OR
 *   - a `custom`-stack project declares its own `server` in
 *     `shogo.preview.json` (`{ command, routes }`).
 *
 * The presence of `server.tsx` alone is NOT a signal: the runtime template
 * always ships one, so a purely-static app (no models, no custom routes) stays
 * on the cheaper static path.
 */

export interface StaticServerSignal {
  /** Shell command the project runs as its server. */
  command: string
  /** Routes that reach it; everything else stays static. */
  routes: string[]
}

export interface ServerBackedSignals {
  /** Contents of `prisma/schema.prisma`, or null if absent. */
  schemaSource: string | null
  /** Contents of `custom-routes.ts`, or null if absent. */
  customRoutesSource: string | null
  /** Whether `server.tsx` exists (informational only). */
  hasServerFile: boolean
  /**
   * The `server` block of `shogo.preview.json`, when the project declares its
   * own server next to a static build (a `custom` stack).
   */
  staticServer?: StaticServerSignal | null
  /** Whether the build ships a `404.html` (what a published miss answers with). */
  hasNotFoundPage?: boolean
}

export interface ServerBackedResult {
  serverBacked: boolean
  hasModels: boolean
  hasCustomRoutes: boolean
  hasServerFile: boolean
  /** The routes the project's own server answers, when it declares one. */
  routes?: string[]
  /** The not-found document a published miss is served from, when the build has one. */
  notFound?: string
}

/** True when the Prisma schema declares at least one `model Foo { ... }`. */
export function schemaHasModels(schemaSource: string | null): boolean {
  if (!schemaSource) return false
  return /^\s*model\s+\w+\s*\{/m.test(schemaSource)
}

/** True when custom-routes.ts registers any Hono route handler. */
export function hasRegisteredRoutes(customRoutesSource: string | null): boolean {
  if (!customRoutesSource) return false
  return /\bapp\.(get|post|put|patch|delete|all|use)\s*\(/.test(customRoutesSource)
}

/** Combine the signals into the server-backed decision. */
export function evaluateServerBacked(signals: ServerBackedSignals): ServerBackedResult {
  const hasModels = schemaHasModels(signals.schemaSource)
  const hasCustomRoutes = hasRegisteredRoutes(signals.customRoutesSource)
  const staticServer = signals.staticServer ?? null
  return {
    serverBacked: hasModels || hasCustomRoutes || staticServer !== null,
    hasModels,
    hasCustomRoutes,
    hasServerFile: signals.hasServerFile,
    ...(staticServer ? { routes: [...staticServer.routes] } : {}),
    ...(staticServer && signals.hasNotFoundPage ? { notFound: '/404.html' } : {}),
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import type { Context } from 'hono'
import type { PreviewManager } from './preview-manager'

/**
 * `regenerate=1` (query string) or a JSON body `{ "regenerate": true }`.
 * An explicit `0`/`false` in the query wins over the body, so a caller can turn
 * the flag off on a URL that also carries a body.
 */
export async function previewRestartWantsRegenerate(c: Context): Promise<boolean> {
  const flag = c.req.query('regenerate')
  if (flag === '1' || flag === 'true') return true
  if (flag === '0' || flag === 'false') return false
  try {
    const body = await c.req.json()
    return (body as { regenerate?: unknown } | null)?.regenerate === true
  } catch {
    return false
  }
}

/**
 * Shared body of every preview-restart route (`/preview/restart`,
 * `/preview/rebuild`, `/p/:projectId/preview/restart`).
 *
 * A plain restart reuses whatever generated outputs are on disk, so it can
 * never recover a workspace whose `server.tsx` + `src/generated/` came from a
 * bundled image or from a generate that raced the deps install. With
 * `regenerate` the route runs `sync()` — generate → db push → sidecar restart —
 * and merges its `{ ok, phase, error? }` into the restart response. Without the
 * flag the response is exactly what it was before (SHO-617).
 */
export async function restartPreview(pm: PreviewManager, c: Context) {
  const regenerate = await previewRestartWantsRegenerate(c)
  const result = await pm.restart()
  if (!regenerate) return result
  return { ...result, ...(await pm.sync()) }
}

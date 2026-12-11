// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * What to tell a person when a project import does not go through.
 *
 * A failed import used to surface whatever bytes came back: an empty body
 * (`Import failed with status 413`), our route's raw JSON, or Cloudflare's
 * HTML error page (SHO-661). Three caps can answer a 413 and they are all
 * invisible to the client, so the mapping is by what the body tells us, never
 * by guessing which proxy refused — except when we know the file itself is
 * over the cloud edge's cap.
 */

/** Pro+ import bundle cap; mirrors `MAX_TOTAL_SIZE_PRO` in the API route. */
export const PROJECT_IMPORT_MAX_BYTES = 500 * 1024 * 1024

/**
 * The cloud edge (Cloudflare, Business zone) answers a bodiless 413 above
 * ~200 MB before the request reaches the API, so a plan that allows 500 MB
 * still cannot upload that much over cloud (SHO-661 §C). `Infinity` once
 * imports upload straight to object storage instead of through the edge.
 */
export const CLOUD_IMPORT_EDGE_CAP_BYTES = 200 * 1024 * 1024

const PLAN_CAP_MESSAGE =
  'Imports are limited to 500 MB on Pro and up, and 50 MB on Free and Basic.'

function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1)
}

/** The message our own routes put in a JSON body, if the body is JSON. */
function jsonErrorMessage(bodyText: string): string | null {
  const text = bodyText.trim()
  if (!text.startsWith('{')) return null
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown }
    const error = body?.error
    if (typeof error === 'string' && error.trim()) return error.trim()
    if (error && typeof error === 'object') {
      const message = (error as { message?: unknown }).message
      if (typeof message === 'string' && message.trim()) return message.trim()
    }
    if (typeof body?.message === 'string' && body.message.trim()) return body.message.trim()
  } catch {
    return null
  }
  return null
}

/**
 * A readable message for a failed `POST /api/projects/import`.
 *
 * - A JSON `{ error }` from our route is the plan-gated truth; show it.
 * - A 413 whose body is empty or not JSON came from Bun, nginx or Cloudflare:
 *   explain the size limits instead of showing their HTML.
 * - Anything else: the status, never raw HTML.
 */
export function importErrorMessage(
  status: number,
  bodyText: string,
  fileSize?: number,
): string {
  const fromBody = jsonErrorMessage(bodyText)
  if (fromBody) return fromBody

  const size = fileSize && fileSize > 0 ? ` (${megabytes(fileSize)} MB)` : ''
  if (status === 413) {
    if (fileSize && fileSize > CLOUD_IMPORT_EDGE_CAP_BYTES) {
      return (
        `This file is too large to upload${size}. ` +
        `Cloud imports are limited to about ${megabytes(CLOUD_IMPORT_EDGE_CAP_BYTES)} MB right now; ` +
        'importing the same project from the desktop app has no such limit.'
      )
    }
    return `This file is too large to upload${size}. ${PLAN_CAP_MESSAGE}`
  }

  return `Import failed (status ${status})`
}

/**
 * Refuse an archive we already know is over the plan cap, before spending
 * minutes uploading it only to be told no.
 */
export function assertImportSize(fileSize: number): void {
  if (fileSize > PROJECT_IMPORT_MAX_BYTES) {
    throw new Error(
      `This file is too large to upload (${megabytes(fileSize)} MB). ${PLAN_CAP_MESSAGE}`,
    )
  }
}

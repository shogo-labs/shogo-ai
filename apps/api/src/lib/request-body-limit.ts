// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Bun's request-body cap for the cloud API (`Bun.serve({ maxRequestBodySize })`).
 *
 * Bun's own default is 128 MB and it answers with a bodiless 413 before any
 * handler runs, so a Pro+ project import bundle between 128 MB and the route's
 * 500 MB cap (`MAX_TOTAL_SIZE_PRO`) never reached the import route at all —
 * Russell's 213 MB project import failed this way (SHO-661).
 *
 * Kept just above the two real ceilings (the route's 500 MB plan cap and the
 * Hono `bodyLimit` that fronts it) so Bun never answers before they get the
 * chance to; this file must not become a third, tighter limit. Local mode has
 * no ceiling (`local-server.ts`: `Number.MAX_SAFE_INTEGER`, SHO-627).
 */
export const API_MAX_REQUEST_BODY_BYTES = 512 * 1024 * 1024

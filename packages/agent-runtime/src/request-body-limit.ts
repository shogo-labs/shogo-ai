// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Bun's request-body cap for the runtime (`Bun.serve({ maxRequestBodySize })`).
 *
 * Bun's own default is 128 MB and it answers with a bodiless 413 before any
 * handler runs, so a 200 MB chat attachment would never reach the route.
 *
 * Cloud keeps the 4 GiB stop described in `server.ts` (durable-backup hydrate
 * of a full project tarball). Local mode has no ceiling at all (SHO-627): the
 * bytes land on the user's own disk and every large path streams straight to a
 * file, so nothing needs the stop — `Number.MAX_SAFE_INTEGER` is the largest
 * value Bun accepts, i.e. effectively unbounded.
 */
export const CLOUD_MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024 * 1024

export function maxRequestBodyBytes(): number {
  return process.env.SHOGO_LOCAL_MODE === 'true' ? Number.MAX_SAFE_INTEGER : CLOUD_MAX_REQUEST_BODY_BYTES
}

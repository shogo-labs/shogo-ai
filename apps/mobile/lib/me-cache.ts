// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * One `GET /api/me` per signed-in user (SHO-705).
 *
 * The root gate, the admin checks, the sidebar and whats-new all ask for the
 * same answer while the app boots, and each used to pay its own round trip —
 * three `/api/me` requests on a cold load, one of them seconds deep. This keeps
 * a single in-flight promise and a single cached answer, keyed by user id so an
 * account switch (or a sign-out) asks again.
 */
import { createHttpClient } from './api'

export interface MeResponse {
  ok?: boolean
  data?: Record<string, any>
}

let cached: { userId: string | null; value: MeResponse; at: number } | null = null
let inflight: { userId: string | null; promise: Promise<MeResponse> } | null = null

/** Long enough to cover a boot, short enough that a changed role shows up. */
const CACHE_TTL_MS = 5 * 60_000

/** The shared `/api/me` answer: one request, one cache entry, per user. */
export function loadMe(userId: string | null = null): Promise<MeResponse> {
  // Before the session resolves a caller asks without a user id; that answer is
  // still this session's answer, so it serves (and is served by) the asks that
  // do know the id. Two different users never share.
  const sameSession = (key: string | null) => key === userId || key === null || userId === null
  if (cached && sameSession(cached.userId) && Date.now() - cached.at < CACHE_TTL_MS) return Promise.resolve(cached.value)
  if (inflight && sameSession(inflight.userId)) return inflight.promise
  const promise = createHttpClient()
    .get<MeResponse>('/api/me')
    .then((res) => {
      const value = (res.data ?? {}) as MeResponse
      cached = { userId, value, at: Date.now() }
      return value
    })
    .finally(() => {
      if (inflight?.promise === promise) inflight = null
    })
  inflight = { userId, promise }
  return promise
}

/** A sign-out or an account switch makes the cached answer stale. */
export function invalidateMe(): void {
  cached = null
  inflight = null
}

// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Lightweight super-admin check for UI affordances (e.g. the "Manage models"
 * link in the model picker). Caches the result module-globally so mounting it
 * in hot components like the chat input doesn't re-hit `/api/me` each time.
 *
 * Uses a standalone HTTP client rather than the domain-bound `useSDKHttp` so it
 * is safe to mount in surfaces that live outside an `SDKDomainProvider` (e.g.
 * a compact chat input on a non-project screen).
 */
import { useEffect, useState } from 'react'
import { getAuthUserSnapshot } from '@shogo/shared-app/auth'
import { loadMe } from './me-cache'

/**
 * The mirrored answer belongs to one account: keeping only a bare boolean let
 * a switch to a different account read the previous one's role for up to the
 * cache's 5 minutes (SHO-705).
 */
let entry: { userId: string | null; value: boolean } | null = null
let inflight: { userId: string | null; promise: Promise<boolean> } | null = null

/** Asking with no id is the pre-session case; the cache treats it as this session. */
function askingUserId(): string | null {
  return getAuthUserSnapshot()?.id ?? null
}

/** Returns true once `/api/me` confirms the user is a super admin. */
export function useIsSuperAdmin(): boolean {
  const [isAdmin, setIsAdmin] = useState<boolean>(() => {
    const current = askingUserId()
    return entry && entry.userId === current ? entry.value : false
  })

  useEffect(() => {
    const current = askingUserId()
    if (entry && entry.userId === current) {
      setIsAdmin(entry.value)
      return
    }
    let cancelled = false
    if (!inflight || inflight.userId !== current) {
      const promise = loadMe(current)
        .then((data) => {
          const value = !!(data?.ok && data.data?.role === 'super_admin')
          entry = { userId: current, value }
          return value
        })
        .catch(() => {
          entry = { userId: current, value: false }
          return false
        })
        .finally(() => {
          if (inflight?.promise === promise) inflight = null
        })
      inflight = { userId: current, promise }
    }
    inflight.promise.then((v) => {
      if (!cancelled) setIsAdmin(v)
    })
    return () => {
      cancelled = true
    }
  }, [])

  return isAdmin
}

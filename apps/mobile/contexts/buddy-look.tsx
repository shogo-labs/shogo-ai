// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useAuth } from './auth'
import { api, createHttpClient } from '../lib/api'
import { loadMe } from '../lib/me-cache'
import { setIslandBuddyPreset } from '../lib/desktop-island'
import { safeGetItem, safeSetItem } from '../lib/safe-storage'
import { DEFAULT_BUDDY_PRESET, normalizeBuddyLook, type BuddyPresetId } from '../components/island/buddy/look'

const CACHE_PREFIX = 'shogo-buddy-look-v2:'

function readCache(userId: string): BuddyPresetId | null {
  try {
    const raw = safeGetItem(CACHE_PREFIX + userId)
    return raw ? normalizeBuddyLook(JSON.parse(raw)) : null
  } catch {
    return null
  }
}

function writeCache(userId: string, preset: BuddyPresetId) {
  try {
    safeSetItem(CACHE_PREFIX + userId, JSON.stringify({ preset }))
  } catch {}
}

interface BuddyLookCtx {
  look: BuddyPresetId
  setLook: (preset: BuddyPresetId) => void
  saving: boolean
  error: string
}

const BuddyLookContext = createContext<BuddyLookCtx>({
  look: DEFAULT_BUDDY_PRESET,
  setLook: () => {},
  saving: false,
  error: '',
})

/**
 * The signed-in user's Shogo buddy. Saved on the account, cached per user so
 * the island shows the right buddy before `/api/me` answers, and published to
 * the desktop island whenever it changes.
 */
export function BuddyLookProvider({ enabled = true, children }: { enabled?: boolean; children: ReactNode }) {
  const { user, isAuthenticated } = useAuth()
  const userId = enabled && isAuthenticated ? user?.id ?? null : null
  const [look, setLookState] = useState<BuddyPresetId>(DEFAULT_BUDDY_PRESET)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  /** Set once the user picks a buddy, so a slow `/api/me` can't overwrite it. */
  const touched = useRef(false)
  const lookRef = useRef(look)
  lookRef.current = look
  const userIdRef = useRef(userId)
  userIdRef.current = userId
  /** The buddy the server last acknowledged; a failed save rolls back to it. */
  const confirmed = useRef<BuddyPresetId>(DEFAULT_BUDDY_PRESET)
  /** Only one save is in flight; picks made meanwhile collapse into the newest. */
  const sending = useRef(false)
  const queued = useRef<BuddyPresetId | null>(null)

  useEffect(() => {
    touched.current = false
    queued.current = null
    setError('')
    if (!userId) {
      confirmed.current = DEFAULT_BUDDY_PRESET
      setLookState(DEFAULT_BUDDY_PRESET)
      return
    }
    const cached = readCache(userId) ?? DEFAULT_BUDDY_PRESET
    confirmed.current = cached
    setLookState(cached)

    let cancelled = false
    void loadMe(userId)
      .then((res) => {
        if (cancelled || touched.current) return
        const next = normalizeBuddyLook(res?.data?.buddyLook)
        confirmed.current = next
        setLookState((prev) => (prev === next ? prev : next))
        writeCache(userId, next)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [userId])

  // Another app window changed the buddy.
  useEffect(() => {
    // React Native defines `window` (it aliases `global`) but not its DOM
    // event methods, so feature-check the listener API itself.
    if (!userId || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    const onStorage = (event: StorageEvent) => {
      if (event.key !== CACHE_PREFIX + userId || !event.newValue) return
      try {
        const next = normalizeBuddyLook(JSON.parse(event.newValue))
        setLookState((prev) => (prev === next ? prev : next))
      } catch {}
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [userId])

  useEffect(() => {
    if (enabled) setIslandBuddyPreset(look)
  }, [enabled, look])

  const flush = useCallback((owner: string) => {
    const next = queued.current
    if (!next || sending.current) return
    queued.current = null
    sending.current = true
    setSaving(true)
    api
      .setBuddyLook(createHttpClient(), next)
      .then(() => {
        if (userIdRef.current === owner) confirmed.current = next
      })
      .catch(() => {
        if (userIdRef.current !== owner || queued.current || lookRef.current !== next) return
        const fallback = confirmed.current
        setLookState(fallback)
        writeCache(owner, fallback)
        setError('Could not save your Shogo. Try again.')
      })
      .finally(() => {
        sending.current = false
        if (queued.current && userIdRef.current === owner) flush(owner)
        else setSaving(false)
      })
  }, [])

  const setLook = useCallback(
    (next: BuddyPresetId) => {
      if (!userId || lookRef.current === next) return
      touched.current = true
      setLookState(next)
      writeCache(userId, next)
      setError('')
      queued.current = next
      flush(userId)
    },
    [userId, flush],
  )

  const value = useMemo(() => ({ look, setLook, saving, error }), [look, setLook, saving, error])
  return <BuddyLookContext.Provider value={value}>{children}</BuddyLookContext.Provider>
}

export function useBuddyLook() {
  return useContext(BuddyLookContext)
}

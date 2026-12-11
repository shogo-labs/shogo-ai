// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Saved items, drafts synced across devices, scheduled messages, and
 * reminders ("Later").
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  teamChatApi,
  type Reminder,
  type SavedItem,
  type ScheduledMessage,
  type ThreadPinItem,
} from '../lib/team-chat-api'
import { useTeamChatEvents } from '../lib/team-chat-connection'

const api = teamChatApi()
const DRAFT_SAVE_MS = 700

function createStore<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set(next: T) {
      value = next
      listeners.forEach((l) => l())
    },
    subscribe(cb: () => void) {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
  }
}

// ─── Saved ───────────────────────────────────────────────────────────────────

const savedIds = createStore<Set<string>>(new Set())
const savedLoaded = new Set<string>()

function setSavedLocal(messageId: string, on: boolean) {
  const next = new Set(savedIds.get())
  if (on) next.add(messageId)
  else next.delete(messageId)
  savedIds.set(next)
}

/** Keeps the saved-message set current; mount once per workspace view. */
export function useSavedFeed(workspaceId: string | null | undefined): void {
  useEffect(() => {
    if (!workspaceId || savedLoaded.has(workspaceId)) return
    savedLoaded.add(workspaceId)
    api.saved(workspaceId)
      .then((items) => savedIds.set(new Set([...savedIds.get(), ...items.map((i) => i.message.id)])))
      .catch(() => savedLoaded.delete(workspaceId))
  }, [workspaceId])
  useTeamChatEvents(workspaceId, (event) => {
    if (event.type === 'saved.changed') setSavedLocal(event.messageId, event.saved)
  })
}

export function useIsSaved(messageId: string): boolean {
  return useSyncExternalStore(savedIds.subscribe, () => savedIds.get().has(messageId), () => false)
}

export async function toggleSaved(messageId: string, on: boolean): Promise<void> {
  setSavedLocal(messageId, on)
  try {
    await api.save(messageId, on)
  } catch (err) {
    setSavedLocal(messageId, !on)
    throw err
  }
}

/**
 * How many messages are saved in this workspace, for a nav badge.
 *
 * `savedIds` above is a union across workspaces (message ids are unique, so the
 * per-row bookmark stays correct), which makes it the wrong source for a count.
 * This reads `/saved` for the workspace and follows `saved.changed`. An event
 * wins over the in-flight load, so a save made while the list is loading is not
 * overwritten by the older response.
 */
export function useSavedCount(workspaceId: string | null | undefined): number {
  const [count, setCount] = useState(0)
  const changedSinceLoad = useRef(false)

  useEffect(() => {
    changedSinceLoad.current = false
    if (!workspaceId) {
      setCount(0)
      return
    }
    let cancelled = false
    api
      .saved(workspaceId)
      .then((items) => {
        if (!cancelled && !changedSinceLoad.current) setCount(items.length)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [workspaceId])

  useTeamChatEvents(workspaceId, (event) => {
    if (event.type !== 'saved.changed') return
    changedSinceLoad.current = true
    setCount((n) => Math.max(0, n + (event.saved ? 1 : -1)))
  })

  return count
}

// ─── Thread sidebar pins ─────────────────────────────────────────────────────

const EMPTY_PINS: ThreadPinItem[] = []
const threadPins = createStore<{ workspaceId: string | null; items: ThreadPinItem[] }>({ workspaceId: null, items: EMPTY_PINS })
const threadPinRoots = createStore<Set<string>>(new Set())
const threadPinsLoaded = new Set<string>()

function applyThreadPins(workspaceId: string, items: ThreadPinItem[]) {
  threadPins.set({ workspaceId, items })
  threadPinRoots.set(new Set(items.map((i) => i.threadRootId)))
}

function upsertThreadPin(workspaceId: string, pin: ThreadPinItem) {
  const current = threadPins.get()
  const items = current.workspaceId === workspaceId ? current.items : []
  applyThreadPins(workspaceId, [pin, ...items.filter((i) => i.threadRootId !== pin.threadRootId)])
}

function dropThreadPin(workspaceId: string, threadRootId: string) {
  const current = threadPins.get()
  if (current.workspaceId !== workspaceId) return
  const items = current.items.filter((i) => i.threadRootId !== threadRootId)
  if (items.length !== current.items.length) applyThreadPins(workspaceId, items)
}

function patchThreadPin(workspaceId: string, threadRootId: string, patch: Partial<ThreadPinItem>) {
  const current = threadPins.get()
  if (current.workspaceId !== workspaceId) return
  if (!current.items.some((i) => i.threadRootId === threadRootId)) return
  applyThreadPins(workspaceId, current.items.map((i) => (i.threadRootId === threadRootId ? { ...i, ...patch } : i)))
}

/**
 * Keeps the viewer's pinned-thread list current; mount once per workspace view.
 * A reply in a pinned thread bumps its row from `message.created` (no separate
 * fan-out), and opening the thread clears it through the inbox read the app
 * already sends.
 */
export function useThreadPinsFeed(workspaceId: string | null | undefined, me: string | null): void {
  useEffect(() => {
    if (!workspaceId || threadPinsLoaded.has(workspaceId)) return
    threadPinsLoaded.add(workspaceId)
    api.threadPins(workspaceId)
      .then((items) => applyThreadPins(workspaceId, items))
      .catch(() => threadPinsLoaded.delete(workspaceId))
  }, [workspaceId])
  useTeamChatEvents(workspaceId, (event) => {
    if (!workspaceId) return
    if (event.type === 'thread_pin.changed') {
      if (event.pinned && event.pin) upsertThreadPin(workspaceId, event.pin)
      else dropThreadPin(workspaceId, event.threadRootId)
      return
    }
    if (event.type === 'message.created' && event.message.threadRootId) {
      const mine = !!me && event.message.authorUserId === me
      patchThreadPin(workspaceId, event.message.threadRootId, mine ? {} : { unread: true })
      return
    }
    if (event.type === 'inbox.read' && event.threadRootId) patchThreadPin(workspaceId, event.threadRootId, { unread: false })
  })
}

export function useThreadPins(workspaceId: string | null | undefined): ThreadPinItem[] {
  const snapshot = useSyncExternalStore(threadPins.subscribe, threadPins.get, threadPins.get)
  return snapshot.workspaceId === workspaceId ? snapshot.items : EMPTY_PINS
}

export function useIsThreadPinned(threadRootId: string | null | undefined): boolean {
  return useSyncExternalStore(threadPinRoots.subscribe, () => (threadRootId ? threadPinRoots.get().has(threadRootId) : false), () => false)
}

/** Pin or unpin a thread to the viewer's sidebar, optimistically. */
export async function setThreadPinned(
  messageId: string,
  threadRootId: string,
  workspaceId: string,
  on: boolean,
): Promise<void> {
  const roots = new Set(threadPinRoots.get())
  if (on) roots.add(threadRootId)
  else roots.delete(threadRootId)
  threadPinRoots.set(roots)
  if (!on) dropThreadPin(workspaceId, threadRootId)
  try {
    const res = await api.threadPin(messageId, on)
    if (res.pinned && res.pin) upsertThreadPin(workspaceId, res.pin)
    else dropThreadPin(workspaceId, res.threadRootId)
  } catch (err) {
    const back = new Set(threadPinRoots.get())
    if (on) back.delete(threadRootId)
    else back.add(threadRootId)
    threadPinRoots.set(back)
    throw err
  }
}

// ─── Drafts ──────────────────────────────────────────────────────────────────

const drafts = createStore<Map<string, string>>(new Map())
const draftsLoaded = new Set<string>()

export function draftKey(conversationId: string, threadRootId?: string | null): string {
  return `${conversationId}:${threadRootId ?? ''}`
}

function setDraftLocal(key: string, text: string) {
  const current = drafts.get()
  if ((current.get(key) ?? '') === text) return
  const next = new Map(current)
  if (text) next.set(key, text)
  else next.delete(key)
  drafts.set(next)
}

/**
 * The server echoes `draft.changed` to every device, the author's included,
 * so an echo of an earlier save can land after a newer local edit (such as
 * the clear on send). While a local save is recent, only an echo of that
 * exact text is accepted for its key.
 */
const DRAFT_ECHO_GUARD_MS = 3000
const localDraftWrites = new Map<string, { text: string; until: number }>()

function guardLocalDraft(key: string, text: string, ms: number) {
  localDraftWrites.set(key, { text, until: Date.now() + ms })
}

function isStaleEcho(key: string, text: string): boolean {
  const local = localDraftWrites.get(key)
  if (!local) return false
  if (Date.now() >= local.until) {
    localDraftWrites.delete(key)
    return false
  }
  return local.text !== text
}

export function _resetDraftsForTests(): void {
  drafts.set(new Map())
  draftsLoaded.clear()
  localDraftWrites.clear()
}

export function useDraftsFeed(workspaceId: string | null | undefined): void {
  useEffect(() => {
    if (!workspaceId || draftsLoaded.has(workspaceId)) return
    draftsLoaded.add(workspaceId)
    api.drafts(workspaceId)
      .then((list) => {
        const next = new Map(drafts.get())
        for (const d of list) {
          const key = draftKey(d.conversationId, d.threadRootId)
          if (!next.has(key) && !localDraftWrites.has(key)) next.set(key, d.text)
        }
        drafts.set(next)
      })
      .catch(() => draftsLoaded.delete(workspaceId))
  }, [workspaceId])
  useTeamChatEvents(workspaceId, (event) => {
    if (event.type !== 'draft.changed') return
    const key = draftKey(event.draft.conversationId, event.draft.threadRootId)
    if (isStaleEcho(key, event.draft.text)) return
    setDraftLocal(key, event.draft.text)
  })
}

export function useHasDraft(conversationId: string): boolean {
  return useSyncExternalStore(drafts.subscribe, () => drafts.get().has(draftKey(conversationId)), () => false)
}

/**
 * The stored draft for a composer (in mention-token form) and a debounced
 * saver. Saving an empty string clears it everywhere.
 */
export function useDraft(conversationId: string, threadRootId?: string | null) {
  const key = draftKey(conversationId, threadRootId)
  const stored = useSyncExternalStore(drafts.subscribe, () => drafts.get().get(key) ?? '', () => '')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<{ key: string; conversationId: string; threadRootId: string | null; text: string } | null>(null)

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    const p = pending.current
    pending.current = null
    if (!p) return
    // Publish to the shared drafts store only now, when the write actually goes
    // out — not on every keystroke. `drafts` is a `useSyncExternalStore` source
    // for the composer, the sidebar's draft dot and the conversation screen, so
    // publishing per key woke (and re-rendered) all of them per key (SHO-314).
    setDraftLocal(p.key, p.text)
    const settle = () => {
      if (localDraftWrites.get(p.key)?.text === p.text) guardLocalDraft(p.key, p.text, DRAFT_ECHO_GUARD_MS)
    }
    void api.putDraft(p.conversationId, p.text, p.threadRootId).then(settle, settle)
  }, [])

  useEffect(() => flush, [key, flush])

  const save = useCallback((text: string, opts: { immediate?: boolean } = {}) => {
    // Arm the echo guard on the keystroke (a Map write, no subscribers), so an
    // in-flight echo of an earlier text is still rejected while the store write
    // is debounced.
    guardLocalDraft(key, text, DRAFT_SAVE_MS + DRAFT_ECHO_GUARD_MS)
    pending.current = { key, conversationId, threadRootId: threadRootId ?? null, text }
    if (timer.current) clearTimeout(timer.current)
    if (opts.immediate) flush()
    else timer.current = setTimeout(flush, DRAFT_SAVE_MS)
  }, [key, conversationId, threadRootId, flush])

  return { stored, save }
}

// ─── Later: saved, reminders, scheduled ─────────────────────────────────────

export function useLater(workspaceId: string | null | undefined) {
  const [saved, setSaved] = useState<SavedItem[]>([])
  const [reminders, setReminders] = useState<Reminder[]>([])
  const [scheduled, setScheduled] = useState<ScheduledMessage[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (!workspaceId) return
    setLoading(true)
    try {
      const [s, r, sc] = await Promise.all([api.saved(workspaceId), api.reminders(workspaceId), api.scheduled(workspaceId)])
      setSaved(s)
      setReminders(r)
      setScheduled(sc)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load')
    } finally {
      setLoading(false)
    }
  }, [workspaceId])

  useEffect(() => { void refresh() }, [refresh])
  useTeamChatEvents(workspaceId, (event) => {
    if (event.type === 'saved.changed' || event.type === 'scheduled.failed' || (event.type === 'inbox.created' && event.item.kind === 'reminder')) {
      void refresh()
    }
  })

  return {
    saved, reminders, scheduled, loading, error, refresh,
    async unsave(messageId: string) {
      setSaved((list) => list.filter((i) => i.message.id !== messageId))
      await toggleSaved(messageId, false).catch(() => refresh())
    },
    async completeReminder(id: string) {
      setReminders((list) => list.filter((r) => r.id !== id))
      await api.updateReminder(id, { status: 'done' }).catch(() => refresh())
    },
    async snoozeReminder(id: string, remindAt: string) {
      const next = await api.updateReminder(id, { remindAt }).catch(() => null)
      if (next) setReminders((list) => list.map((r) => (r.id === id ? next : r)).sort((a, b) => a.remindAt.localeCompare(b.remindAt)))
    },
    async cancelScheduled(id: string) {
      setScheduled((list) => list.filter((s) => s.id !== id))
      await api.cancelScheduled(id).catch(() => refresh())
    },
    async reschedule(id: string, sendAt: string) {
      const next = await api.updateScheduled(id, { sendAt })
      setScheduled((list) => list.map((s) => (s.id === id ? next : s)).sort((a, b) => a.sendAt.localeCompare(b.sendAt)))
    },
  }
}

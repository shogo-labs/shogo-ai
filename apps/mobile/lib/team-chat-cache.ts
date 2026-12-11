// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * On-device cache for team chat so the sidebar and recently opened
 * conversations render immediately on launch and while offline. The
 * network result always replaces what's cached.
 *
 * Keys are scoped by user. Only the newest messages of the most recently
 * opened conversations are kept, and everything is cleared on sign-out.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import { setStorageJson } from './storage'
import type { ChatMessage, ConversationDetail, ConversationSummary } from './team-chat-api'

const PREFIX = 'shogo:team-chat:v1:'
const INDEX_KEY = `${PREFIX}index`
export const CACHED_MESSAGES_PER_CONVERSATION = 50
export const MAX_CACHED_CONVERSATIONS = 30
const WRITE_DELAY_MS = 1_000

export interface CachedTimeline {
  messages: ChatMessage[]
  hasMoreOlder: boolean
  savedAt: number
}

const listKey = (userId: string, workspaceId: string) => `${PREFIX}${userId}:list:${workspaceId}`
const timelineKey = (userId: string, conversationId: string) => `${PREFIX}${userId}:tl:${conversationId}`
const conversationKey = (userId: string, conversationId: string) => `${PREFIX}${userId}:cv:${conversationId}`

async function readJson<T>(key: string): Promise<T | null> {
  try {
    const raw = await AsyncStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}

const pendingWrites = new Map<string, ReturnType<typeof setTimeout>>()

function writeLater(key: string, value: unknown): void {
  const existing = pendingWrites.get(key)
  if (existing) clearTimeout(existing)
  pendingWrites.set(key, setTimeout(() => {
    pendingWrites.delete(key)
    setStorageJson(key, value).catch(() => {})
  }, WRITE_DELAY_MS))
}

export function readCachedList(userId: string, workspaceId: string): Promise<ConversationSummary[] | null> {
  return readJson<ConversationSummary[]>(listKey(userId, workspaceId))
}

export function cacheList(userId: string, workspaceId: string, list: ConversationSummary[]): void {
  writeLater(listKey(userId, workspaceId), list)
}

export function readCachedTimeline(userId: string, conversationId: string): Promise<CachedTimeline | null> {
  return readJson<CachedTimeline>(timelineKey(userId, conversationId))
}

// ─── The open conversation's shell ───────────────────────────────────────────
// A warm reload used to blank the channel until `GET /conversations/:id` came
// back, and the message list is gated on that shell — so the last answer the
// user waited for was the least important one (SHO-705 §C). The shell is the
// same on both sides of that request: paint the device's copy, let the fetch
// replace it.

const conversationMirror = new Map<string, ConversationDetail>()

/** The shell this JS session already holds, painted on a remount's first frame. */
export function peekCachedConversation(
  userId: string | null | undefined,
  conversationId: string | null | undefined,
): ConversationDetail | null {
  if (!userId || !conversationId) return null
  return conversationMirror.get(conversationKey(userId, conversationId)) ?? null
}

/** What the device holds from an earlier run of the app, or null. */
export async function readCachedConversation(
  userId: string | null | undefined,
  conversationId: string | null | undefined,
): Promise<ConversationDetail | null> {
  if (!userId || !conversationId) return null
  const key = conversationKey(userId, conversationId)
  const mirrored = conversationMirror.get(key)
  if (mirrored) return mirrored
  const stored = await readJson<ConversationDetail>(key)
  if (!stored) return null
  conversationMirror.set(key, stored)
  return stored
}

export function cacheConversation(
  userId: string | null | undefined,
  conversationId: string | null | undefined,
  detail: ConversationDetail,
): void {
  if (!userId || !conversationId) return
  const key = conversationKey(userId, conversationId)
  conversationMirror.set(key, detail)
  writeLater(key, detail)
  touchIndex(key)
}

/** The newest confirmed messages worth keeping for a conversation. */
export function cacheableMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter((m) => !m.pending).slice(-CACHED_MESSAGES_PER_CONVERSATION)
}

let index: string[] | null = null
let indexChain: Promise<void> = Promise.resolve()
const touched = new Set<string>()

function touchIndex(key: string): void {
  if (touched.has(key)) return
  touched.add(key)
  indexChain = indexChain.then(async () => {
    if (!index) index = (await readJson<string[]>(INDEX_KEY)) ?? []
    index = [key, ...index.filter((k) => k !== key)]
    const evicted = index.slice(MAX_CACHED_CONVERSATIONS)
    index = index.slice(0, MAX_CACHED_CONVERSATIONS)
    for (const k of evicted) {
      clearTimeout(pendingWrites.get(k))
      pendingWrites.delete(k)
      touched.delete(k)
    }
    if (evicted.length) await AsyncStorage.multiRemove(evicted).catch(() => {})
    await setStorageJson(INDEX_KEY, index).catch(() => {})
  })
}

export function cacheTimeline(userId: string, conversationId: string, messages: ChatMessage[], hasMoreOlder: boolean): void {
  const kept = cacheableMessages(messages)
  if (!kept.length) return
  const key = timelineKey(userId, conversationId)
  writeLater(key, { messages: kept, hasMoreOlder: hasMoreOlder || kept.length < messages.filter((m) => !m.pending).length, savedAt: Date.now() })
  touchIndex(key)
}

export async function clearTeamChatCache(): Promise<void> {
  await indexChain
  pendingWrites.forEach((t) => clearTimeout(t))
  pendingWrites.clear()
  touched.clear()
  index = null
  conversationMirror.clear()
  try {
    const keys = await AsyncStorage.getAllKeys()
    await AsyncStorage.multiRemove(keys.filter((k) => k.startsWith(PREFIX)))
  } catch {
    // Best effort; keys are user-scoped anyway.
  }
}

/** Test seam: drop the in-process state without touching the device store. */
export function resetTeamChatCacheState(): void {
  pendingWrites.forEach((t) => clearTimeout(t))
  pendingWrites.clear()
  touched.clear()
  index = null
  conversationMirror.clear()
}

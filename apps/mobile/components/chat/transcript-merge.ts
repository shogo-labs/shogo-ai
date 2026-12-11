// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * How a delta of saved rows is merged into the transcript on screen (SHO-287).
 *
 * The old merge put both arrays in one map and sorted the result by
 * `createdAt || 0`. Every message the AI SDK builds locally — the streamed
 * assistant bubble, the resume snapshot, anything a route painted before the
 * server wrote its row — carries **no** `createdAt`, so it sorted to index 0:
 * the reply jumped above the first prompt, and because its id never matches a
 * server row the next delta never replaced it. On a chat that is reloaded
 * mid-turn the screen then read `[reply, prompt, prompt, reply…]` and stayed
 * that way until the turn ended.
 *
 * Two rules replace the sort:
 *
 *  - A saved row keeps the position its row id already has on screen. Nothing
 *    that is already painted moves because a timestamp says it should.
 *  - A message with no server id is *local-only*, and it never moves: it stays
 *    exactly where the turn it belongs to is. A saved row for the same turn
 *    (`messageTurnKey`) replaces it in place instead of being added beside it.
 *
 * A third rule covers a turn that has no turn id to match on (SHO-675): a
 * reopen can paint the live copy of a turn from the device while the page
 * brings the rows the server saved for that same turn, and the two share no id
 * at all. `supersededLocalCopies` anchors those rows on the screen's newest
 * prompt and swaps them in where the live copies sit.
 *
 * New rows are placed by `createdAt` among the rows that have one, so a delta
 * that arrives out of order still lands in the right turn.
 */
import { messageText } from "./history-paint"
import { messageTurnKey } from "./resume-replay-transport"

export interface TranscriptMessage {
  id?: string | null
  role?: string | null
  content?: string | null
  createdAt?: unknown
  parts?: unknown
}

/** A message's send time in ms, or null when it has none (built locally). */
export function messageTime(message: TranscriptMessage | undefined): number | null {
  const raw = message?.createdAt
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null
  if (raw instanceof Date) {
    const at = raw.getTime()
    return Number.isFinite(at) ? at : null
  }
  if (typeof raw === "string") {
    const at = new Date(raw).getTime()
    return Number.isFinite(at) ? at : null
  }
  return null
}

function idOf(message: TranscriptMessage | undefined): string | null {
  const id = message?.id
  return id == null || id === "" ? null : String(id)
}

/** Index of the newest user row in `messages`, or -1. */
function lastUserIndex(messages: readonly TranscriptMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") return index
  }
  return -1
}

/** The newest send time in `messages`, or null when none carries one. */
function newestTime(messages: readonly TranscriptMessage[]): number | null {
  let newest: number | null = null
  for (const message of messages) {
    const at = messageTime(message)
    if (at !== null && (newest === null || at > newest)) newest = at
  }
  return newest
}

/**
 * The on-screen copies a page of saved rows supersedes (SHO-675).
 *
 * A transcript painted from the device can end on the live copy of a turn —
 * this window's echo of the prompt and the reply it streamed, neither carrying
 * a server timestamp — while the page read that follows brings the rows the
 * server saved for that same turn. Nothing matches the two by id, so the rows
 * were added *beside* the live copy and reopening the chat painted the prompt
 * and the reply twice. The page is the truth for a turn it has rows for: the
 * saved prompt replaces its echo and the saved reply replaces the live copy
 * that follows it, in place, so the turn stays where the person left it.
 *
 * The turn is the anchor. A row is only allowed to supersede when it answers
 * the screen's newest prompt — matched by id once adopted, or row for row by
 * text while the screen still holds the local echo (SHO-328) — and the page
 * carries nothing older than what the screen already has, so a page behind the
 * screen can never take a reply the person is watching. Only local-only
 * messages (no timestamp) are ever replaced; anything the server wrote is left
 * to the id and turn-key rules above.
 */
function supersededLocalCopies<T extends TranscriptMessage>(
  current: readonly T[],
  rows: readonly T[],
): Map<T, number> {
  const replaced = new Map<T, number>()
  const promptIndex = lastUserIndex(current)
  if (promptIndex < 0) return replaced

  let savedPrompt: T | null = null
  let savedPromptAt: number | null = null
  for (const row of rows) {
    if (row.role !== "user") continue
    const at = messageTime(row)
    if (at === null) continue
    if (savedPromptAt === null || at > savedPromptAt) {
      savedPrompt = row
      savedPromptAt = at
    }
  }
  // No prompt in the page, no anchor: the screen's own prompt could be any
  // turn, and a reply that arrived on its own is left to the rules above (the
  // page paint that follows adopts it).
  if (!savedPrompt || savedPromptAt === null) return replaced

  const screenPrompt = current[promptIndex]
  const screenNewest = newestTime(current)
  const sameRow = idOf(screenPrompt) !== null && idOf(screenPrompt) === idOf(savedPrompt)
  const sameText =
    messageText(screenPrompt) !== "" &&
    messageText(screenPrompt) === messageText(savedPrompt)
  if (!sameRow && !sameText) return replaced
  // A page that stops before the screen's newest row cannot be the copy of
  // what is on it (SHO-85).
  if (screenNewest !== null && savedPromptAt < screenNewest) return replaced
  if (messageTime(screenPrompt) === null) replaced.set(savedPrompt, promptIndex)

  // The live copy of that turn's reply: the untimed bubble that ends the
  // transcript, after the prompt it answers.
  const liveIndex = current.length - 1
  if (liveIndex <= promptIndex) return replaced
  const live = current[liveIndex]
  if (live.role !== "assistant") return replaced
  if (messageTime(live) !== null) return replaced
  if (messageText(live) === "") return replaced
  if (idOf(live) !== null && holdsId(rows, idOf(live) as string)) return replaced

  let savedReply: T | null = null
  let savedReplyAt: number | null = null
  for (const row of rows) {
    if (row.role !== "assistant") continue
    const at = messageTime(row)
    if (at === null || at <= savedPromptAt) continue
    if (savedReplyAt === null || at > savedReplyAt) {
      savedReply = row
      savedReplyAt = at
    }
  }
  if (savedReply) replaced.set(savedReply, liveIndex)
  return replaced
}

function holdsId(messages: readonly TranscriptMessage[], id: string): boolean {
  return messages.some((message) => idOf(message) === id)
}

type TurnKeyOf<T> = (message: T | undefined) => string | null

const defaultTurnKey: TurnKeyOf<TranscriptMessage> = (message) =>
  messageTurnKey(message as never)

/**
 * Merge saved rows into the transcript on screen.
 *
 * `current` is what the person is looking at (server rows plus anything the
 * SDK built here); `rows` is what the delta returned, oldest or not. The
 * result keeps `current`'s order for everything already on screen.
 */
export function mergeTranscriptRows<T extends TranscriptMessage>(
  current: readonly T[],
  rows: readonly T[],
  turnKeyOf: TurnKeyOf<T> = defaultTurnKey as unknown as TurnKeyOf<T>,
): T[] {
  if (rows.length === 0) return current as T[]
  const next = current.slice()
  // What this page supersedes on screen (SHO-675): the live copy of a turn the
  // page just saved. Computed over the whole page so the row order it arrived
  // in cannot matter.
  const supersedes = supersededLocalCopies(current, rows)
  // A turn key is a scan of the message's parts. Asking for it per row × per
  // message made a delta merge quadratic on a long turn, so each message is
  // asked once and the answer is kept (SHO-306).
  const keys = new Map<TranscriptMessage, string | null>()
  const keyOf = (message: T): string | null => {
    if (keys.has(message)) return keys.get(message)!
    const key = turnKeyOf(message)
    keys.set(message, key)
    return key
  }
  const indexById = new Map<string, number>()
  const rebuildIndex = () => {
    indexById.clear()
    next.forEach((message, index) => {
      const id = idOf(message)
      if (id) indexById.set(id, index)
    })
  }
  rebuildIndex()

  for (const row of rows) {
    const id = idOf(row)
    if (!id) continue

    // Already on screen: take the newer copy, in the position it holds.
    const existing = indexById.get(id)
    if (existing !== undefined) {
      next[existing] = row
      continue
    }

    // A local-only copy of this turn (the streamed bubble, a resume snapshot,
    // an optimistic echo): the saved row *is* that message, now that the
    // server has written it. Swap it in place so the reply stays under its
    // prompt.
    const key = keyOf(row)
    if (key) {
      let replaced = false
      for (let index = next.length - 1; index >= 0; index--) {
        if (keyOf(next[index]) !== key) continue
        if (messageTime(next[index]) !== null) continue
        next[index] = row
        replaced = true
        break
      }
      if (replaced) {
        rebuildIndex()
        continue
      }
    }

    // Same turn, no turn id on the row: the page saved a turn the screen still
    // holds live (SHO-675). Replace the local copy where it is.
    const supersededIndex = supersedes.get(row)
    if (supersededIndex !== undefined) {
      next[supersededIndex] = row
      rebuildIndex()
      continue
    }

    // A row this screen has never held: place it by time among the rows that
    // carry a timestamp. A row with no timestamp is appended, never prepended.
    const at = messageTime(row)
    let insertAt = next.length
    if (at !== null) {
      insertAt = 0
      for (let index = 0; index < next.length; index++) {
        const other = messageTime(next[index])
        // A local-only message (the live tail) is not a place to insert in
        // front of: a saved row lands after it, never above the reply the
        // person is watching.
        if (other === null) {
          insertAt = index + 1
          continue
        }
        if (other > at) break
        insertAt = index + 1
      }
    }
    next.splice(insertAt, 0, row)
    rebuildIndex()
  }

  return next
}

/**
 * Sort a page of saved rows, oldest first.
 *
 * Only for lists that are server rows only (the first page, a page of older
 * messages): a message with no timestamp is kept, at the end, rather than
 * being sorted to the top where it would take the first prompt's place.
 */
export function sortTranscriptRows<T extends TranscriptMessage>(
  rows: readonly T[],
): T[] {
  const timed: T[] = []
  const untimed: T[] = []
  for (const row of rows) (messageTime(row) === null ? untimed : timed).push(row)
  timed.sort((a, b) => (messageTime(a) as number) - (messageTime(b) as number))
  return [...timed, ...untimed]
}

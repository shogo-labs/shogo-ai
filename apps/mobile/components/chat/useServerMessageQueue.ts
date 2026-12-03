// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { getEnv } from "mobx-state-tree"
import type { IChatQueuedMessage } from "@shogo/domain-stores"
import { useSDKDomains } from "@shogo/shared-app/domain"
import type { ChatReference, FileAttachment } from "./ChatInput"
import type { QueuedMessage } from "./ChatInput"
import type { UIMessage } from "ai"
import { queuedRowToUserMessage } from "./queued-user-message"
import { EDITING_QUEUED_MESSAGE_ERROR } from "./queued-edit-marker"

type QueueBody = Record<string, unknown> & { text?: string }

/** A queued team-chat message waiting behind a reply, as `/api/agent-wakes` lists it. */
export type AgentWakeRow = {
  id: string
  status: string
  sendNowAt: string | null
  createdAt: string
  conversationId: string
  threadRootId: string | null
  channelName: string | null
  author: { name: string | null }
  text: string
}

type UseServerMessageQueueOptions = {
  sessionId: string | null | undefined
  enabled: boolean
  isStreaming: boolean
  /**
   * Called when the server has taken the head of the queue and started its
   * turn. `userMessage` is the message it saved, so the window can show it.
   */
  onTurnAvailable?: (userMessage?: UIMessage) => void
}

/**
 * `collection.create` inserts the new row under a `temp-<uuid>` id and swaps it
 * for the server's row once the request returns. That swap makes the old id
 * disappear, which must not be read as the server taking the message off the
 * queue.
 */
const OPTIMISTIC_ID_PREFIX = "temp-"

/**
 * How long a "send now" row stays hidden from the dock while the server has
 * not taken it. The dispatch normally lands in well under a second; the bound
 * is there so a dispatch that gives up silently cannot leave the message
 * hidden with no turn to show for it — the row comes back and can be retried.
 */
const SENT_NOW_HIDE_TIMEOUT_MS = 30_000

/**
 * Polls of a "send now" *team-chat wake* still sitting on its queue before the
 * click is treated as a drain that is not coming. `pending` means nobody
 * claimed it, so three quiet polls (about 4.5s) is a refusal, and the row goes
 * back to the dock with the queue it never left rather than staying invisible
 * until the timeout above.
 *
 * The chat queue's own Send now has no equivalent: its route dispatches the
 * clicked row inside the request and answers with what happened to it, so the
 * dock follows the answer (SHO-205). A wake is a different queue whose run
 * starts from the stopped reply's own settle, so it keeps this wait.
 */
const WAKE_SENT_NOW_WAIT_POLLS = 3

/** How often the dock asks for the team-chat wakes waiting behind this session. */
const WAKE_POLL_MS = 1_500

function parseJson<T>(value: string | undefined, fallback: T): T {
  if (!value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

function filesFromParts(parts: string | undefined): FileAttachment[] | undefined {
  const parsed = parseJson<Array<Record<string, unknown>>>(parts, [])
  const files = parsed
    .filter((part) => part.type === "file" && typeof part.url === "string")
    .map((part) => {
      const file: FileAttachment = {
        dataUrl: String(part.url),
        type: String(part.mediaType || "application/octet-stream"),
        name: "",
      }
      if (typeof part.name === "string") file.name = part.name
      // A part that names a workspace path is a reference to bytes already on
      // the runtime; without carrying it, draining the queue would make the
      // turn upload a file it has had since before the queue existed (SHO-627).
      if (typeof part.savedPath === "string" && part.savedPath) file.savedPath = part.savedPath
      return file
    })
  return files.length > 0 ? files : undefined
}

/**
 * A queued task wake: the agent's own background update, not a message a person
 * typed. It is never painted as a queued user message.
 */
function taskNotificationOf(row: IChatQueuedMessage): { paused?: boolean } | undefined {
  const body = parseJson<QueueBody & { taskNotification?: { paused?: boolean } }>(row.body, {})
  return body.taskNotification
}

function isTaskWakeRow(row: IChatQueuedMessage | undefined): boolean {
  return !!row && !!taskNotificationOf(row)
}

/**
 * A queue row as plain values.
 *
 * A reload replaces the store's row nodes, so every node reference a render or a
 * ref is still holding goes dead, and reading one throws ("no longer part of a
 * state tree"). Every decision that hands a message from its row to the
 * transcript therefore reads a snapshot it just took, never a node it kept: a
 * throw on that path is the message vanishing — its row is off the dock and the
 * message it stood for is never painted or attached.
 */
type RowSnapshot = {
  id: string
  status: string
  /** The agent's own background update, never a message a person sent. */
  isTaskWake: boolean
  userMessage: UIMessage
}

function snapshotRow(row: IChatQueuedMessage): RowSnapshot {
  return {
    id: row.id,
    status: row.status,
    isTaskWake: isTaskWakeRow(row),
    userMessage: queuedRowToUserMessage(row),
  }
}

function toQueuedMessage(row: IChatQueuedMessage): QueuedMessage {
  const body = parseJson<QueueBody & { taskNotification?: { paused?: boolean } }>(row.body, {})
  const taskWake = body.taskNotification
  return {
    id: row.id,
    content: row.content,
    files: filesFromParts(row.parts),
    selectedModel: typeof body.agentMode === "string" ? body.agentMode : undefined,
    selectedReasoningEffort:
      typeof body.reasoningEffort === "string" ? body.reasoningEffort as QueuedMessage["selectedReasoningEffort"] : undefined,
    references: Array.isArray(body.references)
      ? (body.references as ChatReference[])
      : undefined,
    status: row.status,
    error: row.error || undefined,
    // A task wake is never a queued chat message: it is the agent's own update,
    // and while a pause holds it back it is shown as one waiting chip instead.
    ...(taskWake ? { kind: "task_wake" as const, paused: taskWake.paused === true } : {}),
  }
}

/**
 * A team-chat message queued behind a reply, as a dock row: the channel and
 * author it came from, and the text the agent will be woken with.
 */
function wakeToQueuedMessage(wake: AgentWakeRow): QueuedMessage {
  const source = [
    wake.channelName ? `#${wake.channelName}` : null,
    wake.author?.name ?? null,
  ]
    .filter(Boolean)
    .join(" · ")
  return {
    id: wake.id,
    content: wake.text,
    status: wake.status,
    kind: "agent_wake",
    ...(source ? { source } : {}),
  }
}

/** The `parts` column for a queued message: its text, then its attachments. */
function queueParts(content: string, files?: FileAttachment[]) {
  return [
    ...(content.trim() ? [{ type: "text", text: content.trim() }] : []),
    ...(files ?? []).map((file) => ({
      type: "file",
      mediaType: file.type || "application/octet-stream",
      url: file.dataUrl,
      ...(file.name ? { name: file.name } : {}),
      ...(file.savedPath ? { savedPath: file.savedPath } : {}),
    })),
  ]
}

/** The `body` column: the send body with the text and references folded in. */
function queueBody(input: {
  body: QueueBody
  content: string
  references?: ChatReference[]
}): QueueBody {
  const content = input.content.trim()
  return {
    ...input.body,
    text: input.body.text ?? content,
    references: input.references ?? input.body.references,
  }
}

export type ServerQueueEnqueueInput = {
  content: string
  files?: FileAttachment[]
  selectedModel?: string
  references?: ChatReference[]
  body: QueueBody
  /**
   * Text to send instead of `content` once it is ready — the git/terminal
   * context `enrichMessage` adds on desktop. The row is created first so the
   * dock shows the message at once, and the enriched text is patched into the
   * row's body afterwards, before the server dispatches it.
   */
  enrich?: () => Promise<string>
}

export function useServerMessageQueue({
  sessionId,
  enabled,
  isStreaming,
  onTurnAvailable,
}: UseServerMessageQueueOptions) {
  const { studioChat } = useSDKDomains()
  const collection = studioChat.chatQueuedMessageCollection
  const previousIdsRef = useRef<string[]>([])
  const previousRowsRef = useRef(new Map<string, RowSnapshot>())
  const userRemovedIdsRef = useRef(new Set<string>())
  /**
   * Creates in flight, by the `temp-` id their optimistic row was inserted
   * under, resolving to the id the server assigned. A delete pressed on a row
   * whose POST has not answered needs that id: there is nothing to delete yet.
   */
  const creatingIdsRef = useRef(new Map<string, Promise<string | undefined>>())
  const pendingTurnRef = useRef<{ userMessage?: UIMessage } | null>(null)
  /**
   * Rows this window enqueued, keyed by their server id, with the user message
   * the server will save for them. A row can be created and dispatched between
   * two polls, so it never shows up in `rows` at all — the disappeared-row
   * diff below only ever sees a row it observed first, and the reply then
   * arrives with no user message to attach to. Chasing our own rows by id is
   * what catches that case.
   */
  const enqueuedRef = useRef(new Map<string, UIMessage>())
  /**
   * Creates in flight. A row only exists on the server once its POST resolves,
   * and `loadAll` prunes every row of the session the server does not return —
   * the optimistic `temp-` row included. A poll that landed inside a slow POST
   * would therefore delete the queued message from the dock until the POST came
   * back, so no load may run while a create is unconfirmed.
   */
  const creatingRef = useRef(0)
  /** Polls a sent-now *wake* has spent still `pending` — see `WAKE_SENT_NOW_WAIT_POLLS`. */
  const waitedRef = useRef(new Map<string, number>())
  const [trackedCount, setTrackedCount] = useState(0)
  /**
   * The message of a row the server has taken but whose turn this window has
   * not attached to yet (it waits for the previous stream to close). Its queue
   * row is gone, so the transcript keeps painting the bubble from here until
   * `onTurnAvailable` hands it over.
   */
  const [pendingUserMessage, setPendingUserMessage] = useState<
    UIMessage | undefined
  >(undefined)
  /**
   * Rows the server has claimed and this window has already handed to the
   * transcript. A claimed row is a turn now, not a queued message, so the dock
   * drops it — but only in the render its bubble enters the transcript, so the
   * message is never in both places and never in neither. The row outlives the
   * hand-over in the collection (nothing reloads the queue while a turn
   * streams), so the ids are remembered rather than read back off the rows.
   */
  const [handedOverIds, setHandedOverIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  )
  const handedOverIdsRef = useRef<ReadonlySet<string>>(handedOverIds)
  /**
   * Rows a person clicked "Send now" on. The POST stops the turn and kicks off
   * the dispatch without awaiting it, so it returns the row still `pending`:
   * the reload that follows the click still reads it on the queue and the dock
   * keeps it until the next poll — and that poll stops as soon as the new turn
   * streams. Hiding the id here takes the row out of the dock on the click.
   * It ends when the server's delete or a failure is seen; the only other way
   * out is the safety timeout in `hideSent`, for a dispatch that never happens.
   */
  const [sentIds, setSentIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  )
  const sentIdsRef = useRef<ReadonlySet<string>>(sentIds)
  const sentTimersRef = useRef(
    new Map<string, ReturnType<typeof setTimeout>>(),
  )
  /**
   * Team-chat wakes waiting behind this session's turn. They are not
   * `ChatQueuedMessage` rows — `AgentWake` is their one queue — so they are
   * read from their own route and painted after the session's own rows.
   */
  const [wakes, setWakes] = useState<AgentWakeRow[]>([])
  const isStreamingRef = useRef(isStreaming)
  const onTurnAvailableRef = useRef(onTurnAvailable)

  // `collection.all` mutates in place, so it must be read on every render for
  // the observer to see new rows; the signature keeps `rows` stable otherwise.
  const liveRows =
    enabled && sessionId
      ? collection.all
          .filter((row) => row.sessionId === sessionId)
          .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt)
      : []
  const rowsSignature = liveRows
    .map((row) => `${row.id}:${row.position}:${row.status}:${row.updatedAt}:${row.error ?? ""}:${row.content}`)
    .join("\n")
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rows = useMemo(() => liveRows, [rowsSignature])
  const queuedMessages = useMemo(
    () => [
      ...rows
        .filter((row) => !sentIds.has(row.id))
        // A row the server has claimed is a turn now, not a queued message: it
        // leaves the dock in the same render its bubble enters the transcript.
        // A failed dispatch is the exception — it is back on the queue with its
        // error, waiting to be retried.
        .filter(
          (row) =>
            row.status === "pending" ||
            row.status === "failed" ||
            !handedOverIds.has(row.id),
        )
        .map(toQueuedMessage),
      // A team-chat wake sits after the session's own queued rows: those were
      // typed here, this one arrived in a channel.
      ...wakes
        .filter((wake) => !sentIds.has(wake.id))
        .map(wakeToQueuedMessage),
    ],
    [rows, sentIds, handedOverIds, wakes],
  )
  /**
   * What the transcript should paint that the server has not saved as a
   * message yet — only the dispatched head that this window has not attached
   * to. A row still waiting on the queue belongs to the dock alone: it is not
   * a turn until the server starts one, and painting it early puts a message
   * in the transcript that a delete or an edit can no longer take back.
   *
   * The dispatched head is different: the server saved it and started its
   * turn, so it is a real message. It is painted from here only for the gap
   * between dispatch and the panel attaching (the previous stream may still
   * be closing), so the bubble does not blink out while its row leaves the
   * queue and its reply arrives.
   */
  const pendingUserMessages = useMemo(
    () => (pendingUserMessage ? [pendingUserMessage] : []),
    [pendingUserMessage],
  )

  isStreamingRef.current = isStreaming
  onTurnAvailableRef.current = onTurnAvailable
  sentIdsRef.current = sentIds
  handedOverIdsRef.current = handedOverIds

  /** The row's bubble is in the transcript now, so it is no longer queued. */
  const handOver = useCallback((id: string) => {
    setHandedOverIds((current) =>
      current.has(id) ? current : new Set(current).add(id),
    )
  }, [])

  const hideSent = useCallback((id: string) => {
    setSentIds((current) =>
      current.has(id) ? current : new Set(current).add(id),
    )
    const existing = sentTimersRef.current.get(id)
    if (existing !== undefined) clearTimeout(existing)
    sentTimersRef.current.set(
      id,
      setTimeout(() => {
        sentTimersRef.current.delete(id)
        setSentIds((current) => {
          if (!current.has(id)) return current
          const next = new Set(current)
          next.delete(id)
          return next
        })
      }, SENT_NOW_HIDE_TIMEOUT_MS),
    )
  }, [])

  const showAgain = useCallback((id: string) => {
    const timer = sentTimersRef.current.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      sentTimersRef.current.delete(id)
    }
    setSentIds((current) => {
      if (!current.has(id)) return current
      const next = new Set(current)
      next.delete(id)
      return next
    })
  }, [])

  useEffect(() => {
    previousIdsRef.current = []
    previousRowsRef.current = new Map()
    pendingTurnRef.current = null
    enqueuedRef.current.clear()
    waitedRef.current.clear()
    creatingIdsRef.current.clear()
    // Session-scoped: an id shield that outlived this session would make a
    // delete in the next one look like a dispatch.
    userRemovedIdsRef.current.clear()
    for (const timer of sentTimersRef.current.values()) clearTimeout(timer)
    sentTimersRef.current.clear()
    setSentIds(new Set())
    setHandedOverIds(new Set())
    setTrackedCount(0)
    setPendingUserMessage(undefined)
    setWakes([])
  }, [sessionId, enabled])

  /** Stop chasing a row this window was waiting on; returns its user message. */
  const untrack = useCallback((id: string): UIMessage | undefined => {
    const userMessage = enqueuedRef.current.get(id)
    if (userMessage === undefined || !enqueuedRef.current.delete(id))
      return undefined
    setTrackedCount((count) => Math.max(0, count - 1))
    return userMessage
  }, [])

  const load = useCallback(async () => {
    if (!enabled || !sessionId) return
    await collection.loadAll({ sessionId })
  }, [collection, enabled, sessionId])

  /**
   * This session's queue as the collection holds it right now, as plain values.
   * `null` means the collection could not be read at all, which says nothing
   * about any row — callers must not read that as "the server took them".
   */
  const readQueueNow = useCallback((): RowSnapshot[] | null => {
    if (!enabled || !sessionId) return null
    let all: readonly IChatQueuedMessage[]
    try {
      all = collection.all
    } catch {
      return null
    }
    const snapshots: RowSnapshot[] = []
    for (const row of all) {
      try {
        if (row.sessionId !== sessionId) continue
        snapshots.push(snapshotRow(row))
      } catch {
        /* a node a reload has already replaced */
      }
    }
    return snapshots
  }, [collection, enabled, sessionId])

  const http = useCallback(
    () =>
      getEnv<{
        http?: {
          get?: (url: string) => Promise<{ data?: any }>
          post?: (url: string, body?: unknown) => Promise<{ data?: any }>
          delete?: (url: string) => Promise<{ data?: any }>
        }
      }>(collection).http,
    [collection],
  )

  /** The team-chat wakes waiting behind this session, oldest first. */
  const loadWakes = useCallback(async () => {
    if (!enabled || !sessionId) return
    const client = http()
    // A host without a `get` (an island or a test double) simply has no wakes to show.
    if (typeof client?.get !== "function") return
    const response = await client.get(
      `/api/agent-wakes?sessionId=${encodeURIComponent(sessionId)}`,
    )
    const list = Array.isArray(response?.data?.wakes) ? response.data.wakes : []
    // A wake this window sent now is hidden only until the drain claims it. One
    // still listed `pending` after a few polls was never claimed — the stop
    // ended the reply in front of it and nothing else is coming — so it goes
    // back to the dock to be sent again instead of staying invisible.
    for (const wake of list as AgentWakeRow[]) {
      if (!sentIdsRef.current.has(wake.id)) continue
      if (wake.status !== "pending") {
        waitedRef.current.delete(wake.id)
        showAgain(wake.id)
        continue
      }
      const waited = (waitedRef.current.get(wake.id) ?? 0) + 1
      waitedRef.current.set(wake.id, waited)
      if (waited >= WAKE_SENT_NOW_WAIT_POLLS) {
        waitedRef.current.delete(wake.id)
        showAgain(wake.id)
      }
    }
    // The poll runs every 1.5s: keep the same array when nothing changed, so a
    // quiet queue does not re-render the dock on every tick.
    setWakes((current) =>
      JSON.stringify(current) === JSON.stringify(list)
        ? current
        : (list as AgentWakeRow[]),
    )
  }, [enabled, sessionId, http, showAgain])

  const flushPendingTurn = useCallback(() => {
    if (isStreamingRef.current || !pendingTurnRef.current) return
    const { userMessage } = pendingTurnRef.current
    const notify = onTurnAvailableRef.current
    pendingTurnRef.current = null
    setPendingUserMessage(undefined)
    notify?.(userMessage)
  }, [])

  /**
   * A row this window enqueued that is no longer pending has been taken by the
   * server, which started its turn. Checked against `rows`, not against a
   * previous render: the row may have been dispatched between two polls and
   * never appeared there at all.
   */
  const drainEnqueued = useCallback(() => {
    const tracked = enqueuedRef.current
    if (tracked.size === 0) return
    // Read the queue as it is now, not as the last render saw it: the reload
    // that shows the row gone is also what kills the nodes `rows` still holds.
    const snapshots = readQueueNow()
    if (!snapshots) return
    const byId = new Map(snapshots.map((row) => [row.id, row]))
    let dispatched: UIMessage | undefined
    let dropped = 0
    for (const [id, userMessage] of tracked) {
      const row = byId.get(id)
      if (row?.status === "pending") {
        // Still on the queue, unclaimed: its turn has not started, so there is
        // no user message to hand over yet. Keep tracking it — an ordinary
        // queued row starts when the turn ahead of it ends, and a sent-now row
        // was answered by its own POST (the route dispatches it), so a row
        // still pending here is not a refusal to count down. If nothing ever
        // starts it, the safety timeout in `hideSent` puts it back in the dock.
        continue
      }
      waitedRef.current.delete(id)
      tracked.delete(id)
      dropped++
      // A failed dispatch stays on the queue with its error for the user to
      // retry; it is not a turn starting.
      if (row?.status === "failed") continue
      handOver(id)
      dispatched ??= userMessage
    }
    if (dropped > 0) setTrackedCount((count) => Math.max(0, count - dropped))
    if (!dispatched) return
    pendingTurnRef.current = { userMessage: dispatched }
    setPendingUserMessage(dispatched)
    flushPendingTurn()
  }, [flushPendingTurn, handOver, readQueueNow])

  useEffect(() => {
    void load().catch((error) => {
      console.warn("[ChatQueue] Failed to load server queue:", error)
    })
  }, [load])

  useEffect(() => {
    void loadWakes().catch((error) => {
      console.warn("[ChatQueue] Failed to load queued team-chat messages:", error)
    })
  }, [loadWakes])

  // A team-chat wake can arrive, and drain, while this session's own turn is
  // streaming — a case the queue poll below only covers when a row of this
  // session is queued — so it has a poll of its own. It only runs while there
  // is something to watch: a wake exists only while a reply is running in the
  // thread and is gone when that reply ends, so an idle session must not ask at
  // all. The mount load above still runs once, which is how a dock opened
  // mid-run finds its rows.
  useEffect(() => {
    if (!enabled || !sessionId) return
    if (!isStreaming && wakes.length === 0) return
    const timer = setInterval(() => {
      void loadWakes().catch(() => {})
    }, WAKE_POLL_MS)
    return () => clearInterval(timer)
  }, [enabled, sessionId, isStreaming, wakes.length, loadWakes])

  // The rows poll must not stop while a turn streams. A row the server has
  // claimed only learns that from a load, and after a reload nothing tracks it
  // (`trackedCount` is 0), so this poll is the only thing that would ever see
  // the `dispatching` status and hand the bubble to the transcript — otherwise
  // the row sits in the dock beside its own bubble for the whole reply. It runs
  // only while something is queued, so it is bounded by the row it is watching
  // and stops as soon as the server's delete is seen.
  useEffect(() => {
    if (!enabled || !sessionId || rows.length === 0) return
    const timer = setInterval(() => {
      if (creatingRef.current > 0) return
      void load().then(() => drainEnqueued(), () => {})
    }, 1500)
    return () => clearInterval(timer)
  }, [enabled, sessionId, rows.length, load, drainEnqueued])

  // A row this window enqueued that never appeared in `rows` never changes it
  // either, so the poll above (which only runs while something is queued)
  // would never look again. Keep polling while a row of ours is unaccounted
  // for, and stop as soon as the server's dispatch is seen.
  useEffect(() => {
    if (!enabled || !sessionId || trackedCount === 0) return
    const timer = setInterval(() => {
      if (creatingRef.current > 0) return
      void load().then(() => drainEnqueued(), () => {})
    }, 1500)
    return () => clearInterval(timer)
  }, [enabled, sessionId, trackedCount, load, drainEnqueued])

  useEffect(() => {
    const previous = previousIdsRef.current
    const previousRows = previousRowsRef.current
    // Snapshot the rows this render carries, and give up on the whole pass if
    // any of them has already been replaced by a reload: the next render sees
    // the new rows, and nothing is lost by waiting for it.
    const snapshots: RowSnapshot[] = []
    for (const row of rows) {
      try {
        snapshots.push(snapshotRow(row))
      } catch {
        return
      }
    }
    const current = new Set(snapshots.map((row) => row.id))
    previousRowsRef.current = new Map(snapshots.map((row) => [row.id, row]))
    previousIdsRef.current = snapshots.map((row) => row.id)
    // "Send now" moves any row to the front and the server can dispatch and
    // delete it before the client sees the new order, so the dispatched row
    // is not necessarily the head we last saw.
    let dispatchedId: string | undefined
    for (const id of previous) {
      if (current.has(id) || id.startsWith(OPTIMISTIC_ID_PREFIX)) continue
      if (userRemovedIdsRef.current.has(id)) {
        userRemovedIdsRef.current.delete(id)
        continue
      }
      // A task wake leaving the queue is the agent being handed its own update,
      // not a message a person sent: it must not be painted as a user bubble.
      if (previousRows.get(id)?.isTaskWake) continue
      dispatchedId ??= id
    }
    if (dispatchedId && !pendingTurnRef.current) {
      const userMessage = previousRows.get(dispatchedId)?.userMessage
      pendingTurnRef.current = { userMessage }
      setPendingUserMessage(userMessage)
    }
    drainEnqueued()
    // A row the server has claimed is a turn now, whether or not this window
    // enqueued it: after a reload nothing tracks it, and no poll runs while a
    // turn streams, so the dock would otherwise keep it for the whole reply.
    if (!pendingTurnRef.current) {
      const claimed = snapshots.find(
        (row) =>
          row.status !== "pending" &&
          row.status !== "failed" &&
          !row.isTaskWake &&
          !handedOverIdsRef.current.has(row.id),
      )
      if (claimed) {
        pendingTurnRef.current = { userMessage: claimed.userMessage }
        setPendingUserMessage(claimed.userMessage)
        handOver(claimed.id)
      }
    }
    // A row that is back on the queue — a failed dispatch, or one recovered
    // after an interrupted one — is not a turn: it returns to the dock and its
    // bubble leaves the transcript.
    const requeued = snapshots.filter(
      (row) => row.status === "pending" || row.status === "failed",
    )
    if (requeued.length > 0) {
      setHandedOverIds((current) => {
        let next: Set<string> | undefined
        for (const row of requeued) {
          if (!current.has(row.id)) continue
          next ??= new Set(current)
          next.delete(row.id)
        }
        return next ?? current
      })
      const pending = pendingTurnRef.current?.userMessage
      if (pending && requeued.some((row) => row.id === pending.id)) {
        pendingTurnRef.current = null
        setPendingUserMessage(undefined)
      }
    }
    flushPendingTurn()
  }, [rows, drainEnqueued, flushPendingTurn, handOver])

  // Attaching while the previous turn's stream is still open (the server
  // stops it for "send now") would resume on top of a live stream.
  useEffect(() => {
    if (!isStreaming) flushPendingTurn()
  }, [isStreaming, flushPendingTurn])

  // A row hidden by "send now" stays hidden only while the server has not
  // taken it: the delete means its turn started, and a `failed` row is back on
  // the queue with its error for a retry. Both end the hide, so a later
  // incarnation of the id (a retry, a reload) can never inherit it.
  useEffect(() => {
    const sent = sentIdsRef.current
    if (sent.size === 0) return
    const snapshots = readQueueNow()
    if (!snapshots) return
    const byId = new Map(snapshots.map((row) => [row.id, row]))
    for (const id of sent) {
      const row = byId.get(id)
      if (!row || row.status === "failed") showAgain(id)
    }
  }, [rows, readQueueNow, showAgain])

  const enqueue = useCallback(
    async (input: ServerQueueEnqueueInput) => {
      if (!sessionId) throw new Error("No chat session selected")
      const parts = queueParts(input.content, input.files)
      const body = queueBody(input)
      // Enrichment runs alongside the create, not before it: the row has to be
      // on the dock at once, and the enriched text is patched into the row's
      // body afterwards. The server reads `body.text` when it dispatches the
      // row, so the patch has to land before that: a row dispatched in the
      // meantime is sent with the text the person typed, which is what an
      // enrichment failure already falls back to.
      const enriching = input.enrich?.()
      let created: IChatQueuedMessage | undefined
      creatingRef.current += 1
      const before = new Set(collection.all.map((row) => row.id))
      try {
        const creating = collection.create({
          sessionId,
          userId: "",
          content: input.content.trim(),
          parts: JSON.stringify(parts),
          body: JSON.stringify(body),
        } as any) as Promise<IChatQueuedMessage | undefined>
        // `create` puts the optimistic row in the store before its POST leaves,
        // so the row id the dock is showing right now is readable here. It is
        // the only handle on a create that has not answered yet, and a delete
        // pressed on that row needs it: the server has no such id, and
        // `DELETE /temp-…` would only put the row back.
        const tempId = collection.all.find(
          (row) =>
            !before.has(row.id) && row.id.startsWith(OPTIMISTIC_ID_PREFIX),
        )?.id
        if (tempId) {
          creatingIdsRef.current.set(
            tempId,
            creating
              .then((row) =>
                row && !row.id.startsWith(OPTIMISTIC_ID_PREFIX)
                  ? row.id
                  : undefined,
              )
              .catch(() => undefined),
          )
        }
        created = await creating
      } finally {
        creatingRef.current -= 1
      }
      if (created && !created.id.startsWith(OPTIMISTIC_ID_PREFIX)) {
        enqueuedRef.current.set(created.id, queuedRowToUserMessage(created))
        setTrackedCount((count) => count + 1)
      }
      if (created && enriching) {
        void enriching
          .then(async (text) => {
            const enriched = text?.trim()
            if (!enriched || enriched === input.content.trim()) return
            try {
              await collection.update(created.id, {
                body: JSON.stringify({ ...body, text: enriched }),
              })
            } catch (error) {
              console.warn(
                "[ChatQueue] Could not attach the enriched text to the queued message:",
                error,
              )
            }
          })
          .catch((error) => {
            console.warn("[ChatQueue] Enrichment failed for a queued message:", error)
          })
      }
      return created
    },
    [collection, sessionId],
  )

  /**
   * Delete a row that exists on the server. The id is shielded from the
   * row-diff below until the diff sees the row gone: a poll can still answer
   * with the row it read before the DELETE landed, and that reappearance must
   * never be read as the server having started the turn.
   */
  const removePersisted = useCallback(
    async (id: string) => {
      userRemovedIdsRef.current.add(id)
      // Delete is the only other way a row this window enqueued disappears, so
      // it must stop being tracked here: `drainEnqueued` reads a gone row as the
      // server having started its turn, and deleting a queued message is not
      // that.
      const tracked = untrack(id)
      try {
        await collection.delete(id)
      } catch (error) {
        userRemovedIdsRef.current.delete(id)
        if (tracked) {
          enqueuedRef.current.set(id, tracked)
          setTrackedCount((count) => count + 1)
        }
        throw error
      }
    },
    [collection, untrack],
  )

  const remove = useCallback(
    async (id: string) => {
      // A `temp-` row exists only in this window: its POST has not answered, so
      // the server has no row to delete and `DELETE /temp-…` is a 404 that puts
      // it back. Take the optimistic row off the dock now and delete the real
      // row as soon as the create hands over its id.
      if (id.startsWith(OPTIMISTIC_ID_PREFIX)) {
        const creating = creatingIdsRef.current.get(id)
        collection.removeItem(id)
        const realId = creating ? await creating : undefined
        creatingIdsRef.current.delete(id)
        if (!realId) return
        return removePersisted(realId)
      }
      return removePersisted(id)
    },
    [collection, removePersisted],
  )

  /**
   * Change a row that is already queued, in place.
   *
   * The row keeps its `position`, so the message stays where the person put it
   * in the queue, and it goes back to `pending` in the same PATCH that writes
   * the new text: that is what releases the edit hold (see `holdForEdit`) and
   * lets the server dispatch it when the session is idle.
   */
  const edit = useCallback(
    async (id: string, input: Omit<ServerQueueEnqueueInput, "body"> & { body: QueueBody }) => {
      if (!sessionId) throw new Error("No chat session selected")
      const content = input.content.trim()
      const parts = queueParts(content, input.files)
      // The new text always wins over whatever the row's body carried before.
      const body = { ...queueBody(input), text: content }
      await collection.update(id, {
        content,
        parts: JSON.stringify(parts),
        body: JSON.stringify(body),
        status: "pending",
      } as any)
      const enriching = input.enrich?.()
      if (enriching) {
        void enriching
          .then(async (text) => {
            const enriched = text?.trim()
            if (!enriched || enriched === content) return
            await collection.update(id, {
              body: JSON.stringify({ ...body, text: enriched }),
            })
          })
          .catch((error) => {
            console.warn("[ChatQueue] Enrichment failed for an edited message:", error)
          })
      }
      return content
    },
    [collection, sessionId],
  )

  /**
   * Stop the turn-end drain from sending a row while it is being edited, using
   * only the statuses the queue already has: the dispatcher claims `pending`
   * rows, so a row parked as `failed` is skipped and the next pending row runs.
   * The marker in `error` is what the dock renders as "Editing" instead of a
   * dispatch failure.
   */
  const holdForEdit = useCallback(
    async (id: string) => {
      await collection.update(id, {
        status: "failed",
        error: EDITING_QUEUED_MESSAGE_ERROR,
      } as any)
    },
    [collection],
  )

  /** Release an edit hold without changing anything: the row goes back to pending. */
  const releaseEdit = useCallback(
    async (id: string) => {
      await collection.update(id, { status: "pending" } as any)
    },
    [collection],
  )

  const update = useCallback(
    async (id: string, changes: Record<string, unknown>) => {
      await collection.update(id, changes as any)
    },
    [collection],
  )

  const action = useCallback(
    async (id: string, actionName: "reorder" | "send-now" | "resume", body?: Record<string, unknown>) => {
      const env = getEnv<{ http: { post: (url: string, body?: unknown) => Promise<{ data?: any }> } }>(collection)
      const response = await env.http.post(
        `/api/chat-queued-messages/${encodeURIComponent(id)}/${actionName}`,
        body,
      )
      if (!response.data?.ok) {
        throw new Error(response.data?.error?.message || `Queue ${actionName} failed`)
      }
      await load()
      return response.data.data
    },
    [collection, load],
  )

  const reorder = useCallback(
    async (id: string, direction: "up" | "down") => {
      await action(id, "reorder", { direction })
    },
    [action],
  )

  const sendNow = useCallback(
    async (id: string) => {
      const row = readQueueNow()?.find((candidate) => candidate.id === id)
      // Register the row before the POST, the way `enqueue` does for a row it
      // creates: the server dispatches and deletes it while this window is
      // still reading the queue, and the saved user message has to reach the
      // transcript from the row either way. Tracking it also keeps the poll
      // running while the new turn streams — the rows poll stops there, and
      // the delete is what the dock has to see.
      if (row && !row.isTaskWake && !enqueuedRef.current.has(id)) {
        enqueuedRef.current.set(id, row.userMessage)
        setTrackedCount((count) => count + 1)
      }
      hideSent(id)
      try {
        await action(id, "send-now")
      } catch (error) {
        // Nothing was sent: the row is still the person's queued message, so
        // put it back — with the server's reason on it — rather than chase a
        // turn that will never start. The route dispatches the clicked row
        // inside this POST, so its answer is the outcome: a throw is the row
        // having failed to start, and `load` is what puts its error back in
        // the dock (SHO-205).
        untrack(id)
        showAgain(id)
        await load().catch(() => {})
        throw error
      }
      // The row is off the queue by the time the POST returns. Hand the message
      // over here instead of waiting for the dock's next poll: the click has
      // already hidden the row, so a hand-off that depends on a later tick —
      // one the panel's own turn-end, a reload or an unmount can pre-empt —
      // loses the message from both the dock and the transcript.
      drainEnqueued()
    },
    [action, drainEnqueued, hideSent, load, readQueueNow, showAgain, untrack],
  )

  /**
   * Deliver the updates a paused session is holding. The server flips the
   * paused wake back to pending and marks it as the start of a new run, so the
   * cap lifts without the person typing a message.
   */
  const resumeTaskWake = useCallback(
    async (id: string) => {
      await action(id, "resume")
    },
    [action],
  )

  /**
   * "Send now" on a team-chat wake: it goes to the front of the wake queue and
   * the reply in front of it is stopped, so it starts at once.
   *
   * The row is hidden only once the server has taken it. Hiding on the click
   * unmounts the row, so a refusal comes back to a fresh component with an empty
   * error state and the dock shows nothing; the click's own "Sending…" holds the
   * row until the answer arrives (QA round 2, AC6).
   */
  const sendWakeNow = useCallback(
    async (id: string) => {
      const client = http()
      if (typeof client?.post !== "function") return
      await client.post(`/api/agent-wakes/${encodeURIComponent(id)}/send-now`, {})
      hideSent(id)
      await loadWakes().catch(() => {})
    },
    [http, hideSent, loadWakes],
  )

  /** Take a team-chat wake off the queue. It never runs. */
  const removeWake = useCallback(
    async (id: string) => {
      const client = http()
      if (typeof client?.delete !== "function") return
      await client.delete(`/api/agent-wakes/${encodeURIComponent(id)}`)
      await loadWakes().catch(() => {})
    },
    [http, loadWakes],
  )

  const isServerQueued = useCallback(
    (id: string) => rows.some((row) => row.id === id),
    [rows],
  )

  return {
    queuedMessages,
    pendingUserMessages,
    enqueue,
    remove,
    edit,
    holdForEdit,
    releaseEdit,
    update,
    reorder,
    sendNow,
    resumeTaskWake,
    sendWakeNow,
    removeWake,
    isServerQueued,
    reload: load,
  }
}

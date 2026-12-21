// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Project Chat Proxy Routes
 *
 * Proxies chat requests to per-project runtime pods.
 *
 * In Kubernetes: Routes to Knative Services via internal DNS
 * In Local Dev: Routes to local RuntimeManager-spawned processes
 *
 * Endpoints:
 * - POST /projects/:projectId/chat - Proxy chat to project pod
 */

import { Hono } from "hono"
import { resolve } from "path"
import { existsSync } from "fs"
import { context, propagation, trace, SpanStatusCode } from "@opentelemetry/api"
import { ChatLatency } from "../lib/chat-latency"
import { takeCompleteLines } from "../lib/sse-lines"
import { captureWake } from "../lib/wake-capture"

import { prisma } from "../lib/prisma"
import { CHAT_SESSION_NOT_FOUND, isChatSessionBound } from "../lib/chat-session-binding"
import { signupTrustHoldResponse } from "../lib/signup-trust"
import { loadAccess } from "../lib/authz"
import type { IRuntimeManager } from "../lib/runtime"
import * as billingService from "../services/billing-runtime"
import { buildUsageLimitInfo } from "../lib/usage-limit-info"
import { AUTO_MODEL_ID, isAutoModel, resolveModelId } from "@shogo/model-catalog"
import { isModelAccessibleForWorkspace } from "../lib/model-access"
import { wrapSseStreamWithKeepalive } from "@shogo/shared-runtime/sse-keepalive"
import { stampModelProvider } from "../lib/stamp-model-provider"
import { stampWorkspacePlan } from "../lib/stamp-workspace-plan"
import * as checkpointService from "../services/checkpoint.service"
import { isGitAvailable } from "../services/git.service"
import { setProjectUser } from "../lib/project-user-context"
import { openSession, closeSession, setQualitySignals, recordTurnUsage } from "../lib/proxy-billing-session-runtime"
import { enrichWorkspaceReferences, enrichProjectReferences, enrichChatReferences } from "../lib/chat-references"
import {
  chatHandoffText,
  deliverChatMentions,
  isChatHandoff,
} from "../services/chat-mention-delivery.service"
import { parseProjectSettings } from "../lib/project-settings"
import { recordClientTurn, isRecentClientTurn } from "../lib/chat-turn-idempotency"
import { sendPushToUser } from "../lib/push-notifications"
import {
  externalizeAssistantTextMedia,
  externalizeToolOutput,
  inlineChatBodyAttachments,
  newAssistantMediaBudget,
  workspaceDownloadPath,
} from "../lib/chat-attachments"
import {
  clearActiveTurn,
  endTurnAndDrain,
  markTurnStarted,
  registerTurnSnapshotFlusher,
  startTurnHeartbeat,
} from "../services/chat-turn-state.service"
import { historySeedForTurn, lastUserPromptText } from "../services/chat-history-seed.service"
import { deleteTurnFrames, TurnJournalWriter } from "../services/chat-turn-journal"
import { persistUserMessageForTurn } from "../services/chat-user-message"
import { resolveConversionSourceUrl } from "../lib/conversion-source-url"
import { readClientIp } from "../services/signup-risk.service"
import { createJournalledForwarder } from "../lib/journalled-forwarder"
import { compactChatSession } from "../services/chat-compact.service"
import { resolveAgentRunModelFor } from "../services/agent-run-model.service"
import { countLineChanges } from "../lib/tool-line-stats"
import { fetchFromProjectRuntime } from "../lib/chat-runtime-fetch"
import { importCloudModule } from "../lib/cloud-import"

/** Who is calling, for chat-session binding (SEC-27). */
function callerOf(c: any): { userId?: string | null; via?: string | null } {
  const auth = c.get?.("auth") as { userId?: string; via?: string } | undefined
  return { userId: auth?.userId ?? null, via: auth?.via ?? null }
}

const chatTracer = trace.getTracer("shogo-api-chat")

// Environment detection
const isKubernetes = () => !!process.env.KUBERNETES_SERVICE_HOST

/**
 * A count that may legitimately be 0, kept as 0. `Number(x) || undefined`
 * erases a real zero, which for `droppedToolResults` is the difference between
 * "variant B1 ran and dropped nothing" and "the field was never sent" (SHO-381).
 */
function optionalCount(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

// How long a chat request will BLOCK waiting for a metal project's runtime to
// wake (rejoining the host's in-flight resume/boot) before degrading to a
// retryable `pod_starting` 503. Covers essentially all real wakes (warm resume
// is 2-4s) and most cold boots; a genuinely dead host still 503s after this.
const METAL_CHAT_WAIT_MS = parseInt(process.env.METAL_CHAT_WAIT_MS || '90000', 10)

// =============================================================================
// Configuration
// =============================================================================

export interface ProjectChatRoutesConfig {
  /**
   * Local runtime manager (used in non-K8s environments).
   */
  runtimeManager?: IRuntimeManager
  /** Used only by the internal agent-task dispatcher to avoid duplicate pushes. */
  suppressCompletionPush?: boolean
}

const PROJECT_ROOT = resolve(import.meta.dir, '../../../..')
const WORKSPACES_DIR = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')

export const FILE_MODIFYING_TOOLS = new Set([
  'write_file', 'edit_file', 'delete_file',
  'exec', 'generate_image',
  'connect',
  // Legacy names retained so historical tool calls in checkpoints continue to flag
  'tool_install', 'mcp_install',
])

export function hasFileModifyingTools(toolCallMap: Map<string, { toolName: string }>): boolean {
  for (const tc of toolCallMap.values()) {
    if (FILE_MODIFYING_TOOLS.has(tc.toolName) || tc.toolName.startsWith('mcp_')) {
      return true
    }
  }
  return false
}

// =============================================================================
// Stream Usage Tracking
// =============================================================================

/**
 * How a tracked turn ended. `complete` saw the runtime's terminal frame;
 * `partial` persisted what arrived before the stream (and any resume) ended;
 * `foreign` found an older turn in the buffer and persisted nothing.
 */
export interface TrackedStreamResult {
  outcome: 'complete' | 'partial' | 'foreign'
  status: 'completed' | 'failed' | null
  text: string
  assistantMessageId: string | null
}

/** API and runtime clocks differ; a turn-start this much earlier still counts as the expected turn. */
const TURN_START_CLOCK_SKEW_MS = 30_000

/**
 * Scan a teed copy of the AI SDK stream for usage/tool-call data.
 *
 * The Vercel AI SDK UI protocol uses newline-delimited messages. Key prefixes:
 *   e: (finish)  — JSON with usage { promptTokens, completionTokens }
 *   9: (tool_call) — tool invocations
 *   d: (finish_message/finish_step) — JSON with usage
 *
 * We consume the entire tracking stream, count tool calls, and extract the
 * final usage object. Then we charge marked-up USD via the billing service
 * and log a `ToolCallLog` entry per tool call.
 *
 * EOF-without-turn-complete handling:
 *   The runtime emits `data-turn-complete` exactly once at the tail of every
 *   turn it brings to a terminal state — including `status: 'aborted'` when
 *   the user clicked Stop. If our reader EOFs before seeing that marker, the
 *   API↔runtime body was cut while the agent was still working.
 *   Two real triggers now:
 *     1. Knative activator's 5-min request timeout, or pod restart mid-turn
 *        — the runtime's `streamBufferStore` is still alive and growing.
 *     2. The pod itself died (crash, OOM) — buffer is gone with the process.
 *   We try server-side auto-resume against `/agent/chat/:id/stream?fromSeq=0`
 *   to drain the rest of the turn from the runtime's buffer when it's still
 *   alive (case 1). If the resume returns 204 / errors (case 2), we fall
 *   back to persisting whatever was accumulated when the original cut hit,
 *   so the user's truncated turn still lands in DB.
 *
 *   User-initiated Stop is no longer a 204 case — `/agent/stop` only flips
 *   the abort signal; the buffer is closed naturally once the agent loop's
 *   wind-down emits `data-usage` and `data-turn-complete{status:'aborted'}`,
 *   so we observe a real terminal frame and bill the partial usage.
 *
 *   `project: null` — workspace-scoped chats with no attached project yet
 *   (e.g. a brand-new personal companion space) have no billing anchor.
 *   Message persistence + tool-call logging still run (they only need
 *   `chatSessionId`); billing (open/close), the `Project.lastMessageAt`
 *   bump, and auto-checkpointing are simply skipped since there's no
 *   project to attribute them to.
 */


export async function trackUsageFromStream(
  stream: ReadableStream<Uint8Array>,
  requestBody: any,
  project: { id: string; workspaceId: string; workingMode?: string } | null,
  options: {
    /**
     * Reconnect to the runtime's stream buffer for `fromSeq=N`. Returns null
     * (or a non-200 Response) if the buffer is gone — caller falls back to
     * partial persistence in that case. Wired by the route handler via
     * `fetchFromRuntime` so the request hits the same pod that owns the
     * buffer.
     */
    resume?: (fromSeq: number) => Promise<Response | null>
    /**
     * Read a workspace file from the runtime (`/agent/workspace/download/…`).
     * When set, images and videos the reply embeds by workspace path are
     * copied into chat-attachment storage before the final persist.
     */
    fetchWorkspaceFile?: (path: string) => Promise<Response | null>
    /**
     * Backoff delays (ms) between resume attempts when `resume()` returns
     * null / throws. Defaults to a short escalating sequence — this
     * covers the window where the runtime is mid-restart (see
     * WorkerRuntimeManager's circuit breaker self-heal in
     * packages/shogo-worker/src/lib/runtime-manager.ts): the FIRST resume
     * attempt can hit a dead connection while the pod is still coming
     * back up, but a fresh attempt a moment later reattaches to the same
     * buffered turn successfully. Exposed for tests to shrink to `[0]`
     * so they don't sleep in real time.
     */
    resumeRetryDelaysMs?: number[]
    /**
     * How long the tracker keeps re-attaching to a live turn's buffer after
     * the original stream was cut (SHO-546). Defaults to the runtime's buffer
     * life (30 min after its last write): past that the buffer is gone, so a
     * further resume is pointless. Bounds the retry loop by the turn's
     * lifetime, not by an attempt count — a long turn is cut and re-attached
     * as many times as the transport makes it.
     */
    resumeBudgetMs?: number
    /**
     * Pause before the next resume leg once a replay has drained without
     * `data-turn-complete`. Default 1 s, growing to 5 s across legs so a
     * runtime that ends every replay immediately cannot be polled in a tight
     * loop. Exposed for tests to shrink to `0`.
     */
    resumeLegDelayMs?: number
    /**
     * Resolved chat-session id from the route handler. Takes precedence
     * over `requestBody.chatSessionId`. When the route handler reads
     * `X-Chat-Session-Id` from the request headers, it must pass that
     * value here so persistence and closeSession key on the same id
     * the billing session was opened under — otherwise the billing
     * bucket leaks and the assistant row lands in (or is dropped from)
     * the wrong session. See project-chat-session-id-split.test.ts.
     */
    chatSessionId?: string | null
    /** Authenticated user who should receive a background completion push. */
    userId?: string
    /** Human-readable project label used in the push title. */
    projectName?: string
    /** A delegated task sends its own terminal notification. */
    suppressCompletionPush?: boolean
    /**
     * Assistant row this turn already wrote (a reattach after the tracking
     * pod died). Snapshots update it instead of inserting a second row.
     */
    existingAssistantMessageId?: string | null
    /**
     * Epoch ms the turn was started from this side. A replayed buffer whose
     * `data-turn-start` is older belongs to an earlier turn on the same
     * session and is ignored instead of overwriting this turn's row.
     */
    expectedTurnStartedAt?: number
    /**
     * The exact turn this tracker owns. The buffer is keyed by chat, so a turn
     * that starts after ours replaces it; a buffer whose `data-turn-start`
     * names a different turn is not ours and is never persisted as this turn.
     */
    expectedTurnId?: string
    /**
     * The API-side `activityTurnId` (`ChatSession.activeTurnId`) under which
     * `TurnJournalWriter` recorded this turn's `chat_turn_frames` rows.
     * Distinct from `trackedTurnId` whenever upstream omits `X-Turn-Id` (or
     * ends before `data-turn-start`), so completion cleanup deletes both keys.
     */
    journalTurnId?: string | null
    /** Workspace of a `project: null` turn, so its usage can still be recorded. */
    workspaceId?: string
  } = {},
): Promise<TrackedStreamResult> {
  const trackingStartedAt = Date.now()
  const decoder = new TextDecoder()
  type UsageSnapshot = {
    promptTokens?: number
    completionTokens?: number
    totalTokens?: number
    /** Real model id (e.g. `claude-sonnet-4-5`), when the runtime reported one on its usage frame. */
    model?: string
    /** Cache-read tokens, mapped from the runtime's `cacheReadTokens` field — used only for the
     * `closeSession` stream-usage fallback; the primary accumulator path (`accumulateUsage` via
     * the AI proxy) already tracks this as `cachedInputTokens`. */
    cachedInputTokens?: number
    cacheWriteTokens?: number
  }
  const usageRef: { value: UsageSnapshot | null } = { value: null }
  const chatSessionId = options.chatSessionId ?? requestBody?.chatSessionId ?? null
  // The model this run actually started with (after any downgrade), stamped on
  // the assistant row. `null` when the body carried none — never the legacy
  // `advanced` sentinel, which the composer would then adopt as a pick and
  // reset to Auto (SHO-497).
  const agentMode: string | null =
    typeof requestBody?.agentMode === 'string' && requestBody.agentMode.trim()
      ? requestBody.agentMode.trim()
      : null

  // Accumulate tool call data incrementally as stream events arrive.
  // Keyed by toolCallId so args, result, and duration are captured correctly.
  interface ToolCallRecord {
    toolCallId: string
    toolName: string
    args: any
    result: any
    startedAt: number
    duration: number | null
    /** Set when the runtime reports the tool errored, so we persist status='error'. */
    error?: boolean
  }
  let toolCallMap = new Map<string, ToolCallRecord>()

  // server-side-persistence: Accumulate ordered parts for DB persistence.
  // We maintain the natural interleaving of text and tool calls so that
  // on page refresh the parts array faithfully reproduces the original order.
  let accumulatedText = ''
  let orderedParts: any[] = []
  // Index into orderedParts by toolCallId so we can back-fill output later
  let toolPartIndex = new Map<string, any>()
  let pendingToolOutputWrites: Promise<void>[] = []
  let currentTextPart: { type: 'text'; text: string } | null = null
  let currentReasoningPart: { type: 'reasoning'; text: string; durationMs?: number } | null = null
  let reasoningStartedAt: number | null = null
  // True iff the original POST stream errored (chunk read threw / idle
  // timeout fired) before any clean EOF. Used to gate auto-checkpoint —
  // a hard read error means file edits the agent reported may not have
  // actually persisted.
  let originalStreamErrored = false
  // True iff we observed the runtime's terminal `data-turn-complete` SSE
  // frame. Used to decide whether to attempt auto-resume after EOF.
  let observedTurnComplete = false
  let turnCompleteStatus: 'completed' | 'failed' | null = null
  let qualitySignals: {
    success?: boolean
    hitMaxTurns?: boolean
    loopDetected?: boolean
    escalated?: boolean
    responseEmpty?: boolean
  } = {}
  // Highest seq the runtime has reported via `data-turn-seq` heartbeats.
  // Currently we resume with fromSeq=0 (full replay) for simplicity, but
  // we keep this around for diagnostics and for future delta-resume.
  let lastObservedSeq = 0
  // Turn-level wall-clock timing, read off the runtime's `data-turn-start` /
  // `data-turn-complete` SSE frames (see server.ts). Persisted as a
  // `data-turn-timing` part on the assistant message below so the mobile
  // client's "Worked for X" header can render an exact duration on reload
  // instead of falling back to a count-only label. `turnStartedAt` also
  // survives an auto-resume (it isn't reset by `resetAccumulatedState`,
  // which only clears text/tool accumulators for a fresh replay) since the
  // turn's actual start time doesn't change across a resume.
  let turnStartedAt: number | undefined
  let turnCompletedAt: number | undefined
  // The runtime keys its stream buffer by chat session, not by turn, so a
  // newer turn on the same session replaces it. Resume must only replay the
  // turn this tracker owns, or it overwrites this row with the next turn's parts.
  let trackedTurnId: string | undefined
  let assistantMessageId: string | null = options.existingAssistantMessageId ?? null
  // Set when the buffer turned out to hold an older turn than the one this
  // tracker owns (see `expectedTurnStartedAt`). Nothing is persisted then.
  let foreignTurn = false
  let lastPartialPersistAt = 0
  let partialPersistInFlight: Promise<void> | null = null
  /** Something changed since the last write — the flush scheduler picks it up. */
  let persistenceDirty = false
  /** The assistant row we were updating no longer exists. */
  let messageDeleted = false
  // Size of the last successful snapshot, and whether the accumulator is still
  // shorter than it because a resume replay is filling it from seq 0. A replay
  // that dies early must never leave a shorter row than the partial it replaced.
  let lastPersistedSize = 0
  let replayShorter = false

  /**
   * Snapshot writes are coalesced to at most one per second per turn (SHO-277).
   *
   * Every tool result used to force its own full write of the whole growing
   * assistant message — 110 rewrites of up to 1.8 MB in one turn, each a
   * `JSON.stringify` plus an `UPDATE` on the local API's *synchronous*
   * bun:sqlite connection, i.e. blocking every other request for the duration.
   * The latest state wins, so dropping the intermediate writes costs nothing
   * that a reload or a hard kill needs: the pending one is written as soon as
   * the interval elapses, the turn end and any stream error always write, and
   * the runtime's own frame journal (SHO-274) covers the gap.
   */
  const SNAPSHOT_MIN_INTERVAL_MS = 1_000
  let snapshotTimer: ReturnType<typeof setTimeout> | null = null
  /** Something changed since the last write — write again when the timer fires. */
  let snapshotPending = false
  /** The session row was deleted under us; stop trying to persist into it. */
  let sessionGone = false
  /** Resolved once per turn instead of one `findUnique` per flush. */
  let sessionExistsPromise: Promise<boolean> | null = null
  let sessionExists: boolean | null = null

  // ── Incremental parts serialisation (SHO-277) ────────────────────────────
  //
  // Serialising the whole parts array on every flush is O(the whole turn), so a
  // 110-step turn cost O(n²). A turn only ever appends parts and mutates the one
  // it is streaming, so each part's JSON is cached against a mutation counter and
  // the joined prefix is reused: a flush serialises the parts that changed plus
  // whatever was appended since.
  const partVersion = new WeakMap<object, number>()
  const partJsonCache = new WeakMap<object, { version: number; json: string }>()
  let cachedParts: any[] = []
  let cachedVersions: number[] = []
  let cachedPrefix = ''
  let cachedPrefixCount = 0

  /** Mark a part as changed, so the next flush re-serialises it. */
  function markPartDirty(part: any): void {
    if (!part || typeof part !== 'object') return
    partVersion.set(part, (partVersion.get(part) ?? 0) + 1)
  }

  function versionOf(part: any): number {
    return (part && typeof part === 'object' && partVersion.get(part)) || 0
  }

  function serializePart(part: any): string {
    const version = versionOf(part)
    const cached = typeof part === 'object' && part !== null ? partJsonCache.get(part) : undefined
    if (cached && cached.version === version) return cached.json
    const json = JSON.stringify(part) ?? 'null'
    if (typeof part === 'object' && part !== null) partJsonCache.set(part, { version, json })
    return json
  }

  /**
   * `'[' + joined JSON of the parts`, without the closing bracket, plus the
   * unchanged-prefix cache. Cheap in the common case (the tail is one part).
   */
  function serializedPartsPrefix(parts: any[]): string {
    const maxCommon = Math.min(parts.length, cachedPrefixCount, cachedParts.length)
    let common = 0
    while (
      common < maxCommon &&
      cachedParts[common] === parts[common] &&
      cachedVersions[common] === versionOf(parts[common])
    ) {
      common++
    }

    if (common === cachedPrefixCount) {
      // Nothing the cached prefix covers changed: append only what is new.
      if (common === parts.length) return cachedPrefix
      const tail: string[] = []
      for (let i = common; i < parts.length; i++) tail.push(serializePart(parts[i]))
      cachedPrefix = cachedPrefixCount === 0 ? `[${tail.join(',')}` : `${cachedPrefix},${tail.join(',')}`
    } else {
      // A part the prefix covered changed — a tool result landing on an earlier
      // step. Rare enough to rebuild; the per-part cache still avoids
      // re-serialising everything.
      const json: string[] = []
      for (let i = 0; i < parts.length; i++) json.push(serializePart(parts[i]))
      cachedPrefix = `[${json.join(',')}`
    }

    cachedParts = parts.slice()
    cachedVersions = parts.map(versionOf)
    cachedPrefixCount = parts.length
    return cachedPrefix
  }

  /** The persisted `parts` column, or `undefined` when there is nothing to store. */
  function buildPersistedPartsJson(): string | undefined {
    const parts = orderedParts.filter(
      (p) => !((p.type === 'text' || p.type === 'reasoning') && (!p.text || !p.text.trim())),
    )
    if (parts.length === 0 && turnStartedAt === undefined) return undefined
    let prefix = parts.length === 0 ? '[' : serializedPartsPrefix(parts)
    if (turnStartedAt !== undefined) {
      const timing = JSON.stringify({
        type: 'data-turn-timing',
        // `turnId` is what lets the client keep this row on screen across a
        // resume: it drops an unfinished tail only when that tail is the same
        // turn the replay belongs to (SHO-274).
        data: { startedAt: turnStartedAt, completedAt: turnCompletedAt, turnId: trackedTurnId },
      })
      prefix = parts.length === 0 ? `[${timing}` : `${prefix},${timing}`
    }
    return `${prefix}]`
  }

  /**
   * Resolve whether the session row still exists — once per turn, not once per
   * flush. `false` short-circuits every later write; a session deleted mid-turn
   * also surfaces as P2025 on the update, handled below.
   */
  function sessionIsPersistable(): Promise<boolean> {
    if (sessionGone || !chatSessionId) return Promise.resolve(false)
    if (sessionExists !== null) return Promise.resolve(sessionExists)
    if (!sessionExistsPromise) {
      sessionExistsPromise = prisma.chatSession
        .findUnique({ where: { id: chatSessionId }, select: { id: true } })
        .then((session) => {
          sessionExists = !!session
          return sessionExists
        })
        .catch(() => {
          // A read error must not wedge persistence for the whole turn.
          sessionExistsPromise = null
          return false
        })
    }
    return sessionExistsPromise
  }

  /** Write the current snapshot. No throttle — callers decide when. */
  /**
   * Whether there is anything worth persisting yet: text, reasoning, or a tool.
   *
   * Reasoning counts on its own (SHO-274). A turn killed while the model was
   * still thinking used to persist nothing at all, because this gate only looked
   * at text and tools — and the person had already watched the reasoning arrive.
   */
  function hasSnapshotContent(): boolean {
    return orderedParts.some((part) => {
      if (part.type === 'text' || part.type === 'reasoning') return !!(part.text && part.text.trim())
      return true
    })
  }

  /** How much content the accumulators hold now — see {@link replayShorter}. */
  function snapshotSize(): number {
    let size = 0
    for (const part of orderedParts) {
      if (part.type === 'text' || part.type === 'reasoning') size += (part.text?.length ?? 0)
      else size += 1
    }
    return size
  }

  async function writeAssistantSnapshot(): Promise<void> {
    if (foreignTurn || !chatSessionId || sessionGone) return
    if (!hasSnapshotContent()) return
    // A resume replays the turn from seq 0, so for a moment the accumulators
    // hold less than the row already does. Writing then is how a crash during
    // the replay used to leave the shorter copy behind; the longer copy wins
    // until the replay has caught up (SHO-274).
    if (replayShorter) {
      if (snapshotSize() < lastPersistedSize) return
      replayShorter = false
    }
    if (!(await sessionIsPersistable())) return
    if (pendingToolOutputWrites.length > 0) {
      const writes = pendingToolOutputWrites
      pendingToolOutputWrites = []
      await Promise.all(writes)
    }
    const partsJson = buildPersistedPartsJson()
    const data = {
      role: 'assistant' as const,
      content: accumulatedText,
      parts: partsJson,
      agent: 'technical' as const,
      model: agentMode,
    }
    if (assistantMessageId && !messageDeleted) {
      const update = (prisma as any).chatMessage?.update
      if (typeof update === 'function') {
        try {
          await update({ where: { id: assistantMessageId }, data })
        } catch (err: any) {
          if (err?.code === 'P2025') {
            // The row (or its session) is gone. Re-create once, then give up.
            sessionGone = true
            messageDeleted = true
          } else {
            throw err
          }
        }
      }
    } else if (!sessionGone) {
      try {
        const message = await prisma.chatMessage.create({
          data: { sessionId: chatSessionId, ...data },
        })
        assistantMessageId = message.id
      } catch (err: any) {
        if (err?.code === 'P2003' || err?.code === 'P2025') sessionGone = true
        else throw err
      }
    }
    lastPartialPersistAt = Date.now()
    lastPersistedSize = snapshotSize()
  }

  /**
   * Persist a partial assistant message while the stream is alive.
   *
   * Coalesced: at most one write per {@link SNAPSHOT_MIN_INTERVAL_MS}, latest
   * state wins, single write in flight. A tool result used to force its own
   * write immediately; that is what made a 110-tool turn O(n²), so "urgent" and
   * "ordinary" both just schedule the next coalesced flush now.
   */
  function persistAssistantSnapshot(): void {
    if (foreignTurn || !chatSessionId || sessionGone) return
    if (!hasSnapshotContent()) return
    snapshotPending = true
    scheduleSnapshotFlush()
  }

  function scheduleSnapshotFlush(): void {
    if (snapshotTimer || partialPersistInFlight) return
    const wait = Math.max(0, SNAPSHOT_MIN_INTERVAL_MS - (Date.now() - lastPartialPersistAt))
    snapshotTimer = setTimeout(() => {
      snapshotTimer = null
      void runSnapshotFlush()
    }, wait)
    ;(snapshotTimer as { unref?: () => void }).unref?.()
  }

  async function runSnapshotFlush(): Promise<void> {
    if (partialPersistInFlight) return
    if (!snapshotPending) return
    snapshotPending = false
    const run = writeAssistantSnapshot().catch((err) => {
      console.error('[ProjectChat] Failed to persist assistant snapshot:', err)
    })
    partialPersistInFlight = run
    try {
      await run
    } finally {
      if (partialPersistInFlight === run) partialPersistInFlight = null
    }
    // Something changed while that write was in flight: latest wins.
    if (snapshotPending) scheduleSnapshotFlush()
  }

  /**
   * Write the final state and stop the coalescing timer. Turn end, stream error
   * and every resume path go through here, so nothing the stream produced is
   * left only in memory.
   */
  async function flushAssistantSnapshot(): Promise<void> {
    if (snapshotTimer) {
      clearTimeout(snapshotTimer)
      snapshotTimer = null
    }
    if (partialPersistInFlight) await partialPersistInFlight
    snapshotPending = false
    await writeAssistantSnapshot().catch((err) => {
      console.error('[ProjectChat] Failed to persist assistant snapshot:', err)
    })
  }

  const PER_CHUNK_IDLE_TIMEOUT_MS = parseInt(process.env.CHAT_STREAM_IDLE_TIMEOUT_MS || '3600000', 10)

  /**
   * Reset all turn-scoped accumulators. Used before re-consuming a full
   * replay from the runtime's buffer so a successful resume produces a
   * coherent, non-duplicated message instead of appending replayed
   * text-deltas onto the partial we already had.
   */
  function resetAccumulatedState() {
    toolCallMap = new Map()
    orderedParts = []
    toolPartIndex = new Map()
    accumulatedText = ''
    currentTextPart = null
    currentReasoningPart = null
    reasoningStartedAt = null
    observedTurnComplete = false
    turnCompleteStatus = null
    usageRef.value = null
    qualitySignals = {}
    // Deliberately NOT resetting `turnStartedAt` — it's the same turn's
    // real start time regardless of how many times we resume-replay its
    // buffer. `turnCompletedAt` is safe to drop since it's only ever set
    // once the terminal frame is observed, which can't have happened yet
    // if we're about to re-consume a resumed replay.
    turnCompletedAt = undefined
  }

  /**
   * Everything a resume replay rewrites, held so a replay that yields less
   * than we already had cannot replace it (SHO-546).
   *
   * `orderedParts` and its part objects are captured by reference: a replay
   * fills NEW part objects (`resetAccumulatedState` starts a fresh array), so
   * the captured ones are never mutated afterwards. That is what makes a dead
   * replay harmless — the tracker keeps exactly the parts the first leg had,
   * and the final persist is never smaller than the best leg.
   */
  function captureAccumulators() {
    return {
      toolCallMap,
      orderedParts,
      toolPartIndex,
      accumulatedText,
      currentTextPart,
      currentReasoningPart,
      reasoningStartedAt,
      usage: usageRef.value,
      qualitySignals,
      turnStartedAt,
    }
  }

  function restoreAccumulators(state: ReturnType<typeof captureAccumulators>) {
    toolCallMap = state.toolCallMap
    orderedParts = state.orderedParts
    toolPartIndex = state.toolPartIndex
    accumulatedText = state.accumulatedText
    currentTextPart = state.currentTextPart
    currentReasoningPart = state.currentReasoningPart
    reasoningStartedAt = state.reasoningStartedAt
    usageRef.value = state.usage
    qualitySignals = state.qualitySignals
    turnStartedAt = state.turnStartedAt
    turnCompletedAt = undefined
    observedTurnComplete = false
    turnCompleteStatus = null
  }

  /**
   * Partial reset on an inference retry. The runtime re-issued a model call
   * that dropped mid-generation, so the failed step's partial text/reasoning
   * (and any partially-streamed tool input that never executed) must be
   * discarded — otherwise the regenerated output gets concatenated onto the
   * thrown-away partial in the persisted ChatMessage. Earlier COMPLETED steps
   * (assistant text + executed tool calls) are preserved: pi-agent-core runs
   * tools only after a complete assistant message, so a failed step never
   * produced a `tool-input-available` part.
   */
  function resetCurrentStepPartials() {
    if (currentReasoningPart) {
      const idx = orderedParts.lastIndexOf(currentReasoningPart)
      if (idx >= 0) orderedParts.splice(idx, 1)
      currentReasoningPart = null
      reasoningStartedAt = null
    }
    if (currentTextPart) {
      const idx = orderedParts.lastIndexOf(currentTextPart)
      if (idx >= 0) orderedParts.splice(idx, 1)
      currentTextPart = null
    }
    // Drop any partially-streamed tool calls from the failed step. A completed
    // tool from an earlier step reached `tool-input-available` and so has an
    // entry in `toolPartIndex`; a failed step's tool only ever got a
    // `tool-input-start` (toolCallMap only) and never executed.
    for (const id of [...toolCallMap.keys()]) {
      if (!toolPartIndex.has(id)) toolCallMap.delete(id)
    }
    // Recompute the flattened text from the surviving ordered text parts so
    // `content` reflects only completed output.
    accumulatedText = orderedParts
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('')
  }

  /**
   * Process one SSE line (already \n-split). Updates the closure-scoped
   * accumulator state in place. Tolerant of legacy (`9:`, `e:`, `d:`)
   * data-stream prefixes alongside the modern `data: {json}` SSE format.
   */
  function processLine(line: string) {
    if (!line.trim()) return

    // The project runtime uses toUIMessageStreamResponse() which produces
    // Server-Sent Events (SSE) format: "data: {json}\n\n"
    let payload = line
    if (line.startsWith('data: ')) {
      payload = line.slice(6)
    } else if (line.startsWith('data:')) {
      payload = line.slice(5)
    }

    if (payload === '[DONE]' || line.startsWith('event:') || line.startsWith('id:') || line.startsWith('retry:')) {
      return
    }

    let data: any
    try {
      data = JSON.parse(payload)
    } catch {
      const prefix = line.slice(0, 2)
      if (prefix === '9:' || prefix === 'e:' || prefix === 'd:') {
        try { data = JSON.parse(line.slice(2)) } catch { return }
        if (prefix === '9:' && !data.type) data.type = 'tool-call'
        if ((prefix === 'e:' || prefix === 'd:') && !data.type) data.type = 'finish'
      } else {
        return
      }
    }

    if (!data || typeof data !== 'object') return

    const type = data.type

    if (type === 'reasoning-start') {
      currentTextPart = null
      reasoningStartedAt = Date.now()
      currentReasoningPart = { type: 'reasoning', text: '' }
      orderedParts.push(currentReasoningPart)
    }
    if (type === 'reasoning-delta' && data.delta && currentReasoningPart) {
      currentReasoningPart.text += data.delta
      markPartDirty(currentReasoningPart)
      // A crash during a long thinking phase used to persist nothing at all: the
      // snapshot skipped while there was no text or tool yet, and reasoning never
      // asked for one (SHO-274).
      persistAssistantSnapshot()
    }
    if (type === 'reasoning-end') {
      if (currentReasoningPart && reasoningStartedAt) {
        currentReasoningPart.durationMs = Date.now() - reasoningStartedAt
        markPartDirty(currentReasoningPart)
      }
      currentReasoningPart = null
      reasoningStartedAt = null
    }

    if (type === 'text-delta' && data.delta) {
      currentReasoningPart = null
      accumulatedText += data.delta
      if (!currentTextPart) {
        currentTextPart = { type: 'text', text: '' }
        orderedParts.push(currentTextPart)
      }
      currentTextPart.text += data.delta
      markPartDirty(currentTextPart)
      persistenceDirty = true
    }

    if (type === 'tool-input-start' || type === 'tool-call-start' || type === 'tool-call') {
      const toolCallId = data.toolCallId || `tool-${Date.now()}-${toolCallMap.size}`
      if (!toolCallMap.has(toolCallId)) {
        toolCallMap.set(toolCallId, {
          toolCallId,
          toolName: data.toolName || data.name || 'unknown',
          args: data.args || data.input || null,
          result: null,
          startedAt: Date.now(),
          duration: null,
        })
      }
    }

    if (type === 'tool-input-available') {
      const toolCallId = data.toolCallId || ''
      const record = toolCallMap.get(toolCallId)
      if (record) {
        record.args = data.input ?? record.args
      } else {
        toolCallMap.set(toolCallId, {
          toolCallId,
          toolName: data.toolName || 'unknown',
          args: data.input || null,
          result: null,
          startedAt: Date.now(),
          duration: null,
        })
      }

      currentTextPart = null
      currentReasoningPart = null
      // NOTE: do NOT set `output` here. Some tools (notably `ask_user`)
      // intentionally never emit `tool-output-available`; baking
      // `output: null` + `state: 'output-available'` into the persisted
      // part makes the widget render as already-answered after a cold
      // hydration, since `null !== undefined`.
      const part: {
        type: 'dynamic-tool'
        toolCallId: string
        toolName: string
        input: any
        state: string
        output?: any
      } = {
        type: 'dynamic-tool',
        toolCallId,
        toolName: data.toolName || toolCallMap.get(toolCallId)?.toolName || 'unknown',
        input: data.input || {},
        state: 'input-available',
      }
      orderedParts.push(part)
      toolPartIndex.set(toolCallId, part)
      persistenceDirty = true
    }

    if (type === 'tool-output-available') {
      const toolCallId = data.toolCallId || ''
      const record = toolCallMap.get(toolCallId)
      if (record) {
        record.result = data.output ?? null
        record.duration = Date.now() - record.startedAt
        // Detect failure markers in the output so we can persist status='error'.
        const out: any = data.output
        if (
          out &&
          typeof out === 'object' &&
          (out.success === false || out.isError === true || out.error != null)
        ) {
          record.error = true
        }
      }
      const part = toolPartIndex.get(toolCallId)
      if (part) {
        const output = data.output ?? { success: true }
        part.output = output
        markPartDirty(part)
        if (chatSessionId) {
          const write = externalizeToolOutput(chatSessionId, output)
            .then((externalized) => {
              part.output = externalized
              markPartDirty(part)
              if (record) record.result = externalized
            })
            .catch(() => undefined)
          pendingToolOutputWrites.push(write)
        }
        part.state = 'output-available'
      }
      persistenceDirty = true
    }

    if (type === 'tool-output-error') {
      const toolCallId = data.toolCallId || ''
      const record = toolCallMap.get(toolCallId)
      if (record) {
        record.error = true
        record.result = { error: data.errorText ?? data.error ?? 'tool error' }
        record.duration = Date.now() - record.startedAt
      }
      const part = toolPartIndex.get(toolCallId)
      if (part) {
        part.output = { error: data.errorText ?? data.error ?? 'tool error' }
        part.state = 'output-error'
        markPartDirty(part)
      }
      persistenceDirty = true
    }

    // The runtime emits `data-inference-retry` when it re-issues a model call
    // that dropped mid-generation. Discard the failed step's partial output so
    // the persisted message holds the final retried output, not a concatenation.
    if (type === 'data-inference-retry') {
      resetCurrentStepPartials()
      return
    }

    // The runtime writes `data-turn-start` once at the top of the turn
    // with the wall-clock time it began working. Only capture it the
    // first time we see it (a resume replays the full buffer from
    // seq 0, so a later replay must not clobber the original start).
    if (type === 'data-turn-start' && turnStartedAt === undefined) {
      const startedAt = data?.data?.startedAt
      if (
        typeof startedAt === 'number' &&
        options.expectedTurnStartedAt !== undefined &&
        startedAt < options.expectedTurnStartedAt - TURN_START_CLOCK_SKEW_MS
      ) {
        foreignTurn = true
        return
      }
      if (typeof startedAt === 'number') turnStartedAt = startedAt
    }
    if (type === 'data-turn-start' && trackedTurnId === undefined) {
      const turnId = data?.data?.turnId
      // The caller named the turn it is following; a different one in the
      // buffer (a later turn reused the session's buffer) is not its reply.
      if (options.expectedTurnId && typeof turnId === 'string' && turnId && turnId !== options.expectedTurnId) {
        foreignTurn = true
        return
      }
      if (typeof turnId === 'string' && turnId) trackedTurnId = turnId
    }

    // The runtime writes `data-turn-complete` exactly once at the tail
    // of every successfully-streamed turn (including failed turns it
    // caught and reported). Its presence confirms the agent reached a
    // terminal state; its absence on EOF identifies an upstream cut
    // (activator timeout, pod restart, network drop, stop button).
    if (type === 'data-turn-complete') {
      observedTurnComplete = true
      const status = data?.data?.status
      if (status === 'completed' || status === 'failed') {
        turnCompleteStatus = status
      }
      const completedAt = data?.data?.completedAt
      if (typeof completedAt === 'number') turnCompletedAt = completedAt
    }

    // Heartbeat the runtime emits every ~250ms with the buffer's lastSeq.
    // Lets us know how far the buffer has progressed for resume diagnostics.
    if (type === 'data-turn-seq') {
      const seq = data?.data?.seq
      if (typeof seq === 'number' && seq > lastObservedSeq) {
        lastObservedSeq = seq
      }
    }

    // Mid-turn (or queued-manual) context summarization. Persisted as a part
    // on the assistant message — the divider the transcript renders, and the
    // reason the context ring dropped in the same frame. It must survive a
    // reload, which is why it is not a transient status frame (SHO-96).
    if (type === 'data-context-summarized') {
      const payload = data?.data ?? {}
      orderedParts.push({
        type: 'data-context-summarized',
        data: {
          trigger: payload.trigger === 'manual' ? 'manual' : 'auto',
          tokensBefore: Number(payload.tokensBefore) || 0,
          tokensAfter: Number(payload.tokensAfter) || 0,
          messagesBefore: Number(payload.messagesBefore) || 0,
          messagesAfter: Number(payload.messagesAfter) || 0,
          summaryChars: Number(payload.summaryChars) || 0,
          contextWindowTokens: Number(payload.contextWindowTokens) || undefined,
          // What the estimate included beyond the messages, and whether variant
          // B dropped tool results — the two fields that let a prod row explain
          // `tokensAfter` (SHO-381). `|| undefined` would erase a real 0, and
          // "B1 ran and dropped nothing" is exactly the state a prod row has to
          // be able to tell apart from "variant A / field absent".
          promptOverheadTokens: optionalCount(payload.promptOverheadTokens),
          droppedToolResults: optionalCount(payload.droppedToolResults),
        },
      })
      persistenceDirty = true
    }

    // Live status only: "Summarizing…" while the summarizer calls run
    // (SHO-556). Deliberately NOT a persisted part — a reload must never
    // resurrect a spinner that nothing will resolve. The transcript row is the
    // `data-context-summarized` part below, which replaces it.
    if (type === 'data-context-summarizing') {
      return
    }

    if (type === 'finish' || type === 'finish-step' || type === 'usage' || type === 'data-usage') {
      const usageData = data.usage || data.data
      if (usageData && (usageData.inputTokens || usageData.outputTokens || usageData.promptTokens || usageData.completionTokens || usageData.totalTokens)) {
        usageRef.value = {
          // Support both v5 (promptTokens) and v6 (inputTokens) naming
          promptTokens: usageData.promptTokens || usageData.inputTokens || 0,
          completionTokens: usageData.completionTokens || usageData.outputTokens || 0,
          totalTokens: usageData.totalTokens || ((usageData.promptTokens || usageData.inputTokens || 0) + (usageData.completionTokens || usageData.outputTokens || 0)),
          // Captured for `closeSession`'s stream-usage fallback (see
          // proxy-billing-session.ts) — used ONLY when the billing session's
          // own accumulator comes up with zero tokens despite the stream
          // itself reporting real usage (cross-pod fragmentation / Redis
          // outage). Never used to override a non-zero accumulated total.
          model: usageData.model,
          cachedInputTokens: usageData.cacheReadTokens || usageData.cachedInputTokens || 0,
          cacheWriteTokens: usageData.cacheWriteTokens || 0,
        }
        qualitySignals = {
          success: usageData.success === undefined ? undefined : usageData.success === true,
          hitMaxTurns: usageData.hitMaxTurns === true,
          loopDetected: usageData.loopDetected === true,
          escalated: usageData.escalated === true,
          responseEmpty: usageData.responseEmpty === true,
        }
      }
      if (data.promptTokens || data.completionTokens || data.inputTokens || data.outputTokens) {
        usageRef.value = {
          promptTokens: data.promptTokens || data.inputTokens || 0,
          completionTokens: data.completionTokens || data.outputTokens || 0,
          totalTokens: data.totalTokens || ((data.promptTokens || data.inputTokens || 0) + (data.completionTokens || data.outputTokens || 0)),
          model: data.model,
          cachedInputTokens: data.cacheReadTokens || data.cachedInputTokens || 0,
          cacheWriteTokens: data.cacheWriteTokens || 0,
        }
        qualitySignals = {
          success: data.success === undefined ? undefined : data.success === true,
          hitMaxTurns: data.hitMaxTurns === true,
          loopDetected: data.loopDetected === true,
          escalated: data.escalated === true,
          responseEmpty: data.responseEmpty === true,
        }
      }
    }

    // Legacy: handle array-style tool calls (data stream protocol "9:[{...}]")
    if (Array.isArray(data)) {
      for (const tc of data) {
        if (tc.toolName || tc.name) {
          const toolCallId = tc.toolCallId || `legacy-${Date.now()}-${toolCallMap.size}`
          if (!toolCallMap.has(toolCallId)) {
            toolCallMap.set(toolCallId, {
              toolCallId,
              toolName: tc.toolName || tc.name || 'unknown',
              args: tc.args || null,
              result: null,
              startedAt: Date.now(),
              duration: null,
            })
          }
        }
      }
    }
  }

  /**
   * Drain a reader to EOF, parsing SSE frames into the closure-scoped
   * accumulators. Returns true on clean EOF; false if a chunk read threw
   * or the per-chunk idle timeout fired.
   *
   * Nothing here awaits a database write (SHO-277): the per-line loop only
   * marks the snapshot dirty and the coalesced scheduler writes it. Previously
   * every tool frame awaited a full rewrite of the growing message, so a
   * 110-tool turn was 110 blocking writes on the local synchronous driver.
   *
   * Line splitting is incremental too — only the trailing partial line is
   * carried between chunks, instead of `buffer +=` plus a whole-buffer
   * `split('\n')` per chunk.
   */
  async function consumeStream(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    opts: { replay?: boolean } = {},
  ): Promise<boolean> {
    let buffer = ''
    try {
      while (true) {
        let idleTimer: ReturnType<typeof setTimeout> | undefined
        const idleTimeout = new Promise<{ done: true; value: undefined }>((_, reject) => {
          idleTimer = setTimeout(() => reject(new Error('chunk idle timeout')), PER_CHUNK_IDLE_TIMEOUT_MS)
        })
        let result: { done: boolean; value: Uint8Array | undefined }
        try {
          result = await Promise.race([reader.read(), idleTimeout]) as any
        } finally {
          clearTimeout(idleTimer)
        }
        const { done, value } = result!
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        const { lines, rest } = takeCompleteLines(buffer)
        buffer = rest
        for (const line of lines) {
          processLine(line)
          if (foreignTurn) {
            try { await reader.cancel() } catch { /* already closed */ }
            return true
          }
        }

        if (persistenceDirty) {
          persistenceDirty = false
          persistAssistantSnapshot()
        }
      }
      return true
    } catch (streamErr: any) {
      if (opts.replay) {
        // A cut replay says nothing about what we hold: the caller compares it
        // with the previous leg and keeps whichever is larger (SHO-546).
        console.warn(
          `[ProjectChat] Resume replay cut (${streamErr.code || streamErr.message}) after ${accumulatedText.length} chars — comparing with the previous leg`
        )
        return false
      }
      console.warn(`[ProjectChat] Stream interrupted (${streamErr.code || streamErr.message}), persisting ${accumulatedText.length} chars accumulated so far`)
      // A read error must not lose what was already seen: write the snapshot
      // here in case the caller's own error handling returns early.
      await flushAssistantSnapshot()
      return false
    } finally {
      try { reader.releaseLock() } catch { /* already released */ }
    }
  }

  // A shutdown between two coalesced writes used to lose what the person had
  // already read. The flush is registered here, where the accumulators are in
  // scope, and dropped as soon as this tracker finishes (SHO-274).
  const unregisterSnapshotFlusher = chatSessionId
    ? registerTurnSnapshotFlusher(chatSessionId, () => flushAssistantSnapshot())
    : () => {}

  // First pass: consume the original tee'd tracking stream.
  const firstOk = await consumeStream(stream.getReader())
  if (!firstOk) originalStreamErrored = true
  if (foreignTurn) {
    console.log(
      `[ProjectChat] Buffer for session ${chatSessionId} holds an older turn than expected — nothing persisted`,
    )
    unregisterSnapshotFlusher()
    return { outcome: 'foreign', status: null, text: '', assistantMessageId }
  }

  // Auto-resume drive: when the stream ends without `data-turn-complete`, the
  // upstream body was cut mid-turn (the tunnel's relay, an edge timeout, a pod
  // restart, a dropped socket). The runtime keeps appending to its
  // `streamBufferStore` independent of the HTTP connection, so we reconnect via
  // `/agent/chat/:id/stream?fromSeq=0` and drain the full turn from the buffer.
  // We use fromSeq=0 (full replay) rather than fromSeq=lastObservedSeq because
  // the seq the heartbeat reports lags the actual chunks, and a full
  // reset+replay avoids any text-delta duplication.
  //
  // One resume is not enough (SHO-546): on a desktop-hosted workspace the
  // replacement stream is cut again a few minutes later, and the turn keeps
  // working on the desktop. So this is a loop that re-attaches for as long as
  // the turn is alive — bounded by the runtime's buffer life (30 min past its
  // last write), not by an attempt count — and stops when the buffer answers
  // 204 (gone), replays a different turn, or reaches `data-turn-complete`.
  // Every leg replays into a fresh accumulator set and only replaces what we
  // hold once it has caught up, so a cut leg never shrinks the row.
  let resumeOutcome: 'not-attempted' | 'recovered' | 'buffer-gone' | 'failed' = 'not-attempted'
  // A read error is not an EOF (SHO-546 kept main's guard): the socket died
  // under us rather than the upstream body ending cleanly, so there is no
  // "ended without turn-complete" to resume from and the outcome stays
  // `interrupted` — persisting what the cut stream gave us.
  const streamEndedWithoutTurnComplete = !originalStreamErrored && !observedTurnComplete

  if (streamEndedWithoutTurnComplete && chatSessionId && options.resume) {
    console.log(
      `[ProjectChat] EOF without turn-complete for session ${chatSessionId} (lastObservedSeq=${lastObservedSeq}) — server-side resume from buffer`
    )
    // Retry a null/thrown resume a few times with short backoff before
    // falling back to partial persistence. Covers the runtime restarting
    // mid-turn (WorkerRuntimeManager respawn or circuit-breaker auto-heal,
    // see packages/shogo-worker/src/lib/runtime-manager.ts) — the FIRST
    // attempt can land on a dead connection while the pod is still coming
    // back up, but the buffer itself survives the restart, so a fresh
    // attempt moments later reattaches successfully.
    const RESUME_RETRY_DELAYS_MS = options.resumeRetryDelaysMs ?? [300, 800, 1500]
    const resumeBudgetMs = Math.max(0, options.resumeBudgetMs ?? 30 * 60_000)
    const resumeLegDelayMs = Math.max(0, options.resumeLegDelayMs ?? 1_000)
    const resumeDeadline = Date.now() + resumeBudgetMs

    const openResumeLeg = async (): Promise<Response | null> => {
      let resumeRes: Response | null = null
      for (let resumeAttempt = 0; resumeAttempt <= RESUME_RETRY_DELAYS_MS.length; resumeAttempt++) {
        try {
          resumeRes = await options.resume!(0)
        } catch (err: any) {
          resumeRes = null
          console.warn(`[ProjectChat] Resume fetch threw: ${err?.message || err}`)
        }
        if (resumeRes) break
        if (resumeAttempt < RESUME_RETRY_DELAYS_MS.length) {
          const delay = RESUME_RETRY_DELAYS_MS[resumeAttempt]
          console.log(
            `[ProjectChat] Resume attempt ${resumeAttempt + 1} failed for session ${chatSessionId} — ` +
              `retrying in ${delay}ms (runtime is likely mid-restart)`
          )
          await new Promise(resolve => setTimeout(resolve, delay))
        }
      }
      return resumeRes
    }

    for (let leg = 1; ; leg++) {
      if (observedTurnComplete || foreignTurn) break
      if (leg > 1 && Date.now() >= resumeDeadline) {
        console.warn(
          `[ProjectChat] Resume budget for session ${chatSessionId} spent after ${leg - 1} leg(s) — persisting what we hold`
        )
        break
      }

      const resumeRes = await openResumeLeg()
      if (!resumeRes) {
        // The runtime itself is unreachable after every retry: nothing more to
        // re-attach to, and the buffer is unreachable with it.
        resumeOutcome = 'failed'
        break
      }

      const resumeTurnId = resumeRes.headers.get('X-Turn-Id') || undefined
      if (resumeRes.status === 200 && trackedTurnId && resumeTurnId && resumeTurnId !== trackedTurnId) {
        resumeOutcome = 'buffer-gone'
        console.log(
          `[ProjectChat] Resume for session ${chatSessionId} returned turn ${resumeTurnId}, expected ${trackedTurnId} — ` +
            `a newer turn replaced the buffer; persisting partial`
        )
        try { resumeRes.body?.cancel() } catch { /* noop */ }
        break
      }

      if (resumeRes.status === 204) {
        // Buffer aborted (stop button), expired, or pod restarted between the
        // original cut and our resume. Keep the partial we have.
        resumeOutcome = 'buffer-gone'
        console.log(
          `[ProjectChat] Resume returned 204 for session ${chatSessionId} — persisting partial (likely stop button or pod crash)`
        )
        break
      }

      if (resumeRes.status !== 200 || !resumeRes.body) {
        resumeOutcome = 'failed'
        console.warn(
          `[ProjectChat] Resume returned unexpected status ${resumeRes.status} — persisting partial`
        )
        try { resumeRes.body?.cancel() } catch { /* noop */ }
        break
      }

      // Replay the whole turn from the buffer's start into a FRESH accumulator
      // set, keeping what we already had aside: any text/tool data from the
      // previous leg must not be duplicated onto the replay, but a replay that
      // dies early must not leave us holding less than we already had either.
      const held = captureAccumulators()
      const floor = snapshotSize()
      resetAccumulatedState()
      // The accumulators are empty again and the row is not: nothing may be
      // written until the replay has produced at least what was there (SHO-274).
      replayShorter = true
      console.log(
        `[ProjectChat] Resume leg ${leg} for session ${chatSessionId} (lastObservedSeq=${lastObservedSeq}, holding ${floor} before replay)`
      )
      const resumeOk = await consumeStream(resumeRes.body.getReader(), { replay: true })

      if (foreignTurn) {
        restoreAccumulators(held)
        replayShorter = floor < lastPersistedSize
        resumeOutcome = 'buffer-gone'
        console.log(
          `[ProjectChat] Resume for session ${chatSessionId} replayed an older turn — keeping the persisted partial`,
        )
        break
      }
      if (observedTurnComplete) {
        resumeOutcome = 'recovered'
        console.log(
          `[ProjectChat] Resume leg ${leg} for session ${chatSessionId} reached data-turn-complete (${snapshotSize()} held)`
        )
        break
      }

      // The replay ended without a terminal frame: another cut. Keep whichever
      // side holds more, then re-attach again while the turn is still alive.
      const replayed = snapshotSize()
      if (replayed < floor) {
        restoreAccumulators(held)
        console.warn(
          `[ProjectChat] Resume leg ${leg} for session ${chatSessionId} replayed less than we had (${replayed} < ${floor}) — keeping the previous leg's parts`
        )
      }
      replayShorter = snapshotSize() < lastPersistedSize
      resumeOutcome = 'failed'
      console.warn(
        `[ProjectChat] Resume leg ${leg} drained without seeing data-turn-complete (resumeOk=${resumeOk}) — re-attaching while the turn is live`
      )
      // Make the best leg durable before waiting for the next one: the row must
      // never sit at a stale snapshot for the whole re-attach window.
      await flushAssistantSnapshot()
      if (resumeLegDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, Math.min(resumeLegDelayMs * leg, resumeLegDelayMs * 5)))
      }
    }
  }

  const inputTokens = usageRef.value?.promptTokens || 0
  const outputTokens = usageRef.value?.completionTokens || 0
  const totalTokens = usageRef.value?.totalTokens || (inputTokens + outputTokens)
  const toolCallCount = toolCallMap.size

  let streamOutcome: string
  if (observedTurnComplete) {
    streamOutcome = resumeOutcome === 'recovered'
      ? `complete via resume (status=${turnCompleteStatus ?? 'unknown'})`
      : `complete (status=${turnCompleteStatus ?? 'unknown'})`
  } else if (originalStreamErrored) {
    streamOutcome = 'interrupted'
  } else if (resumeOutcome === 'buffer-gone') {
    streamOutcome = 'partial (stop-or-crash)'
  } else if (resumeOutcome === 'failed') {
    streamOutcome = 'partial (resume-failed)'
  } else if (resumeOutcome === 'not-attempted') {
    streamOutcome = 'partial (no-resume-hook)'
  } else {
    streamOutcome = 'partial'
  }

  console.log(
    `[ProjectChat] 📊 Stream ${streamOutcome} — tokens: ${totalTokens} (in: ${inputTokens}, out: ${outputTokens}), tool calls: ${toolCallCount}, agent mode: ${agentMode}`
  )

  // Always close the billing session and charge what the AI proxy already
  // counted in this session. When auto-resume succeeds, the resumed stream's
  // continued AI proxy calls have accumulated into the same session before
  // we close it, so the full turn bills correctly. When it returns 204 (stop
  // button), we charge what the user actually consumed up to the cut.
  //
  // Set quality signals BEFORE closing the session so they reach
  // recordAgentCostMetric inside closeSession (closeSession deletes the
  // session before reading quality, so a post-close set would be a no-op).
  //
  // With no anchor project (a workspace-scoped chat with zero attached
  // projects) there's no billing session to close; see the doc comment above.
  // `recordTurnUsage` covers the one setup where nothing else records it.
  const streamUsage = {
    model: usageRef.value?.model,
    inputTokens,
    outputTokens,
    cachedInputTokens: usageRef.value?.cachedInputTokens,
    cacheWriteTokens: usageRef.value?.cacheWriteTokens,
  }
  if (project) {
    await setQualitySignals(project.id, qualitySignals, chatSessionId)
    const { billedUsd } = await closeSession(project.id, {
      discardPartial: false,
      chatSessionId,
      fallbackUsage: streamUsage,
    })
    if (billedUsd > 0) {
      console.log(`[ProjectChat] 💰 Billing session closed — charged $${billedUsd.toFixed(4)} for project ${project.id}`)
    }
  } else if (options.workspaceId && options.userId) {
    await recordTurnUsage({
      workspaceId: options.workspaceId,
      userId: options.userId,
      chatSessionId,
      usage: streamUsage,
      quality: qualitySignals,
      openedAt: options.expectedTurnStartedAt ?? trackingStartedAt,
    }).catch((err: any) => console.warn('[ProjectChat] Failed to record unanchored turn usage:', err?.message ?? err))
  }

  if (chatSessionId && options.fetchWorkspaceFile && !foreignTurn && accumulatedText.includes('![')) {
    const budget = newAssistantMediaBudget()
    for (const part of orderedParts) {
      if (part.type !== 'text' || typeof part.text !== 'string') continue
      part.text = await externalizeAssistantTextMedia(chatSessionId, part.text, options.fetchWorkspaceFile, budget)
    }
    accumulatedText = orderedParts
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('')
  }

  // Always perform one final flush after resume/replay handling. This updates
  // the row created mid-stream instead of creating a duplicate row, and it is
  // the write that makes the persisted message equal the streamed one — the
  // coalesced scheduler may have skipped the last frames (SHO-277).
  await flushAssistantSnapshot()
  unregisterSnapshotFlusher()
  // A turn that reached the end with nothing to write leaves no row at all, and
  // until now said nothing about it (SHO-546): the prod turn that lost its row
  // had streamed 575 heartbeats and zero payload frames, so every snapshot was
  // gated out by `hasSnapshotContent()` and the chat simply never got a reply.
  if (!foreignTurn && chatSessionId && !assistantMessageId && !hasSnapshotContent()) {
    console.warn(
      `[ProjectChat] Turn for session ${chatSessionId} produced no assistant content ` +
        `(lastObservedSeq=${lastObservedSeq}, ${streamOutcome}) — nothing to persist. ` +
        `Heartbeat-only turns land here: payload frames never reached the tracker.`,
    )
  }
  // The turn reached its terminal frame, so the journal has nothing left to
  // recover: what the client has is now in the row (SHO-274). A turn that never
  // gets here (the process died) keeps its frames for recovery. `TurnJournalWriter`
  // keys rows on `journalTurnId` (`activityTurnId`), which can differ from the
  // runtime's `data-turn-start` `trackedTurnId`; delete both when present.
  if (observedTurnComplete) {
    const turnIdsToDelete = new Set<string>()
    if (options.journalTurnId) turnIdsToDelete.add(options.journalTurnId)
    if (trackedTurnId) turnIdsToDelete.add(trackedTurnId)
    for (const id of turnIdsToDelete) {
      void deleteTurnFrames(id).catch(() => 0)
    }
  }
  const partialTag = observedTurnComplete ? '' : ', partial'
  if (assistantMessageId) {
    console.log(
      `[ProjectChat] 💾 Persisted assistant message (${accumulatedText.length} chars, ${toolCallCount} tool calls${partialTag}) for session ${chatSessionId}`,
    )

    if (
      observedTurnComplete &&
      turnCompleteStatus === 'completed' &&
      options.userId &&
      !options.suppressCompletionPush
    ) {
      const preview = accumulatedText.replace(/\s+/g, ' ').trim().slice(0, 180)
      void sendPushToUser(options.userId, {
        title: `${options.projectName || 'Project'} response ready`,
        body: preview || 'The agent finished responding.',
        data: { sessionId: chatSessionId, ...(project ? { projectId: project.id } : {}) },
      })
    }

    const now = new Date()
    // Bump the session's lastActiveAt so the chat history sidebar buckets
    // reflect the most recent message rather than the session's creation time.
    const updateChatSession = (prisma as any).chatSession?.update
    if (typeof updateChatSession === 'function') {
      updateChatSession({
        where: { id: chatSessionId },
        data: { lastActiveAt: now, updatedAt: now },
      }).catch(() => {})
    }

    if (project) {
      prisma.project.update({
        where: { id: project.id },
        data: { lastMessageAt: now },
      }).catch(() => {})
    }
  }

  // Log tool calls with real args, results, duration, and the correct messageId.
  // We log in the partial case too so debugging shows what the user actually saw.
  if (toolCallMap.size > 0 && chatSessionId && !foreignTurn) {
    try {
      const session = assistantMessageId
        ? true
        : !!(await prisma.chatSession.findUnique({ where: { id: chatSessionId } }))

      if (session) {
        await prisma.toolCallLog.createMany({
          data: [...toolCallMap.values()].map((tc) => {
            const status = tc.error ? ('error' as const) : ('complete' as const)
            const lineChanges = status === 'complete'
              ? countLineChanges(tc.toolName, tc.args, tc.result)
              : { linesAdded: 0, linesRemoved: 0 }
            return {
              chatSessionId,
              messageId: assistantMessageId || '',
              toolName: tc.toolName,
              args: tc.args != null ? JSON.stringify(tc.args) : undefined,
              result: tc.result != null ? JSON.stringify(tc.result) : undefined,
              duration: tc.duration,
              status,
              userId: options.userId && options.userId !== 'system'
                ? options.userId
                : undefined,
              ...lineChanges,
            }
          }),
        })
        console.log(`[ProjectChat] 🔧 Logged ${toolCallMap.size} tool calls for session ${chatSessionId}`)
      }
    } catch (err) {
      console.error("[ProjectChat] Failed to log tool calls:", err)
    }
  }

  // Auto-checkpoint: create a git snapshot when the agent modified files.
  // Only checkpoint on a fully-completed turn — partials may have left the
  // workspace in an inconsistent state if the agent was killed mid file-edit.
  // In Kubernetes the workspace lives on the agent pod, not on the API pod,
  // so the local path doesn't exist. Skip silently instead of logging a
  // warning on every streamed response.
  //
  // External (VS Code-style) projects: NEVER auto-commit. The "workspace"
  // is the user's own repo, and writing `AI: edit_file (3 tool calls)`
  // commits into their branch is the cardinal sin every IDE-style tool
  // explicitly avoids. External users keep their own git workflow; the
  // CheckpointsPanel renders a "use your own git" banner instead.
  // `createCheckpoint` applies the same rule to a *managed* project whose
  // folder is a checkout of someone else's repo (it has an `origin` but no
  // `GitHubConnection`) and throws `CheckpointsDisabledForeignRepoError` — no
  // new gate is needed here, the catch below just stops logging it as a
  // failure every turn.
  // SHOGO_CLOUD_SYNC=1 indicates a paired worker (cli_worker) is the source
  // of truth for this project's git history — its watcher pushes commits
  // through /api/projects/:id/git/git-receive-pack, and the post-receive
  // hook in routes/git-http.ts inserts ProjectCheckpoint rows. Skip the
  // chat-turn auto-checkpoint to avoid a second row with the same SHA.
  const workerOwnsSync =
    process.env.SHOGO_CLOUD_SYNC === '1' || process.env.SHOGO_CLOUD_SYNC === 'true'
  // BETA: per-chat git worktrees. When on, the agent's edits live on the
  // chat's branch in an isolated worktree (committed + persisted runtime-side),
  // not in the main working tree. The project-scoped checkpoint here would
  // either no-op or capture unrelated main state, so skip it entirely.
  let worktreesEnabled = false
  try {
    const p = project
      ? (await prisma.project.findUnique({ where: { id: project.id }, select: { settings: true } as any }) as { settings?: unknown } | null)
      : null
    worktreesEnabled = parseProjectSettings(p?.settings)?.gitWorktreesEnabled === true
  } catch { /* default false */ }
  // No anchor project (workspace-scoped chat with nothing attached yet) —
  // there's no project workspace directory to checkpoint.
  if (
    project &&
    !workerOwnsSync &&
    !worktreesEnabled &&
    hasFileModifyingTools(toolCallMap) &&
    observedTurnComplete &&
    !originalStreamErrored &&
    isGitAvailable() &&
    project.workingMode !== 'external'
  ) {
    const workspacePath = resolve(WORKSPACES_DIR, project.id)
    if (existsSync(workspacePath)) {
      const toolNames = [...new Set([...toolCallMap.values()].map(tc => tc.toolName))].join(', ')
      checkpointService.createCheckpoint({
        projectId: project.id,
        workspacePath,
        message: `AI: ${toolNames} (${toolCallMap.size} tool calls)`,
        isAutomatic: true,
      }).catch((err) => {
        // A repo we don't own (external folder, or someone else's clone) is an
        // expected "no checkpoints here", not a failure — log it once at info
        // level so a per-turn checkpoint never warn-spams the log. Match on the
        // error code rather than the class so partially-mocked callers keep working.
        if (
          err?.code === 'checkpoints_disabled_in_external_mode' ||
          err?.code === 'checkpoints_disabled_foreign_repo'
        ) {
          console.info(`[ProjectChat] Auto-checkpoint skipped: ${err.message}`)
          return
        }
        console.warn('[ProjectChat] Auto-checkpoint failed (non-blocking):', err.message)
      })
    }
  }

  return {
    outcome: observedTurnComplete ? 'complete' : 'partial',
    status: turnCompleteStatus,
    text: accumulatedText,
    assistantMessageId,
  }
}

/** A stopped chat of this project is not woken again by the work it was watching. Never fails the stop. */
async function silenceStoppedSession(chatSessionId: string, projectId: string): Promise<void> {
  try {
    const session = await (prisma as any).chatSession.findUnique({ where: { id: chatSessionId }, select: { contextId: true } })
    if (session?.contextId !== projectId) return
    const { silenceSessionTasks } = await import("../services/background-tasks.service")
    await silenceSessionTasks(chatSessionId)
  } catch (error) {
    console.warn(`[ProjectChat] Failed to silence stopped chat ${chatSessionId}:`, error)
  }
}

// =============================================================================
// Routes
// =============================================================================

export function projectChatRoutes(config: ProjectChatRoutesConfig) {
  const { runtimeManager, suppressCompletionPush = false } = config
  const router = new Hono()

  /**
   * Validate project exists before operations.
   */
  async function validateProject(projectId: string) {
    try {
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { id: true, name: true, workspaceId: true },
      })
      return project || null
    } catch (err) {
      console.error("[ProjectChat] Project lookup error:", err)
      return null
    }
  }

  /**
   * Wait for runtime to become ready (status === 'running').
   * Used when runtime is already starting from another request.
   */
  async function waitForRuntimeReady(projectId: string, timeoutMs: number = 30000): Promise<void> {
    const startTime = Date.now()
    const checkInterval = 500

    while (Date.now() - startTime < timeoutMs) {
      const runtime = runtimeManager?.status(projectId)
      if (runtime?.status === 'running') {
        return
      }
      if (runtime?.status === 'error' || runtime?.status === 'stopped') {
        throw new Error(`Runtime for ${projectId} failed to start: ${runtime.status}`)
      }
      await new Promise(resolve => setTimeout(resolve, checkInterval))
    }
    throw new Error(`Timeout waiting for runtime ${projectId} to become ready`)
  }

  /**
   * Get the URL for a project's runtime agent server.
   * Handles both Kubernetes (Knative) and local development.
   *
   * Properly handles concurrent requests by:
   * - Starting the runtime if stopped/error/missing
   * - Waiting if runtime is already starting from another request
   */
  async function getProjectUrl(projectId: string): Promise<string> {
    return (await getProjectTarget(projectId)).url
  }

  /**
   * `getProjectUrl` plus the runtime identity behind it (SHO-699), so every
   * proxied chat call can name the runtime it is addressed to.
   */
  async function getProjectTarget(
    projectId: string,
  ): Promise<{ url: string; runtimeKey?: string }> {
    if (!isKubernetes() && !runtimeManager) {
      throw new Error("No runtime manager available for local development")
    }

    // Special-case: host runtime in 'starting' state. resolveProjectPodUrl
    // would call manager.start() (which deduplicates concurrent starts
    // and waits), but in the chat path we'd rather block via
    // waitForRuntimeReady so progress logs land in the right log
    // file. Punch through here only when host mode is in flight.
    if (runtimeManager && !isKubernetes()) {
      const existing = runtimeManager.status(projectId)
      if (existing?.status === 'starting') {
        console.log(`[ProjectChat] Runtime for ${projectId} is starting, waiting...`)
        await waitForRuntimeReady(projectId)
      }
    }

    const { resolveProjectPodUrl } = await import("../lib/resolve-pod-url")
    const res = await resolveProjectPodUrl(projectId, {
      logTag: 'ProjectChat',
      // Metal: block the chat through a slow wake (rejoining the host's
      // in-flight resume/boot) instead of flashing a retryable 503 the moment a
      // cold boot outruns the 30s assign timeout. Bounded so a genuinely dead
      // host still degrades to a retryable 503 rather than hanging forever.
      metalWaitMs: METAL_CHAT_WAIT_MS,
      metalRetryDelayMs: 1000,
      runtimeManager: runtimeManager ?? undefined,
    })
    return { url: res.url, runtimeKey: res.runtimeKey }
  }

  /**
   * Make an authenticated fetch to the project's agent runtime.
   * Resolves the runtime URL and injects the per-project runtime token.
   */
  async function fetchFromRuntime(
    projectId: string,
    path: string,
    init?: RequestInit,
  ): Promise<Response> {
    return fetchFromProjectRuntime(projectId, path, init, { resolveUrl: getProjectUrl })
  }

  /**
   * POST /projects/:projectId/chat - Proxy chat to project pod
   *
   * Forwards the chat request to the project's runtime pod and streams
   * the response back to the client.
   *
   * Includes retry logic for transient errors (connection refused, etc.)
   * during cold starts when the pod may not be fully ready yet.
   */
  router.post("/projects/:projectId/chat", async (c) => {
    const projectId = c.req.param("projectId")
    console.log(`[ProjectChat] Received chat request for project: ${projectId}`)

    return chatTracer.startActiveSpan("chat.proxy", {
      attributes: { "project.id": projectId },
    }, async (chatSpan) => {
    const latency = new ChatLatency("project", chatSpan)
    try {
      const project = await validateProject(projectId)
      if (!project) {
        chatSpan.setStatus({ code: SpanStatusCode.ERROR, message: "project_not_found" })
        chatSpan.end()
        return c.json(
          { error: { code: "project_not_found", message: "Project not found" } },
          404
        )
      }

      // Read + parse the body ONCE, up front: c.req.text() can only be consumed
      // once, and downstream branches (usage-limit tracking, model-tier
      // enforcement, billing context, references) all need it. Parsing lazily
      // later left the 402 usage-limit path referencing `parsedBody` before its
      // declaration (a TDZ crash → 500 instead of a clean 402).
      let body = await c.req.text()
      let parsedBody: any = {}
      let bodyIsJson = false
      try { parsedBody = JSON.parse(body); bodyIsJson = true } catch { /* not JSON, that's fine */ }

      // The model the person picked for this turn, read before any guard or
      // run-model downgrade rewrites `agentMode` (SHO-497). It is what their
      // own message row records, so the composer keeps showing the pick after
      // the reply even when the run used something else.
      const requestedAgentMode =
        typeof parsedBody?.agentMode === 'string' ? parsedBody.agentMode.trim() || null : null

      // Persisted chat messages use capability URLs for attachments. The
      // runtime still expects bytes/data URLs for the current model turn, so
      // hydrate only the explicit files and latest user message before proxying.
      if (parsedBody && typeof parsedBody === 'object') {
        try {
          const hydratedBody = await inlineChatBodyAttachments(parsedBody)
          if (hydratedBody !== parsedBody) {
            parsedBody = hydratedBody
          }
        } catch (error: any) {
          console.error('[ProjectChat] Failed to load chat attachment:', error?.message || error)
          return c.json(
            { error: { code: 'attachment_unavailable', message: 'A chat attachment could not be loaded' } },
            502,
          )
        }
      }

      // The seat that owns this turn — same identity the usage event bills to.
      const limitUserId = (parsedBody as any)?.userId || c.req.header("X-Billing-User-Id")
      // A turn starts before its model is known: admit it on any Shogo credit
      // balance ('turn') and let each model call inside the turn be gated
      // Hoshi-only in ai-proxy, which is what actually spends (SHO-572).
      const balanceCheck = await billingService.checkUsageBalance(
        project.workspaceId,
        0.001,
        limitUserId || undefined,
        { shogoCredit: 'turn' },
      )
      if (!balanceCheck.ok) {
        const { code, message, status } = billingService.usageLimitErrorPayload(balanceCheck.reason, {
          shogoCreditUsd: balanceCheck.shogoCreditUsd,
        })
        chatSpan.setAttribute("error.type", code)
        chatSpan.end()
        // The cap is recorded by buildUsageLimitInfo (firstCapHitAt + hit_cap),
        // the single place every usage-limit response goes through.
        const { resetsAt, window } = await buildUsageLimitInfo(project.workspaceId, {
          userId: limitUserId,
          source: 'project-chat',
        })
        return c.json(
          { error: { code, message, resetsAt, window } },
          status
        )
      }

      let podUrl: string
      let podRuntimeKey: string | null = null
      try {
        const podStartTime = Date.now()
        podUrl = await chatTracer.startActiveSpan("chat.get_pod_url", {
          attributes: { "project.id": projectId },
        }, async (podSpan) => {
          try {
            const { value: target, wake } = await captureWake(() => getProjectTarget(projectId))
            latency.resolved(wake)
            podRuntimeKey = target.runtimeKey ?? null
            podSpan.setAttribute("wake.mode", wake?.mode ?? "none")
            podSpan.setAttribute("pod.url", target.url)
            podSpan.setAttribute("pod.resolve_ms", Date.now() - podStartTime)
            podSpan.setStatus({ code: SpanStatusCode.OK })
            return target.url
          } catch (err: any) {
            podSpan.setStatus({ code: SpanStatusCode.ERROR, message: err.message })
            podSpan.recordException(err)
            throw err
          } finally {
            podSpan.end()
          }
        })
      } catch (err: any) {
        // A banned workspace owner is a refusal, not a runtime failure
        // (SHO-713): 403 `account_banned`, never a retryable 503.
        const holdResponse = signupTrustHoldResponse(err)
        if (holdResponse) {
          chatSpan.setStatus({ code: SpanStatusCode.ERROR, message: "account_banned" })
          chatSpan.end()
          return holdResponse
        }
        // The project was deleted between the validateProject check above and
        // the runtime resolve. Never report that as retryable: the client would
        // poll a project that can never come back.
        if (err?.name === 'ProjectNotFoundError') {
          console.warn(`[ProjectChat] ${projectId} was deleted mid-request — returning 404`)
          chatSpan.setStatus({ code: SpanStatusCode.ERROR, message: "project_not_found" })
          chatSpan.end()
          return c.json(
            { error: { code: "project_not_found", message: "Project not found", retryable: false } },
            404
          )
        }
        console.error(`[ProjectChat] Failed to get project URL:`, err)
        // Return a structured error that the frontend can handle gracefully
        // Include "starting" status so frontend knows to retry
        const isTimeout = err.message?.includes('timeout') || err.message?.includes('Timeout')
        const isStarting = err.message?.includes('not ready') || err.message?.includes('starting')
        
        return c.json(
          { 
            error: { 
              code: isTimeout || isStarting ? "pod_starting" : "pod_unavailable", 
              message: isTimeout 
                ? "Project runtime is still starting. Please retry in a few seconds."
                : isStarting
                  ? "Project runtime is starting up. Please wait..."
                  : err.message || "Project runtime unavailable",
              retryable: true, // Tell frontend this is a temporary condition
            } 
          },
          isTimeout || isStarting ? 503 : 503
        )
      }

      const chatEndpoint = '/agent/chat'

      console.log(`[ProjectChat] Proxying to: ${podUrl}${chatEndpoint}`)

      // Enforce model tier for free/basic-plan workspaces (server-side guard)
      if (parsedBody.agentMode) {
        // Local LLM models are user-configured and are not cloud-tiered. Do
        // not replace Auto/local routing with the cloud Claude fallback.
        const localLlmConfigured = process.env.SHOGO_LOCAL_MODE === 'true'
        if (
          !localLlmConfigured &&
          !isAutoModel(parsedBody.agentMode) &&
          !(await isModelAccessibleForWorkspace(project.workspaceId, resolveModelId(parsedBody.agentMode)))
        ) {
          parsedBody.agentMode = AUTO_MODEL_ID
        }
        // Resolve the model's native provider from the registry and stamp it on
        // the forwarded body. Runs after any tier-downgrade so the provider
        // reflects the model that will actually run. Lets a UUID-addressed DB
        // model route to its native provider instead of being inferred as
        // `custom` by the runtime.
        stampModelProvider(parsedBody)
      }
      if (bodyIsJson && parsedBody && typeof parsedBody === 'object') {
        await stampWorkspacePlan(parsedBody, project.workspaceId)
        // This is a project's own chat: its capability toggles come from
        // `Project.settings`, never from the workspace agent's. The runtime
        // serves both surfaces, so it has to be told which this is.
        parsedBody.chatContext = 'project'
      }


      // Track the user who initiated this chat so AI proxy requests from the
      // runtime (which use a generic 'system' token) can be attributed correctly.
      const billingUserId = parsedBody?.userId || c.req.header("X-Billing-User-Id")
      if (billingUserId && billingUserId !== 'system') {
        setProjectUser(projectId, billingUserId)
      }

      // Validate the claimed user ID against project access.
      // Only forward a trusted X-User-Id if the user can actually read
      // this project — prevents header spoofing.
      let verifiedUserId: string | undefined
      if (billingUserId && billingUserId !== 'system') {
        try {
          const access = await loadAccess({ userId: billingUserId, via: 'session' }, { projectId })
          if (access.permissions.has('project:read')) {
            verifiedUserId = billingUserId
          } else {
            console.warn(`[ProjectChat] User ${billingUserId} cannot access project ${projectId} — ignoring for Composio context`)
          }
        } catch (err: any) {
          console.error(`[ProjectChat] Failed to verify user membership:`, err.message)
        }
      }

      // AC5 (SHO-417): a run may not use a model the acting person cannot use.
      // When that model is above them, this run uses their default model and the
      // runtime states it in the reply's first line. The agent's saved config is
      // untouched. `auto` is a sentinel, not a model, so it is never downgraded —
      // the narrowed tier map caps it instead.
      //
      // The starting model is the person's pick for this turn (SHO-497); the
      // agent's configured model is only the fallback for a body with no
      // `agentMode`.
      if (verifiedUserId) {
        const runModel = await resolveAgentRunModelFor(
          projectId,
          project.workspaceId,
          verifiedUserId,
          parsedBody.agentMode,
        )
        if (runModel) {
          parsedBody.agentMode = runModel.model
          if (runModel.downgrade) parsedBody.modelDowngrade = runModel.downgrade
          if (runModel.autoTiers) parsedBody.autoTiers = runModel.autoTiers
          stampModelProvider(parsedBody)
        }
      }
      // Revalidate against the final model after all entitlement downgrades.
      // Also clears a client-supplied effort when the run falls back to its
      // configured model because no explicit `agentMode` was supplied.
      stampModelProvider(parsedBody)

      // Harden "@" references before forwarding. Workspace refs get an
      // authoritative DB summary; project refs are access-checked + normalized.
      // File references pass through untouched (resolved by the runtime on
      // disk). NOTE: a per-project runtime is single-root, so referenced
      // sibling projects are NOT mounted here — the runtime reports them as
      // unavailable. Cross-project file context lands on the merged-root
      // workspace runtime (workspace-chat path).
      if (Array.isArray(parsedBody?.references) && parsedBody.references.length > 0) {
        const wsChanged = await enrichWorkspaceReferences(parsedBody, verifiedUserId)
        const projectRefs = await enrichProjectReferences(
          parsedBody,
          verifiedUserId,
          project.workspaceId,
        )
        const historyChanged = await enrichChatReferences(
          parsedBody,
          verifiedUserId,
          project.workspaceId,
        )
        if (wsChanged || projectRefs.changed || historyChanged) {
        }
      }

      // Extract the chat-session id up-front so the billing session can be
      // keyed by `(projectId, chatSessionId)`. The id is on the request
      // body (`parsedBody.chatSessionId`) for follow-up turns and on the
      // `X-Chat-Session-Id` header when the client opts to send it there
      // (e.g. wrapping fetchers that don't see the body). Either source
      // works; prefer the header so the body field stays as documentation
      // only.
      const incomingChatSessionId: string | null =
        c.req.header('X-Chat-Session-Id') || parsedBody?.chatSessionId || null

      // chatSessionId is REQUIRED. The runtime keys its in-memory
      // SessionManager by this id; an absent/empty value used to fall
      // through to a literal `'chat'` bucket inside the runtime
      // (server.ts and gateway.ts both had `|| 'chat'`), which silently
      // glommed every no-id turn from any caller into a single shared
      // conversation history per project pod. Reject at the edge so the
      // leak can never reach the runtime, and so the billing session
      // below is always opened with a real key. Mirrors the same guard
      // already present on the voice routes.
      if (!incomingChatSessionId || typeof incomingChatSessionId !== 'string' || incomingChatSessionId.trim() === '') {
        chatSpan.setStatus({ code: SpanStatusCode.ERROR, message: "chat_session_id_required" })
        chatSpan.end()
        return c.json(
          {
            error: {
              code: "chat_session_id_required",
              message: "chatSessionId is required — send it as the X-Chat-Session-Id header or as `chatSessionId` in the JSON body",
            },
          },
          400
        )
      }

      // SEC-27: the id comes from the client, so it must name a chat of this
      // project (or a new one) before its history is read or written.
      if (!(await isChatSessionBound(incomingChatSessionId, { kind: 'project', projectId }, callerOf(c)))) {
        chatSpan.setStatus({ code: SpanStatusCode.ERROR, message: "chat_session_not_found" })
        chatSpan.end()
        return c.json(CHAT_SESSION_NOT_FOUND, 404)
      }

      // A typed turn carries no history of its own beyond the client's page of
      // messages, so a cold or evicted runtime used to answer with no context
      // at all (SHO-137 round 3, R4). Attach the durable seed; the runtime only
      // applies it when its own session is empty.
      if (bodyIsJson && parsedBody && typeof parsedBody === 'object' && !parsedBody.historySeed) {
        const seed = await historySeedForTurn(
          incomingChatSessionId,
          lastUserPromptText(parsedBody),
        ).catch(() => null)
        if (seed) {
          parsedBody.historySeed = seed
        }
      }

      // Turn idempotency: a `clientTurnId` that matches the most recently
      // started turn for this chat session means this POST is a retry of an
      // already-in-flight-or-recently-finished send — most commonly the
      // client's offline send queue re-POSTing a message whose original
      // request failed on a network error but may have actually reached the
      // runtime. Attach to the existing buffered turn instead of starting a
      // second `runAgentLoop` invocation. See `chat-turn-idempotency.ts` and
      // `X-Client-Turn-Id` in `useChatTransport.ts`.
      const clientTurnId: string | null =
        c.req.header('X-Client-Turn-Id') ||
        (typeof parsedBody?.clientTurnId === 'string' ? parsedBody.clientTurnId : null)

      const isRetriedTurn = Boolean(
        clientTurnId && isRecentClientTurn(incomingChatSessionId, clientTurnId),
      )

      if (isRetriedTurn) {
        console.log(
          `[ProjectChat] X-Client-Turn-Id ${clientTurnId} matches a recent turn for session ` +
            `${incomingChatSessionId} — attaching to the existing buffer instead of starting a new turn`,
        )
        try {
          const attachResponse = await fetchFromRuntime(
            projectId,
            `/agent/chat/${incomingChatSessionId}/stream`,
            { method: 'GET' },
          )
          if (attachResponse.status !== 204 && attachResponse.body) {
            const responseHeaders = new Headers()
            attachResponse.headers.forEach((value, key) => {
              if (!["content-length", "transfer-encoding", "connection"].includes(key.toLowerCase())) {
                responseHeaders.set(key, value)
              }
            })
            responseHeaders.set("Access-Control-Allow-Origin", "*")
            responseHeaders.set(
              "Access-Control-Expose-Headers",
              "X-Turn-Id, X-Chat-Session-Id, X-Last-Seq, X-Turn-Status",
            )
            responseHeaders.set("X-Accel-Buffering", "no")
            chatSpan.setAttribute("chat.attached_existing_turn", true)
            chatSpan.setStatus({ code: SpanStatusCode.OK, message: "attached_existing_turn" })
            chatSpan.end()
            return new Response(attachResponse.body, { status: attachResponse.status, headers: responseHeaders })
          }
          // 204 — the buffered turn already aged out of the runtime's
          // StreamBufferStore. Nothing to attach to; fall through and start
          // a fresh turn below (still recording the same clientTurnId).
          console.log(
            `[ProjectChat] No buffered turn to attach to for session ${incomingChatSessionId} ` +
              `(clientTurnId=${clientTurnId}) — starting a fresh turn`,
          )
        } catch (err: any) {
          console.warn(
            `[ProjectChat] Failed to attach to existing turn for ${incomingChatSessionId}:`,
            err?.message || err,
          )
          // Fall through and start a fresh turn rather than dropping the send.
        }
      }
      if (clientTurnId) {
        recordClientTurn(incomingChatSessionId, clientTurnId)
      }

      // A `<@c:CHAT_ID>` in the message addresses another chat (SHO-52): the
      // message is delivered there with a one-line origin and that chat's turn
      // starts. A message that arrived as a handoff never fans out again.
      //
      // This runs *after* the idempotency gate on purpose: the offline send
      // queue re-POSTs a send that may already have landed, and delivering
      // before the gate would enqueue the same handoff twice. `isRetriedTurn`
      // is recorded before the delivery, so a retry that arrives while the
      // handoff is still being written also skips it.
      if (!isRetriedTurn && verifiedUserId && !isChatHandoff(parsedBody)) {
        const handoffText = chatHandoffText(parsedBody)
        if (handoffText.includes('<@c:')) {
          try {
            await deliverChatMentions({
              text: handoffText,
              actingUserId: verifiedUserId,
              sourceSessionId: incomingChatSessionId,
              references: parsedBody?.references,
            })
          } catch (err: any) {
            console.warn('[ProjectChat] Chat handoff failed:', err?.message ?? err)
          }
        }
      }

      let activityTurnId: string | null = null

      // Open a billing session so the AI proxy accumulates tokens across
      // all API calls in the agentic loop instead of charging per-call.
      // The session is closed in trackUsageFromStream after the stream ends.
      // Guard: if the handler exits without starting a stream (retry
      // exhaustion, client disconnect, thrown error), the finally block
      // ensures closeSession runs so we don't leak an open session.
      await openSession(projectId, project.workspaceId, billingUserId || 'system', incomingChatSessionId)
      let billingSessionHandedOff = false
      try {

      // Forward headers
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      }

      const { deriveProjectRuntimeToken } = await import('../lib/project-runtime-token')
      headers["x-runtime-token"] = await deriveProjectRuntimeToken(projectId, { workspaceId: project.workspaceId })

      // Copy relevant headers from original request
      const authHeader = c.req.header("Authorization")
      if (authHeader) headers["Authorization"] = authHeader

      const sessionHeader = c.req.header("X-Session-Id")
      if (sessionHeader) headers["X-Session-Id"] = sessionHeader

      // Forward the real user ID so the runtime can include it in AI proxy calls.
      // This bridges the gap when the proxy token only has a generic userId.
      if (billingUserId && billingUserId !== 'system') {
        headers["X-Billing-User-Id"] = billingUserId
      }

      // Forward verified user ID for per-user integrations (e.g. Composio OAuth).
      // Only set after validating project access above.
      if (verifiedUserId) {
        headers["X-User-Id"] = verifiedUserId
      }

      // Proof of who started this turn, for integrations that act as the
      // requester. A signed-in caller can only ever get a ticket for
      // themselves; in-process channel dispatch has no session and passes
      // the member it already verified. Runtime-token callers are the
      // project's own runtime standing in for its owner, never a requester.
      const callerAuth = c.get("auth") as { userId?: string; via?: string } | undefined
      const sessionUserId = callerAuth?.userId
      const requesterUserId = callerAuth?.via === "runtimeToken" ? undefined : sessionUserId ?? verifiedUserId
      if (requesterUserId) {
        const { requesterTicketHeader } = await import('../lib/requester-ticket')
        Object.assign(
          headers,
          requesterTicketHeader(projectId, requesterUserId, {
            kind: 'chat',
            ...(incomingChatSessionId ? { chatSessionId: incomingChatSessionId } : {}),
          }),
        )
      }

      // Forward the chat-session id so the runtime can stamp it on its
      // outbound ai-proxy calls. Without this, accumulateUsage on the AI
      // proxy side falls back to the legacy projectId-only key and
      // collides with concurrent turns from other chat sessions.
      if (incomingChatSessionId) {
        headers["X-Chat-Session-Id"] = incomingChatSessionId
      }

      // Retry configuration for transient errors during cold starts.
      // Uses exponential backoff: 500ms, 1s, 2s, 4s, 4s... (capped at 4s)
      // Max 30 retries (~45 seconds total) with an explicit long-turn fetch timeout.
      const MAX_RETRIES = 30
      const BASE_DELAY_MS = 500
      const MAX_DELAY_MS = 4000
      const metalChat = process.env.SHOGO_LOCAL_MODE !== 'true' && process.env.KUBERNETES_SERVICE_HOST
        ? (await import('../lib/metal-eligibility')).isMetalEligibleProject(projectId)
        : false
      // Metal guests currently hang rather than refuse — a 4h fetch timeout
      // never fires before the client aborts, so we never invalidate the
      // placement. A 90s budget is long enough for a healthy wake and short
      // enough that a mute guest is detected. It bounds connect + response
      // headers only: the timer is cleared once a metal turn starts streaming,
      // because an abort signal on fetch also kills the body and would cut
      // every turn longer than the budget.
      const FETCH_TIMEOUT_MS = metalChat
        ? parseInt(process.env.METAL_CHAT_FETCH_TIMEOUT_MS || '90000', 10)
        : parseInt(process.env.CHAT_UPSTREAM_FETCH_TIMEOUT_MS || '14400000', 10)
      let lastError: Error | null = null
      let consecutiveConnectionErrors = 0
      // A runtime that refuses this POST as addressed to someone else gets ONE
      // fresh address (SHO-699) — not the 30 retries of the same one that turned
      // a routing fault into "your session has expired".
      const MAX_MISROUTE_RETRIES = 1
      let misrouteRetries = 0
      const {
        runtimeFetch,
        isRuntimeMisrouteRefusal,
        invalidateRuntimeUrlCache,
        isRuntimeMisroutedError,
        recordRuntimeMisroute,
      } = await import('../lib/runtime-fetch')
      /** Re-resolve the project's runtime, keeping the key that came with the URL. */
      const refreshProjectTarget = async (logTag: string) => {
        try {
          const refreshed = await getProjectTarget(projectId)
          podUrl = refreshed.url
          podRuntimeKey = refreshed.runtimeKey ?? null
        } catch (err: any) {
          console.warn(
            `[${logTag}] Could not re-resolve the runtime for ${projectId}:`,
            err?.message ?? err,
          )
        }
      }
      // Threshold for forcing a runtime restart when the same URL keeps
      // refusing connections (likely the runtime process died but the
      // RuntimeManager hasn't observed it yet via health checks).
      const FORCE_RUNTIME_RESTART_AFTER = 3

      // Do NOT include clientSignal in fetchSignal. A client disconnect
      // (e.g. page refresh) must NOT abort the upstream fetch — the runtime
      // keeps the agent running in memory so the client can resume the stream.
      // trackUsageFromStream also needs the full stream for billing/persistence.
      const clientSignal = c.req.raw.signal
      const fetchTimeoutController = new AbortController()
      const fetchTimeoutTimer = setTimeout(
        () => fetchTimeoutController.abort(new DOMException('The operation timed out.', 'TimeoutError')),
        FETCH_TIMEOUT_MS,
      )
      const fetchTimeoutSignal = fetchTimeoutController.signal
      // Normal chat requests intentionally survive a client disconnect so the
      // runtime can be resumed. Delegated tasks opt into cancellation by
      // sending X-Agent-Task-Id; their AbortController must reach the runtime.
      const fetchSignal = c.req.header('X-Agent-Task-Id')
        ? AbortSignal.any([clientSignal, fetchTimeoutSignal])
        : fetchTimeoutSignal

      // The person's message must be durable before the turn starts (SHO-274):
      // a crash between Send and the first frame used to leave the agent with a
      // turn and the transcript with no question. Awaited here, i.e. after the
      // usage-limit and attachment gates (a rejected send writes nothing) and
      // before the first proxy attempt.
      const persistedUserMessage = await persistUserMessageForTurn(
        incomingChatSessionId,
        parsedBody as Record<string, unknown>,
        {
          model: requestedAgentMode,
          userId: requesterUserId ?? null,
          surface: 'project',
          projectId,
          clientIp: readClientIp(c.req.raw.headers),
          userAgent: c.req.header('user-agent') ?? null,
          // The page this turn came from, for the Meta conversions below
          // (SHO-708). Resolved here because only the route has the request.
          sourceUrl: resolveConversionSourceUrl({
            pageUrl: (parsedBody as Record<string, unknown>).pageUrl,
            referer: c.req.header('referer') ?? null,
          }),
        },
      )

      // A hosted workspace whose desktop is offline queues the turn instead of
      // failing it; the desktop runs it when it is back (SHO-285).
      if (process.env.SHOGO_LOCAL_MODE !== 'true') {
        const { queueTurnIfHostOffline } = await import('../lib/host-tunnel')
        const queued = await queueTurnIfHostOffline({
          workspaceId: project.workspaceId,
          sessionId: incomingChatSessionId,
          userId: verifiedUserId ?? billingUserId,
          userMessageId: persistedUserMessage.id,
          body: parsedBody as Record<string, unknown>,
        })
        if (queued) {
          chatSpan.setAttribute("error.type", "host_offline")
          chatSpan.end()
          return c.json(queued, 202)
        }
      }

      // Serialise once, after every mutation above (SHO-213). Each step used to
      // re-stringify the whole body, which multiplied a 15 MB base64 attachment
      // into six copies before the upstream fetch ever started.
      if (bodyIsJson) body = JSON.stringify(parsedBody)

      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        // Check if client already disconnected before retrying
        if (clientSignal?.aborted) {
          console.log(`[ProjectChat] Client disconnected before attempt ${attempt}, stopping retries`)
          chatSpan.setStatus({ code: SpanStatusCode.OK, message: "client_disconnected" })
          chatSpan.end()
          return new Response(null, { status: 499 })
        }

        try {
          const response = await chatTracer.startActiveSpan("chat.upstream_connect", {
            attributes: { attempt },
          }, async (connectSpan) => {
            try {
              propagation.inject(context.active(), headers)
              // Guarded (SHO-699): the loop below already re-resolves after a
              // transient/connection error, so a misroute is surfaced as a
              // throw and handled there — never as a foreign body.
              const r = await runtimeFetch({
                logTag: 'project-chat',
                retryOnMisroute: false,
                runtimeKey: podRuntimeKey,
                init: { method: "POST", headers, body, signal: fetchSignal },
                resolve: async () => `${podUrl}${chatEndpoint}`,
              })
              connectSpan.setAttribute("http.status_code", r.status)
              return r
            } catch (err: any) {
              connectSpan.recordException(err)
              connectSpan.setStatus({ code: SpanStatusCode.ERROR, message: err?.message })
              throw err
            } finally {
              connectSpan.end()
            }
          })

          // The TCP connection succeeded — reset the connection-error
          // streak even if the runtime returns a non-2xx status code.
          consecutiveConnectionErrors = 0

          // Check for errors
          if (!response.ok) {
            // "This is not my call" is a routing fault, not an auth failure
            // (SHO-699). Drop the body unread, forget the cached address, try
            // ONE fresh target; a second refusal is a retryable 503 — never the
            // runtime's 401, which the panel shows as an expired session.
            if (await isRuntimeMisrouteRefusal(response)) {
              await response.body?.cancel().catch(() => {})
              console.error(
                `[ProjectChat] runtime refused ${projectId} as misrouted ` +
                  `(${response.status}, meant for ${podRuntimeKey ?? 'an unnamed runtime'})`,
              )
              recordRuntimeMisroute(podRuntimeKey, `chat_${response.status}`)
              if (podRuntimeKey) await invalidateRuntimeUrlCache(podRuntimeKey)
              if (misrouteRetries < MAX_MISROUTE_RETRIES) {
                misrouteRetries++
                await refreshProjectTarget('ProjectChatMisroute')
                continue
              }
              chatSpan.setStatus({ code: SpanStatusCode.ERROR, message: "runtime_misrouted" })
              chatSpan.end()
              return c.json(
                {
                  error: {
                    code: "runtime_misrouted",
                    message: "Couldn't reach your agent — retrying",
                    retryable: true,
                  },
                },
                503 as any,
              )
            }
            const errorText = await response.text()
            console.error(`[ProjectChat] Pod returned error: ${response.status} ${errorText}`)

            // 401/403/404 during warm pool transitions are transient — retry.
            // 404 means the runtime hasn't registered routes yet after assignment.
            const isTransientAuthError = (response.status === 401 || response.status === 403 || response.status === 404) && attempt < MAX_RETRIES

            // Detect permanently broken pods: "RUNTIME_AUTH_SECRET not configured"
            // means the container restarted and lost its assignment. Evict after
            // a grace period to allow self-assign to complete on the pod.
            // Threshold is intentionally higher than other callers because the
            // chat path sees transient 401s during normal warm-pool transitions.
            const EVICT_AFTER_ATTEMPTS = 8
            // Warm pools are cloud-only; the guard lets the desktop bundle
            // dead-code-eliminate the island (see local-bundle-integrity.test.ts).
            const evicted = process.env.SHOGO_LOCAL_MODE !== 'true'
              ? await (await import('../lib/warm-pool-self-heal')).evictIfPodMissingAuth(
                  projectId,
                  response.status,
                  errorText,
                  attempt,
                  EVICT_AFTER_ATTEMPTS,
                )
              : false
            if (evicted) {
              return c.json(
                { error: { code: "pod_restarted", message: "Your session pod restarted. Please try again — a fresh pod will be assigned automatically." } },
                503 as any
              )
            }

            if (isTransientAuthError) {
              const delay = Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), MAX_DELAY_MS)
              console.log(`[ProjectChat] Transient ${response.status} from pod, retrying in ${delay}ms (attempt ${attempt}/${MAX_RETRIES})`)
              await new Promise(resolve => setTimeout(resolve, delay))
              continue
            }

            if (response.status >= 400 && response.status < 500) {
              return c.json(
                { error: { code: "pod_error", message: `Pod error: ${response.status}`, detail: errorText.slice(0, 200) } },
                response.status as any
              )
            }

            // Retry on 5xx errors (server temporarily unavailable)
            if (attempt < MAX_RETRIES) {
              const delay = Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), MAX_DELAY_MS)
              console.log(`[ProjectChat] Retrying in ${delay}ms (attempt ${attempt}/${MAX_RETRIES})...`)
              await new Promise(resolve => setTimeout(resolve, delay))
              continue
            }

            return c.json(
              { error: { code: "pod_error", message: `Pod error: ${response.status}` } },
              response.status as any
            )
          }

          if (metalChat) clearTimeout(fetchTimeoutTimer)
          latency.upstreamHeaders(response)

          // Stream the response back
          // Copy response headers
          const responseHeaders = new Headers()
          response.headers.forEach((value, key) => {
            // Don't copy certain headers
            if (!["content-length", "transfer-encoding", "connection"].includes(key.toLowerCase())) {
              responseHeaders.set(key, value)
            }
          })

          // Add CORS headers
          responseHeaders.set("Access-Control-Allow-Origin", "*")
          responseHeaders.set("Access-Control-Allow-Methods", "POST, OPTIONS")
          responseHeaders.set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Session-Id")
          // Expose turn-ledger headers so the browser can read them
          // (cross-origin response headers default to hidden in fetch).
          responseHeaders.set(
            "Access-Control-Expose-Headers",
            "X-Turn-Id, X-Chat-Session-Id, X-Last-Seq, X-Turn-Status",
          )

          // Instead of tee() (which stops pulling when the client
          // branch is cancelled on browser disconnect), we read the
          // fetch body in a background loop and independently push
          // chunks to both the client stream and usage tracking.
          // This ensures billing/persistence always sees the full
          // stream even if the browser drops the connection early.
          //
          // Tracking side uses a consumer-pull queue (plain JS array,
          // no backpressure against the shared upstream bgReader) to
          // avoid cross-stream coupling that can cause the client SSE
          // stream to terminate prematurely on long agent turns.
          //
          // Bun quirk defense: the tracking stream's pull() loops
          // internally on a notification Promise instead of relying on
          // the runtime to re-invoke pull() after a returned Promise
          // resolves (Bun has historically mis-handled that path and
          // left the tracking consumer hung). A cancel() handler also
          // unblocks pull() if the consumer goes away.
          try {
            // A turn the server replayed from the chat queue is not a person
            // typing in a window, so no other window attaches to it (SHO-53:
            // a window nobody is looking at must not start the task watch).
            // The dispatcher marks its internal calls with `X-Queue-User-Id`.
            // The id is the upstream's when it sent one (SHO-486), for the same
            // reason as `workspace-chat`: a project chat in a hosted workspace
            // runs on the desktop, and a second id invented here is a turn
            // nothing is running.
            activityTurnId = await markTurnStarted(
              incomingChatSessionId,
              response.headers.get('x-turn-id')?.trim() || undefined,
              { announce: !c.req.header("X-Queue-User-Id") },
            )
          } catch (error) {
            // Activity is observational; a schema/database issue must not block chat.
            console.warn(`[ProjectChat] Failed to mark active chat ${incomingChatSessionId}:`, error)
          }
          const bgReader = response.body!.getReader()
          const trackingChunks: Uint8Array[] = []
          let trackingDone = false
          let trackingNotify: (() => void) | null = null
          const trackingWait = () =>
            new Promise<void>((resolve) => { trackingNotify = resolve })
          const trackingStream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              while (trackingChunks.length === 0 && !trackingDone) {
                await trackingWait()
              }
              if (trackingChunks.length > 0) {
                controller.enqueue(trackingChunks.shift()!)
                return
              }
              controller.close()
            },
            cancel() {
              trackingDone = true
              trackingNotify?.()
              trackingNotify = null
            },
          })

          let clientEnqueueErrors = 0
          // Write-ahead journal (SHO-274): a chunk reaches the client only after
          // the batch holding it is durable. Without a turn id there is no key to
          // journal under, so the stream behaves as before rather than blocking
          // on a write that could never be recovered.
          const journal = activityTurnId
            ? new TurnJournalWriter(incomingChatSessionId, activityTurnId)
            : null
          // Set once the client stream starts: frames are only forwarded from
          // inside the forwarder, i.e. after the batch holding them is durable.
          let clientController: ReadableStreamDefaultController<Uint8Array> | null = null
          const forwarder = createJournalledForwarder({
            journal,
            forward(chunk) {
              trackingChunks.push(chunk)
              trackingNotify?.()
              trackingNotify = null
              latency.observe(chunk)
              try {
                clientController?.enqueue(chunk)
              } catch {
                if (clientEnqueueErrors === 0) {
                  console.log(`[ProjectChat:Stream] Client disconnected at chunk — stream continues for tracking/persistence`)
                }
                clientEnqueueErrors++
              }
            },
          })
          const clientStream = new ReadableStream<Uint8Array>({
            start(controller) {
              clientController = controller
              ;(async () => {
                try {
                  let chunkCount = 0
                  while (true) {
                    const { done, value } = await bgReader.read()
                    if (done) break
                    chunkCount++
                    forwarder.push(value)
                  }
                  // Everything still held must be durable (and out) before the
                  // client is told the stream ended.
                  await forwarder.drain()
                  console.log(`[ProjectChat:Stream] Background reader finished: ${chunkCount} chunks, ${clientEnqueueErrors} client errors` +
                    `${journal ? `, journal=${forwarder.journalStatus}` : ', no journal'}`)
                } catch (err: any) {
                  console.log(`[ProjectChat:Stream] Background reader error: ${err.message}`)
                  try { await forwarder.drain() } catch { /* already logged */ }
                  try { controller.error(err) } catch { /* client gone */ }
                } finally {
                  trackingDone = true
                  trackingNotify?.()
                  trackingNotify = null
                  try { controller.close() } catch { /* already closed */ }
                }
              })()
            },
          })

          // trackUsageFromStream takes ownership of billing — it calls
          // closeSession after the stream finishes. Mark the handoff so
          // our finally guard doesn't double-close.
          billingSessionHandedOff = true
          const turnId = activityTurnId
          const stopTurnHeartbeat = turnId ? startTurnHeartbeat(incomingChatSessionId, turnId) : null
          trackUsageFromStream(trackingStream, parsedBody, project, {
            // Single source of truth for the chat-session id. The route
            // handler resolved it from `X-Chat-Session-Id` || body, and
            // the billing session was opened with this exact value; we
            // pass it through so closeSession + persistence key on the
            // same id and never diverge from billing.
            chatSessionId: incomingChatSessionId,
            journalTurnId: turnId,
            userId: billingUserId && billingUserId !== 'system' ? billingUserId : undefined,
            projectName: project.name,
            // Delegated task completion is announced by agent-tasks with a
            // task-specific deep link. This is an internal router option, not
            // a client-controlled request-body or header flag.
            suppressCompletionPush,
            // Server-side auto-resume hook. When the original POST stream
            // EOFs before `data-turn-complete`, the tracker reconnects
            // here to drain the rest of the turn from the runtime's
            // in-memory `streamBufferStore` so the full message lands in
            // DB even if the client never reconnects (closed tab, etc.).
            // `fetchFromRuntime` reuses the same project URL resolution +
            // runtime token, so the resume hits the same pod that owns
            // the buffer.
            resume: async (fromSeq) => {
              const sessionId = incomingChatSessionId
              if (!sessionId) return null
              try {
                return await fetchFromRuntime(
                  projectId,
                  `/agent/chat/${encodeURIComponent(sessionId)}/stream?fromSeq=${fromSeq}`,
                  { method: 'GET' },
                )
              } catch (err: any) {
                console.warn(`[ProjectChat] Resume fetch failed for ${projectId}/${sessionId}:`, err?.message || err)
                return null
              }
            },
            fetchWorkspaceFile: (path) =>
              fetchFromRuntime(projectId, workspaceDownloadPath(path), { method: 'GET' }).catch(() => null),
          }).catch((err) =>
            console.error("[ProjectChat] Usage tracking error:", err)
          ).finally(() => {
            stopTurnHeartbeat?.()
            // Clearing the turn hands the session on (chat-turn-state): its own
            // queue first, then the thread's wakes. Every ender does it there.
            void endTurnAndDrain(incomingChatSessionId, turnId).catch((error) =>
              console.warn(`[ProjectChat] Failed to finish queued chat ${incomingChatSessionId}:`, error),
            )
          })

          chatSpan.setAttribute("chat.status", response.status)
          chatSpan.setStatus({ code: SpanStatusCode.OK })
          chatSpan.end()

          return new Response(wrapSseStreamWithKeepalive(clientStream), {
            status: response.status,
            headers: responseHeaders,
          })
        } catch (fetchError: any) {
          lastError = fetchError

          // The guard dropped a foreign body and the cached address for it: one
          // fresh target, then a retryable answer the panel retries — never the
          // other runtime's error (SHO-699).
          if (isRuntimeMisroutedError(fetchError)) {
            if (misrouteRetries < MAX_MISROUTE_RETRIES) {
              misrouteRetries++
              await refreshProjectTarget('ProjectChatMisroute')
              continue
            }
            chatSpan.setStatus({ code: SpanStatusCode.ERROR, message: "runtime_misrouted" })
            chatSpan.end()
            return c.json(
              {
                error: {
                  code: "runtime_misrouted",
                  message: "Couldn't reach your agent — retrying",
                  retryable: true,
                },
              },
              503 as any,
            )
          }

          // Detect connection-level failures (pod not reachable). Bun reports
          // these with Bun-specific codes ("ConnectionRefused",
          // "ConnectionClosed", "FailedToOpenSocket") and hint-style messages
          // ("Unable to connect…", "Was there a typo in the url or port?"),
          // often on `.cause` rather than `.message`, so match the whole error.
          const fetchErrText = [
            fetchError?.message,
            fetchError?.cause?.message,
            fetchError?.code,
            fetchError?.cause?.code,
            fetchError?.name,
            String(fetchError),
          ].filter(Boolean).join(' ')
          const isConnectionError =
            /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|connection refused|connection closed|connection reset|unable to connect|typo in the url|failed to (open|connect)|FailedToOpenSocket|ConnectionRefused|ConnectionClosed|socket/i.test(fetchErrText)

          // IMPORTANT (2026-07-02): do NOT fold connection errors into the long
          // in-loop retry. Retrying an unreachable pod up to MAX_RETRIES (~45s)
          // AND re-resolving the URL each attempt holds an API request slot +
          // buffers for the whole window; under concurrent cold-start misses
          // that pileup OOM-killed the 2Gi API pods and Kourier 502'd. Instead
          // do only a FEW quick retries to ride out a pod that's seconds from
          // ready, then bail to the retryable-503 path below so the slot frees
          // immediately and the CLIENT drives the (cheap) backoff+retry.
          const CONNECTION_RETRY_LIMIT = 3
          const isTransientError = isConnectionError && attempt <= CONNECTION_RETRY_LIMIT

          const isClientAbort = fetchError.name === 'AbortError' && clientSignal?.aborted
          // AbortSignal.timeout() rejects as TimeoutError (Node/undici) or as
          // AbortError with fetchSignal.aborted. A client disconnect is a
          // different AbortError and must not be treated as an upstream hang.
          const isUpstreamTimeout =
            fetchError.name === 'TimeoutError' ||
            (fetchError.name === 'AbortError' && fetchSignal.aborted && !clientSignal?.aborted)

          if (process.env.SHOGO_LOCAL_MODE !== 'true' && isUpstreamTimeout && metalChat) {
            // Only drop the cached URL so the retry re-resolves. Never destroy
            // here: a slow turn is not a dead runtime, and destroy discards
            // the snapshot. Wedged runtimes are handled by the watchdog/recycle.
            console.warn(
              `[ProjectChat] Metal upstream timeout for ${projectId} against ${podUrl} — invalidating cached URL`,
            )
            try {
              const { getMetalWarmPoolController, workspaceRuntimeKey } =
                await importCloudModule<typeof import('../lib/metal-warm-pool-controller')>(
                  './metal-warm-pool-controller',
                )
              getMetalWarmPoolController().invalidateUrlCache(workspaceRuntimeKey('', projectId))
            } catch (err: any) {
              console.error(`[ProjectChat] failed to invalidate metal placement:`, err?.message ?? err)
            }
            if (isClientAbort) {
              chatSpan.setStatus({ code: SpanStatusCode.OK, message: "client_disconnected" })
              chatSpan.end()
              return new Response(null, { status: 499 })
            }
            chatSpan.setStatus({ code: SpanStatusCode.ERROR, message: "metal_runtime_unreachable" })
            chatSpan.end()
            return c.json(
              { error: { code: "runtime_unreachable", message: "Runtime unreachable — please retry.", retryable: true } },
              503,
            )
          }

          if (isClientAbort) {
            console.log(`[ProjectChat] Client disconnected, stopping retry loop`)
            chatSpan.setStatus({ code: SpanStatusCode.OK, message: "client_disconnected" })
            chatSpan.end()
            return new Response(null, { status: 499 })
          }

          const isAbortError = fetchError.name === 'TimeoutError' || fetchError.name === 'AbortError'

          if ((isTransientError || isAbortError) && attempt < MAX_RETRIES) {
            const delay = Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), MAX_DELAY_MS)

            if (isTransientError) {
              consecutiveConnectionErrors++
              // If the runtime process died on a stale local port, the existing
              // podUrl will keep refusing connections forever. Re-resolve the
              // URL so we pick up any port change RuntimeManager / warm pool /
              // Knative may have made. After repeated refusals, force a fresh
              // start so we stop hammering a dead runtime.
              try {
                if (runtimeManager && consecutiveConnectionErrors >= FORCE_RUNTIME_RESTART_AFTER) {
                  console.warn(`[ProjectChat] ${consecutiveConnectionErrors} consecutive connection errors against ${podUrl} — forcing runtime restart for ${projectId}`)
                  const fresh = await runtimeManager.restart(projectId)
                  const agentPort = fresh.agentPort || (fresh.port + 1000)
                  const runtimeHost = new URL(fresh.url).hostname
                  podUrl = `http://${runtimeHost}:${agentPort}`
                  consecutiveConnectionErrors = 0
                } else {
                  const refreshed = await getProjectTarget(projectId)
                  if (refreshed.url && refreshed.url !== podUrl) {
                    console.log(`[ProjectChat] Runtime URL changed mid-retry: ${podUrl} -> ${refreshed.url}`)
                    podUrl = refreshed.url
                    podRuntimeKey = refreshed.runtimeKey ?? null
                    consecutiveConnectionErrors = 0
                  }
                }
              } catch (rerouteErr: any) {
                console.warn(`[ProjectChat] Failed to refresh runtime URL after connection error: ${rerouteErr?.message || rerouteErr}`)
              }
            } else {
              consecutiveConnectionErrors = 0
            }

            console.log(`[ProjectChat] Connection error, retrying in ${delay}ms (attempt ${attempt}/${MAX_RETRIES}) against ${podUrl}:`, fetchError.message || fetchError.code)
            await new Promise(resolve => setTimeout(resolve, delay))
            continue
          }

          // Connection failure that we're no longer retrying (either the quick
          // connection-retry budget is spent, or it's an abort/timeout). The
          // pod is unreachable because it's still cold-starting, was evicted, or
          // the node is momentarily at capacity — NOT because the server is
          // broken. Bail to a retryable 503 immediately so the API request slot
          // frees up (avoids the OOM pileup a long in-loop retry caused) and let
          // the CLIENT drive the backoff+retry. This is the "it shouldn't fail
          // if the warm pool runs out" contract: exhaustion degrades to a
          // slower, retryable path, never a hard error.
          if (isConnectionError || isAbortError) {
            console.warn(`[ProjectChat] Pod unreachable for ${projectId} (${podUrl}) after ${attempt} attempt(s) — returning retryable 503`)
            chatSpan.setStatus({ code: SpanStatusCode.ERROR, message: "pod_unreachable" })
            chatSpan.end()
            return c.json(
              { error: { code: "pod_starting", message: "Project runtime is starting up and not reachable yet. Please retry in a few seconds.", retryable: true } },
              503
            )
          }

          // Genuinely unexpected error — surface to the outer handler.
          throw fetchError
        }
      }

      // Should not reach here, but handle just in case
      console.error("[ProjectChat] Max retries exceeded:", lastError)
      chatSpan.setStatus({ code: SpanStatusCode.ERROR, message: "max_retries_exceeded" })
      chatSpan.end()
      return c.json(
        { error: { code: "proxy_error", message: lastError?.message || "Max retries exceeded" } },
        503
      )

      } finally {
        // Guard: close the billing session if trackUsageFromStream never
        // took ownership (retry exhaustion, client disconnect, thrown error).
        // closeSession is idempotent — safe to call even if already closed.
        if (!billingSessionHandedOff) {
          closeSession(projectId, { chatSessionId: incomingChatSessionId }).catch((err: any) =>
            console.error(`[ProjectChat] Failed to close orphaned billing session for ${projectId}:`, err)
          )
          void endTurnAndDrain(incomingChatSessionId, activityTurnId).catch((error) =>
            console.warn(`[ProjectChat] Failed to finish queued chat ${incomingChatSessionId}:`, error),
          )
        }
      }
    } catch (error: any) {
      console.error("[ProjectChat] Proxy error:", error)
      chatSpan.setStatus({ code: SpanStatusCode.ERROR, message: error.message })
      chatSpan.recordException(error)
      chatSpan.end()
      // A warm-pool miss / cold start / node-at-capacity surfaces here as a
      // connection or timeout error (ECONNREFUSED/RESET/TIMEDOUT, fetch abort,
      // or a "not ready / did not become ready / unavailable" from resolution).
      // These are transient and retryable — the runtime is (re)starting, not
      // broken — so we MUST NOT return a hard 500 the client treats as
      // permanent. Only genuinely unexpected errors fall through to 500.
      // Match against the whole error (message + cause + code + name), because
      // Bun connection failures keep their hint text on `.cause`/rendered form
      // rather than `.message` (see the retry loop above). Covers pod/runtime
      // connection transients AND Prisma connection-pool backpressure ("Timed
      // out fetching a new connection from the connection pool", "Can't reach
      // database server", "too many connections") — all load-shed conditions
      // the client should retry, not hard 500s.
      const errHaystack = [
        error?.message,
        error?.cause?.message,
        error?.code,
        error?.cause?.code,
        error?.name,
        String(error),
      ].filter(Boolean).join(" ")
      const isTransient =
        error?.name === "TimeoutError" || error?.name === "AbortError" ||
        // "cannot ensureRunning" / "circuit breaker" / "resetFailure" cover
        // WorkerRuntimeManager's circuit breaker (packages/shogo-worker/src/lib/runtime-manager.ts).
        // A tripped breaker now auto-heals on a cooldown (see breakerCooldownMs),
        // but until that cooldown elapses this must still read as "runtime is
        // temporarily down, retry" — never a hard failure the client gives up on.
        /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|connection refused|connection closed|connection reset|unable to connect|typo in the url|failed to (open|connect)|FailedToOpenSocket|ConnectionRefused|ConnectionClosed|socket|fetch failed|timeout|timed out|not ready|starting|did not become ready|unavailable|connection pool|reach database|too many connections|circuit breaker|cannot ensureRunning|resetFailure/i.test(errHaystack)
      if (isTransient) {
        return c.json(
          { error: { code: "pod_starting", message: "Project runtime is starting up. Please retry in a few seconds.", retryable: true } },
          503
        )
      }
      return c.json(
        { error: { code: "proxy_error", message: error.message || "Proxy failed" } },
        500
      )
    }
    }) // end chatTracer.startActiveSpan
  })

  /**
   * GET /projects/:projectId/chat/:chatSessionId/stream - Resume active stream
   *
   * Matches the AI SDK's default resume URL pattern: ${api}/${chatId}/stream
   *
   * Optional query: ?snapshot=1 — a client joining from the start gets the
   * message so far as one `data-message-snapshot` chunk, not the replayed
   * stream (forwarded to the runtime; see its `/stream` handler).
   *
   * Optional query: ?fromSeq=N — replay only frames the runtime emitted after
   * sequence N. Combined with the runtime's `data-turn-start` /
   * `data-turn-complete` markers, this gives a client a delta resume so it
   * can attach mid-turn without re-rendering already-displayed text.
   *
   * Status codes:
   *   - 200 — replay stream (live or terminal frames). Headers expose
   *           `X-Turn-Id`, `X-Last-Seq`, `X-Turn-Status`.
   *   - 204 — no buffered turn for this session at all.
   */
  router.get("/projects/:projectId/chat/:chatSessionId/stream", async (c) => {
    const projectId = c.req.param("projectId")
    const chatSessionId = c.req.param("chatSessionId")
    const fromSeq = c.req.query("fromSeq")

    try {
      const project = await validateProject(projectId)
      if (!project) {
        return c.json(
          { error: { code: "project_not_found", message: "Project not found" } },
          404
        )
      }
      if (!(await isChatSessionBound(chatSessionId, { kind: 'project', projectId }, callerOf(c)))) {
        return c.json(CHAT_SESSION_NOT_FOUND, 404)
      }

      const runtimeQuery = new URLSearchParams()
      if (fromSeq !== undefined && fromSeq !== "") runtimeQuery.set("fromSeq", fromSeq)
      if (c.req.query("snapshot") === "1") runtimeQuery.set("snapshot", "1")
      const runtimePath = runtimeQuery.toString()
        ? `/agent/chat/${chatSessionId}/stream?${runtimeQuery}`
        : `/agent/chat/${chatSessionId}/stream`

      const response = await fetchFromRuntime(
        projectId,
        runtimePath,
        { method: "GET" },
      )

      if (response.status === 204) {
        return new Response(null, { status: 204 })
      }

      if (response.body) {
        const responseHeaders = new Headers()
        response.headers.forEach((value, key) => {
          if (!["content-length", "transfer-encoding", "connection"].includes(key.toLowerCase())) {
            responseHeaders.set(key, value)
          }
        })
        responseHeaders.set("Access-Control-Allow-Origin", "*")
        responseHeaders.set(
          "Access-Control-Expose-Headers",
          "X-Turn-Id, X-Last-Seq, X-Turn-Status",
        )
        responseHeaders.set("X-Accel-Buffering", "no")
        return new Response(response.body, {
          status: response.status,
          headers: responseHeaders,
        })
      }

      return new Response(null, { status: 204 })
    } catch (err: any) {
      // Not "nothing buffered": a 204 tells the client the turn is over, so a
      // dropped request leaves the window idle over a turn that is still
      // running. 502 makes the probe retry (SHO-287).
      console.warn(`[ProjectChat] resume proxy error for ${projectId}/${chatSessionId}:`, err?.message || err)
      return new Response(null, { status: 502 })
    }
  })

  /**
   * GET /projects/:projectId/chat/:chatSessionId/turn - Read-only durable turn snapshot
   *
   * Lets a client poll for the current state of a turn (status, lastSeq,
   * turnId, terminal reason) without opening a streaming connection. The
   * client can then decide whether to call /stream?fromSeq=N to resume.
   */
  router.get("/projects/:projectId/chat/:chatSessionId/turn", async (c) => {
    const projectId = c.req.param("projectId")
    const chatSessionId = c.req.param("chatSessionId")

    try {
      const project = await validateProject(projectId)
      if (!project) {
        return c.json(
          { error: { code: "project_not_found", message: "Project not found" } },
          404
        )
      }
      if (!(await isChatSessionBound(chatSessionId, { kind: 'project', projectId }, callerOf(c)))) {
        return c.json(CHAT_SESSION_NOT_FOUND, 404)
      }

      const response = await fetchFromRuntime(
        projectId,
        `/agent/chat/${chatSessionId}/turn`,
        { method: "GET" },
      )

      if (response.status === 404) {
        return c.json({ status: "unknown" as const }, 404)
      }

      const data = await response.json()
      return c.json(data, response.status as any)
    } catch (err: any) {
      // A 404 is the client's "no buffer, stop looking" answer and it never
      // retries it. A proxy failure is not that: the runtime may hold a live
      // turn (SHO-287).
      console.warn(`[ProjectChat] turn snapshot proxy error for ${projectId}/${chatSessionId}:`, err?.message || err)
      return c.json(
        { error: { code: "proxy_error", message: "Failed to reach the workspace runtime" } },
        502,
      )
    }
  })

  /**
   * POST /projects/:projectId/chat/compact - Summarize this chat's context now
   *
   * The context-usage dock's button. Proxies to the project runtime's
   * `/agent/sessions/:id/compact` and, when the session was idle and actually
   * compacted, writes the transcript row itself (an idle session has no live
   * turn to carry the SSE frame). A live turn returns 202 `queued` and the row
   * lands with the assistant message at the next step.
   *
   * The work itself lives in `compactChatSession` so the workspace-scoped
   * route runs exactly the same path (SHO-230).
   */
  router.post("/projects/:projectId/chat/compact", async (c) => {
    const projectId = c.req.param("projectId")
    const project = await validateProject(projectId)
    if (!project) {
      return c.json(
        { error: { code: "project_not_found", message: "Project not found" }, compacted: false },
        404,
      )
    }
    let parsed: any = {}
    try { parsed = JSON.parse(await c.req.text()) } catch { /* empty body */ }
    const chatSessionId =
      c.req.header("X-Chat-Session-Id") || parsed?.chatSessionId || parsed?.sessionId
    if (typeof chatSessionId !== "string" || !chatSessionId) {
      return c.json({ compacted: false, queued: false, reason: "missing chatSessionId" }, 400)
    }

    const { body, status } = await compactChatSession({
      chatSessionId,
      logTag: "[ProjectChat]",
      signal: c.req.raw.signal,
      fetchRuntime: (path, init) => fetchFromRuntime(projectId, path, init),
    })
    return c.json(body, status as any)
  })

  /**
   * POST /projects/:projectId/chat/retry-now - Skip the rest of the active
   * turn's retry backoff ("Retry now"). Proxies to the runtime's /agent/retry-now.
   */
  router.post("/projects/:projectId/chat/retry-now", async (c) => {
    const projectId = c.req.param("projectId")
    try {
      const project = await validateProject(projectId)
      if (!project) {
        return c.json(
          { error: { code: "project_not_found", message: "Project not found" } },
          404
        )
      }
      const response = await fetchFromRuntime(projectId, "/agent/retry-now", {
        method: "POST",
        body: (await c.req.text()) || "{}",
        signal: c.req.raw.signal,
      })
      return c.json(await response.json(), response.status as any)
    } catch (error: any) {
      console.warn("[ProjectChat] retry-now error:", error?.message || error)
      return c.json({ success: false, error: error?.message }, 502)
    }
  })

  /**
   * POST /projects/:projectId/chat/stop - Stop/interrupt active generation
   * Proxies to the project runtime's /agent/stop endpoint
   */
  router.post("/projects/:projectId/chat/stop", async (c) => {
    const projectId = c.req.param("projectId")
    console.log(`[ProjectChat] Received stop request for project: ${projectId}`)

    try {
      const project = await validateProject(projectId)
      if (!project) {
        return c.json(
          { error: { code: "project_not_found", message: "Project not found" } },
          404
        )
      }

      const body = await c.req.text()
      let stopTarget: any = {}
      try { stopTarget = JSON.parse(body || "{}") } catch { /* noop */ }
      const stopSessionId =
        c.req.header("X-Chat-Session-Id") || stopTarget?.chatSessionId || stopTarget?.sessionId
      if (
        typeof stopSessionId === "string" && stopSessionId &&
        !(await isChatSessionBound(stopSessionId, { kind: 'project', projectId }, callerOf(c)))
      ) {
        return c.json(CHAT_SESSION_NOT_FOUND, 404)
      }
      const response = await fetchFromRuntime(projectId, "/agent/stop", {
        method: "POST",
        body: body || "{}",
        // Internal callers use a bounded AbortSignal so a stopped runtime
        // cannot hold a user-facing task cancellation request open forever.
        signal: c.req.raw.signal,
      })

      let parsed: any = {}
      try { parsed = JSON.parse(body || "{}") } catch { /* noop */ }
      const chatSessionId =
        c.req.header("X-Chat-Session-Id") || parsed?.chatSessionId || parsed?.sessionId
      if (typeof chatSessionId === "string" && chatSessionId) {
        await silenceStoppedSession(chatSessionId, projectId)
      }
      if (typeof chatSessionId === "string" && chatSessionId && response.ok) {
        await clearActiveTurn(
          { id: chatSessionId, contextId: projectId },
          // Send now dispatches the row itself and answers with the outcome;
          // starting the queue here too would race it for the same turn.
          { handOff: parsed?.handOff === "caller" ? "caller" : "queue" },
        ).catch((error) =>
          console.warn(`[ProjectChat] Failed to clear stopped chat ${chatSessionId}:`, error),
        )
      }
      const result = await response.json()
      return c.json(result)
    } catch (error: any) {
      console.error("[ProjectChat] Stop error:", error)
      return c.json({ success: false, error: error.message }, 500)
    }
  })

  /**
   * POST /projects/:projectId/chat/subagents/:instanceId/stop - Cancel a single subagent
   * Proxies to the project runtime's /agent/subagents/:instanceId/stop endpoint
   */
  router.post("/projects/:projectId/chat/subagents/:instanceId/stop", async (c) => {
    const projectId = c.req.param("projectId")
    const instanceId = c.req.param("instanceId")

    try {
      const project = await validateProject(projectId)
      if (!project) {
        return c.json(
          { error: { code: "project_not_found", message: "Project not found" } },
          404
        )
      }

      const response = await fetchFromRuntime(
        projectId,
        `/agent/subagents/${encodeURIComponent(instanceId)}/stop`,
        { method: "POST", body: "{}" }
      )

      const result = await response.json()
      return c.json(result)
    } catch (error: any) {
      console.error("[ProjectChat] Subagent stop error:", error)
      return c.json({ success: false, error: error.message }, 500)
    }
  })

  /**
   * POST /projects/:projectId/permission-response - Proxy permission approval to agent runtime
   */
  router.post("/projects/:projectId/permission-response", async (c) => {
    const projectId = c.req.param("projectId")

    try {
      const body = await c.req.text()
      const response = await fetchFromRuntime(projectId, "/agent/permission-response", {
        method: "POST",
        body: body || "{}",
      })

      const result = await response.json()
      return c.json(result)
    } catch (error: any) {
      const isRuntimeDown =
        error.message?.includes("ECONNREFUSED") ||
        error.message?.includes("No runtime manager") ||
        error.message?.includes("not running")
      if (isRuntimeDown) {
        return c.json(
          { error: { code: "runtime_unavailable", message: "No active runtime" } },
          503
        )
      }
      console.error("[ProjectChat] Permission response proxy error:", error)
      return c.json(
        { error: { code: "proxy_error", message: error.message || "Failed to forward permission response" } },
        500
      )
    }
  })

  /**
   * GET /projects/:projectId/chat/status - Check project runtime status
   */
  router.get("/projects/:projectId/chat/status", async (c) => {
    const projectId = c.req.param("projectId")

    try {
      // Validate project exists
      const project = await validateProject(projectId)
      if (!project) {
        return c.json(
          { error: { code: "project_not_found", message: "Project not found" } },
          404
        )
      }

      // Metal-only mode: the project runs on the metal microVM substrate, not
      // Knative. Report readiness off the live host fleet — the actual resume
      // happens on the chat call (fast), same contract as the warm pool.
      const { isMetalAllProjects } = await import('../lib/metal-eligibility')
      if (process.env.SHOGO_LOCAL_MODE !== 'true' && isMetalAllProjects()) {
        const { getMetalWarmPoolController } =
          await importCloudModule<typeof import('../lib/metal-warm-pool-controller')>(
            './metal-warm-pool-controller',
          )
        const liveHosts = await getMetalWarmPoolController().liveHostCount()
        return c.json({
          mode: "metal",
          exists: true,
          ready: liveHosts > 0,
          url: null,
          hosts: liveHosts,
        })
      }

      if (process.env.SHOGO_LOCAL_MODE !== 'true' && isKubernetes()) {
        // In Kubernetes: Check Knative Service status
        const { getKnativeProjectManager } = await import('../lib/knative-project-manager')
        const manager = getKnativeProjectManager()
        const status = await manager.getStatus(projectId)

        return c.json({
          mode: "kubernetes",
          exists: status.exists,
          ready: status.ready,
          url: status.url,
          replicas: status.replicas,
        })
      } else if (runtimeManager) {
        // Local development: Check RuntimeManager
        const runtime = runtimeManager.status(projectId)

        return c.json({
          mode: "local",
          exists: !!runtime,
          ready: runtime?.status === "running",
          url: runtime?.url || null,
          status: runtime?.status || "stopped",
        })
      } else {
        return c.json({
          mode: "none",
          exists: false,
          ready: false,
          url: null,
          message: "No runtime manager configured",
        })
      }
    } catch (error: any) {
      console.error("[ProjectChat] Status error:", error)
      return c.json(
        { error: { code: "status_error", message: error.message } },
        500
      )
    }
  })

  /**
   * POST /projects/:projectId/chat/wake - Wake up a scaled-to-zero pod
   */
  router.post("/projects/:projectId/chat/wake", async (c) => {
    const projectId = c.req.param("projectId")

    try {
      // Validate project exists
      const project = await validateProject(projectId)
      if (!project) {
        return c.json(
          { error: { code: "project_not_found", message: "Project not found" } },
          404
        )
      }

      // Get or create the project URL (this will create pod if needed)
      const url = await getProjectUrl(projectId)

      // In Kubernetes, wait for pod to be ready
      if (process.env.SHOGO_LOCAL_MODE !== 'true' && isKubernetes()) {
        const { getKnativeProjectManager } = await import('../lib/knative-project-manager')
        const manager = getKnativeProjectManager()
        await manager.waitForReady(projectId, 60000)
      }

      return c.json({
        success: true,
        url,
        message: "Project runtime is ready",
      })
    } catch (error: any) {
      console.error("[ProjectChat] Wake error:", error)
      return c.json(
        { error: { code: "wake_error", message: error.message } },
        500
      )
    }
  })

  return router
}

export default projectChatRoutes

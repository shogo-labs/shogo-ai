// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Request body for a chat turn. Shared by `ChatPanel` and the desktop island
 * so a turn started from either surface reaches the runtime with the same
 * model and confirmed-plan handling.
 */
import type { PlanData } from "../components/chat/PlanCard"
import { isAutoModel, isReasoningEffort, type ReasoningEffort } from "@shogo/model-catalog"

/**
 * Client-generated turn idempotency id, forwarded as `X-Client-Turn-Id`
 * (see `useChatTransport.ts`). Not a real UUID — `crypto.randomUUID` isn't
 * reliably available across every Hermes/web/native runtime this file ships
 * on — just unique enough to de-dupe retries of one logical send against
 * `apps/api/src/lib/chat-turn-idempotency.ts`.
 */
export function generateClientTurnId(): string {
  return `ctid-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function normalizePlanFilepath(filepath?: string | null): string | undefined {
  if (!filepath) return undefined
  const normalized = filepath.replace(/^\/+/, "").replace(/\\/g, "/")
  const filename = normalized.split("/").pop()
  if (!filename || !/^[a-zA-Z0-9._-]+\.plan\.md$/.test(filename))
    return undefined
  return `.shogo/plans/${filename}`
}

export function normalizePlanData(plan: PlanData): PlanData {
  return {
    ...plan,
    todos: plan.todos ?? [],
    filepath: normalizePlanFilepath(plan.filepath),
    summary: plan.summary,
    summaryStatus: plan.summaryStatus,
  }
}

/**
 * Who produced the message (SHO-708).
 *
 * `'auto'` is a message the app sent on the person's behalf — the onboarding
 * build brief and the marketplace install message. Everything the person types
 * or sends themselves is `'typed'`, and a message with no origin at all (an
 * older client) is treated as typed by the API.
 */
export type MessageOrigin = "typed" | "auto"

/**
 * Read `initialMessageOrigin` off a route param.
 *
 * Only the one known value is honoured: a URL that says anything else is a
 * message the person sent, which is also what a missing param means.
 */
export function parseMessageOrigin(
  value: string | string[] | undefined,
): MessageOrigin | undefined {
  const first = Array.isArray(value) ? value[0] : value
  return first === "auto" ? "auto" : undefined
}

/** The page the person was on: origin + path only, never the query or hash. */
export function pageUrlOf(
  location: { origin?: string; pathname?: string } | null | undefined,
): string | undefined {
  if (!location?.origin) return undefined
  return `${location.origin}${location.pathname || "/"}`
}

/**
 * `pageUrl` for the chat POST body, on web only.
 *
 * A query string can carry a checkout session, a funnel claim or a one-time code
 * and a hash can carry anything, so only the path is sent (the API strips them
 * again server-side). Native has no `window` and sends nothing.
 */
export function currentPageUrl(): string | undefined {
  if (typeof window === "undefined") return undefined
  return pageUrlOf(window.location as { origin?: string; pathname?: string })
}

export interface ChatSendBodyInput {
  chatSessionId: string | null | undefined
  chatSessionName?: string
  projectId?: string | null
  focusedProjectId?: string | null
  workspaceId?: string | null
  userId?: string | null
  featureId?: string | null
  phase?: string | null
  agentMode: string
  /** Per-turn reasoning variant; absent uses the model's configured default. */
  reasoningEffort?: ReasoningEffort
  /** Who produced the message; omitted means the person (`'typed'`). */
  messageOrigin?: MessageOrigin
  dualPlan?: boolean
  clientTurnId?: string
  viewer?: unknown
  /** A plan the user just confirmed; the turn executes it. */
  confirmedPlan?: PlanData | null
  ideContext?: unknown
  references?: readonly unknown[]
  /** Merged last, so callers can override any field. */
  extra?: Record<string, unknown>
}

export function buildChatSendBody(input: ChatSendBodyInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    featureId: input.featureId,
    phase: input.phase,
    chatSessionId: input.chatSessionId,
    chatSessionName: input.chatSessionName || undefined,
    workspaceId: input.workspaceId,
    userId: input.userId,
    projectId: input.projectId,
    focusedProjectId: input.focusedProjectId,
    agentMode: input.agentMode,
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    dualPlan: input.dualPlan,
    // Always sent, so the API never has to guess: a message the app produced
    // for the person must not count as their first typed turn (SHO-708).
    messageOrigin: input.messageOrigin ?? "typed",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(input.clientTurnId !== undefined ? { clientTurnId: input.clientTurnId } : {}),
    ...(input.viewer !== undefined ? { viewer: input.viewer } : {}),
  }
  if (input.confirmedPlan) {
    body.confirmedPlan = normalizePlanData(input.confirmedPlan)
  }
  const pageUrl = currentPageUrl()
  if (pageUrl) body.pageUrl = pageUrl
  if (input.ideContext) body.ideContext = input.ideContext
  if (input.references && input.references.length > 0) body.references = input.references
  if (input.extra) Object.assign(body, input.extra)
  // Auto chooses a different model per turn. A picked model's variant must
  // never leak into Auto requests, even when a caller supplied it in `extra`.
  if (isAutoModel(typeof body.agentMode === "string" ? body.agentMode : "")) {
    delete body.reasoningEffort
  } else if (!isReasoningEffort(body.reasoningEffort)) {
    delete body.reasoningEffort
  }
  return body
}

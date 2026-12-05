// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * When the trial offer card is allowed on screen (SHO-662).
 *
 * Kept as pure functions so every "must not appear" rule in the card's
 * acceptance criteria is unit-testable without mounting ChatPanel:
 *
 *  - only in the chat session onboarding created for the first build;
 *  - only once that build's first turn has *finished* — a still-running,
 *    stalled or user-stopped turn is not a finished build;
 *  - never once the workspace has a Stripe subscription;
 *  - and this browser must still hold the kept plan offer.
 */
import type { UIMessage } from "ai"
import { hasStoppedMarker } from "../stopped-turn"
import { isUnfinishedAssistant } from "../resume-replay-transport"
import type { TrialOffer } from "@/lib/trial-offer"

/** The newest assistant row in the transcript, if there is one. */
function lastAssistantRow(messages: UIMessage[]): UIMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") return messages[i]
  }
  return undefined
}

/**
 * Whether the transcript's own state says the first build is finished.
 *
 * This is the reload path: history replay carries the same completion marker
 * the live stream does (`data-turn-complete` / `data-turn-timing`), so an
 * assistant row that is neither unfinished, stopped nor interrupted is a
 * finished turn. Nothing is finished while the turn is still streaming.
 */
export function offerTurnDoneFromTranscript(params: {
  messages: UIMessage[]
  isStreaming: boolean
  historyLoaded: boolean
}): boolean {
  if (params.isStreaming || !params.historyLoaded) return false
  const tail = lastAssistantRow(params.messages)
  if (!tail) return false
  return !hasStoppedMarker(tail) && !isUnfinishedAssistant(tail)
}

export interface TrialOfferVisibilityInput {
  offer: TrialOffer | null
  /** The chat session currently open in the panel. */
  sessionId: string | null
  /** Billing is a thing on this surface (cloud web; not local/desktop). */
  billingEnabled: boolean
  /** The workspace already pays — a trial is not on offer. */
  hasActiveSubscription: boolean
  /**
   * The server has answered whether this workspace may start a trial. Without
   * it the CTA would render "Continue to <plan>" for a moment and then flip to
   * the trial, which is exactly the wrong-button problem the card exists to
   * fix — so the card waits for the answer.
   */
  trialStatusKnown: boolean
  /** A turn in this session completed (`data-turn-complete`). */
  completedTurn: boolean
  /** The transcript says the same thing (fresh session open / reload). */
  turnDoneFromTranscript: boolean
}

/** Every rule that gates the card. */
export function shouldShowTrialOffer(input: TrialOfferVisibilityInput): boolean {
  if (!input.offer) return false
  if (!input.sessionId || input.offer.chatSessionId !== input.sessionId) return false
  if (!input.billingEnabled) return false
  if (input.hasActiveSubscription) return false
  if (!input.trialStatusKnown) return false
  return input.completedTurn || input.turnDoneFromTranscript
}

/**
 * The trial is offered whenever the account is still eligible (SHO-692), even
 * when the pricing link that started onboarding asked for a plain `?checkout=`
 * — the server now starts a trial for every eligible seat-plan checkout, so the
 * card's "Start 7-day free trial" is the button that tells the truth. An
 * ineligible account keeps the plain "continue to <plan>" hand-off, which is a
 * paid checkout.
 */
export function trialOfferOffersTrial(offer: TrialOffer | null, trialEligible: boolean): boolean {
  return !!offer && trialEligible
}

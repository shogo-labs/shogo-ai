// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Fit a prompt to a character budget, keeping both ends.
 *
 * Server-initiated model calls run on Shogo's own account (see
 * `routes/ai-proxy.ts` `INTERNAL_USAGE_POLICIES`), and their inputs carry user
 * text: a pasted file, a whole thread, a meeting transcript. Each caller caps
 * its own input to the budget the proxy enforces, so one oversized paste can
 * never become a 240k-token call. Cuts from the middle, because the head
 * carries the task and the tail carries the newest message.
 */
export const TRUNCATION_MARKER = '\n…[truncated]…\n'

export function capText(text: string, max: number): string {
  if (text.length <= max) return text
  const tail = Math.floor((max - TRUNCATION_MARKER.length) / 4)
  const head = max - TRUNCATION_MARKER.length - tail
  return text.slice(0, head) + TRUNCATION_MARKER + text.slice(text.length - tail)
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Keeps a conversation alive when Anthropic's prefix check fails.
 *
 * Models with preserved thinking sign each thinking block against everything
 * before it (`system`, `tools`, earlier messages). The agent runtime changes
 * those mid-conversation: it rebuilds the dynamic half of the system prompt
 * every turn and advertises deferred tools as they are used. Anthropic then
 * rejects the replayed block with a 400 ("The block is bound to a different
 * conversation"), and every retry fails the same way because the history still
 * holds the block.
 *
 * `drop_block` makes Anthropic discard only the blocks that no longer match and
 * answer the request. A conversation whose prefix did not change loses nothing.
 *
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
 */
import { hasPreservedThinking } from '@shogo/model-catalog'

export const THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01'

const isThinkingBlock = (block: any): boolean =>
  block?.type === 'thinking' || block?.type === 'redacted_thinking'

const hasThinkingBlock = (message: any): boolean =>
  message?.role === 'assistant' && Array.isArray(message.content) && message.content.some(isThinkingBlock)

/** Add the beta to a comma-separated `anthropic-beta` header, keeping the caller's own. */
function addBeta(headers: Record<string, string>, beta: string): void {
  const key = Object.keys(headers).find((name) => name.toLowerCase() === 'anthropic-beta') ?? 'anthropic-beta'
  const betas = (headers[key] ?? '').split(',').map((value) => value.trim()).filter(Boolean)
  if (!betas.includes(beta)) betas.push(beta)
  headers[key] = betas.join(',')
}

/**
 * Ask Anthropic to drop thinking blocks that fail the prefix check instead of
 * rejecting the request. Call after the thinking config has been normalized for
 * `apiModel`. Mutates `parsed` and `headers` in place.
 */
export function tolerateThinkingPrefixMismatch(
  parsed: any,
  headers: Record<string, string>,
  apiModel: string,
): void {
  if (!hasPreservedThinking(apiModel) || !Array.isArray(parsed?.messages)) return
  if (!parsed.messages.some(hasThinkingBlock)) return

  // These models think adaptively when `thinking` is absent, so naming the
  // default changes nothing except allowing `block_binding` to be sent.
  const thinking = parsed.thinking ?? { type: 'adaptive' }

  if (thinking.type === 'adaptive') {
    parsed.thinking = {
      ...thinking,
      block_binding: { prefix_mismatch_behavior: 'drop_block', ...thinking.block_binding },
    }
    addBeta(headers, THINKING_BINDING_BETA)
    return
  }

  // With thinking off `block_binding` is itself a 400, while old blocks are
  // still checked. The model is not going to reason, so leave them out.
  if (thinking.type === 'disabled') {
    parsed.messages = parsed.messages
      .map((message: any) =>
        hasThinkingBlock(message)
          ? { ...message, content: message.content.filter((block: any) => !isThinkingBlock(block)) }
          : message,
      )
      .filter((message: any) => !Array.isArray(message.content) || message.content.length > 0)
  }
}

/**
 * How many thinking blocks Anthropic dropped because the prefix changed, from a
 * response message (`message_start.message` when streaming).
 */
export function countPrefixMismatchDrops(message: any): number {
  const entries = message?.input_transformations
  if (!Array.isArray(entries)) return 0
  return entries.filter(
    (entry) => entry?.type === 'thinking_dropped' && entry?.reason === 'prefix_binding_mismatch',
  ).length
}

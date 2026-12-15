// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A link to another message is both an inline link and a reference. This
 * module finds those references so the row can render the target as a quote,
 * while leaving the original link in the body for the markdown renderer.
 *
 * The quote is derived per viewer, at render time, from the message it points
 * at; source links remain in the body.
 *
 * Links inside fenced code blocks and inline code are left exactly as written —
 * a pasted log or a snippet that happens to contain one is documentation, not a
 * reference.
 */
import { parseMessageLink, type MessageLinkTarget } from './team-chat-links'

export interface MessageQuote {
  /** The URL as it appeared in the body. */
  href: string
  target: MessageLinkTarget
}

export interface MessageBodyWithQuotes {
  /** The body with in-app links retained and whitespace normalized for rendering. */
  body: string
  /** References in the order they first appeared. */
  quotes: MessageQuote[]
}

export interface ExtractMessageQuoteOptions {
  /**
   * Return true to suppress the quote card for a link whose author declined a
   * preview. The inline link stays in the body either way.
   */
  skip?: (href: string) => boolean
}

const FENCE = /^\s{0,3}(```|~~~)/
const INLINE_CODE = /`[^`\n]*`/g
/** A markdown link whose target is a message: the label goes with the URL. */
const MARKDOWN_LINK = /\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g
const BARE_URL = /https?:\/\/[^\s<>"']+/g

/** Trailing punctuation a sentence puts after a URL but the URL doesn't own. */
function trimUrl(url: string): string {
  return url.replace(/[.,;:!?)\]]+$/, '')
}

function insideRanges(at: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([start, end]) => at >= start && at < end)
}

function codeRanges(line: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  for (const match of line.matchAll(INLINE_CODE)) {
    ranges.push([match.index!, match.index! + match[0].length])
  }
  return ranges
}

/**
 * Find this app's message links in `text` without removing them from the body.
 *
 * `hosts` is injectable so the behaviour can be checked without a browser.
 */
export function extractMessageQuotes(
  text: string,
  hosts?: Set<string>,
  opts?: ExtractMessageQuoteOptions,
): MessageBodyWithQuotes {
  const quotes: MessageQuote[] = []
  const seen = new Set<string>()
  const kept: string[] = []
  let inFence = false

  const record = (href: string) => {
    // An opted-out link stays clickable in the body, but does not get a quote.
    if (opts?.skip?.(href)) return false
    const target = parseMessageLink(href, hosts)
    if (!target) return false
    if (!seen.has(target.messageId)) {
      seen.add(target.messageId)
      quotes.push({ href, target })
    }
    return true
  }

  for (const line of (text ?? '').split('\n')) {
    if (FENCE.test(line)) {
      inFence = !inFence
      kept.push(line)
      continue
    }
    if (inFence) {
      kept.push(line)
      continue
    }

    const code = codeRanges(line)
    const linkedRanges: Array<[number, number]> = []

    // Markdown links first so their target is not also counted as a bare URL.
    for (const match of line.matchAll(MARKDOWN_LINK)) {
      const start = match.index!
      if (insideRanges(start, code)) continue
      if (!record(match[2]!)) continue
      linkedRanges.push([start, start + match[0].length])
    }

    for (const match of line.matchAll(BARE_URL)) {
      const start = match.index!
      if (insideRanges(start, code) || linkedRanges.some(([s, e]) => start >= s && start < e)) continue
      const href = trimUrl(match[0])
      if (!record(href)) continue
      linkedRanges.push([start, start + href.length])
    }

    // The quote augments the message; it never replaces the original link or
    // the text (including a bullet label) around it.
    kept.push(line)
  }

  return { body: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), quotes }
}

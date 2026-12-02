// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Media an agent embeds in its ordinary turn reply.
 *
 * A reply's text is written by the dispatcher, not by a tool, so nothing has
 * published the workspace images it points at. Each ref is read from the
 * agent's runtime, stored as a conversation file, linked to the reply message
 * and rewritten to its signed URL — the same shape a tool-posted attachment
 * takes, so the thread renders it and it survives the agent sleeping.
 *
 * A ref that cannot be published is left as written and reported: media never
 * fails a turn.
 */

import { maskMarkdownCode, workspaceMediaPath } from '../lib/chat-attachments'
import { conversationFileUrl } from '../lib/conversation-files'
import { formatUploadLimit, uploadLimitBytes } from '../lib/upload-limits'
import { storeAgentAttachment } from './agent-attachments'

const MARKDOWN_MEDIA_RE = /!\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^)\s]+)((?:\s+"[^"\n]*")?)\s*\)/g

export const MAX_REPLY_MEDIA_FILES = 10
export const MAX_REPLY_MEDIA_BYTES = 50 * 1024 * 1024

/** Reads a workspace file through the runtime that owns the replying agent. */
export type WorkspaceFileFetcher = (path: string) => Promise<Response | null>

export interface ReplyMediaInput {
  workspaceId: string
  conversationId: string
  /** The reply the media belongs to. */
  messageId: string
  /** `workspace`, or `project:<id>` for a project agent. */
  agentRef: string
  text: string
  fetchFile: WorkspaceFileFetcher
}

export interface ReplyMediaResult {
  text: string
  uploaded: number
  errors: string[]
}

/**
 * The response body, but it fails instead of writing past the reply budget.
 *
 * A transport that declares no `content-length` is the reason this exists: the
 * old code buffered first and checked after, and the writer here renames a temp
 * file into place whatever its size, so an unchecked stream would store a file
 * the budget refused.
 */
function withoutOverflow(body: ReadableStream<Uint8Array>, limit: number): ReadableStream<Uint8Array> {
  let seen = 0
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength
        if (seen > limit) throw new Error('over the 50 MB reply budget')
        controller.enqueue(chunk)
      },
    }),
  )
}

export async function publishReplyMedia(input: ReplyMediaInput): Promise<ReplyMediaResult> {
  if (!input.text.includes('![')) return { text: input.text, uploaded: 0, errors: [] }
  const { masked, restore } = maskMarkdownCode(input.text)

  const paths: string[] = []
  for (const match of masked.matchAll(MARKDOWN_MEDIA_RE)) {
    const path = workspaceMediaPath(match[2]!)
    if (path && !paths.includes(path)) paths.push(path)
  }
  if (!paths.length) return { text: input.text, uploaded: 0, errors: [] }

  const stored = new Map<string, string>()
  const errors: string[] = []
  let bytes = 0
  for (const path of paths.slice(0, MAX_REPLY_MEDIA_FILES)) {
    try {
      const response = await input.fetchFile(path)
      if (!response?.ok) {
        errors.push(`${path}: file not found`)
        continue
      }
      const mediaType = (response.headers.get('content-type') || '').split(';')[0]!.trim().toLowerCase()
      if (!mediaType.startsWith('image/') && !mediaType.startsWith('video/')) {
        errors.push(`${path}: only images and videos can be attached`)
        continue
      }
      const declared = Number(response.headers.get('content-length') || 0)
      const perFileLimit = uploadLimitBytes('agent-reply-media')
      if (perFileLimit !== null && declared > perFileLimit) {
        errors.push(`${path}: larger than ${formatUploadLimit(perFileLimit)}`)
        continue
      }
      const remaining = MAX_REPLY_MEDIA_BYTES - bytes
      if (declared > remaining) {
        errors.push(`${path}: over the 50 MB reply budget`)
        continue
      }
      const body = response.body
      if (!body) {
        errors.push(`${path}: empty file`)
        continue
      }
      const name = path.split('/').filter(Boolean).pop() || 'file'
      const attachment = await storeAgentAttachment({
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        agentRef: input.agentRef,
        messageId: input.messageId,
        // Streamed, not buffered: a reply's media has no ceiling in local mode,
        // and the budget above is enforced by the writer as it goes.
        file: {
          name,
          type: mediaType,
          size: declared || undefined,
          stream: () => withoutOverflow(body, remaining),
        },
      })
      bytes += attachment.size
      // The fragment carries the file name: stored URLs have no extension, and
      // renderers read it to tell a video from an image.
      stored.set(path, `${conversationFileUrl(attachment)}#${encodeURIComponent(name)}`)
    } catch (err: any) {
      errors.push(`${path}: ${err?.message ?? 'could not be published'}`)
    }
  }
  if (paths.length > MAX_REPLY_MEDIA_FILES) {
    errors.push(`Only the first ${MAX_REPLY_MEDIA_FILES} files were published`)
  }

  const rewritten = masked.replace(MARKDOWN_MEDIA_RE, (full, alt: string, target: string, title: string) => {
    const path = workspaceMediaPath(target)
    const url = path ? stored.get(path) : undefined
    return url ? `![${alt}](${url}${title})` : full
  })
  return { text: restore(rewritten), uploaded: stored.size, errors }
}

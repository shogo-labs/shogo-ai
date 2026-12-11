// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Files an agent uploads into a conversation: images and videos it attaches
 * to a channel post or card comment, or embeds in a card description.
 *
 * The row records the agent (`uploaderAgentRef`) instead of a user. Posting a
 * message with the row's id links it, like the composer does for people;
 * description media stays unlinked and is reached through its signed URL.
 */
import { prisma } from '../lib/prisma'
import {
  MAX_CONVERSATION_FILE_BYTES,
  buildConversationFileKey,
  conversationFileUrl,
  deleteConversationFile,
  loadConversationFileBytes,
  putConversationFileStream,
} from '../lib/conversation-files'
import { formatUploadLimit, uploadLimitBytes } from '../lib/upload-limits'
import { ConversationError } from './conversation.service'
import { canExtract, extractAndStoreAttachmentText } from './conversation-file-text'

const db = prisma as any

export interface AgentAttachment {
  id: string
  name: string
  mimeType: string
  size: number
  url: string
}

/**
 * What storing an attachment needs from its bytes. A `File` satisfies it, and
 * so does a streamed HTTP response — which is what keeps a large agent reply
 * media file out of memory now that local mode has no ceiling (SHO-627).
 */
export interface AgentAttachmentSource {
  name: string
  type: string
  /** Declared size, when the transport knows it. */
  size?: number
  stream(): ReadableStream<Uint8Array>
}

/** Reads the multipart `file` field an agent runtime sends. */
export async function readAgentUpload(c: any): Promise<{ file: File; form: FormData }> {
  const form = await c.req.formData().catch(() => null)
  const file = form?.get('file')
  if (!form || !file || typeof file === 'string') {
    throw new ConversationError(400, 'invalid_file', 'Attach a file in the "file" field')
  }
  const limit = uploadLimitBytes('agent-attachment')
  if (limit !== null && file.size > limit) {
    throw new ConversationError(400, 'too_large', `Files are limited to ${formatUploadLimit(limit)}`)
  }
  assertNotEmpty(file)
  return { file: file as File, form }
}

/** Names a zero-byte attachment the way the person will see it, so both the
 *  user and agent upload routes answer with the same code and wording. */
export function emptyFileError(name: string, size = 0): ConversationError {
  return new ConversationError(
    400,
    'empty_file',
    `"${name}" is empty (${size} bytes), so nothing was uploaded. Attach it again.`,
  )
}

function assertNotEmpty(file: File) {
  if (file.size !== 0) return
  const name = file.name || 'file'
  console.warn('[ConversationFiles] refused empty upload', {
    name,
    mimeType: file.type || 'application/octet-stream',
  })
  throw emptyFileError(name)
}

export async function storeAgentAttachment(input: {
  workspaceId: string
  conversationId: string
  agentRef: string
  file: AgentAttachmentSource
  /** Message the file belongs to, when it is published with one (an agent reply). */
  messageId?: string
}): Promise<AgentAttachment> {
  const name = (input.file.name || 'file').slice(0, 255)
  const mimeType = input.file.type || 'application/octet-stream'
  // Last line of defence: a zero-byte row is a message with a file that cannot
  // ever be downloaded, so no caller may store one.
  if (input.file.size === 0) throw emptyFileError(name)
  const key = buildConversationFileKey(input.workspaceId, input.conversationId, name)
  // The source declares its size when the transport knows it, which lets the
  // object store take the stream instead of the API holding a 300 MB agent
  // attachment in memory (SHO-702).
  const size = await putConversationFileStream(key, input.file.stream(), mimeType, input.file.size)
  if (size === 0) {
    // The stream ended before writing a byte, and a local-mode write renames
    // the temp file into place whatever its size. Drop the object the writer
    // left behind so the failure costs no orphan.
    await deleteConversationFile(key).catch(() => { /* best effort */ })
    throw emptyFileError(name)
  }
  const row = await db.conversationAttachment.create({
    data: {
      conversationId: input.conversationId,
      messageId: input.messageId ?? null,
      uploaderUserId: null,
      uploaderAgentRef: input.agentRef,
      storageKey: key,
      name,
      mimeType,
      size,
    },
  })
  // Extraction reads the file back, so it is bounded to sizes that would have
  // fit the old ceiling — a 600 MB video is not worth a 600 MB read for a
  // text preview that will never exist.
  if (size <= MAX_CONVERSATION_FILE_BYTES && canExtract(mimeType, name, size)) {
    void loadConversationFileBytes(key)
      .then((bytes) => extractAndStoreAttachmentText(row.id, bytes, mimeType, name))
      .catch(() => {})
  }
  return { id: row.id, name: row.name, mimeType: row.mimeType, size: row.size, url: conversationFileUrl(row) }
}

export function attachmentIdsFrom(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, 20)
}

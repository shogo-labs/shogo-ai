// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Put an island attachment's bytes on the runtime before the turn is sent.
 *
 * The island used to hand its paths to the main process, which read each file
 * and built a `data:` URL: a 600 MB drop became an 838 MB string, twice, in the
 * main process and again in the chat body (SHO-627). Now the renderer uploads
 * the `File` it already holds through the same streamed route the in-window
 * composer uses, and the turn carries a workspace reference instead.
 */

import { agentProxyBase } from "../../lib/agent-proxy-base"
import { API_URL } from "../../lib/api"
import { uploadChatAttachment } from "../../lib/chat-attachment-upload"
import type { IslandFileRef } from "./types"

/**
 * The runtime URL these uploads go to, through the API's agent proxy: the
 * island owns no runtime URL of its own, and the proxy streams a chat
 * attachment instead of buffering it. `null` when there is nothing to resolve
 * against, in which case an upload is an honest error rather than a fallback
 * that would put the file back into the JSON body.
 */
export function islandUploadBase(opts: {
  projectId?: string | null
  workspaceId?: string | null
}): string | null {
  if (!API_URL) return null
  return agentProxyBase({
    projectId: opts.projectId ?? null,
    workspaceId: opts.workspaceId ?? null,
    apiUrl: API_URL,
  })
}

/**
 * Upload every ref that has not been uploaded yet and return refs that name
 * their workspace path. Already-uploaded refs pass through, so a retry after a
 * failed send does not upload the same 600 MB twice. The `File` is dropped from
 * what comes back: these refs travel over IPC, and a `File` cannot.
 */
export async function uploadIslandFiles(
  files: readonly IslandFileRef[],
  agentUrl: string | null,
): Promise<IslandFileRef[]> {
  if (files.length === 0) return []
  const portable = ({ file: _file, ...ref }: IslandFileRef): IslandFileRef => ref
  if (files.every((file) => file.savedPath)) return files.map(portable)
  if (!agentUrl) throw new Error("This chat has no runtime to attach the file to.")

  const uploaded: IslandFileRef[] = []
  for (const file of files) {
    if (file.savedPath) {
      uploaded.push(portable(file))
      continue
    }
    const bytes = file.file
    if (!bytes) throw new Error(`"${file.name}" could not be read. Attach it again.`)
    const ref = await uploadChatAttachment({
      agentUrl,
      file: { name: file.name, type: file.type, size: file.size ?? bytes.size, file: bytes },
    })
    uploaded.push({
      path: file.path,
      name: file.name,
      type: file.type,
      size: ref.bytes,
      savedPath: ref.savedPath,
      url: ref.url,
    })
  }
  return uploaded
}

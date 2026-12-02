// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { readFile, stat } from 'fs/promises'
import { validateIslandFiles } from './island-attachments'
import type { IslandAttachment, IslandFileRef } from './island-protocol'

/**
 * How much of a file this process will read into the renderer as a data URL.
 *
 * Only the island's add-to-project path reads bytes at all: a text file is
 * written straight into the project, so its content has to be in the renderer.
 * Past this the file is attached instead — the island uploads it from the
 * `File` it already holds and the turn references the workspace path, which
 * keeps a 600 MB drop from becoming an 838 MB string on both sides of IPC
 * (SHO-627).
 */
export const ISLAND_MAX_INLINE_READ_BYTES = 8 * 1024 * 1024

export type ReadIslandFilesResult =
  | { ok: true; attachments: IslandAttachment[] }
  | { ok: false; error: string }

export async function readIslandFiles(files: readonly IslandFileRef[]): Promise<ReadIslandFilesResult> {
  let sized: Array<IslandFileRef & { size: number }>
  try {
    sized = await Promise.all(
      files.map(async (file) => {
        const info = await stat(file.path)
        if (!info.isFile()) throw new Error(`"${file.name}" is not a file`)
        return { ...file, size: info.size }
      }),
    )
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not read attachment' }
  }

  const invalid = validateIslandFiles(sized)
  if (invalid) return { ok: false, error: invalid }

  try {
    const attachments = await Promise.all(
      sized.map(async (file): Promise<IslandAttachment> => {
        const type = file.type || 'application/octet-stream'
        // Already uploaded by the island: hand the reference on, do not read it.
        if (file.savedPath) {
          return { name: file.name, type, dataUrl: file.url ?? '', savedPath: file.savedPath }
        }
        if (file.size > ISLAND_MAX_INLINE_READ_BYTES) {
          return { name: file.name, type, dataUrl: '' }
        }
        const data = await readFile(file.path)
        return { name: file.name, type, dataUrl: `data:${type};base64,${data.toString('base64')}` }
      }),
    )
    return { ok: true, attachments }
  } catch {
    return { ok: false, error: 'Could not read attachment' }
  }
}

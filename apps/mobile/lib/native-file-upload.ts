// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A PUT whose body is a file on disk.
 *
 * The native global `fetch` is `expo/fetch`, and it turns every Blob-like body
 * into a `Uint8Array` before the request starts — an `expo-file-system` `File`
 * included, because it duck-types as a Blob. So `fetch(body: File)` allocates
 * the whole video in the JS heap, the same way `bytes()` does (SHO-702).
 *
 * `createUploadTask` is the primitive that streams instead: URLSession on iOS
 * and OkHttp on Android read the file as the request goes out, so a 300 MB clip
 * costs a file handle, not 300 MB of heap.
 */

import { FileSystemUploadType, createUploadTask } from 'expo-file-system/legacy'

export interface NativeFilePutResult {
  status: number
  body: string
}

/**
 * PUT `uri`'s bytes to `url`. Resolves with the status and body, or null when
 * the upload was cancelled before it started.
 */
export async function putFileFromDisk(
  url: string,
  uri: string,
  contentType: string,
  headers: Record<string, string>,
  onProgress?: (fraction: number) => void,
): Promise<NativeFilePutResult | null> {
  const task = createUploadTask(
    url,
    uri,
    {
      httpMethod: 'PUT',
      uploadType: FileSystemUploadType.BINARY_CONTENT,
      headers: { 'Content-Type': contentType, ...headers },
    },
    onProgress
      ? (progress) => {
          const total = progress.totalBytesExpectedToSend
          if (total > 0) onProgress(Math.min(1, progress.totalBytesSent / total))
        }
      : undefined,
  )
  const result = await task.uploadAsync()
  return result ? { status: result.status, body: result.body ?? '' } : null
}

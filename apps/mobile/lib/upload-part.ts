// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Multipart file parts for native uploads.
 *
 * On iOS/Android the global `fetch` is `expo/fetch`, whose FormData encoder
 * only accepts strings, Blobs, and objects with a `bytes()` method. React
 * Native's `{ uri, name, type }` file shape is rejected with "Unsupported
 * FormDataPart implementation", so native callers send an `UploadPart`.
 */

export type UploadPart = { name: string; type: string; bytes: () => Promise<Uint8Array> }

/**
 * A file that is still on disk, as the raw body of a streamed upload.
 *
 * `bytes()` on a phone means reading the whole video into the JS heap — 300 MB
 * of 4K clip, which the OS kills rather than uploads. The streamed route
 * (`PUT /conversations/:id/attachments`) takes the body as it comes, so the
 * part hands back the on-device file and lets the native fetch read it
 * (SHO-702).
 */
export type StreamPart = { name: string; type: string; body: () => Promise<Blob> }

/** A local file as a streamed upload body. */
export function localFileStream(uri: string, name: string, type: string): StreamPart {
  return {
    name,
    type,
    body: async () => {
      const { File } = await import('expo-file-system')
      return new File(uri) as unknown as Blob
    },
  }
}

/** A local file as a multipart part the native global fetch (expo/fetch) can encode. */
export function localFilePart(uri: string, name: string, type: string): UploadPart {
  return {
    name,
    type,
    bytes: async () => {
      const { File } = await import('expo-file-system')
      return new File(uri).bytes()
    },
  }
}

/** In-memory bytes as a multipart part. */
export function bytesPart(bytes: Uint8Array, name: string, type: string): UploadPart {
  return { name, type, bytes: async () => bytes }
}

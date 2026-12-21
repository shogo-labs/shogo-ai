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
 * A file that is still on disk, uploaded by path rather than by bytes.
 *
 * Neither `bytes()` nor a `File` body can carry a phone video: `bytes()` reads
 * the whole clip into the JS heap, and the native global `fetch` (which is
 * `expo/fetch`) turns every Blob-like — including an `expo-file-system` `File`
 * — into a `Uint8Array` before the request starts, so both are the same 300 MB
 * allocation. Only the upload task streams from the path (SHO-702).
 */
export type StreamPart = { name: string; type: string; uri: string }

/** A local file as a streamed upload source, addressed by its path. */
export function localFileStream(uri: string, name: string, type: string): StreamPart {
  return { name, type, uri }
}

/** True when a source is a file on disk rather than bytes already in memory. */
export function isStreamPart(source: unknown): source is StreamPart {
  return typeof (source as StreamPart | null)?.uri === 'string' &&
    typeof (source as StreamPart).name === 'string'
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

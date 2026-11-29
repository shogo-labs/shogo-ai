// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Saving a chat file to the device from the attachment card.
 *
 * A capability URL (a chat attachment, a `share_file` token) carries its own
 * signed token, so no session is involved. One behind the API's auth — a
 * workspace download — takes the session header through `options.headers`
 * (SHO-625).
 *
 * The route already serves pictures, video, audio and PDFs `inline` so they can
 * be previewed in place, which means following the link would open them instead
 * of saving them. Every download therefore asks for one explicitly (`?dl=1`,
 * see the conversation-file route), and the browser is handed an anchor with a
 * `download` name as well — the header is what does the work when the file is
 * served from another origin, where the attribute is ignored.
 *
 * Native streams the file straight to app storage (`download-to-file`, SHO-434)
 * and then presents the share sheet. The desktop shell saves it through its own
 * session (`downloadUrl`), because a cross-origin anchor cannot (SHO-626).
 */

import { Platform } from 'react-native'
import { getDesktopBridge } from './desktop-bridge'
import { downloadFileToCache, shareCachedFile } from './download-to-file'
import { openExternalLink } from './open-external-link'

/** `?dl=1` on a capability URL, keeping the token it already carries. */
export function attachmentDownloadUrl(url: string): string {
  const [beforeHash, ...rest] = url.split('#')
  const hash = rest.length ? `#${rest.join('#')}` : ''
  if (/[?&]dl=1(?:&|$)/.test(beforeHash)) return url
  const separator = beforeHash.includes('?') ? '&' : '?'
  return `${beforeHash}${separator}dl=1${hash}`
}

function fileNameFrom(name: string): string {
  const base = name.split(/[\\/]/).pop()?.trim()
  return base || 'download'
}

function clickDownloadLink(href: string, filename: string): void {
  const anchor = document.createElement('a')
  anchor.href = href
  anchor.download = filename
  anchor.rel = 'noopener noreferrer'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}

/**
 * The desktop shell's own saver, when it has one. Chromium ignores `download`
 * on a link that crosses origins, so a click on `/api/f/<token>` becomes a
 * navigation the shell then turns back into the viewer (SHO-626). Main streams
 * it to disk through the session that already has the cookies.
 *
 * Returns false when there is no bridge (web, native) or the shell refused the
 * URL, so the caller keeps its anchor.
 */
async function saveWithDesktop(url: string): Promise<boolean> {
  const bridge = getDesktopBridge()
  if (!bridge?.downloadUrl) return false
  let absolute = url
  try {
    if (typeof window !== 'undefined') absolute = new URL(url, window.location.origin).toString()
  } catch {
    // Not resolvable here; the shell re-checks what it is given.
  }
  try {
    const result = await bridge.downloadUrl(absolute)
    if (result.ok) return true
  } catch {
    // A bridge too old to answer: fall through to the link.
  }
  return false
}

async function saveToDevice(
  url: string,
  name: string,
  headers?: Record<string, string>,
): Promise<void> {
  // The bytes go to disk on the native side, never through the JS heap
  // (SHO-434: a large attachment asked Android for a 54 MB allocation). A
  // capability URL needs no credential; one behind the session (a workspace
  // download) takes its header here, because this path has no init to put it in.
  const fileUri = await downloadFileToCache(url, { name, headers })
  await shareCachedFile(fileUri, name)
}

export interface DownloadAttachmentOptions {
  /** Request headers — an authenticated URL needs its session here (SHO-625). */
  headers?: Record<string, string>
}

export async function downloadAttachment(
  url: string,
  name: string,
  options: DownloadAttachmentOptions = {},
): Promise<void> {
  const href = attachmentDownloadUrl(url)
  const filename = fileNameFrom(name)

  if (Platform.OS === 'web') {
    // The desktop shell saves it itself, so the click never becomes a
    // navigation the shell turns back into the viewer (SHO-626).
    if (await saveWithDesktop(href)) return
    if (typeof document !== 'undefined') clickDownloadLink(href, filename)
    return
  }

  try {
    await saveToDevice(href, filename, options.headers)
  } catch {
    // The share sheet needs the file on disk; when that fails the link still
    // hands the file to the browser or the OS, which is better than nothing.
    await openExternalLink(href)
  }
}

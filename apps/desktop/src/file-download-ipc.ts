// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Saving a file the API serves, from the shell's own session.
 *
 * The renderer and the local API are different origins, so Chromium ignores
 * the `download` attribute on a link to `/api/f/<token>` or
 * `/api/local-files`: the click becomes a navigation, and the navigation
 * guards in `window-manager` turn it back into the in-app viewer. There is no
 * anchor that can save a zip that way.
 *
 * `webContents.downloadURL` is the other path: the URL goes to the session's
 * download manager, the session's cookies ride along, and Electron's normal
 * Save flow applies. Main re-checks the URL — only a file this API serves (or
 * a file on this machine) may be handed to it.
 */

import { ipcMain } from 'electron'
import { getApiUrl } from './local-server'
import { isInAppFileUrl } from './window-manager'

/** `/api/local-files?path=…` — a file already on this disk, served locally. */
const LOCAL_FILE_PATH = /^\/api\/local-files$/

export interface DownloadUrlResult {
  ok: boolean
  error?: string
}

/**
 * True for a URL the shell may save: a chat file the local API serves on its
 * own origin, a `file://` link to this machine, or the local read route.
 */
export function isDownloadableFileUrl(url: string, apiUrl: string): boolean {
  if (isInAppFileUrl(url, apiUrl)) return true
  let target: URL
  let api: URL
  try {
    target = new URL(url)
    api = new URL(apiUrl)
  } catch {
    return false
  }
  return target.origin === api.origin && LOCAL_FILE_PATH.test(target.pathname)
}

/** Hands an allowed URL to the session's download manager. Never trusts the renderer. */
export function requestFileDownload(
  sender: { downloadURL: (url: string) => void },
  url: unknown,
  apiUrl: string,
): DownloadUrlResult {
  if (typeof url !== 'string' || !isDownloadableFileUrl(url, apiUrl)) {
    return { ok: false, error: 'url_not_allowed' }
  }
  try {
    sender.downloadURL(url)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Idempotent — safe to register more than once. */
export function registerFileDownloadIpcHandlers(): void {
  ipcMain.removeHandler('file:download-url')
  ipcMain.handle('file:download-url', (event, url: unknown) =>
    requestFileDownload(event.sender, url, getApiUrl()),
  )
}

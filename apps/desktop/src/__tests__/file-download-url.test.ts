// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A Download click on the desktop never becomes a navigation. The renderer and
 * the local API are different origins, so Chromium ignores the anchor's
 * `download` attribute and the window's guards turn the link back into the
 * viewer — the shell's own download manager is the only path that saves the
 * file, with the session's cookies (SHO-626).
 */

import { describe, expect, it, mock } from 'bun:test'

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()

mock.module('electron', () => ({
  app: {},
  BrowserWindow: class {},
  shell: { openExternal: async () => true },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel)
    },
  },
}))

mock.module('../local-server', () => ({
  getApiPort: () => 39100,
  getApiUrl: () => 'http://localhost:39100',
}))

const { isDownloadableFileUrl, registerFileDownloadIpcHandlers, requestFileDownload } = await import(
  '../file-download-ipc'
)

const API = 'http://localhost:39100'

describe('which URLs the shell may save', () => {
  it('allows a share_file download link and its legacy shape', () => {
    expect(isDownloadableFileUrl(`${API}/api/f/eyJ0eXA.abc?dl=1`, API)).toBe(true)
    expect(isDownloadableFileUrl(`${API}/f/eyJ0eXA.abc?dl=1`, API)).toBe(true)
  })

  it('allows a chat attachment and a cloud-relayed one', () => {
    expect(isDownloadableFileUrl(`${API}/api/chat-attachments/key/renders.zip?t=sig&dl=1`, API)).toBe(true)
    expect(
      isDownloadableFileUrl(`${API}/api/cloud/ws-1/conversation-files/att-1?t=sig&dl=1`, API),
    ).toBe(true)
  })

  it('allows the local read route that serves a file on this disk', () => {
    expect(isDownloadableFileUrl(`${API}/api/local-files?path=%2FUsers%2Fme%2Frenders.zip&dl=1`, API)).toBe(
      true,
    )
  })

  it('refuses another origin, another port and an unrelated API path', () => {
    expect(isDownloadableFileUrl('https://evil.example/api/f/eyJ0eXA.abc', API)).toBe(false)
    expect(isDownloadableFileUrl('http://localhost:3000/api/f/eyJ0eXA.abc', API)).toBe(false)
    expect(isDownloadableFileUrl(`${API}/api/workspaces`, API)).toBe(false)
    expect(isDownloadableFileUrl(`${API}/api/local-files-old?path=/etc/passwd`, API)).toBe(false)
    expect(isDownloadableFileUrl('not a url', API)).toBe(false)
  })
})

describe('requestFileDownload', () => {
  it('hands an allowed URL to the session download manager', () => {
    const downloadURL = mock(() => {})
    const url = `${API}/api/f/eyJ0eXA.abc?dl=1`

    expect(requestFileDownload({ downloadURL }, url, API)).toEqual({ ok: true })
    expect(downloadURL).toHaveBeenCalledWith(url)
  })

  it('saves nothing for a URL it did not allow', () => {
    const downloadURL = mock(() => {})

    expect(requestFileDownload({ downloadURL }, 'https://evil.example/api/f/tok', API)).toEqual({
      ok: false,
      error: 'url_not_allowed',
    })
    expect(requestFileDownload({ downloadURL }, 42, API)).toEqual({
      ok: false,
      error: 'url_not_allowed',
    })
    expect(downloadURL).not.toHaveBeenCalled()
  })

  it('reports a download manager that throws', () => {
    const downloadURL = mock(() => {
      throw new Error('no session')
    })

    expect(requestFileDownload({ downloadURL }, `${API}/api/f/tok`, API)).toEqual({
      ok: false,
      error: 'no session',
    })
  })
})

describe('the file:download-url channel', () => {
  it('downloads through the sender that asked, and refuses a foreign URL', () => {
    registerFileDownloadIpcHandlers()
    const handler = handlers.get('file:download-url')
    expect(handler).toBeTruthy()

    const downloadURL = mock(() => {})
    const sender = { downloadURL }

    expect(handler!({ sender }, `${API}/api/f/tok?dl=1`)).toEqual({ ok: true })
    expect(downloadURL).toHaveBeenCalledWith(`${API}/api/f/tok?dl=1`)

    expect(handler!({ sender }, 'https://evil.example/api/f/tok')).toEqual({
      ok: false,
      error: 'url_not_allowed',
    })
    expect(downloadURL).toHaveBeenCalledTimes(1)
  })
})

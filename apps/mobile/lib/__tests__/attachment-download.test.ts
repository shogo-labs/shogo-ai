// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Saving a chat file. The URL has to ask for the download (the route serves
 * pictures, video, audio and PDFs `inline` so they can be previewed), and the
 * browser has to be handed a link that names the file.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { createReactNativeMock } from '../../test/react-native-mock'

mock.module('react-native', () =>
  createReactNativeMock({
    Platform: { OS: 'web' } as never,
    Alert: { alert: () => {} } as never,
  }),
)
// The download falls back to the shared opener, which presents its in-app
// browser first (SHO-436).
mock.module('expo-web-browser', () => ({
  openBrowserAsync: async () => ({ type: 'opened' }),
}))

const { attachmentDownloadUrl, downloadAttachment } = await import('../attachment-download')

const anchors: HTMLAnchorElement[] = []
const clicked: string[] = []

beforeEach(() => {
  anchors.length = 0
  clicked.length = 0
  const createElement = document.createElement.bind(document)
  document.createElement = ((tagName: string, options?: ElementCreationOptions) => {
    const element = createElement(tagName, options)
    if (tagName.toLowerCase() === 'a') {
      const anchor = element as HTMLAnchorElement
      // jsdom would otherwise try to navigate on click.
      anchor.click = () => {
        clicked.push(anchor.href)
      }
      anchors.push(anchor)
    }
    return element
  }) as typeof document.createElement
})

afterEach(() => {
  delete (globalThis as { window?: { shogoDesktop?: unknown } }).window?.shogoDesktop
  // @ts-expect-error handing the original back
  delete document.createElement
})

describe('asking the route for a download', () => {
  test('adds the flag to a capability URL, keeping its token', () => {
    expect(attachmentDownloadUrl('https://api.test/api/conversation-files/att-1?t=sig')).toBe(
      'https://api.test/api/conversation-files/att-1?t=sig&dl=1',
    )
  })

  test('uses a query separator when the URL has none', () => {
    expect(attachmentDownloadUrl('https://api.test/api/conversation-files/att-1')).toBe(
      'https://api.test/api/conversation-files/att-1?dl=1',
    )
  })

  test('does not add the flag twice', () => {
    const once = attachmentDownloadUrl('https://api.test/api/conversation-files/att-1?t=sig')
    expect(attachmentDownloadUrl(once)).toBe(once)
  })

  test('keeps a fragment at the end, where it belongs', () => {
    expect(attachmentDownloadUrl('https://api.test/file?t=sig#page=2')).toBe('https://api.test/file?t=sig&dl=1#page=2')
  })
})

describe('handing the file to the browser', () => {
  test('clicks a link that names the file, so it is saved and not opened', async () => {
    await downloadAttachment('https://api.test/api/conversation-files/att-1?t=sig', 'EM Onboarding Guide - KM.pptx')

    expect(clicked).toHaveLength(1)
    expect(clicked[0]).toBe('https://api.test/api/conversation-files/att-1?t=sig&dl=1')
    expect(anchors[0]?.download).toBe('EM Onboarding Guide - KM.pptx')
    // Nothing is left behind in the page.
    expect(document.querySelector('a[download]')).toBe(null)
  })

  test('saves under the file name alone, not a path from elsewhere', async () => {
    await downloadAttachment('https://api.test/api/conversation-files/att-2?t=sig', 'conversations/ws-1/conv-1/report.pdf')
    expect(anchors[0]?.download).toBe('report.pdf')
  })

  test('falls back to a usable name when the file has none', async () => {
    await downloadAttachment('https://api.test/api/conversation-files/att-3?t=sig', '   ')
    expect(anchors[0]?.download).toBe('download')
  })
})

/**
 * On the desktop the anchor cannot work: the renderer and the local API are
 * different origins, so `download` is ignored and the click navigates — which
 * the shell turns back into the viewer. The shell's own download manager saves
 * the file, with the session's cookies (SHO-626).
 */
describe('handing the file to the desktop shell', () => {
  function installBridge(overrides: Record<string, unknown> = {}) {
    const downloadUrl = mock(async () => ({ ok: true }))
    ;(globalThis as { window?: { shogoDesktop?: unknown } }).window!.shogoDesktop = {
      isDesktop: true,
      platform: 'darwin',
      downloadUrl,
      ...overrides,
    }
    return downloadUrl
  }

  test('asks the shell to save it, with the download flag, and clicks no link', async () => {
    const downloadUrl = installBridge()

    await downloadAttachment('/api/f/eyJ0eXA.abc', 'renders.zip')

    expect(downloadUrl).toHaveBeenCalledTimes(1)
    expect((downloadUrl.mock.calls[0] as unknown[])[0]).toBe(
      new URL('/api/f/eyJ0eXA.abc?dl=1', window.location.origin).toString(),
    )
    expect(clicked).toHaveLength(0)
  })

  test('keeps the token it was given and asks only for the download', async () => {
    const downloadUrl = installBridge()

    await downloadAttachment('https://api.test/api/conversation-files/att-1?t=sig', 'renders.zip')

    expect((downloadUrl.mock.calls[0] as unknown[])[0]).toBe(
      'https://api.test/api/conversation-files/att-1?t=sig&dl=1',
    )
  })

  test('falls back to the link when the shell refuses the URL', async () => {
    installBridge({ downloadUrl: mock(async () => ({ ok: false, error: 'url_not_allowed' })) })

    await downloadAttachment('/api/f/eyJ0eXA.abc', 'renders.zip')

    expect(clicked).toEqual([`${window.location.origin}/api/f/eyJ0eXA.abc?dl=1`])
  })

  test('falls back to the link on web, where there is no bridge', async () => {
    await downloadAttachment('/api/f/eyJ0eXA.abc', 'renders.zip')
    expect(clicked).toHaveLength(1)
  })
})

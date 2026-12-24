// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import { describe, expect, it } from 'bun:test'
import {
  CLOUD_IMPORT_EDGE_CAP_BYTES,
  PROJECT_IMPORT_MAX_BYTES,
  assertImportSize,
  importErrorMessage,
} from '../project-import-error'

const MB = 1024 * 1024

describe('importErrorMessage', () => {
  it('explains a bodiless 413 instead of showing an empty message', () => {
    const message = importErrorMessage(413, '', 150 * MB)
    expect(message).toContain('This file is too large to upload (150.0 MB)')
    expect(message).toContain('500 MB on Pro and up, and 50 MB on Free and Basic')
  })

  it('turns Cloudflare’s HTML 413 into the same message, never HTML', () => {
    const html = '<html><head><title>413 Request Entity Too Large</title></head><body><center>cloudflare</center></body></html>'
    const message = importErrorMessage(413, html, 215 * MB)
    expect(message).not.toMatch(/<[a-z/]/i)
    expect(message).not.toContain('cloudflare')
  })

  it('says the cloud edge is the cap when the file itself is over it', () => {
    const message = importErrorMessage(413, '', 215 * MB)
    expect(message).toContain('about 200.0 MB right now')
    expect(message).toContain('desktop app')
    expect(CLOUD_IMPORT_EDGE_CAP_BYTES).toBe(200 * MB)
  })

  it('shows the route’s own plan-cap text verbatim', () => {
    const body = JSON.stringify({ error: 'Import bundle exceeds the 500 MB limit.' })
    expect(importErrorMessage(413, body, 600 * MB)).toBe('Import bundle exceeds the 500 MB limit.')
  })

  it('reads the message out of a nested error object', () => {
    const body = JSON.stringify({ error: { message: 'Import is limited to 50 MB on the Free and Basic plans.' } })
    expect(importErrorMessage(413, body)).toBe('Import is limited to 50 MB on the Free and Basic plans.')
  })

  it('reports a non-413 failure by status, never raw HTML', () => {
    expect(importErrorMessage(500, '<html>oops</html>')).toBe('Import failed (status 500)')
    expect(importErrorMessage(502, '')).toBe('Import failed (status 502)')
  })
})

describe('assertImportSize', () => {
  it('lets the Pro+ cap through', () => {
    expect(() => assertImportSize(PROJECT_IMPORT_MAX_BYTES)).not.toThrow()
  })

  it('refuses an oversized file before it is uploaded', () => {
    expect(() => assertImportSize(PROJECT_IMPORT_MAX_BYTES + 1)).toThrow(
      /This file is too large to upload \(500\.0 MB\)/,
    )
  })
})

// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Every project-import path goes through the one error mapper, and nobody
 * spends a 500 MB upload to be told the file is too big (SHO-661).
 *
 * The three paths (`importProject`, `importViaFetchSSE`, `importViaXhr`) each
 * used to throw `text || \`Import failed with status ${status}\``, which showed
 * an empty 413, raw route JSON or Cloudflare's HTML. Asserted on the source
 * because `lib/api.ts` pulls in react-native and the whole SDK; the mapper and
 * the size check have their own unit tests in `project-import-error.test.ts`.
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const source = readFileSync(join(import.meta.dir, '..', 'api.ts'), 'utf8')

function block(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker)
  if (start === -1) throw new Error(`missing ${startMarker}`)
  const end = source.indexOf(endMarker, start + startMarker.length)
  if (end === -1) throw new Error(`missing ${endMarker}`)
  return source.slice(start, end)
}

describe('project import error handling (SHO-661)', () => {
  it('has no hand-rolled import failure message left', () => {
    expect(source).not.toContain('Import failed with status')
  })

  it('maps every import failure through importErrorMessage', () => {
    const calls = source.match(/importErrorMessage\(/g) ?? []
    // The three import paths: plain fetch, SSE fetch, and the web XHR upload.
    expect(calls.length).toBe(3)
  })

  it('refuses a file over the plan cap before uploading it', () => {
    expect(block('async importProject(', 'async importProjectStream(')).toContain(
      'assertImportSize(params.file.size)',
    )
    expect(
      block('async importProjectStream(', '/** GET /api/workspaces/:id/permissions'),
    ).toContain('assertImportSize(params.file.size)')
  })
})

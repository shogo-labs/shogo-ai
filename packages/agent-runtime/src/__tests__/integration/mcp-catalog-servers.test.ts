// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Every credential-free, cloud-compatible catalog server must answer `initialize`
 * + `tools/list` (SHO-653).
 *
 * This is the test that would have caught the `fetch` entry: it pointed at
 * `mcp-fetch-node`, an HTTP demo server that never speaks MCP over stdio, while
 * the catalog advertised it as `cloudCompatible` and `preinstalled`. The old
 * smoke test only asserted the tarball existed, so it stayed green.
 *
 * Opt-in on purpose — it needs the network and installs each server into a real
 * `.mcp-packages` cache (tens of seconds each). It is not part of the unit
 * suite: `scripts/run-tests-isolated.ts` skips `__tests__/integration/`, and
 * this file also requires `MCP_CATALOG_LIVE=1`. Run it in the docker-smoke /
 * integration lane:
 *
 *   MCP_CATALOG_LIVE=1 bun test src/__tests__/integration/mcp-catalog-servers.test.ts
 *
 * Without the SHO-653 fix this fails on `fetch` with
 * `MCP error -32000: Connection closed`.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { checkCatalogEntryLive, installedInWorkspaceCache, liveCatalogEntries } from '../mcp-catalog-live'

const ENTRIES = liveCatalogEntries()

async function hasNetwork(): Promise<boolean> {
  try {
    const res = await fetch('https://registry.npmjs.org/-/ping', { signal: AbortSignal.timeout(5_000) })
    return res.ok
  } catch {
    return false
  }
}

const OPTED_IN = process.env.MCP_CATALOG_LIVE === '1'
const NETWORK = OPTED_IN ? await hasNetwork() : false
const SKIP = !OPTED_IN || !NETWORK

if (SKIP) {
  console.warn(
    `[mcp-catalog-servers] skipped: ${!OPTED_IN ? 'set MCP_CATALOG_LIVE=1' : 'no network to registry.npmjs.org'}` +
    ` (would check: ${ENTRIES.map((e) => e.id).join(', ')})`,
  )
}

// A cache shared by every entry, like a workspace's own `.mcp-packages`.
let workspace = ''

beforeAll(() => {
  if (SKIP) return
  workspace = mkdtempSync(join(tmpdir(), 'mcp-catalog-live-'))
})

afterAll(() => {
  if (workspace) rmSync(workspace, { recursive: true, force: true })
})

describe('catalog coverage', () => {
  test('the live set is the credential-free, cloud-compatible entries', () => {
    const ids = ENTRIES.map((e) => e.id)
    // Guard against a filter regression that silently checks nothing. If an
    // entry is removed from the catalog on purpose, drop it here too.
    for (const id of ['playwright', 'sqlite', 'discourse', 'airbnb']) {
      expect(ids).toContain(id)
    }
    expect(ids).not.toContain('fetch')
  })
})

describe.skipIf(SKIP)('every catalog server speaks MCP over stdio', () => {
  for (const entry of ENTRIES) {
    test(`${entry.id} (${entry.package}) initializes and lists tools from a cold cache`, async () => {
      const result = await checkCatalogEntryLive(entry, workspace)

      expect(result.error ?? '').toBe('')
      expect(result.ok).toBe(true)
      expect(result.toolCount).toBeGreaterThan(0)
      // The manager prefixes bridged tools with the server name, which is how
      // the agent sees them.
      for (const name of result.toolNames) {
        expect(name.startsWith(`mcp_${entry.id}_`)).toBe(true)
      }
      // It came from the workspace cache, not a throwaway npx install.
      expect(installedInWorkspaceCache(workspace, entry.package)).toBe(true)
    }, 300_000)
  }
})

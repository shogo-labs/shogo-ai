// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Live check for the MCP catalog (SHO-653).
 *
 * The old smoke only asserted that a tarball existed, so the `fetch` entry
 * pointed at `mcp-fetch-node` — an HTTP demo server that prints "Server is
 * running on port 8080" and never answers MCP — while the catalog advertised it
 * as `cloudCompatible` and `preinstalled`. Every `connect` ended in
 * `MCP error -32000: Connection closed`.
 *
 * This helper starts each *credential-free, cloud-compatible* catalog server
 * through the real `MCPClientManager` path (so the `.mcp-packages` install
 * fallback and the `node <entrypoint>` resolution are exercised too) and
 * requires a real `initialize` + `tools/list` answer with at least one tool.
 *
 * It needs the network and takes an npm install per server, so it is never part
 * of the unit suite: `packages/agent-runtime/scripts/run-tests-isolated.ts`
 * skips `__tests__/integration/`, and the test file additionally requires
 * `MCP_CATALOG_LIVE=1`. The docker-smoke lane
 * (`src/__tests__/docker-smoke-runner.ts`) calls this directly.
 */

import { existsSync } from 'fs'
import { join } from 'path'
import { MCPClientManager } from '../mcp-client'
import { MCP_CATALOG, builtinCapabilityRefusal, type MCPCatalogEntry } from '../mcp-catalog'

/**
 * Catalog entries this check can run unattended: cloud-compatible, no
 * credentials (a `requiredEnv` key would fail the install by design), and not a
 * capability the runtime already provides (those are refused on `connect`).
 */
export function liveCatalogEntries(): MCPCatalogEntry[] {
  return MCP_CATALOG.filter(
    (e) => e.cloudCompatible === true
      && Object.keys(e.requiredEnv ?? {}).length === 0
      && builtinCapabilityRefusal(e.id) === undefined,
  )
}

export interface LiveCatalogResult {
  ok: boolean
  id: string
  package: string
  toolCount: number
  toolNames: string[]
  /** Populated when `ok` is false — the reason the server never answered. */
  error?: string
  ms: number
}

/**
 * Start one catalog server the way a user's `connect` would and report what it
 * answered. Never throws: the caller decides what a failure means.
 */
export async function checkCatalogEntryLive(
  entry: MCPCatalogEntry,
  workspaceDir: string,
): Promise<LiveCatalogResult> {
  const started = Date.now()
  const manager = new MCPClientManager()
  manager.setWorkspaceDir(workspaceDir)
  try {
    const tools = await manager.startServer(entry.id, {
      command: 'npx',
      args: [entry.package, ...entry.defaultArgs],
    })
    const toolNames = tools.map((t) => t.name)
    if (toolNames.length === 0) {
      return { ok: false, id: entry.id, package: entry.package, toolCount: 0, toolNames, error: 'connected but listed no tools', ms: Date.now() - started }
    }
    return { ok: true, id: entry.id, package: entry.package, toolCount: toolNames.length, toolNames, ms: Date.now() - started }
  } catch (err: any) {
    return {
      ok: false,
      id: entry.id,
      package: entry.package,
      toolCount: 0,
      toolNames: [],
      error: err?.message || String(err),
      ms: Date.now() - started,
    }
  } finally {
    await manager.stopAll().catch(() => {})
  }
}

/** True when the package was installed into the workspace cache (not npx-only). */
export function installedInWorkspaceCache(workspaceDir: string, pkgName: string): boolean {
  const name = pkgName.replace(/@(latest|[\d^~>=<].*)$/, '')
  return existsSync(join(workspaceDir, '.mcp-packages', 'node_modules', name, 'package.json'))
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Docker Smoke Tests — Playwright Browser & MCP workspace install
 *
 * Validates the production runtime image end to end:
 *   1. Playwright can import playwright-core and launch system Chromium
 *   2. An MCP catalog server installs through the workspace `.mcp-packages`
 *      fallback (the image ships no pre-installed servers) and lists tools
 *
 * Run inside the Docker container:
 *   bun test src/__tests__/docker-smoke.test.ts
 *
 * Or standalone (for CI):
 *   bun run src/__tests__/docker-smoke-runner.ts
 */

import { describe, test, expect, afterAll } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { execSync } from 'child_process'

const CHROMIUM_PATH = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/usr/bin/chromium'

// This whole file validates the production Docker image — it asserts on
// /usr/bin/chromium and the runtime's own files that don't exist in dev.
// `/etc/shogo-runtime-revision` is the last layer of the runtime image (metal
// reads it to pin the guest code), so it is the in-Docker marker. It used to
// be `/app/mcp-packages`, which the image no longer ships (SHO-649).
// Skip outside Docker (or when the operator opts out via SKIP_DOCKER_SMOKE=1)
// so `bun test` in a developer workspace stays green. CI runs this with
// the Docker image mounted and the env var unset.
const RUNTIME_MARKER = '/etc/shogo-runtime-revision'
const IN_DOCKER = existsSync(RUNTIME_MARKER) && existsSync(CHROMIUM_PATH)
const SKIP_DOCKER = !IN_DOCKER || process.env.SKIP_DOCKER_SMOKE === '1'

// ---------------------------------------------------------------------------
// Playwright / Browser
// ---------------------------------------------------------------------------
describe.skipIf(SKIP_DOCKER)('Playwright browser launch', () => {
  let browser: any = null

  afterAll(async () => {
    if (browser) {
      try { await browser.close() } catch {}
    }
  })

  test('playwright-core can be imported', async () => {
    const pw = await import('playwright-core')
    expect(pw).toBeDefined()
    expect(pw.chromium).toBeDefined()
  })

  test('system Chromium binary exists', () => {
    expect(existsSync(CHROMIUM_PATH)).toBe(true)
  })

  test('Chromium binary is executable', () => {
    const output = execSync(`${CHROMIUM_PATH} --version 2>&1 || true`, {
      timeout: 10_000,
      encoding: 'utf-8',
    })
    expect(output.toLowerCase()).toMatch(/chromium/)
  })

  test('can launch headless Chromium and navigate', async () => {
    const pw = await import('playwright-core')

    browser = await pw.chromium.launch({
      headless: true,
      executablePath: CHROMIUM_PATH,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    })
    expect(browser).toBeDefined()

    const page = await browser.newPage()
    await page.goto('data:text/html,<h1>Shogo Smoke Test</h1>')

    const title = await page.evaluate(() => document.querySelector('h1')?.textContent)
    expect(title).toBe('Shogo Smoke Test')

    await page.close()
  }, 30_000)
})

// ---------------------------------------------------------------------------
// MCP: no pre-install in the image, workspace fallback install instead
// ---------------------------------------------------------------------------
// The image used to bake 12 MCP servers into /app/mcp-packages (0.9 GB of the
// image, all at `@latest`, most never connected). SHO-649 dropped that: a
// catalog `npx` config now installs into the workspace-local `.mcp-packages`
// cache on first connect (persisted with the workspace, so a cold pod pays it
// once) and `mcp-client.ts` runs it directly with `node`.
describe.skipIf(SKIP_DOCKER)('MCP workspace install fallback', () => {
  const WORKSPACE = '/app/workspace'
  // `@playwright/mcp` is the server the card names for the cold-pod check: a
  // standard stdio MCP server, in the catalog, and not a built-in capability
  // (filesystem and fetch are refused/served elsewhere). It lists its tools
  // without launching a browser, so this stays fast.
  const PKG = '@playwright/mcp@latest'

  test('the image ships no pre-installed MCP packages', async () => {
    const { getMcpPreinstallDir } = await import('../../mcp-client')
    expect(existsSync(join(getMcpPreinstallDir(), 'node_modules'))).toBe(false)
  })

  test('the fallback installs the package into the workspace cache and starts it', async () => {
    const { MCPClientManager } = await import('../../mcp-client')
    const manager = new MCPClientManager()
    manager.setWorkspaceDir(WORKSPACE)

    const config = await manager.installPackageLocally(PKG)

    expect(config.command).toBe('node')
    expect(config.args?.[0]).toContain(join(WORKSPACE, '.mcp-packages'))
    expect(existsSync(config.args![0])).toBe(true)

    const tools = await manager.startServer('playwright', config)
    expect(tools.length).toBeGreaterThan(0)
    const names = tools.map((t: { name: string }) => t.name)
    expect(names).toContain('mcp_playwright_browser_navigate')

    await manager.stopAll()
  }, 180_000)
})

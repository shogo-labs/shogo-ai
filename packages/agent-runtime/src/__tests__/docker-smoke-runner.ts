#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Standalone smoke-test runner for Docker image validation.
 *
 * Runs outside of bun:test so it can be invoked directly:
 *   bun run src/__tests__/docker-smoke-runner.ts
 *
 * Exit code 0 = all pass, 1 = any failure.
 */

import { existsSync } from 'fs'
import { join } from 'path'
import { execSync } from 'child_process'

const CHROMIUM_PATH = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/usr/bin/chromium'

let passed = 0
let failed = 0

function ok(name: string) { passed++; console.log(`  ✓ ${name}`) }
function fail(name: string, err: any) { failed++; console.error(`  ✗ ${name}: ${err?.message || err}`) }

// ---------------------------------------------------------------------------
// 1. Playwright / Browser
// ---------------------------------------------------------------------------
console.log('\n═══ Playwright Browser ═══')

try {
  const pw = await import('playwright-core')
  if (!pw?.chromium) throw new Error('chromium launcher missing')
  ok('playwright-core imports successfully')
} catch (e) { fail('playwright-core imports successfully', e) }

try {
  if (!existsSync(CHROMIUM_PATH)) throw new Error(`Not found: ${CHROMIUM_PATH}`)
  ok(`system Chromium exists at ${CHROMIUM_PATH}`)
} catch (e) { fail(`system Chromium exists at ${CHROMIUM_PATH}`, e) }

try {
  const ver = execSync(`${CHROMIUM_PATH} --version 2>&1`, { timeout: 10_000, encoding: 'utf-8' }).trim()
  if (!/chromium/i.test(ver)) throw new Error(`Unexpected version output: ${ver}`)
  ok(`Chromium version: ${ver}`)
} catch (e) { fail('Chromium --version', e) }

try {
  const pw = await import('playwright-core')
  const browser = await pw.chromium.launch({
    headless: true,
    executablePath: CHROMIUM_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  })
  const page = await browser.newPage()
  await page.goto('data:text/html,<h1>Shogo Smoke Test</h1>')
  const title = await page.evaluate(() => document.querySelector('h1')?.textContent)
  if (title !== 'Shogo Smoke Test') throw new Error(`Expected "Shogo Smoke Test", got "${title}"`)
  await page.close()
  await browser.close()
  ok('launch headless Chromium, navigate, read DOM')
} catch (e) { fail('launch headless Chromium', e) }

// ---------------------------------------------------------------------------
// 2. MCP: the image ships no pre-install — the workspace fallback must work
// ---------------------------------------------------------------------------
console.log('\n═══ MCP workspace install fallback ═══')

const { MCPClientManager, getMcpPreinstallDir } = await import('../mcp-client')

try {
  const dir = join(getMcpPreinstallDir(), 'node_modules')
  if (existsSync(dir)) throw new Error(`unexpected pre-install dir: ${dir}`)
  ok('the image ships no pre-installed MCP packages')
} catch (e) { fail('no image pre-install', e) }

let fallbackConfig: { command: string; args?: string[] } | null = null
try {
  const manager = new MCPClientManager()
  manager.setWorkspaceDir('/app/workspace')
  const started = Date.now()
  fallbackConfig = await manager.installPackageLocally('@playwright/mcp@latest')
  const ms = Date.now() - started
  if (fallbackConfig.command !== 'node') throw new Error(`expected a direct node run, got ${fallbackConfig.command}`)
  if (!fallbackConfig.args?.[0]?.includes('.mcp-packages')) throw new Error(`not the workspace cache: ${fallbackConfig.args?.[0]}`)
  ok(`installed into the workspace cache in ${ms}ms, runs as node ${fallbackConfig.args[0]}`)
} catch (e) { fail('workspace fallback install', e) }

if (fallbackConfig) {
  try {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')

    const transport = new StdioClientTransport({
      command: fallbackConfig.command,
      args: fallbackConfig.args,
      env: { ...process.env, HOME: '/app/workspace' } as Record<string, string>,
      stderr: 'pipe',
    })

    const client = new Client({ name: 'smoke-test', version: '1.0.0' }, { capabilities: {} })

    await Promise.race([
      client.connect(transport),
      new Promise((_, reject) => setTimeout(() => reject(new Error('connect timeout 30s')), 30_000)),
    ])

    const result = await Promise.race([
      client.listTools(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('listTools timeout 15s')), 15_000)),
    ])

    const toolNames = (result.tools || []).map((t: any) => t.name)
    // Raw SDK client: no `mcp_<server>_` prefix here (MCPClientManager adds it).
    if (!toolNames.includes('browser_navigate')) {
      throw new Error(`Missing tool: browser_navigate (got: ${toolNames.slice(0, 10).join(', ')})`)
    }
    ok(`MCP server connected, tools: ${toolNames.join(', ')}`)

    try { await transport.close() } catch {}
  } catch (e) { fail('MCP server starts and lists tools', e) }
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log(`\n═══ Results: ${passed} passed, ${failed} failed ═══\n`)
process.exit(failed > 0 ? 1 : 0)

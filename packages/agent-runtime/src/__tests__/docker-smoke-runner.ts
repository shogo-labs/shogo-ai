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

import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { execSync, spawn } from 'child_process'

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
// 2. Agent gateway: /health 200 is not enough, the gateway must be running
// ---------------------------------------------------------------------------
// The HTTP layer answers /health whether or not the gateway initialised, so a
// missing runtime dependency used to pass every image check while no agent turn
// could run (SHO-649: `Cannot find package 'chokidar'`).
console.log('\n═══ Agent gateway ═══')

{
  const port = 18099
  const home = mkdtempSync(join(tmpdir(), 'shogo-gw-smoke-'))
  const child = spawn('bun', ['run', '/app/packages/agent-runtime/src/server.ts'], {
    cwd: '/app/packages/agent-runtime',
    env: {
      ...process.env,
      HOME: home,
      TMPDIR: home,
      SHOGO_STANDALONE: '1',
      PORT: String(port),
      RUNTIME_AUTH_SECRET: 'gateway-smoke',
      AGENT_MODEL: 'local:qwen3-coder',
      OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
      OPENAI_API_KEY: 'not-needed',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let log = ''
  child.stdout?.on('data', (d) => { log += String(d) })
  child.stderr?.on('data', (d) => { log += String(d) })

  try {
    let health = ''
    const started = Date.now()
    const deadline = started + 180_000
    while (Date.now() < deadline) {
      try {
        health = await (await fetch(`http://127.0.0.1:${port}/health`)).text()
        if (health.includes('"running":true')) break
      } catch {}
      await new Promise((r) => setTimeout(r, 1000))
    }
    const tail = log.split('\n').filter((l) => /failed|Cannot find|gateway/i.test(l)).slice(-6).join('\n')
    if (!health.includes('"running":true')) {
      throw new Error(`gateway never reached running:true (${Date.now() - started}ms)\n${tail}`)
    }
    ok(`gateway running:true ${Date.now() - started}ms after spawn`)
    if (!log.includes('Agent gateway started')) throw new Error(`no "Agent gateway started" line\n${tail}`)
    ok('"Agent gateway started" logged')
  } catch (e) { fail('agent gateway reaches running:true', e) }
  finally {
    child.kill('SIGKILL')
    rmSync(home, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 3. MCP: the image ships no pre-install — the workspace fallback must work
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
// 4. MCP catalog: every credential-free cloud server answers MCP (SHO-653)
// ---------------------------------------------------------------------------
// The old smoke only checked that a tarball existed, so the `fetch` entry
// pointed at `mcp-fetch-node` — an HTTP demo server that prints "Server is
// running on port 8080" and never answers MCP — for months. This starts each
// credential-free, cloud-compatible entry through the real manager and requires
// `initialize` + `tools/list` to return at least one tool.
console.log('\n═══ MCP catalog servers ═══')

{
  const { checkCatalogEntryLive, installedInWorkspaceCache, liveCatalogEntries } = await import('./mcp-catalog-live')
  const entries = liveCatalogEntries()
  for (const entry of entries) {
    try {
      const result = await checkCatalogEntryLive(entry, '/app/workspace')
      if (!result.ok) throw new Error(`${result.error} (after ${result.ms}ms)`)
      if (!installedInWorkspaceCache('/app/workspace', entry.package)) {
        throw new Error(`did not install into the workspace cache: ${entry.package}`)
      }
      ok(`${entry.id}: ${result.toolCount} tools in ${result.ms}ms (${result.toolNames.slice(0, 3).join(', ')}…)`)
    } catch (e) { fail(`catalog server ${entry.id} answers initialize + tools/list`, e) }
  }
}

console.log(`\n═══ Results: ${passed} passed, ${failed} failed ═══\n`)
process.exit(failed > 0 ? 1 : 0)

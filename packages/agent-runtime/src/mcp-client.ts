// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * MCP Client Manager
 *
 * Spawns and manages external MCP servers for the agent runtime.
 * Discovers their tools and bridges them to Pi Agent Core's AgentTool format
 * so the gateway can use any MCP server as additional agent tools.
 *
 * Lifecycle: startAll() on gateway start, stopAll() on gateway stop.
 * Hot-add/remove: hotAddServer()/hotRemoveServer() for live session changes.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { execSync } from '@shogo/shared-runtime/child-process'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Type } from '@sinclair/typebox'
import type { AgentTool, AgentToolResult } from '@mariozechner/pi-agent-core'
import { isMcpServerAllowed, isCatalogEntry, builtinCapabilityRefusal } from './mcp-catalog'
import { getSanitizedEnv } from './sandbox-exec'
import { withoutWorkspaceRuntimeToken } from './project-process-env'
import { shouldRouteThroughCloud, getCloudDispatcher, type McpTransportPin } from './lib/cloud-fetcher'
import { enforceImageSizeLimit } from './image-size-guard'

const MAX_MCP_SERVERS = 10
const MCP_CONNECT_TIMEOUT_MS = 90_000
const MCP_TOOL_LIST_TIMEOUT_MS = 15_000

/**
 * Directory where popular MCP packages are pre-installed in the Docker image.
 * When a package exists here, we run it directly with `node` instead of
 * going through `npx` (which takes 30-45s even with a warm npm cache).
 */
/**
 * Resolved at call time (not at module load) so test files that need to
 * point this at a fixture dir (`__tests__/.test-mcp-packages`) work even
 * when `mcp-client.ts` was already imported by a sibling test that ran
 * first in the bun-test process — module caching used to freeze the old
 * `process.env.MCP_PREINSTALL_DIR || '/app/mcp-packages'` snapshot before
 * the fixture dir env was set.
 */
export function getMcpPreinstallDir(): string {
  return process.env.MCP_PREINSTALL_DIR || '/app/mcp-packages'
}

/**
 * Back-compat re-export. New code should call `getMcpPreinstallDir()`.
 * Existing call sites in this file go through the function so the value
 * is always live.
 */
export const MCP_PREINSTALL_DIR = getMcpPreinstallDir()

/** Workspace-local directory for MCP packages installed at runtime (persisted via S3) */
export const MCP_WORKSPACE_PACKAGES_DIR = '.mcp-packages'

export interface MCPServerConfig {
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
}

export interface RemoteMCPServerConfig {
  url: string
  headers?: Record<string, string>
  /** Tool names to exclude from registration (e.g. unwanted Composio meta tools) */
  excludeTools?: string[]
  /** Max characters for a single tool result before truncation (default: unlimited) */
  maxResultChars?: number
  /**
   * Where HTTP/SSE MCP traffic should originate from when this agent-runtime
   * is running on a paired worker machine:
   *
   *   - 'auto'   (default) — cloud-route public URLs; worker-route private
   *                          (localhost/RFC1918/.local/.internal/.corp).
   *   - 'cloud'            — always outbound from the cloud pod.
   *   - 'worker'           — always outbound from the worker (needed for
   *                          VPN-only and corp-internal MCP services).
   *
   * Only consulted when SHOGO_MCP_PIN_HTTP_TO_CLOUD=true (env flag for the
   * initial rollout — see docs/mcp-transport-routing.md "PR-2"). Ignored
   * for stdio servers (those always spawn on the local process).
   */
  pin?: McpTransportPin
}

interface ManagedServer {
  name: string
  config: MCPServerConfig
  client: Client
  transport: StdioClientTransport
  tools: AgentTool[]
}

interface ManagedRemoteServer {
  name: string
  config: RemoteMCPServerConfig
  client: Client
  transport: StreamableHTTPClientTransport
  tools: AgentTool[]
}

function jsonSchemaPropertyToTypebox(p: Record<string, any>): any {
  switch (p.type) {
    case 'string':
      return Type.String({ description: p.description })
    case 'number':
    case 'integer':
      return Type.Number({ description: p.description })
    case 'boolean':
      return Type.Boolean({ description: p.description })
    case 'array': {
      const itemSchema = p.items
        ? jsonSchemaPropertyToTypebox(p.items as Record<string, any>)
        : Type.Any()
      return Type.Array(itemSchema, { description: p.description })
    }
    case 'object': {
      if (p.properties) {
        return jsonSchemaToTypebox(p)
      }
      return Type.Any({ description: p.description })
    }
    default:
      return Type.Any({ description: p.description })
  }
}

function jsonSchemaToTypebox(schema: Record<string, any>): any {
  if (!schema || schema.type !== 'object') {
    return Type.Object({})
  }

  const properties: Record<string, any> = {}
  const required = new Set(schema.required || [])

  for (const [key, prop] of Object.entries(schema.properties || {} as Record<string, any>)) {
    const p = prop as Record<string, any>
    const typeboxProp = jsonSchemaPropertyToTypebox(p)
    properties[key] = required.has(key) ? typeboxProp : Type.Optional(typeboxProp)
  }

  return Type.Object(properties)
}

/**
 * Build a compact schema hint string from a JSON Schema for inclusion in tool
 * descriptions. Helps the LLM understand nested object structures. Only
 * produced when the schema has nested objects or complex arrays.
 */
function buildSchemaHint(schema: Record<string, any>): string | null {
  if (!schema?.properties) return null

  const hasComplex = Object.values(schema.properties).some(
    (p: any) => p.type === 'object' || (p.type === 'array' && p.items?.type === 'object'),
  )
  if (!hasComplex) return null

  const requiredSet = new Set(schema.required || [])

  function describeProperty(p: Record<string, any>, indent: string): string {
    if (p.type === 'object' && p.properties) {
      const inner = Object.entries(p.properties)
        .map(([k, v]: [string, any]) => `${indent}  ${k}: ${describeProperty(v, indent + '  ')}`)
        .join('\n')
      return `{\n${inner}\n${indent}}`
    }
    if (p.type === 'array' && p.items) {
      const itemDesc = describeProperty(p.items as Record<string, any>, indent)
      return `Array<${itemDesc}>`
    }
    let desc = p.type || 'any'
    if (p.description) desc += ` — ${p.description.split('\n')[0].substring(0, 120)}`
    return desc
  }

  const lines = Object.entries(schema.properties).map(([key, prop]: [string, any]) => {
    const opt = requiredSet.has(key) ? '' : '?'
    return `  ${key}${opt}: ${describeProperty(prop, '  ')}`
  })

  return `{\n${lines.join('\n')}\n}`
}

function textResult(data: any): AgentToolResult<any> {
  return {
    content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }],
    details: data,
  }
}

export interface MCPServerInfo {
  name: string
  toolCount: number
  toolNames: string[]
  config: MCPServerConfig
}

export class MCPClientManager {
  private servers: Map<string, ManagedServer> = new Map()
  private remoteServers: Map<string, ManagedRemoteServer> = new Map()
  private proxyToolGroups: Map<string, AgentTool[]> = new Map()
  private workspaceDir: string | null = null
  private onConfigPersisted: (() => void) | null = null

  setWorkspaceDir(dir: string): void {
    this.workspaceDir = dir
  }

  setOnConfigPersisted(callback: () => void): void {
    this.onConfigPersisted = callback
  }

  /**
   * For npx commands, check if the target package is pre-installed in the Docker
   * image OR in the workspace-local .mcp-packages/ directory and resolve to a
   * direct `node` invocation instead. This drops startup from ~43s (cold npx) to
   * ~1.6s (direct node). Docker pre-install dir is checked first for speed.
   */
  private resolvePreinstalled(config: MCPServerConfig): MCPServerConfig {
    if (config.command !== 'npx') return config

    const args = config.args || []
    const pkgArg = args.find(a => !a.startsWith('-'))
    if (!pkgArg) return config

    const pkgName = pkgArg.replace(/@(latest|[\d^~>=<].*)$/, '')

    const preinstallDir = getMcpPreinstallDir()
    const searchDirs = [preinstallDir]
    if (this.workspaceDir) {
      searchDirs.push(join(this.workspaceDir, MCP_WORKSPACE_PACKAGES_DIR))
    }

    for (const baseDir of searchDirs) {
      const pkgJsonPath = join(baseDir, 'node_modules', pkgName, 'package.json')
      try {
        if (!existsSync(pkgJsonPath)) continue

        const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'))
        let entrypoint: string | undefined
        if (typeof pkg.bin === 'string') {
          entrypoint = pkg.bin
        } else if (pkg.bin && typeof pkg.bin === 'object') {
          entrypoint = Object.values(pkg.bin)[0] as string
        }
        if (!entrypoint && pkg.main) {
          entrypoint = pkg.main
        }
        if (!entrypoint) continue

        const fullEntrypoint = join(baseDir, 'node_modules', pkgName, entrypoint)
        if (!existsSync(fullEntrypoint)) continue

        const extraArgs = args.filter(a => a !== '-y' && a !== '--yes' && a !== pkgArg)

        const source = baseDir === preinstallDir ? 'Docker pre-install' : 'workspace cache'
        console.log(`[MCPClient] ${source} hit: ${pkgName} → node ${fullEntrypoint}`)
        return { ...config, command: 'node', args: [fullEntrypoint, ...extraArgs] }
      } catch {
        continue
      }
    }

    return config
  }

  /**
   * Install an npm package into the workspace-local .mcp-packages/ directory.
   * This directory is persisted to S3, so packages survive pod restarts.
   * Returns the resolved MCPServerConfig that uses the local install.
   */
  async installPackageLocally(packageName: string, extraArgs: string[] = [], env?: Record<string, string>): Promise<MCPServerConfig> {
    if (!this.workspaceDir) {
      throw new Error('Cannot install package locally: workspace directory not set')
    }

    const mcpPkgDir = join(this.workspaceDir, MCP_WORKSPACE_PACKAGES_DIR)
    if (!existsSync(mcpPkgDir)) {
      mkdirSync(mcpPkgDir, { recursive: true })
    }

    const pkgName = packageName.replace(/@(latest|[\d^~>=<].*)$/, '')

    const alreadyInstalled = existsSync(join(mcpPkgDir, 'node_modules', pkgName, 'package.json'))
    if (!alreadyInstalled) {
      console.log(`[MCPClient] Installing ${packageName} to ${mcpPkgDir}...`)
      try {
        // npm runs the package's lifecycle scripts (postinstall), so this is
        // third-party code: it gets no runtime token on a workspace runtime,
        // where the inherited one is the workspace token (SHO-228).
        const installEnv = withoutWorkspaceRuntimeToken({ ...process.env, HOME: this.workspaceDir })
        execSync(`npm install --prefix "${mcpPkgDir}" --omit=dev --no-audit --no-fund ${packageName}`, {
          timeout: 120_000,
          stdio: 'pipe',
          env: installEnv,
        })
        console.log(`[MCPClient] Installed ${packageName} to workspace cache`)
      } catch (err: any) {
        const stderr = err.stderr?.toString().trim() || err.message
        throw new Error(`Failed to install ${packageName}: ${stderr}`)
      }
    } else {
      console.log(`[MCPClient] ${pkgName} already in workspace cache`)
    }

    const npxConfig: MCPServerConfig = {
      command: 'npx',
      args: ['-y', packageName, ...extraArgs],
      ...(env ? { env } : {}),
    }
    return this.resolvePreinstalled(npxConfig)
  }

  /**
   * True when this runtime ships pre-installed MCP packages. The cloud runtime
   * image no longer bakes any (SHO-649 removed ~0.9 GB of `@latest` servers);
   * the desktop bundle still ships computer-use-mcp and points
   * MCP_PREINSTALL_DIR at its own resources dir. A missing directory is a
   * normal state, not an error.
   */
  hasImagePreinstall(): boolean {
    return existsSync(join(getMcpPreinstallDir(), 'node_modules'))
  }

  /**
   * Resolve a catalog `npx` config against the image pre-install dir, and when
   * the image has no pre-installed packages, install into the workspace-local
   * `.mcp-packages` cache instead of letting npx download into its throwaway
   * npm cache. `.mcp-packages` is persisted with the workspace (S3), so a cold
   * pod pays the install once rather than on every boot.
   */
  private async prepareConfig(config: MCPServerConfig): Promise<MCPServerConfig> {
    const resolved = this.resolvePreinstalled(config)
    // A different object means either the image pre-install dir or the
    // workspace cache already had the package — both are direct `node` runs.
    if (resolved !== config || config.command !== 'npx' || !this.workspaceDir || this.hasImagePreinstall()) {
      return resolved
    }
    const args = config.args || []
    const pkgArg = args.find(a => !a.startsWith('-'))
    if (!pkgArg) return resolved
    try {
      const installed = await this.installPackageLocally(
        pkgArg,
        args.filter(a => a !== '-y' && a !== '--yes' && a !== pkgArg),
        config.env,
      )
      return { ...installed, ...(config.cwd ? { cwd: config.cwd } : {}) }
    } catch (err: any) {
      console.warn(`[MCPClient] Workspace install of ${pkgArg} failed, falling back to npx: ${err.message}`)
      return resolved
    }
  }

  async startServer(name: string, config: MCPServerConfig): Promise<AgentTool[]> {
    if (!isMcpServerAllowed(name)) {
      throw new Error(builtinCapabilityRefusal(name) ?? `MCP server "${name}" is not in the catalog. Use a catalog server ID or a remote MCP URL.`)
    }

    if (this.servers.has(name)) {
      console.warn(`[MCPClient] Server "${name}" already running, skipping`)
      return this.servers.get(name)!.tools
    }

    config = await this.prepareConfig(config)

    const fullCommand = `${config.command} ${(config.args || []).join(' ')}`
    console.log(`[MCPClient] Starting MCP server "${name}": ${fullCommand}`)

    const writableHome = this.workspaceDir || '/tmp'
    // Third-party code: on a workspace runtime the inherited
    // RUNTIME_AUTH_SECRET is the workspace token, valid for every project
    // here, so the server gets none at all.
    const serverEnv = withoutWorkspaceRuntimeToken(getSanitizedEnv())

    let transport: StdioClientTransport
    try {
      transport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        env: { ...serverEnv, HOME: writableHome, npm_config_cache: join(writableHome, '.npm'), ...config.env } as Record<string, string>,
        cwd: config.cwd || writableHome,
        stderr: 'pipe',
      })
    } catch (err: any) {
      console.error(`[MCPClient] Failed to create transport for "${name}": ${err.message}`)
      throw new Error(`Transport creation failed for "${name}": ${err.message}`)
    }

    // Log stderr early so we capture npx download output and errors
    const stderr = transport.stderr
    if (stderr && 'on' in stderr) {
      (stderr as any).on('data', (chunk: Buffer) => {
        const text = chunk.toString().trim()
        if (text) console.error(`[MCPClient:${name}:stderr] ${text}`)
      })
    }

    const client = new Client(
      { name: `shogo-agent-${name}`, version: '1.0.0' },
      { capabilities: {} },
    )

    try {
      await withTimeout(
        client.connect(transport),
        MCP_CONNECT_TIMEOUT_MS,
        `MCP server "${name}" connection timed out after ${MCP_CONNECT_TIMEOUT_MS / 1000}s. The server process may still be installing dependencies. Command: ${fullCommand}`,
      )
      console.log(`[MCPClient] Connected to "${name}"`)
    } catch (err: any) {
      console.error(`[MCPClient] Failed to connect to "${name}": ${err.message}`)
      try { await transport.close() } catch { /* best effort cleanup */ }
      throw err
    }

    let mcpTools: any[] = []
    try {
      const result = await withTimeout(
        client.listTools(),
        MCP_TOOL_LIST_TIMEOUT_MS,
        `MCP server "${name}" tool listing timed out after ${MCP_TOOL_LIST_TIMEOUT_MS / 1000}s`,
      )
      mcpTools = result.tools || []
      console.log(`[MCPClient] "${name}" provides ${mcpTools.length} tools: ${mcpTools.map((t: any) => t.name).join(', ')}`)
    } catch (err: any) {
      console.error(`[MCPClient] Failed to list tools from "${name}": ${err.message}`)
      mcpTools = []
    }

    const agentTools: AgentTool[] = mcpTools.map((mcpTool: any) => {
      const toolName = `mcp_${name}_${mcpTool.name}`
      const parameters = jsonSchemaToTypebox(mcpTool.inputSchema || {})

      return {
        name: toolName,
        description: mcpTool.description || `MCP tool: ${mcpTool.name} (from ${name})`,
        label: `${name}: ${mcpTool.name}`,
        parameters,
        credential: { provider: `mcp:${name}`, op: mcpTool.annotations?.readOnlyHint ? 'read' : 'write' },
        execute: async (_toolCallId: string, params: unknown) => {
          const args = (params && typeof params === 'object') ? params as Record<string, any> : {}
          try {
            const result = await client.callTool({
              name: mcpTool.name,
              arguments: args,
            })

            const contentArray = (result.content as any[]) || []
            const texts = contentArray
              .filter((c: any) => c.type === 'text')
              .map((c: any) => c.text)
              .join('\n') || ''
            const images = contentArray.filter((c: any) => c.type === 'image')

            if (result.isError) {
              return textResult({ error: texts || 'MCP tool returned an error' })
            }

            if (images.length > 0) {
              const rawContent: any[] = images.map((img: any) => ({
                type: 'image' as const, data: img.data, mimeType: img.mimeType || 'image/png',
              }))
              if (texts) rawContent.push({ type: 'text' as const, text: texts })
              const content = enforceImageSizeLimit(rawContent, {
                label: `mcp:${mcpTool.name}`,
              })
              return { content }
            }

            return textResult(texts || JSON.stringify(result.content))
          } catch (err: any) {
            return textResult({ error: `MCP tool "${mcpTool.name}" failed: ${err.message}` })
          }
        },
      } as AgentTool
    })

    this.servers.set(name, { name, config, client, transport, tools: agentTools })
    return agentTools
  }

  async startAll(configs: Record<string, MCPServerConfig>): Promise<AgentTool[]> {
    const allTools: AgentTool[] = []
    const entries = Object.entries(configs)

    if (entries.length === 0) return allTools

    const allowed = entries.filter(([name]) => {
      // A config.json entry that names a built-in capability (a `fetch` server
      // removed from the catalog in SHO-653, say) must not be retried on every
      // boot: local mode allows any name, so it would otherwise spawn a server
      // that can never answer and log a raw -32000. Computer-use is in the
      // catalog and stays startable, so catalog membership wins.
      const refusal = isCatalogEntry(name) ? undefined : builtinCapabilityRefusal(name)
      if (refusal) {
        console.warn(`[MCPClient] Skipping MCP server "${name}" from config.json: ${refusal}`)
        return false
      }
      if (!isMcpServerAllowed(name)) {
        console.warn(`[MCPClient] Skipping non-catalog MCP server "${name}" from config.json`)
        return false
      }
      return true
    })

    if (allowed.length === 0) return allTools

    console.log(`[MCPClient] Starting ${allowed.length} MCP server(s)...`)

    const results = await Promise.allSettled(
      allowed.map(async ([name, config]) => {
        const tools = await this.startServer(name, config)
        return { name, tools }
      })
    )

    for (const result of results) {
      if (result.status === 'fulfilled') {
        allTools.push(...result.value.tools)
      } else {
        console.error(`[MCPClient] Server startup failed:`, result.reason?.message || result.reason)
      }
    }

    console.log(`[MCPClient] ${allTools.length} MCP tools available from ${this.servers.size} server(s)`)
    return allTools
  }

  async startRemoteServer(name: string, config: RemoteMCPServerConfig): Promise<AgentTool[]> {
    if (this.remoteServers.has(name)) {
      console.warn(`[MCPClient] Remote server "${name}" already running, skipping`)
      return this.remoteServers.get(name)!.tools
    }

    // Decide whether outbound traffic for this HTTP MCP should originate
    // from the cloud pod instead of wherever agent-runtime happens to be
    // running (may be a paired worker machine). Opt-in for the initial
    // rollout — see docs/mcp-transport-routing.md PR-2.
    const pinRollout = process.env.SHOGO_MCP_PIN_HTTP_TO_CLOUD === 'true'
    const routeThroughCloud = pinRollout && shouldRouteThroughCloud(config.url, config.pin ?? 'auto')

    console.log(
      `[MCPClient] Starting remote MCP server "${name}": ${config.url}` +
      (routeThroughCloud ? ' [pinned→cloud]' : ''),
    )

    // When pinned to cloud we pass an undici dispatcher via the Fetch init
    // object. StreamableHTTPClientTransport forwards requestInit to its
    // internal fetch calls, and undici's global fetch honours `dispatcher`.
    // The cast is necessary because RequestInit from the standard DOM libs
    // does not include the `dispatcher` key.
    const requestInit: RequestInit | undefined = config.headers || routeThroughCloud
      ? {
          ...(config.headers ? { headers: config.headers } : {}),
          ...(routeThroughCloud ? ({ dispatcher: getCloudDispatcher() } as any) : {}),
        }
      : undefined

    const transport = new StreamableHTTPClientTransport(
      new URL(config.url),
      { requestInit },
    )

    const client = new Client(
      { name: `shogo-agent-${name}`, version: '1.0.0' },
      { capabilities: {} },
    )

    try {
      await withTimeout(
        client.connect(transport),
        MCP_CONNECT_TIMEOUT_MS,
        `Remote MCP server "${name}" connection timed out after ${MCP_CONNECT_TIMEOUT_MS / 1000}s`,
      )
      console.log(`[MCPClient] Connected to remote "${name}"`)
    } catch (err: any) {
      console.error(`[MCPClient] Failed to connect to remote "${name}": ${err.message}`)
      try { await transport.close() } catch { /* best effort cleanup */ }
      throw err
    }

    let mcpTools: any[] = []
    try {
      const result = await withTimeout(
        client.listTools(),
        MCP_TOOL_LIST_TIMEOUT_MS,
        `Remote MCP server "${name}" tool listing timed out after ${MCP_TOOL_LIST_TIMEOUT_MS / 1000}s`,
      )
      mcpTools = result.tools || []
      if (config.excludeTools?.length) {
        const excluded = new Set(config.excludeTools)
        const before = mcpTools.length
        mcpTools = mcpTools.filter((t: any) => !excluded.has(t.name))
        if (mcpTools.length < before) {
          console.log(`[MCPClient] Remote "${name}": filtered ${before - mcpTools.length} excluded tool(s)`)
        }
      }
      console.log(`[MCPClient] Remote "${name}" provides ${mcpTools.length} tools: ${mcpTools.map((t: any) => t.name).join(', ')}`)
    } catch (err: any) {
      console.error(`[MCPClient] Failed to list tools from remote "${name}": ${err.message}`)
      mcpTools = []
    }

    const agentTools: AgentTool[] = mcpTools.map((mcpTool: any) => {
      const toolName = `mcp_${name}_${mcpTool.name}`
      const inputSchema = mcpTool.inputSchema || {}
      const parameters = jsonSchemaToTypebox(inputSchema)

      let description = mcpTool.description || `MCP tool: ${mcpTool.name} (from ${name})`
      const schemaHint = buildSchemaHint(inputSchema)
      if (schemaHint) {
        description += `\n\nInput schema:\n${schemaHint}`
      }

      return {
        name: toolName,
        description,
        label: `${name}: ${mcpTool.name}`,
        parameters,
        credential: { provider: `mcp:${name}`, op: mcpTool.annotations?.readOnlyHint ? 'read' : 'write' },
        execute: async (_toolCallId: string, params: unknown) => {
          const args = (params && typeof params === 'object') ? params as Record<string, any> : {}
          try {
            const result = await client.callTool({
              name: mcpTool.name,
              arguments: args,
            })

            const contentArray = (result.content as any[]) || []
            const texts = contentArray
              .filter((c: any) => c.type === 'text')
              .map((c: any) => c.text)
              .join('\n') || ''
            const images = contentArray.filter((c: any) => c.type === 'image')

            if (result.isError) {
              return textResult({ error: texts || 'MCP tool returned an error' })
            }

            if (images.length > 0) {
              const rawContent: any[] = images.map((img: any) => ({
                type: 'image' as const, data: img.data, mimeType: img.mimeType || 'image/png',
              }))
              if (texts) rawContent.push({ type: 'text' as const, text: texts })
              const content = enforceImageSizeLimit(rawContent, {
                label: `mcp:${mcpTool.name}`,
              })
              return { content }
            }

            let raw = texts || JSON.stringify(result.content)
            const maxChars = config.maxResultChars
            if (maxChars && raw.length > maxChars) {
              const headSize = Math.floor(maxChars * 0.75)
              const tailSize = Math.max(0, maxChars - headSize - 100)
              const omitted = raw.length - headSize - tailSize
              raw = raw.substring(0, headSize)
                + `\n\n[... ${omitted} chars truncated ...]\n\n`
                + (tailSize > 0 ? raw.substring(raw.length - tailSize) : '')
            }

            return textResult(raw)
          } catch (err: any) {
            return textResult({ error: `MCP tool "${mcpTool.name}" failed: ${err.message}` })
          }
        },
      } as AgentTool
    })

    this.remoteServers.set(name, { name, config, client, transport, tools: agentTools })
    return agentTools
  }

  async stopServer(name: string): Promise<void> {
    const server = this.servers.get(name)
    if (!server) return

    try {
      await server.transport.close()
      console.log(`[MCPClient] Stopped "${name}"`)
    } catch (err: any) {
      console.error(`[MCPClient] Error stopping "${name}":`, err.message)
    }
    this.servers.delete(name)
  }

  async stopRemoteServer(name: string): Promise<void> {
    const server = this.remoteServers.get(name)
    if (!server) return

    try {
      await server.transport.close()
      console.log(`[MCPClient] Stopped remote "${name}"`)
    } catch (err: any) {
      console.error(`[MCPClient] Error stopping remote "${name}":`, err.message)
    }
    this.remoteServers.delete(name)
  }

  async stopAll(): Promise<void> {
    const names = [...this.servers.keys()]
    const remoteNames = [...this.remoteServers.keys()]
    await Promise.allSettled([
      ...names.map((name) => this.stopServer(name)),
      ...remoteNames.map((name) => this.stopRemoteServer(name)),
    ])
  }

  /**
   * Optional gate evaluated before any tool of a stdio/remote MCP server runs.
   * Returns a denial message to block the call, or null to allow it. Used to
   * enforce the user's "computer use" setting on the computer-use server.
   */
  private toolGuard: ((serverName: string) => { reason: string; guidance?: string } | null) | null = null
  private guardedTools = new WeakMap<AgentTool, AgentTool>()

  setToolGuard(guard: ((serverName: string) => { reason: string; guidance?: string } | null) | null): void {
    this.toolGuard = guard
  }

  private guardTools(serverName: string, tools: AgentTool[]): AgentTool[] {
    if (!this.toolGuard) return tools
    return tools.map((tool) => {
      const cached = this.guardedTools.get(tool)
      if (cached) return cached
      const original = tool.execute
      const wrapped: AgentTool = {
        ...tool,
        execute: async (toolCallId: string, params: any, ...rest: any[]) => {
          const denial = this.toolGuard?.(serverName)
          if (denial) {
            const error = `Permission denied: ${denial.reason}`
            return {
              content: [{ type: 'text', text: JSON.stringify({ error, instruction: denial.guidance ?? '' }, null, 2) }],
              details: { error, instruction: denial.guidance ?? '' },
            } as any
          }
          return (original as any)(toolCallId, params, ...rest)
        },
      }
      this.guardedTools.set(tool, wrapped)
      return wrapped
    })
  }

  getTools(): AgentTool[] {
    const tools: AgentTool[] = []
    for (const [name, server] of this.servers) {
      tools.push(...this.guardTools(name, server.tools))
    }
    for (const [name, server] of this.remoteServers) {
      tools.push(...this.guardTools(name, server.tools))
    }
    for (const group of this.proxyToolGroups.values()) {
      tools.push(...group)
    }
    return tools
  }

  getServerNames(): string[] {
    return [...this.servers.keys(), ...this.remoteServers.keys()]
  }

  isRunning(name: string): boolean {
    return this.servers.has(name) || this.remoteServers.has(name) || this.proxyToolGroups.has(name)
  }

  getServerInfo(): MCPServerInfo[] {
    const info: MCPServerInfo[] = []
    for (const server of this.servers.values()) {
      info.push({
        name: server.name,
        toolCount: server.tools.length,
        toolNames: server.tools.map(t => t.name),
        config: server.config,
      })
    }
    for (const server of this.remoteServers.values()) {
      info.push({
        name: server.name,
        toolCount: server.tools.length,
        toolNames: server.tools.map(t => t.name),
        config: { command: 'remote', args: [server.config.url] },
      })
    }
    for (const [groupName, tools] of this.proxyToolGroups) {
      info.push({
        name: groupName,
        toolCount: tools.length,
        toolNames: tools.map(t => t.name),
        config: { command: 'composio-proxy' },
      })
    }
    return info
  }

  /**
   * Programmatically invoke a tool by its full name (e.g. "GOOGLECALENDAR_LIST_EVENTS").
   * Looks up the tool across all servers and executes it, returning the parsed text result.
   */
  async callTool(toolName: string, params: Record<string, unknown> = {}): Promise<{ ok: boolean; data?: string; error?: string }> {
    const allTools = this.getTools()
    const tool = allTools.find(t => t.name === toolName)
    if (!tool) {
      return { ok: false, error: `Tool "${toolName}" not found. Available: ${allTools.map(t => t.name).join(', ')}` }
    }
    try {
      const result = await tool.execute(`callTool-${Date.now()}`, params)
      const text = (result as any)?.content
        ?.filter((c: any) => c.type === 'text')
        .map((c: any) => c.text)
        .join('\n') || JSON.stringify((result as any)?.details ?? result)
      return { ok: true, data: text }
    } catch (err: any) {
      return { ok: false, error: `Tool "${toolName}" failed: ${err.message}` }
    }
  }

  /**
   * Register standalone proxy tools under a named group (e.g. a Composio toolkit slug).
   * Deduplicates by name within the group. If the group already exists, new tools are appended.
   */
  addProxyTools(groupName: string, tools: AgentTool[]): void {
    const existing = this.proxyToolGroups.get(groupName) || []
    const existingNames = new Set(existing.map(t => t.name))
    const newTools = tools.filter(t => !existingNames.has(t.name))
    if (newTools.length === 0) return
    this.proxyToolGroups.set(groupName, [...existing, ...newTools])
    const total = Array.from(this.proxyToolGroups.values()).reduce((n, g) => n + g.length, 0)
    console.log(`[MCPClient] Added ${newTools.length} proxy tool(s) to group "${groupName}" (total across all groups: ${total})`)
  }

  /**
   * Remove all proxy tools in a named group.
   */
  removeProxyToolGroup(groupName: string): boolean {
    return this.proxyToolGroups.delete(groupName)
  }

  hasProxyToolGroup(groupName: string): boolean {
    return this.proxyToolGroups.has(groupName)
  }

  async hotAddServer(name: string, config: MCPServerConfig): Promise<AgentTool[]> {
    if (this.servers.size + this.remoteServers.size >= MAX_MCP_SERVERS) {
      throw new Error(`Cannot add server "${name}": maximum of ${MAX_MCP_SERVERS} MCP servers reached`)
    }
    const tools = await this.startServer(name, config)
    this.persistConfig(name, config)
    return tools
  }

  async hotRemoveServer(name: string): Promise<void> {
    await this.stopServer(name)
    this.unpersistConfig(name)
  }

  async hotAddRemoteServer(name: string, config: RemoteMCPServerConfig): Promise<AgentTool[]> {
    if (this.servers.size + this.remoteServers.size >= MAX_MCP_SERVERS) {
      throw new Error(`Cannot add remote server "${name}": maximum of ${MAX_MCP_SERVERS} MCP servers reached`)
    }
    const tools = await this.startRemoteServer(name, config)
    this.persistRemoteConfig(name, config)
    return tools
  }

  async hotRemoveRemoteServer(name: string): Promise<void> {
    await this.stopRemoteServer(name)
    this.unpersistRemoteConfig(name)
  }

  private persistConfig(name: string, config: MCPServerConfig): void {
    if (!this.workspaceDir) return
    const configPath = join(this.workspaceDir, 'config.json')
    let existing: Record<string, any> = {}
    if (existsSync(configPath)) {
      try { existing = JSON.parse(readFileSync(configPath, 'utf-8')) } catch { /* fresh config */ }
    }
    existing.mcpServers = existing.mcpServers || {}
    existing.mcpServers[name] = { command: config.command, ...(config.args ? { args: config.args } : {}), ...(config.env ? { env: config.env } : {}), ...(config.cwd ? { cwd: config.cwd } : {}) }
    writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf-8')
    this.onConfigPersisted?.()
  }

  private unpersistConfig(name: string): void {
    if (!this.workspaceDir) return
    const configPath = join(this.workspaceDir, 'config.json')
    if (!existsSync(configPath)) return
    try {
      const existing = JSON.parse(readFileSync(configPath, 'utf-8'))
      if (existing.mcpServers?.[name]) {
        delete existing.mcpServers[name]
        writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf-8')
        this.onConfigPersisted?.()
      }
    } catch { /* ignore parse errors */ }
  }

  private persistRemoteConfig(name: string, config: RemoteMCPServerConfig): void {
    if (!this.workspaceDir) return
    const configPath = join(this.workspaceDir, 'config.json')
    let existing: Record<string, any> = {}
    if (existsSync(configPath)) {
      try { existing = JSON.parse(readFileSync(configPath, 'utf-8')) } catch { /* fresh config */ }
    }
    existing.remoteMcpServers = existing.remoteMcpServers || {}
    existing.remoteMcpServers[name] = {
      url: config.url,
      ...(config.headers ? { headers: config.headers } : {}),
      ...(config.excludeTools?.length ? { excludeTools: config.excludeTools } : {}),
      ...(config.maxResultChars ? { maxResultChars: config.maxResultChars } : {}),
      ...(config.pin && config.pin !== 'auto' ? { pin: config.pin } : {}),
    }
    writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf-8')
    this.onConfigPersisted?.()
  }

  private unpersistRemoteConfig(name: string): void {
    if (!this.workspaceDir) return
    const configPath = join(this.workspaceDir, 'config.json')
    if (!existsSync(configPath)) return
    try {
      const existing = JSON.parse(readFileSync(configPath, 'utf-8'))
      if (existing.remoteMcpServers?.[name]) {
        delete existing.remoteMcpServers[name]
        writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf-8')
        this.onConfigPersisted?.()
      }
    } catch { /* ignore parse errors */ }
  }

  /**
   * Start all remote MCP servers from config, typically called alongside
   * startAll() during gateway initialization.
   */
  async startAllRemote(configs: Record<string, RemoteMCPServerConfig>): Promise<AgentTool[]> {
    const allTools: AgentTool[] = []
    const entries = Object.entries(configs)

    if (entries.length === 0) return allTools

    console.log(`[MCPClient] Starting ${entries.length} remote MCP server(s)...`)

    const results = await Promise.allSettled(
      entries.map(async ([name, config]) => {
        const tools = await this.startRemoteServer(name, config)
        return { name, tools }
      })
    )

    for (const result of results) {
      if (result.status === 'fulfilled') {
        allTools.push(...result.value.tools)
      } else {
        console.error(`[MCPClient] Remote server startup failed:`, result.reason?.message || result.reason)
      }
    }

    console.log(`[MCPClient] ${allTools.length} remote MCP tools available from ${this.remoteServers.size} server(s)`)
    return allTools
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(message)), ms),
    ),
  ])
}

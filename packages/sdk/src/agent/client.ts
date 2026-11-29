// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import type {
  AgentClientConfig,
  AgentExportBundle,
  AgentImportResult,
  AgentHistoryResult,
  AgentPlanSummary,
  AgentStatus,
  ChatMessage,
  ChatOptions,
  FileNode,
  SearchResult,
  VisualMode,
  WorkspaceBundle,
} from './types.js'

/** Per-request bodies set Content-Type; shared headers must not force a single type (e.g. multipart). */
/** Live workspace event streamed from /agent/canvas/stream. */
export type WorkspaceEvent =
  | { type: 'init' }
  | { type: 'reload' }
  | { type: 'file.changed'; path: string; mtime: number; source?: 'agent' | 'ide' | 'fs' }
  | { type: 'file.deleted'; path: string; source?: 'agent' | 'ide' | 'fs' }

/** Connection health of a live stream, reported as it opens and breaks. */
export type StreamStatus = 'open' | 'down'

/**
 * Result of a conditional `readFileIfChanged`: either the server confirmed
 * nothing changed (no body was transferred) or it returned the new content
 * together with the ETag to send next time.
 */
export type ConditionalReadResult =
  | { notModified: true; etag: string | null }
  | { notModified: false; content: string; etag: string | null }

function withoutContentType(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'content-type') continue
    out[key] = value
  }
  return out
}

/**
 * Client for communicating with a Shogo agent runtime.
 *
 * Defaults to relative URLs so apps served from the same pod
 * can call agent APIs without configuration.
 *
 * @example
 * ```typescript
 * import { AgentClient } from '@shogo-ai/sdk/agent'
 *
 * const agent = new AgentClient()
 * const status = await agent.getStatus()
 * ```
 */
export class AgentClient {
  private baseUrl: string
  /** Auth / context headers only — never `Content-Type` (set per request from the body). */
  private ambientHeaders: Record<string, string>
  private doFetch: typeof fetch
  private workspaceScope: 'workspace' | 'project'

  constructor(config?: AgentClientConfig) {
    this.baseUrl = config?.baseUrl?.replace(/\/$/, '') ?? ''
    this.ambientHeaders = withoutContentType(config?.headers ?? {})
    this.doFetch = config?.fetch ?? globalThis.fetch.bind(globalThis)
    this.workspaceScope = config?.workspaceScope ?? 'workspace'
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`
  }

  /** `url()` for the scoped workspace file routes — see `AgentClientConfig.workspaceScope`. */
  private fsUrl(path: string): string {
    if (this.workspaceScope !== 'project') return this.url(path)
    return this.url(`${path}${path.includes('?') ? '&' : '?'}scope=project`)
  }

  /** Encode each segment of a relative path individually so slashes are preserved. */
  private encodePath(relativePath: string): string {
    return relativePath.split('/').map(encodeURIComponent).join('/')
  }

  private async fetchJson<T>(path: string, init?: RequestInit, opts?: { scoped?: boolean }): Promise<T> {
    const res = await this.doFetch(opts?.scoped ? this.fsUrl(path) : this.url(path), {
      ...init,
      headers: { ...this.ambientHeaders, ...init?.headers },
    })
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText)
      throw new Error(`Agent API ${res.status}: ${text}`)
    }
    return res.json() as Promise<T>
  }

  // ---------------------------------------------------------------------------
  // Status
  // ---------------------------------------------------------------------------

  async getStatus(): Promise<AgentStatus> {
    return this.fetchJson<AgentStatus>('/agent/status')
  }

  // ---------------------------------------------------------------------------
  // Chat
  // ---------------------------------------------------------------------------

  /**
   * Send a chat message and receive an SSE stream.
   * Returns the raw Response so callers can consume the stream
   * using the AI SDK, ReadableStream, or line-by-line parsing.
   */
  async chat(
    messages: Array<{ role: string; content?: string; parts?: Array<{ type: string; text?: string }> }>,
    options?: ChatOptions,
  ): Promise<Response> {
    const body: Record<string, unknown> = { messages }
    if (options?.sessionId) body.sessionId = options.sessionId
    if (options?.agentMode) body.agentMode = options.agentMode
    if (options?.userId) body.userId = options.userId
    if (options?.timezone) body.timezone = options.timezone

    const res = await this.doFetch(this.url('/agent/chat'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.ambientHeaders },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText)
      throw new Error(`Agent chat ${res.status}: ${text}`)
    }
    return res
  }

  async getChatHistory(sessionId?: string): Promise<ChatMessage[]> {
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
    return this.fetchJson<ChatMessage[]>(`/agent/chat/history${qs}`)
  }

  // ---------------------------------------------------------------------------
  // Workspace event stream
  // ---------------------------------------------------------------------------

  /**
   * Subscribe to live workspace events (file.changed / file.deleted / reload)
   * emitted by `/agent/canvas/stream`. Parses event JSON, filters/types it,
   * and transparently reconnects with exponential backoff on error. Use this
   * for IDE-style "agent is editing my file" UX.
   *
   * @returns A disposer — call it to close the stream. Idempotent.
   */
  subscribeToWorkspace(
    onEvent: (event: WorkspaceEvent) => void,
    opts: {
      onError?: (err: unknown) => void
      includeReload?: boolean
      /** Called with `'open'` when the stream connects (and on every
       *  reconnect) and `'down'` when it breaks. Lets a caller decide whether
       *  a fallback poll is needed instead of polling blindly. */
      onStatus?: (status: StreamStatus) => void
    } = {},
  ): () => void {
    let es: EventSource | null = null
    let closed = false
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let backoffMs = 1000
    const BACKOFF_CAP = 8000

    const open = () => {
      if (closed) return
      const url = this.fsUrl('/agent/canvas/stream')
      es = new EventSource(url, { withCredentials: true })
      es.onopen = () => {
        backoffMs = 1000 // a healthy connection restarts the backoff ladder
        try { opts.onStatus?.('open') } catch (e) { opts.onError?.(e) }
      }
      es.onmessage = (ev) => {
        let parsed: unknown
        try { parsed = JSON.parse(ev.data) } catch { return }
        if (!parsed || typeof parsed !== 'object') return
        const evt = parsed as WorkspaceEvent
        if (evt.type === 'reload' && !opts.includeReload) return
        backoffMs = 1000 // success = reset backoff
        try { onEvent(evt) } catch (e) { opts.onError?.(e) }
      }
      es.onerror = (e) => {
        opts.onError?.(e)
        try { opts.onStatus?.('down') } catch (err) { opts.onError?.(err) }
        try { es?.close() } catch {}
        es = null
        if (closed) return
        reconnectTimer = setTimeout(open, backoffMs)
        backoffMs = Math.min(BACKOFF_CAP, backoffMs * 2)
      }
    }
    open()

    return () => {
      closed = true
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      try { es?.close() } catch {}
      es = null
    }
  }

  // ---------------------------------------------------------------------------
  // Workspace Files
  // ---------------------------------------------------------------------------

  /**
   * Fetch the workspace file tree.
   *
   * Without `path`, returns the tree from the workspace root. Heavy
   * directories (`node_modules`, `dist`, `.next`, …) come back as
   * `{ type: 'directory', lazy: true }` entries with no children — call this
   * again with the entry's `path` to load that subtree on demand.
   */
  async getWorkspaceTree(path?: string): Promise<FileNode[]> {
    const qs = path ? `?path=${encodeURIComponent(path)}` : ''
    const data = await this.fetchJson<{ tree: FileNode[] }>(`/agent/workspace/tree${qs}`, undefined, { scoped: true })
    return data.tree ?? []
  }

  /**
   * Full workspace snapshot for project export (K8s / server-side).
   * Paths are relative to workspace root; values are base64-encoded file bytes.
   */
  async getWorkspaceBundle(): Promise<WorkspaceBundle> {
    return this.fetchJson<WorkspaceBundle>('/agent/workspace/bundle', undefined, { scoped: true })
  }

  async readFile(path: string): Promise<string> {
    const res = await this.doFetch(this.fsUrl(`/agent/workspace/files/${this.encodePath(path)}`), {
      headers: this.ambientHeaders,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText)
      throw new Error(`Agent readFile ${res.status}: ${text}`)
    }
    const data = (await res.json()) as {
      content?: string
      contentBase64?: string
      encoding?: 'utf-8' | 'base64'
    }
    // The runtime serves binary files (mp4, zip, sqlite, …) as
    // `{ contentBase64, encoding: 'base64' }` to avoid silently corrupting
    // them through utf-8 round-tripping. `readFile()` is the text-only
    // entry point; callers asking for binary content must switch to
    // `readFileBlob()` (or `readFileBytes()`) instead.
    if (data.encoding === 'base64' || typeof data.contentBase64 === 'string') {
      throw new Error(
        `Agent readFile: '${path}' is a binary file — use readFileBlob() or readFileBytes() instead`,
      )
    }
    return data.content ?? ''
  }

  /**
   * Conditional text read: send the ETag you last saw and get
   * `{ notModified: true }` with no body when the file is unchanged, instead
   * of downloading it again. Anything else returns the content plus the ETag
   * to send next time.
   *
   * The runtime answers with a bodiless `304`; the IDE's active-file refresh
   * uses this so a quiet file costs one stat, not a full read.
   */
  async readFileIfChanged(
    path: string,
    etag?: string | null,
  ): Promise<ConditionalReadResult> {
    const headers: Record<string, string> = { ...this.ambientHeaders }
    if (etag) headers['If-None-Match'] = etag
    const res = await this.doFetch(this.fsUrl(`/agent/workspace/files/${this.encodePath(path)}`), {
      headers,
    })
    const nextEtag = res.headers.get('etag')
    if (res.status === 304) {
      return { notModified: true, etag: nextEtag ?? etag ?? null }
    }
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText)
      throw new Error(`Agent readFileIfChanged ${res.status}: ${text}`)
    }
    const data = (await res.json()) as {
      content?: string
      contentBase64?: string
      encoding?: 'utf-8' | 'base64'
    }
    if (data.encoding === 'base64' || typeof data.contentBase64 === 'string') {
      throw new Error(
        `Agent readFileIfChanged: '${path}' is a binary file — use readFileBlob() or readFileBytes() instead`,
      )
    }
    return { notModified: false, content: data.content ?? '', etag: nextEtag }
  }

  /** Fetch a workspace file's raw bytes. Works for both text and binary
   *  paths and never round-trips through utf-8, so it's the safe call
   *  to use from any code that might encounter non-text content. */
  async readFileBytes(path: string): Promise<Uint8Array> {
    const blob = await this.readFileBlob(path)
    return new Uint8Array(await blob.arrayBuffer())
  }

  /** Write a text file (utf-8 string). For binary files (mp4, zip, …)
   *  use `writeFileBytes()` instead — the runtime refuses utf-8 string
   *  writes against binary extensions to avoid corruption. */
  async writeFile(path: string, content: string): Promise<void> {
    await this.fetchJson(`/agent/workspace/files/${this.encodePath(path)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    }, { scoped: true })
  }

  /** Write raw bytes to a workspace file. Wire format is base64 over
   *  JSON; the agent-runtime decodes server-side and writes the original
   *  bytes verbatim. Use this for any non-text content. */
  async writeFileBytes(path: string, bytes: Uint8Array | ArrayBuffer): Promise<void> {
    const buf =
      bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
    let binary = ''
    for (let i = 0; i < buf.length; i++) {
      binary += String.fromCharCode(buf[i])
    }
    const contentBase64 =
      typeof btoa === 'function'
        ? btoa(binary)
        : Buffer.from(buf).toString('base64')
    await this.fetchJson(`/agent/workspace/files/${this.encodePath(path)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentBase64 }),
    }, { scoped: true })
  }

  /**
   * Stream a `File`/`Blob`'s bytes to a workspace path.
   *
   * The runtime reads a non-JSON `content-type` as a raw write and pipes the
   * body to disk, so a large drop never becomes a 33%-larger base64 string
   * plus a decoded copy in memory (SHO-627). `writeFileBytes` stays the call
   * for small in-memory buffers.
   *
   * The body goes up as `application/octet-stream` whatever the file's own
   * type says: this method always means "these bytes are the file", while a
   * JSON content-type means "this body is the `{content|contentBase64}`
   * envelope". Sending `application/json` for a dropped `data.json` made the
   * route parse the file as that envelope and answer 400.
   */
  async uploadWorkspaceFile(path: string, file: Blob): Promise<void> {
    const res = await this.doFetch(this.fsUrl(`/agent/workspace/files/${this.encodePath(path)}`), {
      method: 'PUT',
      headers: {
        ...this.ambientHeaders,
        'Content-Type': 'application/octet-stream',
      },
      body: file,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText)
      throw new Error(`Agent upload ${res.status}: ${text}`)
    }
  }

  /**
   * Delete a workspace file. Pass `{ recursive: true }` to delete a
   * directory and everything under it; without it the runtime refuses
   * directories.
   */
  async deleteFile(path: string, opts?: { recursive?: boolean }): Promise<void> {
    const qs = opts?.recursive ? '?recursive=true' : ''
    await this.fetchJson(`/agent/workspace/files/${this.encodePath(path)}${qs}`, {
      method: 'DELETE',
    }, { scoped: true })
  }

  /**
   * Rename or move a file or directory with the filesystem's native rename
   * (atomic, binary-safe, handles folders and case-only renames).
   */
  async renameWorkspacePath(from: string, to: string): Promise<void> {
    await this.fetchJson('/agent/workspace/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to }),
    }, { scoped: true })
  }

  /** Every file path in the workspace (⌘P index), including not-yet-loaded folders. */
  async listWorkspaceFiles(limit?: number): Promise<{ files: string[]; truncated: boolean }> {
    return this.fetchJson(
      `/agent/workspace/file-list${limit ? `?limit=${limit}` : ''}`,
      undefined,
      { scoped: true },
    )
  }

  /** Copy a file or folder (binary-safe, recursive). Rejects on name collision. */
  async copyWorkspacePath(from: string, to: string): Promise<void> {
    await this.fetchJson('/agent/workspace/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to }),
    }, { scoped: true })
  }

  /**
   * Line-level full-text search run next to the files (ripgrep when
   * available). Throws `Agent API 404/405` on runtimes that predate the route.
   */
  async grepWorkspace(req: {
    query: string
    regex?: boolean
    caseSensitive?: boolean
    include?: string
    exclude?: string
    limit?: number
  }): Promise<{
    results: Array<{ path: string; matches: Array<{ line: number; col: number; preview: string }> }>
    truncated: boolean
    engine?: string
  }> {
    return this.fetchJson('/agent/workspace/grep', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    }, { scoped: true })
  }

  async searchFiles(
    query: string,
    options?: { limit?: number; pathFilter?: string },
  ): Promise<SearchResult[]> {
    const body: Record<string, unknown> = { query }
    if (options?.limit != null) body.limit = options.limit
    if (options?.pathFilter != null) body.path_filter = options.pathFilter
    const data = await this.fetchJson<{ results: SearchResult[] }>('/agent/workspace/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return data.results ?? []
  }

  /** Allowed workspace root files (AGENTS.md, SOUL.md, …). */
  async readWorkspaceConfigFile(filename: string): Promise<string> {
    const data = await this.fetchJson<{ content: string }>(`/agent/files/${encodeURIComponent(filename)}`)
    return data.content ?? ''
  }

  async writeWorkspaceConfigFile(filename: string, content: string): Promise<void> {
    await this.fetchJson(`/agent/files/${encodeURIComponent(filename)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    })
  }

  async mkdirWorkspace(relativePath: string): Promise<void> {
    await this.fetchJson('/agent/workspace/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: relativePath }),
    }, { scoped: true })
  }

  // ---------------------------------------------------------------------------
  // Plans (.shogo/plans/*.plan.md)
  // ---------------------------------------------------------------------------

  async listPlans(): Promise<AgentPlanSummary[]> {
    const data = await this.fetchJson<{ plans: AgentPlanSummary[] }>('/agent/plans')
    return data.plans ?? []
  }

  async searchHistory(
    query: string,
    options: { kind?: 'chat' | 'plan' | 'all'; limit?: number; exclude?: string } = {},
  ): Promise<AgentHistoryResult[]> {
    const params = new URLSearchParams({ q: query })
    if (options.kind) params.set('kind', options.kind)
    if (options.limit != null) params.set('limit', String(options.limit))
    if (options.exclude) params.set('exclude', options.exclude)
    const data = await this.fetchJson<{ results?: AgentHistoryResult[] }>(`/agent/history/search?${params}`)
    return data.results ?? []
  }

  async getPlan(filename: string): Promise<{ filename: string; content: string; summary?: string }> {
    return this.fetchJson(`/agent/plans/${encodeURIComponent(filename)}`)
  }

  async deletePlan(filename: string): Promise<void> {
    await this.fetchJson(`/agent/plans/${encodeURIComponent(filename)}`, { method: 'DELETE' })
  }

  /** Generate (or regenerate) a stakeholder summary for an existing plan
   *  and persist it inside the plan's .plan.md file. */
  async summarizePlan(filename: string): Promise<{ summary: string }> {
    return this.fetchJson(`/agent/plans/${encodeURIComponent(filename)}/summarize`, {
      method: 'POST',
    })
  }

  async uploadWorkspaceFiles(formData: FormData): Promise<{ uploaded: string[]; count: number }> {
    const res = await this.doFetch(this.url('/agent/workspace/upload'), {
      method: 'POST',
      headers: this.ambientHeaders,
      body: formData,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText)
      throw new Error(`Agent upload ${res.status}: ${text}`)
    }
    const data = (await res.json()) as { uploaded?: string[]; count?: number }
    return { uploaded: data.uploaded ?? [], count: data.count ?? 0 }
  }

  /** Absolute URL for browser download / native WebView (GET returns raw bytes). */
  workspaceFileDownloadUrl(relativePath: string): string {
    return this.fsUrl(`/agent/workspace/download/${this.encodePath(relativePath)}`)
  }

  /**
   * Fetch a workspace file as a raw Blob — used for images, PDFs, and other
   * binaries the text-only `readFile` can't represent. Goes through the same
   * authed fetch wrapper as every other SDK call, so auth headers / cookies
   * travel with the request automatically.
   */
  async readFileBlob(relativePath: string): Promise<Blob> {
    const res = await this.doFetch(
      this.fsUrl(`/agent/workspace/download/${this.encodePath(relativePath)}`),
      { headers: this.ambientHeaders },
    )
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText)
      throw new Error(`Agent readFileBlob ${res.status}: ${text}`)
    }
    return res.blob()
  }

  async exportAgentBundle(): Promise<AgentExportBundle> {
    return this.fetchJson<AgentExportBundle>('/agent/export')
  }

  async importAgentBundle(bundle: AgentExportBundle | Record<string, unknown>): Promise<AgentImportResult> {
    return this.fetchJson<AgentImportResult>('/agent/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bundle),
    })
  }

  // ---------------------------------------------------------------------------
  // Mode
  // ---------------------------------------------------------------------------

  async getMode(): Promise<VisualMode> {
    const res = await this.fetchJson<{ mode: VisualMode }>('/agent/mode')
    return res.mode
  }

  async setMode(mode: VisualMode): Promise<void> {
    await this.fetchJson('/agent/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    })
  }

  // ---------------------------------------------------------------------------
  // Control
  // ---------------------------------------------------------------------------

  async triggerHeartbeat(): Promise<void> {
    await this.fetchJson('/agent/heartbeat/trigger', { method: 'POST' })
  }

  async stop(): Promise<void> {
    await this.fetchJson('/agent/stop', { method: 'POST' })
  }

  async resetSession(): Promise<void> {
    await this.fetchJson('/agent/session/reset', { method: 'POST' })
  }

  async updateConfig(config: Record<string, unknown>): Promise<void> {
    await this.fetchJson('/agent/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    })
  }
}

let defaultClient: AgentClient | null = null

/**
 * Get or create a singleton AgentClient with default (relative URL) configuration.
 */
export function getAgentClient(config?: AgentClientConfig): AgentClient {
  if (!defaultClient || config) {
    defaultClient = new AgentClient(config)
  }
  return defaultClient
}

/**
 * WorkspaceService backed by the @shogo-ai/sdk AgentClient.
 *
 * The IDE was originally written against a direct HTTP client (agentFs.ts in
 * the canvas prototype). In the mobile/web app we reach the per-project agent
 * runtime via the SDK instead — this module is the thin adapter.
 *
 * Things the SDK doesn't natively do that we emulate here:
 *  - rename  → readFile + writeFile + deleteFile
 *  - search  → client-side tree walk + regex (SDK's searchFiles is RAG,
 *              which doesn't return line:col coordinates the IDE expects)
 */

import { AgentClient, type FileNode, type WorkspaceEvent } from '@shogo-ai/sdk/agent'
import { isBinaryFilePath } from '@shogo-ai/sdk/file-types'
import { sortTree } from './tree-sort'
import { buildPathFilter } from './glob'
import { LANG_BY_EXT, extOf, languageFor } from './language'
import type {
  SearchOptions,
  SearchResponse,
  WorkspaceFsEvent,
  WorkspaceService,
  WorkspaceSubscribeOptions,
  WsFile,
  WsNode,
} from './types'

const TEXT_EXTS = new Set(
  Object.keys(LANG_BY_EXT).concat(['.txt', '.log', '.gitignore', '.editorconfig']),
)

function isTextLikely(path: string): boolean {
  if (isBinaryFilePath(path)) return false
  const ext = extOf(path)
  if (TEXT_EXTS.has(ext)) return true
  const name = (path.split('/').pop() ?? '').toLowerCase()
  return /^(dockerfile|makefile|readme|license|changelog)/i.test(name) || /^\.env(\.|$)/.test(name)
}

function toWsNode(fn: FileNode): WsNode {
  if (fn.type !== 'directory') {
    return {
      name: fn.name,
      path: fn.path,
      kind: 'file',
      language: languageFor(fn.path),
      ...(fn.ignored ? { ignored: true } : {}),
    }
  }
  const dir: WsNode = { name: fn.name, path: fn.path, kind: 'dir', ...(fn.ignored ? { ignored: true } : {}) }
  // Heavy dirs come back as `lazy: true` with no children — the IDE will
  // fetch them on expand via `sdkFs.listTree(path)`. Don't set `children`
  // here so the tree UI can distinguish "lazy, not yet loaded" from
  // "loaded but empty".
  if (fn.lazy) dir.lazy = true
  else dir.children = fn.children?.map(toWsNode) ?? []
  return dir
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>


function sleep(ms: number) { return new Promise<void>((r) => setTimeout(r, ms)) }

function is429(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /\b429\b/.test(msg) || /rate[_\s-]?limit/i.test(msg)
}

/**
 * Retry on 429 with exponential backoff + jitter. Caps at ~2.6s total wait
 * so a genuinely slow endpoint still fails fast, but a transient rate-limit
 * (e.g. while bursting reads from the file tree) self-heals without the user
 * seeing an error.
 */
async function retry429<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  let lastErr: unknown
  for (let i = 0; i < attempts; i++) {
    try { return await fn() } catch (err) {
      lastErr = err
      if (!is429(err) || i === attempts - 1) throw err
      const base = 250 * Math.pow(2, i) // 250, 500, 1000
      await sleep(base + Math.random() * 200)
    }
  }
  throw lastErr ?? new Error('retry429: exhausted')
}

/** Beyond this Monaco becomes unusable and can freeze the tab. */
const MAX_EDITABLE_CHARS = 8_000_000

export class SdkFs implements WorkspaceService {
  readonly id = 'agent'
  readonly label: string
  private client: AgentClient
  private readInFlight = new Map<string, Promise<WsFile>>()
  /** Last ETag seen per path, so a re-read can be a 304 instead of a download. */
  private etags = new Map<string, string>()

  constructor(agentUrl: string, label = 'agent-workspace', fetchImpl?: FetchLike) {
    this.label = label
    this.client = new AgentClient({
      baseUrl: agentUrl,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      // The IDE shows the project, not the runtime's merged root: tree,
      // editor paths, Source Control and live events all share the project's
      // path space. See `AgentClientConfig.workspaceScope`.
      workspaceScope: 'project',
    })
  }

  /**
   * Fetch a binary asset (images, pdfs, etc.) as a blob: URL via the SDK so
   * auth headers / agent-proxy cookie travel with the request. The returned
   * URL is owned by the caller and must be revoked on cleanup.
   */
  async readFileUrl(path: string): Promise<string> {
    const blob = await retry429(() => this.client.readFileBlob(path))
    return URL.createObjectURL(blob)
  }

  /**
   * Without `path`, fetches the top-level workspace tree. With `path`, fetches
   * just that subtree — used to lazy-load `node_modules`/`dist`/etc. when the
   * user expands them in the FileTree.
   */
  async listTree(path?: string): Promise<WsNode[]> {
    const tree = await retry429(() => this.client.getWorkspaceTree(path))
    // The runtime sorts, but an older runtime returns raw readdir order.
    return sortTree(tree.map(toWsNode))
  }

  async readFile(path: string): Promise<WsFile> {
    if (isBinaryFilePath(path)) {
      throw new Error(`Binary file cannot be opened as text: ${path}`)
    }
    const existing = this.readInFlight.get(path)
    if (existing) return existing
    const p = (async () => {
      try {
        const content = await retry429(() => this.client.readFile(path))
        if (content.length > MAX_EDITABLE_CHARS) {
          throw new Error(
            `File is too large to open in the editor (${(content.length / 1048576).toFixed(1)} MB). Use the terminal to inspect it.`,
          )
        }
        return {
          path,
          name: path.split('/').pop() ?? path,
          language: languageFor(path),
          size: new Blob([content]).size,
          mtime: Date.now(),
          content,
        }
      } finally {
        this.readInFlight.delete(path)
      }
    })()
    this.readInFlight.set(path, p)
    return p
  }

  subscribe(onEvent: (event: WorkspaceFsEvent) => void, opts?: WorkspaceSubscribeOptions): () => void {
    return this.client.subscribeToWorkspace(
      (evt: WorkspaceEvent) => {
        if (evt.type === 'file.changed' || evt.type === 'file.deleted') {
          onEvent(evt)
        }
      },
      opts?.onStatus ? { onStatus: opts.onStatus } : {},
    )
  }

  /**
   * Conditional re-read: send the ETag this path had on its last read and let
   * the runtime answer 304 when nothing changed. `null` = unchanged, so the
   * caller can stop polling a quiet file for the price of one stat.
   */
  async readFileIfChanged(path: string): Promise<WsFile | null> {
    if (isBinaryFilePath(path)) {
      throw new Error(`Binary file cannot be opened as text: ${path}`)
    }
    const etag = this.etags.get(path)
    const result = await retry429(() => this.client.readFileIfChanged(path, etag))
    if (result.notModified) return null
    if (result.etag) this.etags.set(path, result.etag)
    if (result.content.length > MAX_EDITABLE_CHARS) {
      throw new Error(
        `File is too large to open in the editor (${(result.content.length / 1048576).toFixed(1)} MB). Use the terminal to inspect it.`,
      )
    }
    return {
      path,
      name: path.split('/').pop() ?? path,
      language: languageFor(path),
      size: new Blob([result.content]).size,
      mtime: Date.now(),
      content: result.content,
    }
  }

  async writeFile(path: string, content: string) {
    if (isBinaryFilePath(path)) {
      throw new Error(`Binary file cannot be written as UTF-8 text: ${path}`)
    }
    await retry429(() => this.client.writeFile(path, content))
    // Our own write invalidates the cached validator — the next conditional
    // read must not be answered with a 304 for the content we just replaced.
    this.etags.delete(path)
    return { mtime: Date.now(), size: new Blob([content]).size }
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<void> {
    await retry429(() => this.client.writeFileBytes(path, bytes))
    this.etags.delete(path)
  }

  /**
   * Stream a dropped file to the runtime instead of base64-encoding it through
   * JSON — the only way a drop larger than the old 25 MB cap can land (SHO-627).
   */
  async uploadFile(path: string, file: Blob): Promise<void> {
    await retry429(() => this.client.uploadWorkspaceFile(path, file))
    this.etags.delete(path)
  }

  async mkdir(path: string): Promise<void> {
    await this.client.mkdirWorkspace(path)
  }

  /** Removes a file or (recursively) a folder. */
  async remove(path: string): Promise<void> {
    await this.client.deleteFile(path, { recursive: true })
    this.etags.delete(path)
  }

  async listFiles(): Promise<string[]> {
    const res = await this.client.listWorkspaceFiles()
    return res.files
  }

  /** Native rename/move — works for folders, binaries, and case-only renames. */
  async copy(from: string, to: string): Promise<void> {
    await this.client.copyWorkspacePath(from, to)
  }

  async rename(from: string, to: string): Promise<void> {
    await this.client.renameWorkspacePath(from, to)
  }

  /**
   * Project-wide text search. Walks the tree, reads each candidate file, and
   * runs a regex. Hard caps for safety. Swap for a server-side endpoint when
   * /agent/workspace/search gains line-level matching.
   */
  async search(query: string, opts: SearchOptions = {}): Promise<SearchResponse> {
    if (!query) return { results: [], truncated: false }
    // Prefer the server-side engine (ripgrep): no per-file HTTP round-trips,
    // no 600-file cap. Older runtimes answer 404/405 → use the client walker.
    try {
      const res = await this.client.grepWorkspace({
        query,
        regex: opts.regex,
        caseSensitive: opts.caseSensitive,
        include: opts.include,
        exclude: opts.exclude,
        limit: opts.limit ?? 500,
      })
      return {
        results: res.results.map((r) => ({ path: r.path, language: languageFor(r.path), matches: r.matches })),
        truncated: res.truncated,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/Agent API 400/.test(msg) && /regex/i.test(msg)) throw new Error('Invalid regex')
      if (!/Agent API (404|405|501)/.test(msg)) throw err
    }
    return this.searchClientSide(query, opts)
  }

  private async searchClientSide(query: string, opts: SearchOptions): Promise<SearchResponse> {
    const pathFilter = buildPathFilter(opts.include, opts.exclude)
    const limit = opts.limit ?? 200
    const MAX_FILES = 600
    const MAX_PER_FILE = 20

    let re: RegExp
    try {
      re = opts.regex
        ? new RegExp(query, opts.caseSensitive ? 'g' : 'gi')
        : new RegExp(
            query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
            opts.caseSensitive ? 'g' : 'gi',
          )
    } catch {
      throw new Error('Invalid regex')
    }

    const tree = await this.client.getWorkspaceTree()
    const candidates: string[] = []
    const walk = (nodes: FileNode[]) => {
      for (const n of nodes) {
        if (candidates.length >= MAX_FILES) return
        if (n.ignored) continue
        if (n.type === 'directory') {
          // Skip lazy-loaded heavy dirs (node_modules/dist/etc.) — searching
          // them would require an N-RPC explosion to fetch every subtree, and
          // matches there are almost always noise. VS Code excludes the same
          // set from full-text search by default.
          if (n.lazy) continue
          walk(n.children ?? [])
        } else if (isTextLikely(n.path) && (!pathFilter || pathFilter(n.path))) candidates.push(n.path)
      }
    }
    walk(tree)
    let truncated = candidates.length >= MAX_FILES

    const results: SearchResponse['results'] = []
    let total = 0
    let idx = 0
    const CONC = 3

    const workers = Array.from({ length: CONC }, async () => {
      while (true) {
        if (total >= limit) { truncated = true; return }
        const i = idx++
        if (i >= candidates.length) return
        const path = candidates[i]
        let content: string
        try { content = await retry429(() => this.client.readFile(path)) } catch { continue }
        const lines = content.split('\n')
        const matches: SearchResponse['results'][number]['matches'] = []
        for (let ln = 0; ln < lines.length && matches.length < MAX_PER_FILE; ln++) {
          re.lastIndex = 0
          const m = re.exec(lines[ln])
          if (m) {
            matches.push({
              line: ln + 1,
              col: m.index + 1,
              preview: lines[ln].length > 240 ? lines[ln].slice(0, 240) : lines[ln],
            })
            total++
            if (total >= limit) break
          }
        }
        if (matches.length) results.push({ path, language: languageFor(path), matches })
      }
    })
    await Promise.all(workers)
    return { results, truncated }
  }
}

let cached: { url: string; fetchImpl: FetchLike | undefined; svc: SdkFs } | null = null

export function sdkFsFor(agentUrl: string, label?: string, fetchImpl?: FetchLike): SdkFs {
  if (cached && cached.url === agentUrl && cached.fetchImpl === fetchImpl) return cached.svc
  cached = { url: agentUrl, fetchImpl, svc: new SdkFs(agentUrl, label, fetchImpl) }
  return cached.svc
}

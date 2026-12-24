// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Preview for the `custom` tech stack: run the project's own static build and
 * serve its output exactly like a Vite stack's `dist/`.
 *
 * What to run comes from `shogo.preview.json` at the project root:
 *
 *   { "build": "astro build --base $SHOGO_BASE_PATH", "outDir": "dist" }
 *
 * Without that file, an Astro project builds with the Astro CLI and anything
 * else runs its `build` script into `dist/`. A command build gets the preview's
 * base path (`/p/<projectId>/` inside a workspace runtime, `/` otherwise) as
 * `$SHOGO_BASE_PATH`.
 *
 * An optional `server` block runs the project's OWN HTTP server next to the
 * static build (a Pages-Functions app, an Astro SSR route, …). Only the routes
 * it declares reach it; every other path stays static:
 *
 *   { "server": { "command": "bun server/serve.ts",
 *                 "routes": ["/api/*", "/signin", "/share/*"] } }
 */

import { spawn, type ChildProcess } from '@shogo/shared-runtime/child-process'
import { cpSync, existsSync, readFileSync, watch, type FSWatcher } from 'fs'
import { join } from 'path'
import { pkg, resolveBinInvocation } from '@shogo/shared-runtime'

export const STATIC_BUILD_CONFIG_FILE = 'shogo.preview.json'

const BUILD_TIMEOUT_MS = 15 * 60_000

export interface StaticServerConfig {
  /** Shell command that starts the project's server; it must listen on `$PORT`. */
  command: string
  /** Absolute paths that belong to the server: `/exact` or a `/prefix/*`. */
  routes: string[]
}

export interface StaticBuildConfig {
  build?: string
  outDir?: string
  server?: StaticServerConfig
}

export type StaticBuildPlan =
  /** Writes straight into the staging dir via the framework's `--outDir`. */
  | { kind: 'astro'; label: string; cmd: string; args: string[] }
  /** A shell command that writes to `outDir`; its output is copied into staging. */
  | { kind: 'command'; label: string; command: string; outDir: string }

export function readStaticBuildConfig(cwd: string): StaticBuildConfig | { error: string } | null {
  const path = join(cwd, STATIC_BUILD_CONFIG_FILE)
  if (!existsSync(path)) return null
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8'))
  } catch (err: any) {
    return { error: `${STATIC_BUILD_CONFIG_FILE} is not valid JSON: ${err?.message ?? err}` }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: `${STATIC_BUILD_CONFIG_FILE} must be a JSON object` }
  }
  const { build, outDir, server } = raw as Record<string, unknown>
  if (build !== undefined && (typeof build !== 'string' || !build.trim())) {
    return { error: `${STATIC_BUILD_CONFIG_FILE}: "build" must be a non-empty string` }
  }
  if (outDir !== undefined && !isSafeRelativeDir(outDir)) {
    return { error: `${STATIC_BUILD_CONFIG_FILE}: "outDir" must be a relative folder inside the project` }
  }
  const parsedServer = parseServerConfig(server)
  if (parsedServer && 'error' in parsedServer) return parsedServer
  return {
    build: build as string | undefined,
    outDir: outDir as string | undefined,
    ...(parsedServer ? { server: parsedServer } : {}),
  }
}

/**
 * Validate the optional `server` block. Returns `null` when absent, an
 * `{ error }` for a bad one, and the config otherwise.
 */
export function parseServerConfig(value: unknown): StaticServerConfig | { error: string } | null {
  if (value === undefined) return null
  const prefix = `${STATIC_BUILD_CONFIG_FILE}: "server"`
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: `${prefix} must be an object with "command" and "routes"` }
  }
  const { command, routes } = value as Record<string, unknown>
  if (typeof command !== 'string' || !command.trim()) {
    return { error: `${prefix}.command must be a non-empty string` }
  }
  if (!Array.isArray(routes) || routes.length === 0) {
    return { error: `${prefix}.routes must be a non-empty array of paths` }
  }
  const parsed: string[] = []
  for (const route of routes) {
    if (typeof route !== 'string' || !isServerRoute(route)) {
      return {
        error:
          `${prefix}.routes: ${JSON.stringify(route)} is not a path — use an absolute path ` +
          `("/signin") or a prefix ending in "/*" ("/share/*")`,
      }
    }
    if (!parsed.includes(route)) parsed.push(route)
  }
  return { command, routes: parsed }
}

/** `/signin` or `/share/*` — absolute, no other globs, no whitespace or dot segments. */
function isServerRoute(route: string): boolean {
  if (!route.startsWith('/')) return false
  if (/\s/.test(route)) return false
  if (route.includes('**') || route.includes('?') || route.includes('..')) return false
  const star = route.indexOf('*')
  if (star === -1) return route.length > 1 && !route.endsWith('/')
  return star === route.length - 1 && route.endsWith('/*')
}

/**
 * Path prefixes the runtime answers itself, whatever a project declares.
 *
 * `/agent/*` is the runtime's control plane — canvas SSE, `dist-files`,
 * `publish-artifact`, `publish-build`, `server-info`, the LSP and the agent
 * endpoints — and `/diagnostics` is its health/admin surface. `server.ts`
 * registers a project's declared routes as an `app.all('*')` *before* both, and
 * Hono resolves in registration order, so a declared `/*` (the natural
 * declaration for a fully-SSR site) would proxy publishing and the canvas into
 * the project's server and 404 them. The same shadowing is why `dist-files`
 * lives under `/agent/` rather than `/api/` (`apps/api/src/routes/publish.ts`).
 * It also keeps the control plane off a published site's public subdomain.
 */
const RESERVED_RUNTIME_PREFIXES = ['/agent', '/diagnostics'] as const

/** Does the runtime own this path? See {@link RESERVED_RUNTIME_PREFIXES}. */
export function isReservedRuntimePath(pathname: string): boolean {
  return RESERVED_RUNTIME_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  )
}

/**
 * Does `pathname` belong to the project's server? One matcher for the runtime,
 * mirrored by the published edge Worker (`publish-hosting-oci/main.tf`):
 *   - `/signin`  matches exactly that path (and its trailing-slash form),
 *   - `/share/*` matches `/share` and anything below it (`/share/c/123`),
 *   - nothing under a {@link RESERVED_RUNTIME_PREFIXES} path, ever.
 */
export function matchServerRoute(routes: string[], pathname: string): boolean {
  const path = pathname.split('?')[0].split('#')[0]
  if (isReservedRuntimePath(path)) return false
  for (const route of routes) {
    if (route.endsWith('/*')) {
      const base = route.slice(0, -2)
      if (path === base || path.startsWith(`${base}/`)) return true
    } else if (path === route || path === `${route}/`) {
      return true
    }
  }
  return false
}

function isSafeRelativeDir(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false
  if (value.startsWith('/') || value.startsWith('\\') || /^[a-zA-Z]:/.test(value)) return false
  return !value.split(/[\\/]/).some((part) => part === '..')
}

function readPackageJson(cwd: string): { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | null {
  try {
    return JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf-8'))
  } catch {
    return null
  }
}

/** Decide what to run. `stagingDir` is relative to `cwd`. */
export function resolveStaticBuildPlan(
  cwd: string,
  opts: { stagingDir: string; basePath?: string },
): StaticBuildPlan | { error: string } {
  const config = readStaticBuildConfig(cwd)
  if (config && 'error' in config) return config
  if (config?.build) {
    return { kind: 'command', label: config.build, command: config.build, outDir: config.outDir ?? 'dist' }
  }

  const packageJson = readPackageJson(cwd)
  const usesAstro = !!(packageJson?.dependencies?.astro || packageJson?.devDependencies?.astro)
  const astro = usesAstro ? resolveBinInvocation(cwd, 'astro') : null
  if (astro && !config?.outDir) {
    const args = ['build', '--outDir', opts.stagingDir, ...(opts.basePath ? ['--base', opts.basePath] : [])]
    return { kind: 'astro', label: `astro ${args.join(' ')}`, cmd: astro.cmd, args: [...astro.argsPrefix, ...args] }
  }

  if (packageJson?.scripts?.build) {
    return {
      kind: 'command',
      label: 'bun run build',
      command: `${JSON.stringify(pkg.bunBinary)} run build`,
      outDir: config?.outDir ?? 'dist',
    }
  }

  return {
    error:
      `No build to run: add a "build" script to package.json, or a ${STATIC_BUILD_CONFIG_FILE} ` +
      `like {"build": "<command>", "outDir": "dist"}`,
  }
}

/**
 * Run one build and leave its output in `stagingDir` (relative to `cwd`) for
 * the caller to promote. Never throws.
 */
export async function runStaticBuild(
  cwd: string,
  plan: StaticBuildPlan,
  opts: {
    stagingDir: string
    basePath?: string
    /** The build's environment. Defaults to `process.env`. */
    env?: Record<string, string | undefined>
    onLine?: (stream: 'stdout' | 'stderr', line: string) => void
  },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const env = {
    ...(opts.env ?? process.env),
    SHOGO_BASE_PATH: opts.basePath || '/',
    CI: '1',
  }
  let stderrTail = ''
  const exitCode = await new Promise<number | null>((resolveExit) => {
    let proc: ChildProcess
    try {
      proc =
        plan.kind === 'astro'
          ? spawn(plan.cmd, plan.args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
          : spawn(plan.command, { cwd, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err: any) {
      stderrTail = err?.message ?? String(err)
      resolveExit(null)
      return
    }
    const timer = setTimeout(() => {
      stderrTail += `\nbuild timed out after ${BUILD_TIMEOUT_MS / 60_000} minutes`
      try { proc.kill('SIGKILL') } catch {}
    }, BUILD_TIMEOUT_MS)
    proc.stdout?.on('data', (chunk: Buffer) => opts.onLine?.('stdout', chunk.toString().trim()))
    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString().trim()
      opts.onLine?.('stderr', text)
      stderrTail = (stderrTail + '\n' + text).slice(-4000)
    })
    proc.on('error', (err) => {
      clearTimeout(timer)
      stderrTail += `\n${err.message}`
      resolveExit(null)
    })
    proc.on('exit', (code) => {
      clearTimeout(timer)
      resolveExit(code)
    })
  })

  if (exitCode !== 0) {
    const tail = stderrTail.trim().slice(-500)
    return { ok: false, error: `Build failed (${plan.label} exited with code ${exitCode}).${tail ? ` ${tail}` : ''}` }
  }

  if (plan.kind === 'command') {
    const out = join(cwd, plan.outDir)
    if (!existsSync(join(out, 'index.html'))) {
      return { ok: false, error: `Build finished but ${plan.outDir}/index.html was not produced` }
    }
    try {
      cpSync(out, join(cwd, opts.stagingDir), { recursive: true })
    } catch (err: any) {
      return { ok: false, error: `Could not stage ${plan.outDir}/: ${err?.message ?? err}` }
    }
  } else if (!existsSync(join(cwd, opts.stagingDir, 'index.html'))) {
    return { ok: false, error: 'Build finished but did not produce index.html' }
  }
  return { ok: true }
}

const ALWAYS_IGNORED = [
  'node_modules',
  '.git',
  '.shogo',
  '.astro',
  '.cache',
  'dist',
  // The agent's own bookkeeping. No static build consumes it, and an idle
  // agent writes it constantly — MEMORY.md and plan notes were each triggering
  // a full rebuild and, before the input fingerprint gated it, a reload toast.
  'memory',
  'files',
  'MEMORY.md',
  'TOOLS.md',
  'AGENTS.md',
  'HEARTBEAT.md',
  'WORKSPACE.md',
  'STACK.md',
  // Runtime and tool state: the app's own SQLite (written whenever the app is
  // used), agent scratch, and editor state. A DB write was scheduling a full
  // Remotion rebuild that then toasted.
  'prisma',
  '.tmp',
  '.cursor',
  '.DS_Store',
]

/**
 * Call `onChange` (debounced) when a source file changes. Build output and
 * tool caches are ignored so a build never retriggers itself.
 */
export function watchStaticSources(
  cwd: string,
  opts: { ignore?: string[]; debounceMs?: number },
  onChange: (filename?: string) => void,
): () => void {
  const ignored = new Set([...ALWAYS_IGNORED, ...(opts.ignore ?? [])])
  let timer: ReturnType<typeof setTimeout> | null = null
  let pending: string | undefined
  let watcher: FSWatcher
  try {
    watcher = watch(cwd, { recursive: true }, (_event, filename) => {
      if (!filename) return
      const top = String(filename).split(/[\\/]/)[0]
      if (ignored.has(top) || top.startsWith('dist.') || top.startsWith('.memory-index.db')) return
      pending = String(filename)
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        const changed = pending
        pending = undefined
        onChange(changed)
      }, opts.debounceMs ?? 800)
    })
  } catch (err: any) {
    console.warn(`[static-build] could not watch ${cwd} for changes: ${err?.message ?? err}`)
    return () => {}
  }
  watcher.on('error', () => {})
  return () => {
    if (timer) clearTimeout(timer)
    try { watcher.close() } catch {}
  }
}

/**
 * Does this changed path belong to the project's own server — a file under
 * `server/`, or the `shogo.preview.json` that declares the command and routes?
 * Only these restart the sidecar; any other edit is just a rebuild.
 */
export function touchesStaticServerSource(filename: string): boolean {
  const path = filename.replace(/\\/g, '/')
  return path === STATIC_BUILD_CONFIG_FILE || path === 'server' || path.startsWith('server/')
}

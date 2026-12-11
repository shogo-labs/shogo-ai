// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Runtime API Routes
 *
 * Endpoints for managing project Vite runtimes.
 * Uses Prisma for project validation.
 *
 * Endpoints:
 * - POST /projects/:projectId/runtime/start - Spawn project runtime
 * - POST /projects/:projectId/runtime/stop - Stop project runtime
 * - GET /projects/:projectId/runtime/status - Get runtime status
 * - GET /projects/:projectId/sandbox/url - Get iframe-ready URL
 */

import { Hono } from "hono"
import { existsSync } from "fs"
import { join } from "path"
import { prisma } from "../lib/prisma"
import type { IRuntimeManager, IProjectRuntime } from "../lib/runtime"
import { clientRuntimeUrl } from "../lib/host-tunnel"
import { signupTrustHoldResponse } from "../lib/signup-trust"

/**
 * Configuration for runtime routes.
 */
export interface RuntimeRoutesConfig {
  /**
   * Runtime manager for process lifecycle.
   */
  runtimeManager: IRuntimeManager
  /**
   * Domain suffix for URL generation (default: 'localhost').
   */
  domainSuffix?: string
  /**
   * Workspaces directory for fallback project validation.
   * Required if database is not available.
   */
  workspacesDir?: string
}

/**
 * Sandbox attributes for iframe embedding.
 * Allow scripts for Vite/React, same-origin for HMR WebSocket,
 * forms for user interaction, popups for links.
 */
const SANDBOX_ATTRIBUTES = 'allow-scripts allow-same-origin allow-forms allow-popups'

/**
 * True when this API is serving cloud runtimes (k8s / metal) rather than host
 * (desktop / local) ones. Metal's API pod also runs in Kubernetes, so the
 * service-host probe covers both.
 */
function isCloudRuntime(): boolean {
  if (process.env.SHOGO_LOCAL_MODE === 'true') return false
  return !!process.env.KUBERNETES_SERVICE_HOST
}

/**
 * Create runtime routes.
 *
 * @param config - Route configuration
 * @returns Hono router instance
 */
export function runtimeRoutes(config: RuntimeRoutesConfig) {
  const { runtimeManager, domainSuffix = 'localhost', workspacesDir } = config
  const router = new Hono()

  /**
   * Validate project exists before runtime operations.
   * Falls back to workspace directory check if database not available.
   */
  async function validateProject(projectId: string): Promise<any | null> {
    // Try database validation first
    try {
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { id: true, name: true, workspaceId: true },
      })
      if (project) return project
    } catch (err) {
      console.warn('[Runtime] Database lookup failed, falling back to filesystem:', err)
    }

    // Fall back to filesystem check
    if (workspacesDir) {
      const projectDir = join(workspacesDir, projectId)
      if (existsSync(projectDir)) {
        return { id: projectId }
      }
    }

    return null
  }

  /**
   * POST /projects/:projectId/runtime/start - Spawn project runtime
   *
   * Starts a Vite dev server for the project. Idempotent - if already running,
   * returns existing runtime info.
   */
  router.post("/projects/:projectId/runtime/start", async (c) => {
    const projectId = c.req.param("projectId")

    try {
      // Validate project
      const project = await validateProject(projectId)
      if (!project) {
        return c.json(
          { error: { code: "project_not_found", message: "Project not found" } },
          404
        )
      }

      const { resolveProjectPodUrl } = await import("../lib/resolve-pod-url")
      const res = await resolveProjectPodUrl(projectId, {
        logTag: 'Runtime',
        runtimeManager,
        openAttemptId: c.req.header('x-shogo-open-id')?.slice(0, 128),
      })

      if (res.mode === 'host') {
        return c.json({
          success: true,
          projectId,
          status: res.runtime.status,
          url: res.runtime.url,
          readyUrl: res.runtime.status === 'running' ? res.runtime.url : null,
          port: res.runtime.port,
        })
      }
      return c.json({ success: true, projectId, status: 'running', url: clientRuntimeUrl(res) ?? undefined, mode: res.mode, port: 0 })
    } catch (error: any) {
      // A banned owner is a refusal, not a start failure (SHO-713).
      const holdResponse = signupTrustHoldResponse(error)
      if (holdResponse) return holdResponse
      console.error("[Runtime] Start error:", error)
      return c.json(
        { error: { code: "start_failed", message: error.message || "Failed to start runtime" } },
        500
      )
    }
  })

  /**
   * POST /projects/:projectId/runtime/stop - Stop project runtime
   *
   * Stops the Vite dev server. Idempotent - if not running, succeeds.
   */
  router.post("/projects/:projectId/runtime/stop", async (c) => {
    const projectId = c.req.param("projectId")

    try {
      await runtimeManager.stop(projectId)

      return c.json({
        success: true,
        projectId,
        status: "stopped",
      })
    } catch (error: any) {
      console.error("[Runtime] Stop error:", error)
      return c.json(
        { error: { code: "stop_failed", message: error.message || `Failed to stop runtime for project ${projectId}` } },
        500
      )
    }
  })

  /**
   * GET /projects/:projectId/runtime/status - Get runtime status
   *
   * Returns current status of the runtime (running, stopped, starting, error).
   * Response format matches Kubernetes environment for frontend compatibility.
   */
  router.get("/projects/:projectId/runtime/status", async (c) => {
    const projectId = c.req.param("projectId")

    try {
      const runtime = runtimeManager.status(projectId)

      if (!runtime) {
        return c.json({
          projectId,
          status: "stopped",
          ready: false,
          url: null,
          port: null,
          message: "Runtime not started",
        })
      }

      const isReady = runtime.status === 'running'
      return c.json({
        projectId,
        status: runtime.status,
        ready: isReady,
        url: runtime.url,
        port: runtime.port,
        message: isReady ? "Runtime ready" : `Runtime is ${runtime.status}`,
      })
    } catch (error: any) {
      console.error("[Runtime] Status error:", error)
      return c.json(
        { error: { code: "status_failed", message: error.message || "Failed to get status" } },
        500
      )
    }
  })

  /**
   * GET /projects/:projectId/sandbox/url - Get sandbox URL
   *
   * Returns URL with sandbox attributes for secure iframe embedding.
   * Response format matches Kubernetes environment for frontend compatibility.
   */
  router.get("/projects/:projectId/sandbox/url", async (c) => {
    const projectId = c.req.param("projectId")
    const openAttemptId = c.req.header('x-shogo-open-id')?.slice(0, 128)
    const handlerStart = Date.now()
    const log = (phase: string, extra?: Record<string, unknown>) => {
      console.log(
        `[sandbox/url:${projectId.slice(0, 8)}] ${phase} ` +
          `(+${Date.now() - handlerStart}ms${extra ? ' ' + JSON.stringify({ ...extra, openAttemptId }) : ''})`,
      )
      if (process.env.SHOGO_PERF_LOG === '1') {
        console.log(`[shogo-perf] ${JSON.stringify({
          perf: 'open',
          source: 'api',
          phase: `sandbox-url:${phase}`,
          projectId,
          openAttemptId,
          elapsedMs: Date.now() - handlerStart,
          ...extra,
        })}`)
      }
    }
    log('start')

    try {
      const t0 = Date.now()
      const project = await validateProject(projectId)
      log('validateProject', { ms: Date.now() - t0 })
      if (!project) {
        return c.json(
          { error: { code: "project_not_found", message: "Project not found" } },
          404
        )
      }

      // The agent URL is always the proxy path on this API server —
      // works the same in host and cloud modes (the proxy itself routes
      // to the correct backend via `resolveProjectPodUrl`).
      const host = c.req.header('host') || `localhost:${process.env.API_PORT || process.env.PORT || '8002'}`
      const protocol = c.req.header('x-forwarded-proto') || 'http'
      const agentUrl = `${protocol}://${host}/api/projects/${projectId}/agent-proxy`

      const t1 = Date.now()
      const { resolveProjectPodUrl } = await import("../lib/resolve-pod-url")
      log('imported resolve-pod-url', { ms: Date.now() - t1 })
      const t2 = Date.now()
      const res = await resolveProjectPodUrl(projectId, {
        logTag: 'Runtime',
        runtimeManager,
        openAttemptId,
      })
      log('resolveProjectPodUrl', { ms: Date.now() - t2, mode: res?.mode, status: (res as any)?.runtime?.status })

      if (res.mode === 'host') {
        // The UI is actively opening/viewing this project's preview. Refresh
        // its warm-preview recency (and promote it out of the background
        // heartbeat pool if it was warmed there) so the project on screen is
        // never the LRU eviction victim — the root cause of the cold-start /
        // "Spawning agent-runtime for ws:proj:…" on switch-back. This is the
        // UI-only open signal; agent/chat `touch()` deliberately does NOT
        // promote (a heartbeat-driven turn must not crowd the foreground cap).
        runtimeManager.markPreviewActive(projectId)
        const isReady = res.runtime.status === 'running'
        // Canvas iframe loads directly from the agent runtime so
        // `fetch('/api/...')` resolves same-origin (not via this
        // API server's proxy).
        const base = res.runtime.agentPort
          ? `http://localhost:${res.runtime.agentPort}`
          : res.runtime.url
        // Workspace runtimes (`ws:proj:<anchorId>`) host every attached
        // project under a `/p/<projectId>/` base path on the shared agent
        // port. The iframe + readiness poll must target that subpath, not
        // the runtime root (which 404s). Single-project runtimes serve the
        // app at the root, so they keep the bare base.
        const isWorkspaceRuntime = !!res.runtime.id?.startsWith('ws:')
        const canvasBaseUrl = isWorkspaceRuntime ? `${base}/p/${projectId}` : base
        log('done', { ready: isReady, status: res.runtime.status })
        return c.json({
          url: res.runtime.url,
          directUrl: res.runtime.url,
          agentUrl,
          canvasBaseUrl,
          sandbox: SANDBOX_ATTRIBUTES,
          status: res.runtime.status,
          ready: isReady,
          message: isReady ? "Runtime ready" : `Runtime is ${res.runtime.status}`,
        })
      }

      // K8s and metal modes both expose the runtime at `res.url`
      // directly — same URL serves preview, direct, and canvas. A workspace
      // hosted on a paired desktop has no client-facing URL at all: its runtime
      // URL only answers on this process's loopback, so report the mode and let
      // the client use `agentUrl` / the ordinary preview proxy.
      const publicUrl = clientRuntimeUrl(res)
      const modeLabel = res.mode === 'metal' ? 'Metal' : res.mode === 'host-tunnel' ? 'Desktop' : 'K8s'
      log('done', { ready: true, mode: modeLabel })
      return c.json({
        url: publicUrl ?? undefined,
        directUrl: publicUrl ?? undefined,
        agentUrl,
        canvasBaseUrl: publicUrl ?? undefined,
        sandbox: SANDBOX_ATTRIBUTES,
        status: 'running',
        ready: true,
        mode: res.mode,
        message: `Runtime ready (${modeLabel})`,
      })
    } catch (error: any) {
      const holdResponse = signupTrustHoldResponse(error)
      if (holdResponse) return holdResponse
      console.error("[Runtime] Sandbox URL error:", error)
      return c.json(
        { 
          url: null,
          status: 'error',
          ready: false,
          error: { code: "sandbox_failed", message: error.message || "Failed to get sandbox URL" } 
        },
        500
      )
    }
  })

  /**
   * POST /projects/:projectId/preview/active — "this project's preview is on
   * screen right now".
   *
   * The canvas pings this every 60s while it is mounted and visible (and stops
   * when it is hidden). On a host runtime the manager uses it to pin the
   * preview out of the warm-preview LRU for a few minutes and to reset the
   * worker's idle slot, so the project the user is looking at is never the one
   * evicted — not even while agents are mid-turn (SHO-226). It never resolves,
   * starts or restarts a runtime; `running:false` or a changed `agentPort` is
   * how the client learns its iframe is pointing at a dead or replaced port
   * and should re-resolve `/sandbox/url`.
   *
   * Same auth as `/sandbox/url`. In cloud (k8s / metal) it is a no-op: pod
   * lifetime belongs to keep-warm and Knative scale-to-zero there.
   */
  router.post("/projects/:projectId/preview/active", async (c) => {
    const projectId = c.req.param("projectId")
    try {
      const project = await validateProject(projectId)
      if (!project) {
        return c.json(
          { error: { code: "project_not_found", message: "Project not found" } },
          404,
        )
      }
      if (isCloudRuntime()) {
        // Nothing to pin: the runtime's lifetime is not this manager's.
        return c.json({ ok: true, running: true, agentPort: null, status: null })
      }
      runtimeManager.markPreviewActive(projectId)
      const runtime = runtimeManager.status(projectId)
      return c.json({
        ok: true,
        running: runtime?.status === 'running',
        agentPort: runtime?.agentPort ?? null,
        // The lifecycle state, so the client can tell "still coming up"
        // (`starting`) from "was here and is gone" (`stopped`/`error`/absent).
        // Without it a canvas treats a cold start as a lost runtime and
        // re-resolves `/sandbox/url` — which restarts it — under the user.
        status: runtime?.status ?? null,
      })
    } catch (error: any) {
      console.error("[Runtime] preview/active error:", error)
      return c.json(
        { error: { code: "preview_active_failed", message: error?.message || "Failed" } },
        500,
      )
    }
  })

  /**
   * POST /projects/:projectId/runtime/restart - Restart project runtime
   *
   * Stops and starts the runtime. Useful after config changes.
   */
  router.post("/projects/:projectId/runtime/restart", async (c) => {
    const projectId = c.req.param("projectId")

    try {
      // Validate project
      const project = await validateProject(projectId)
      if (!project) {
        return c.json(
          { error: { code: "project_not_found", message: "Project not found" } },
          404
        )
      }

      // For host mode `/restart` must explicitly stop the existing
      // runtime before the helper short-circuits on a running one.
      // For K8s mode the "restart" semantic is the warm-pool
      // assignment itself — no host runtime to stop.
      if (!process.env.KUBERNETES_SERVICE_HOST) {
        await runtimeManager.stop(projectId)
      }

      const { resolveProjectPodUrl } = await import("../lib/resolve-pod-url")
      const res = await resolveProjectPodUrl(projectId, {
        logTag: 'Runtime',
        runtimeManager,
      })

      if (res.mode === 'host') {
        return c.json({
          success: true,
          projectId,
          status: res.runtime.status,
          url: res.runtime.url,
          port: res.runtime.port,
        })
      }
      return c.json({ success: true, projectId, status: 'running', url: clientRuntimeUrl(res) ?? undefined, mode: res.mode, port: 0 })
    } catch (error: any) {
      const holdResponse = signupTrustHoldResponse(error)
      if (holdResponse) return holdResponse
      console.error("[Runtime] Restart error:", error)
      return c.json(
        { error: { code: "restart_failed", message: error.message || `Failed to restart runtime for project ${projectId}` } },
        500
      )
    }
  })

  /**
   * POST /projects/:projectId/runtime/prewarm - Start in the background.
   *
   * The desktop open flow uses this as a best-effort latency optimization.
   * It must acknowledge quickly and never turn a cold-start failure into a
   * failed project-open request.
   */
  router.post("/projects/:projectId/runtime/prewarm", async (c) => {
    const projectId = c.req.param("projectId")
    if (!await validateProject(projectId)) {
      return c.json({ error: { code: "project_not_found", message: "Project not found" } }, 404)
    }
    void runtimeManager.start(projectId, { background: true }).catch((error: any) => {
      console.warn(`[Runtime] Prewarm failed for ${projectId}:`, error?.message || error)
    })
    return c.json({ ok: true, projectId, status: "starting" }, 202)
  })

  return router
}

export default runtimeRoutes

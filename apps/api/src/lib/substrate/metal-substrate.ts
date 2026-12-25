// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * MetalSubstrate — the ProjectSubstrate implementation backed by the
 * MetalWarmPoolController (control plane) + the node-agent HTTP API on each
 * bare-metal host. It is the metal analog of KnativeSubstrate; the two are held
 * to the same behavioral contract in `__tests__/substrate-contract.test.ts`.
 *
 * All heavy lifting lives in the controller (routing, stickiness, /assign,
 * /stop, /destroy, /status fan-out); this class is a thin, testable adapter that
 * maps controller results onto the substrate contract.
 */

import type { ProjectSubstrate, PublishOpts, PublishResult, ResizeOutcome, Resources, RuntimeStatus, RuntimeSummary, WakeOpts } from './types'
import { SubstrateUnsupportedError as OpUnsupportedError } from './types'
import { getMetalWarmPoolController, type StopResult } from '../metal-warm-pool-controller'
import { projectRuntimeKey as projectKey } from '../runtime-key'

/**
 * A project's live runtime on metal is its anchored workspace runtime
 * (`ws:proj:<id>`), not the bare project id. Lifecycle calls must address that
 * key or the host treats the project as absent. Re-exported from the one
 * definition in `../runtime-key`.
 */
export { projectRuntimeKey } from '../runtime-key'

/** The slice of MetalWarmPoolController this substrate needs (DI seam for tests). */
export interface MetalBackend {
  getMetalProjectUrl(projectId: string): Promise<string>
  getProjectStatus(projectId: string): Promise<{ exists: boolean; ready: boolean; replicas: number; url?: string }>
  stopProject(projectId: string): Promise<StopResult>
  destroyProject(projectId: string): Promise<{ failures?: Array<{ hostId: string; error: string }> }>
  resizeProject(projectId: string, resources: { cpu?: string; memory?: string; disk?: string; minScale?: number }): Promise<ResizeOutcome[]>
  resizeWorkspaceRuntime(workspaceId: string, resources: { disk?: string }): Promise<ResizeOutcome[]>
  listProjects(): Promise<RuntimeSummary[]>
  // --- published site (published:{id} microVM) ---
  getMetalPublishedUrl(
    projectId: string,
    subdomain: string,
    opts?: { alwaysOn?: boolean; commitSha?: string },
  ): Promise<{ url: string; hostId?: string; region?: string }>
  /** The published microVM's own status, for the readiness wait (SHO-536 §C). */
  getPublishedStatus(projectId: string): Promise<{ exists: boolean; ready: boolean; message?: string }>
  destroyPublished(
    projectId: string,
    subdomain?: string,
  ): Promise<{ failures?: Array<{ hostId: string; error: string }> }>
  setPublishedAlwaysOn(projectId: string, subdomain: string, on: boolean): Promise<void>
  /** Write the project's source backup (what a published microVM boots from) from its running runtimes. */
  backupProjectSource(
    projectId: string,
    opts?: { publishedTag?: string; environment?: 'production' | 'staging' },
  ): Promise<{
    saved: string[]
    failed: Array<{ hostId: string; runtimeKey: string; reason: string }>
    unreachable: Array<{ hostId: string; reason: string }>
    repos: Array<{ hostId: string; runtimeKey: string; written: boolean; etag: string | null; sha: string | null; reason?: string }>
  }>
  /** Retire a running published microVM so the next resolve cold-boots it from the current source backup. */
  refreshPublished(projectId: string): Promise<{ found: boolean; ok: boolean; hostId?: string; error?: string; report?: { steps?: Array<{ step: string; ok: boolean; detail?: string }> } }>
}

/** Edge-KV control for the Worker's routing (DI for tests). */
export interface ServerBackedKv {
  setServerBackedFlag(subdomain: string, backend?: 'knative' | 'metal'): Promise<boolean>
  clearServerBackedFlag(subdomain: string): Promise<boolean>
  /**
   * The routes a `custom` project's own server answers, plus the build's 404
   * page. Optional so an older injected fake keeps compiling; the real module
   * always provides it.
   */
  setPublishedRoutes?(subdomain: string, routes: string[], notFound?: string | null): Promise<boolean>
}

/**
 * The publish could not make the published microVM boot the code being
 * published. Refusing beats reporting a deployment that serves older code.
 *
 * Defined in `./published-source` so BOTH substrates and the publish route
 * refuse with the same code and message.
 */
export { PublishedSourceStaleError } from './published-source'
import { PublishedSourceStaleError } from './published-source'

async function defaultServerBackedKv(): Promise<ServerBackedKv> {
  const mod = await import('../cloudflare-server-backed-kv')
  return {
    setServerBackedFlag: mod.setServerBackedFlag,
    clearServerBackedFlag: mod.clearServerBackedFlag,
    setPublishedRoutes: mod.setPublishedRoutes,
  }
}

export class MetalSubstrate implements ProjectSubstrate {
  readonly kind = 'metal' as const

  constructor(
    private readonly backend: MetalBackend = getMetalWarmPoolController(),
    private readonly kv: ServerBackedKv | (() => Promise<ServerBackedKv>) = defaultServerBackedKv,
  ) {}

  private async serverBackedKv(): Promise<ServerBackedKv> {
    return typeof this.kv === 'function' ? this.kv() : this.kv
  }

  async resolveUrl(projectId: string): Promise<{ url: string }> {
    return { url: await this.backend.getMetalProjectUrl(projectId) }
  }

  async getStatus(projectId: string): Promise<RuntimeStatus> {
    return this.backend.getProjectStatus(projectKey(projectId))
  }

  async wake(projectId: string): Promise<{ ready: boolean; url?: string }> {
    // getMetalProjectUrl resumes-from-snapshot on a hit, else claims a warm VM —
    // i.e. it IS the wake. Contract: never throw (callers poll on ready:false).
    try {
      const url = await this.backend.getMetalProjectUrl(projectId)
      return { ready: true, url }
    } catch {
      return { ready: false }
    }
  }

  async stop(projectId: string): Promise<void> {
    await this.suspend(projectId)
  }

  /** `stop`, reporting whether the host suspended it or refused (busy turn). */
  async suspend(projectId: string): Promise<StopResult> {
    return this.backend.stopProject(projectKey(projectId))
  }

  async destroy(projectId: string): Promise<void> {
    // The bare key covers runtimes booted before the workspace-runtime cutover.
    const reports = await Promise.all([
      this.backend.destroyProject(projectKey(projectId)),
      this.backend.destroyProject(projectId),
    ])
    // A host that refused still holds the VM. Surface it so the caller (the
    // project delete hook, the workspace teardown) records a teardown that did
    // not happen instead of reporting a clean delete (SHO-743).
    const failures = reports.flatMap((r) => r?.failures ?? [])
    if (failures.length > 0) {
      throw new Error(
        `${failures.length} host(s) still hold ${projectKey(projectId)}: ` +
          failures.map((f) => `${f.hostId} (${f.error})`).join(', '),
      )
    }
  }

  async listAll(): Promise<RuntimeSummary[]> {
    return this.backend.listProjects()
  }

  async resize(projectId: string, resources: Resources): Promise<ResizeOutcome[]> {
    // Firecracker can't hot-change vCPU/RAM: the controller pushes the always-on
    // flag live to the owning host and the new size lands on the next cold
    // boot/resume (the assign env, derived from the tier, is re-read then).
    return this.backend.resizeProject(projectKey(projectId), {
      cpu: resources.cpu,
      memory: resources.memory,
      disk: resources.disk,
      minScale: resources.minScale,
    })
  }

  async resizeWorkspaceRuntime(
    workspaceId: string,
    resources: { disk?: string },
  ): Promise<ResizeOutcome[]> {
    return this.backend.resizeWorkspaceRuntime(workspaceId, resources)
  }

  // --- publishing surface --------------------------------------------------

  async publish(projectId: string, opts: PublishOpts): Promise<PublishResult> {
    const { subdomain, serverBacked, alwaysOn, environment } = opts
    const kv = await this.serverBackedKv()

    // Metal keeps ONE published microVM per project (`published:{projectId}`),
    // so it has no way to hold a second environment: a staging publish here
    // would re-point production's VM and its edge placement at the staging
    // subdomain. Environments require Knative (SHO-308 §8).
    if (environment === 'staging') {
      // `publish(environment: 'staging')` — metal holds one published runtime
      // per project (SHO-308 §8).
      throw new OpUnsupportedError('publish(staging)', this.kind)
    }

    if (!serverBacked) {
      // Static apps serve entirely from PUBLISH_BUCKET + the Cloudflare Worker —
      // no microVM. Clear the server-backed flag (edge serves /api/* from OCI,
      // if any) and tear down any leftover published VM from a prior
      // server-backed publish.
      await kv.clearServerBackedFlag(subdomain)
      await this.backend.destroyPublished(projectId, subdomain).catch(() => {})
      return { serverBacked: false, substrate: this.kind }
    }

    // The published microVM boots from the project's source backup, which a
    // running editing runtime otherwise writes only when it suspends. Write it
    // now, then retire a running published VM, or the site keeps serving the
    // code of the editing runtime's last suspend while the deployment row names
    // the new commit.
    //
    // `opts.sourceSha` means the publish route already wrote and verified the
    // source (SHO-736 §A) — re-exporting it here would pack the repo twice.
    await this.prepareFreshPublishedSource(projectId, {
      ...(opts.sourceSha ? { sourcePrepared: true } : {}),
      // This substrate refused `staging` above and keeps one published runtime
      // per project, so the source it writes belongs to production — stated
      // here rather than left to a default (SHO-737 §A/§C).
      environment: 'production',
    })

    // Server-backed: boot/refresh the always-on published microVM and flag the
    // edge to proxy `/api/*` to the API published endpoint (backend='metal').
    const { url } = await this.backend.getMetalPublishedUrl(projectId, subdomain, {
      alwaysOn,
      ...(opts.sourceSha ? { commitSha: opts.sourceSha } : {}),
    })
    await kv.setServerBackedFlag(subdomain, 'metal')
    if (opts.routes?.length) {
      await kv.setPublishedRoutes?.(subdomain, opts.routes, opts.notFound ?? null)
    }
    return {
      serverBacked: true,
      substrate: this.kind,
      url,
      // The host is the only thing that knows whether the microVM came up;
      // resolving a placement is not the same as it serving (SHO-536 §C).
      awaitReady: (timeoutMs: number) => this.waitForPublishedVmReady(projectId, timeoutMs),
    }
  }

  private async prepareFreshPublishedSource(
    projectId: string,
    opts: { sourcePrepared?: boolean; environment?: 'production' | 'staging' } = {},
  ): Promise<void> {
    if (!opts.sourcePrepared) {
      const backup = await this.backend.backupProjectSource(projectId, {
        ...(opts.environment ? { environment: opts.environment } : {}),
      })
      if (backup.failed.length) {
        const why = backup.failed.map((f) => `${f.runtimeKey} on ${f.hostId}: ${f.reason}`).join('; ')
        throw new PublishedSourceStaleError(`Could not save the project's current source before publishing (${why})`)
      }
      for (const u of backup.unreachable) {
        console.warn(`[MetalSubstrate] source backup for ${projectId}: host ${u.hostId} not asked (${u.reason})`)
      }
    }
    const refreshed = await this.backend.refreshPublished(projectId)
    if (refreshed.found && !refreshed.ok) {
      const failedStep = refreshed.report?.steps?.find((s) => !s.ok)
      const why = refreshed.error ?? (failedStep ? `${failedStep.step}: ${failedStep.detail ?? 'failed'}` : 'recycle aborted')
      throw new PublishedSourceStaleError(`Could not restart the live app on the new code (${why})`)
    }
  }

  /** Poll the published microVM's status until the host reports it serving. */
  private async waitForPublishedVmReady(
    projectId: string,
    timeoutMs: number,
  ): Promise<{ ready: true } | { ready: false; reason: string }> {
    const deadline = Date.now() + timeoutMs
    let last = 'the host has not reported the published microVM yet'
    for (;;) {
      const status = await this.backend.getPublishedStatus(projectId).catch(() => null)
      if (status?.ready) return { ready: true }
      if (status?.message) last = status.message
      if (Date.now() + 2000 > deadline) {
        return {
          ready: false,
          reason: `the published microVM was not ready within ${Math.round(timeoutMs / 1000)}s — ${last}`,
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  }

  async unpublish(projectId: string, subdomain: string): Promise<void> {
    const kv = await this.serverBackedKv()
    await this.backend.destroyPublished(projectId, subdomain).catch(() => {})
    await kv.clearServerBackedFlag(subdomain).catch(() => {})
  }

  /**
   * Stop the published VM without exporting its database, leaving the edge
   * routing in place, so an API-side overwrite of `{subdomain}/data.tar.gz` is
   * what the next visit cold-boots from. A running VM would otherwise export
   * over it within the host's export interval.
   */
  async discardPublishedRuntime(projectId: string, subdomain: string): Promise<void> {
    await this.backend.destroyPublished(projectId, subdomain)
  }

  async wakePublished(projectId: string, subdomain: string, opts?: WakeOpts): Promise<{ ready: boolean; url?: string }> {
    // getMetalPublishedUrl resumes-from-snapshot on a hit, else claims + boots —
    // i.e. it IS the wake. Contract: never throw (callers poll on ready:false).
    // IMPORTANT: always re-pass `alwaysOn` here, same as `publish()` does. The
    // controller re-derives the host reaper's idle-suspend exemption from this
    // flag on every assign/resume, so omitting it on a wake can silently clear
    // "always on" for a paid perk after a suspend/resume cycle.
    try {
      const placement = await this.backend
        .getMetalPublishedUrl(projectId, subdomain, { alwaysOn: opts?.alwaysOn })
        .catch(() => null)
      if (placement?.url) return { ready: true, url: placement.url }
      return { ready: false }
    } catch {
      return { ready: false }
    }
  }

  async setPublishedAlwaysOn(projectId: string, subdomain: string, on: boolean): Promise<void> {
    await this.backend.setPublishedAlwaysOn(projectId, subdomain, on)
  }
}

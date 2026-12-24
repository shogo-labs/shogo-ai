// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * ProjectSubstrate — the ONE seam for "where and how does project P's runtime
 * live". It is the abstraction the metal cutover has been converging on: every
 * lifecycle operation that used to branch on `isKubernetes()` / metal-vs-knative
 * (resolve URL, status, wake, stop, destroy, resize, list) is promoted to this
 * interface so callers never re-implement the substrate cascade.
 *
 * Two production implementations satisfy it:
 *   - MetalSubstrate   (Firecracker microVMs on bare-metal hosts, via the
 *                       MetalWarmPoolController + node-agent HTTP API)
 *   - KnativeSubstrate (Knative ksvc + warm pool, via KnativeProjectManager)
 *
 * A router (`getProjectSubstrate`) picks the owner for a project id, mirroring
 * the metal-eligibility gate used by resolveProjectPodUrl. URL resolution for
 * the hot request path still flows through resolveProjectPodUrl (which keeps the
 * battle-tested drain/VM/host cascade); this interface owns the *lifecycle*
 * surface that was previously Knative-only or missing on metal, so a metal-only
 * world can delete the Knative code wholesale behind an unchanged contract.
 *
 * The reused Knative behavior tests run against BOTH implementations via
 * `__tests__/substrate-contract.test.ts` — that shared contract is the parity
 * proof.
 */

export type SubstrateKind = 'metal' | 'knative'

/** Runtime status of a project, substrate-agnostic (mirrors ProjectPodStatus). */
export interface RuntimeStatus {
  /** A runtime exists for this project (ksvc created / VM assigned or cached). */
  exists: boolean
  /** The runtime is up and serving right now. */
  ready: boolean
  /** Active replicas — metal: 1 when assigned, 0 when suspended/absent. */
  replicas: number
  /** Resolved runtime URL when known. */
  url?: string
  message?: string
  /**
   * Whether this runtime's work has reached durable storage. Metal only, and
   * only while a VM is assigned: a cold boot restores the durable copy, so a
   * runtime that is not durable is one stop away from losing the user's
   * changes (SHO-442). Knative has no equivalent and omits it.
   */
  durability?: {
    state: 'ok' | 'saving-failing' | 'untrusted'
    /** When the current state began: the last good save, or the VM's start. */
    since: number
    /** When this VM's HEAD last reached the durable repo, if it ever did. */
    lastSavedAt?: number
    reason?: string
  }
}

export interface ResolveOpts {
  logTag?: string
  /** Keep waiting/retrying up to this long for the backend to become ready. */
  waitMs?: number
  retryDelayMs?: number
}

export interface WakeOpts {
  waitMs?: number
  retryDelayMs?: number
  /**
   * Whether this published site has the "always on" perk enabled
   * (`Project.publishedAlwaysOn`). Metal must re-assert this on every wake —
   * resuming without it clears the host reaper's idle-suspend exemption, so
   * an always-on app that was suspended for any reason (host restart, resize,
   * etc.) would silently lose the perk after the next visitor wakes it.
   */
  alwaysOn?: boolean
}

/** Resource overrides for `resize` (mirrors patchProjectResources). */
export interface Resources {
  cpu?: string
  memory?: string
  disk?: string
  minScale?: number
}

/**
 * The result of a live resize for one runtime key (SHO-401). `disk` is the
 * host's workspace-drive grow result: `{fromMiB,toMiB}` when it grew,
 * `'unchanged'` when it was already big enough, `'unsupported'` when the live
 * VM never saw the new size. `error` is set when the host call itself failed.
 */
export interface ResizeOutcome {
  key: string
  disk?: { fromMiB: number; toMiB: number } | 'unchanged' | 'unsupported'
  error?: string
  /**
   * The runtime is not live on any host, so there is nothing to resize now: the
   * requested size is saved and the next open applies it. Explicit so a caller
   * (and the Settings panel) never reads a bare `{ key }` as success.
   */
  pending?: 'next_open'
}

/** One project's runtime, for admin listing + infra metrics. */
export interface RuntimeSummary {
  projectId: string
  ready: boolean
  url?: string
  /** Owning host (metal hostId) when applicable. */
  host?: string
  region?: string
}

/**
 * Inputs for provisioning a project's LIVE published site ({subdomain}.shogo.one).
 * `serverBacked` is resolved by the caller (publish.ts probes /agent/server-info)
 * so the substrate never has to reach into the dev runtime — it just provisions
 * the right shape (static vs a long-running backend). `alwaysOn` pins a warm
 * replica (paid perk); otherwise the published runtime may scale/suspend to zero
 * and wake on visit.
 */
export interface PublishOpts {
  subdomain: string
  serverBacked: boolean
  alwaysOn?: boolean
  /**
   * The routes this project's OWN server answers, when it declares them
   * (`shogo.preview.json` `server.routes`). Written to the edge so the Worker
   * proxies those paths instead of only `/api/*`; absent for a Shogo app.
   */
  routes?: string[]
  /** The build's own 404 page (`/404.html`), served on a published miss. */
  notFound?: string
  /** Which environment this publish targets. Defaults to production. */
  environment?: 'production' | 'staging'
  /** Knative autoscale settings for the environment (min/max replicas + size). */
  scale?: { minReplicas: number; maxReplicas: number; size: 's' | 'm' | 'l' }
  /** Prebuilt per-commit image to run. Falls back to the shared runtime image. */
  image?: string
  /**
   * The sha of the source this publish already wrote and verified (SHO-736 §A).
   * The substrate stamps it on the published runtime as
   * `SHOGO_PUBLISHED_COMMIT_SHA`, which is how that runtime proves it hydrated
   * this publish's source and not an older copy.
   */
  sourceSha?: string
}

/** Outcome of provisioning a published site. */
export interface PublishResult {
  /** The serving class that was provisioned. */
  serverBacked: boolean
  /** Which substrate now owns the published runtime. */
  substrate: SubstrateKind
  /** Cluster/mesh-routable URL of the published runtime, when one exists. */
  url?: string
  /** Knative revision this publish created, when the substrate reported one. */
  revisionName?: string
  /**
   * The exact container image the published runtime is serving. Recorded on the
   * deployment row so rollback/redeploy/promote switch to what actually ran.
   */
  imageRef?: string
  /**
   * Resolve when the runtime this publish created is actually serving, or say
   * why it is not (SHO-536 §C).
   *
   * A publish used to record its deployment as `ready` the moment provisioning
   * returned, so a revision that died with ExitCode137 and never served was
   * still recorded healthy. The substrate owns the readiness check because only
   * it knows what "ready" means on its surface: Knative's Revision condition
   * plus the pod's `/ready` probe, or the metal host's view of the microVM.
   *
   * Static publishes return no `awaitReady` — there is no runtime to wait for.
   */
  awaitReady?(timeoutMs: number): Promise<{ ready: true } | { ready: false; reason: string }>
}

export interface ProjectSubstrate {
  readonly kind: SubstrateKind

  /** Resolve the mesh/cluster-routable runtime URL, waking if needed. */
  resolveUrl(projectId: string, opts?: ResolveOpts): Promise<{ url: string }>

  /** Current runtime status without forcing a wake. */
  getStatus(projectId: string): Promise<RuntimeStatus>

  /** Ensure the runtime is up; never throws (returns `ready:false` on failure). */
  wake(projectId: string, opts?: WakeOpts): Promise<{ ready: boolean; url?: string }>

  /** Suspend / scale-to-zero (keeps the project resumable). Idempotent. */
  stop(projectId: string): Promise<void>

  /** Permanently tear the runtime down (VM+snapshot / ksvc+DomainMapping). */
  destroy(projectId: string): Promise<void>

  /** All projects with a runtime on this substrate (admin + metrics). */
  listAll(): Promise<RuntimeSummary[]>

  /**
   * Change a project's resources. Optional because not every substrate supports
   * per-project sizing: Knative patches the ksvc template; metal warm-pool VMs
   * are pool-uniform-sized today, so MetalSubstrate omits it and the router
   * surfaces a SubstrateUnsupportedError.
   */
  resize?(projectId: string, resources: Resources): Promise<ResizeOutcome[] | void>

  /**
   * Grow a bare `ws:<workspaceId>` workspace runtime's drive live (SHO-401).
   * The workspace runtime is keyed by workspace, not by any project, so
   * `resize` never reaches it. Only metal has such a runtime; other substrates
   * omit this and the router treats it as a no-op.
   */
  resizeWorkspaceRuntime?(workspaceId: string, resources: { disk?: string }): Promise<ResizeOutcome[]>

  // --- publishing surface --------------------------------------------------
  // The LIVE published site ({subdomain}.shogo.one), promoted to the substrate
  // interface so publish.ts stops branching on Knative directly. Static apps are
  // served entirely from PUBLISH_BUCKET + the Cloudflare Worker on BOTH
  // substrates (no runtime); only server-backed apps get a runtime here
  // (Knative published-{id} ksvc, or a metal published microVM).

  /**
   * Provision (or reconcile) the live published site for a project. Idempotent:
   * safe to call on every (re)publish. Static → no runtime; server-backed →
   * a long-running backend serving `/api/*`.
   */
  publish(projectId: string, opts: PublishOpts): Promise<PublishResult>

  /**
   * Tear down the published runtime + routing for a project. Idempotent and
   * best-effort (an already-unpublished project is a no-op). The durable
   * published-data archive is intentionally KEPT so a later republish restores
   * end-user writes.
   */
  unpublish(projectId: string, subdomain: string): Promise<void>

  /**
   * Ensure the published runtime is up, waking it from scale-to-zero / suspend
   * if needed. Never throws (returns `ready:false` on failure) so the visitor
   * loading page can keep polling. Static apps are always `ready:true`.
   */
  wakePublished(projectId: string, subdomain: string, opts?: WakeOpts): Promise<{ ready: boolean; url?: string }>

  /**
   * Flip the published runtime between always-on (pinned warm replica, no cold
   * start) and scale/suspend-to-zero. Best-effort; the DB flag is the source of
   * truth and the next republish reconciles. No-op for static apps.
   */
  setPublishedAlwaysOn(projectId: string, subdomain: string, on: boolean): Promise<void>
}

/** Thrown when an optional substrate operation isn't implemented for a kind. */
export class SubstrateUnsupportedError extends Error {
  constructor(
    public readonly op: string,
    public readonly kind: SubstrateKind,
  ) {
    super(`operation "${op}" is not supported on the ${kind} substrate`)
    this.name = 'SubstrateUnsupportedError'
  }
}

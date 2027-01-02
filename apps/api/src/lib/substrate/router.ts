// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Substrate router — picks the ProjectSubstrate that OWNS a project's runtime,
 * mirroring the metal-eligibility gate used by resolveProjectPodUrl. This is the
 * generalization of that resolver's cascade to the whole lifecycle interface, so
 * callers do `(await getProjectSubstrate(id)).stop(id)` instead of branching on
 * isKubernetes()/metal themselves.
 *
 * Backends are imported lazily (dynamic import) exactly like resolve-pod-url so
 * the k8s/metal dependencies aren't pulled until first use — preserving the
 * cold-start cost shape. Test-only `_`-prefixed overrides inject the probes and
 * substrate instances (same convention as ResolvePodUrlOpts).
 */

import type { ProjectSubstrate, ResizeOutcome, Resources } from './types'
import { SubstrateUnsupportedError } from './types'
import { projectRuntimeKey, publishedRuntimeKey, workspaceRuntimeKey } from '../runtime-key'
import {
  isMetalEnabled as metalEnabled,
  isMetalEligibleProject as metalEligible,
} from '../metal-eligibility'
import { projectRuntimeKey, workspaceSessionRuntimeKey } from '../runtime-key'
import { isPublishMetalAuthoritative as publishMetalAuthoritative } from '../publish-substrate-config'

export interface SubstrateRouterOpts {
  _isKubernetes?: () => boolean
  _isMetalEnabled?: () => boolean
  _isMetalEligible?: (projectId: string) => boolean
  /** Publish-substrate authority probe (getPublishSubstrate). */
  _isPublishMetalAuthoritative?: () => boolean
  _metalSubstrate?: ProjectSubstrate
  _knativeSubstrate?: ProjectSubstrate
}

export interface SuspendRuntimesOpts extends SubstrateRouterOpts {
  /** Stop one metal runtime by key; resolves true once it is not running. */
  _stopMetalRuntime?: (runtimeKey: string) => Promise<boolean>
}

function defaultIsKubernetes(): boolean {
  return !!process.env.KUBERNETES_SERVICE_HOST
}

async function makeMetalSubstrate(): Promise<ProjectSubstrate> {
  const { MetalSubstrate } = await import('./metal-substrate')
  return new MetalSubstrate()
}

async function makeKnativeSubstrate(): Promise<ProjectSubstrate> {
  const { KnativeSubstrate } = await import('./knative-substrate')
  const { getKnativeProjectManager, resolveKnativePodUrl } = await import('../knative-project-manager')
  return new KnativeSubstrate(getKnativeProjectManager() as any, resolveKnativePodUrl)
}

/**
 * The substrate that owns `projectId` today. Metal when the project is metal-
 * eligible (rollout allowlist / percentage / metal-only / drain), else Knative.
 * Note: this is intentionally the "primary owner" decision — the drain-mode
 * "still has a live Knative pod" refinement lives in resolveProjectPodUrl for
 * the hot URL path; lifecycle ops (stop/destroy) target the owning substrate,
 * and `destroyProjectRuntime` covers both to be leak-proof during a cutover.
 */
export async function getProjectSubstrate(projectId: string, opts: SubstrateRouterOpts = {}): Promise<ProjectSubstrate> {
  const isMetalEnabled = opts._isMetalEnabled ?? (() => metalEnabled())
  const isMetalEligible = opts._isMetalEligible ?? ((id: string) => metalEligible(id))
  if (isMetalEnabled() && isMetalEligible(projectId)) {
    return opts._metalSubstrate ?? (await makeMetalSubstrate())
  }
  return opts._knativeSubstrate ?? (await makeKnativeSubstrate())
}

/**
 * The substrate that OWNS a project's PUBLISHED site for a NEW (re)publish.
 *
 * Distinct from getProjectSubstrate (preview/dev routing): publishing is metal-
 * authoritative fleet-wide once the metal fleet is enabled — it does NOT follow
 * the graduated per-project preview rollout (METAL_ROLLOUT_PERCENT / allowlist),
 * because the published path is a single always-on-metal target. See
 * isPublishMetalAuthoritative for the precedence (incl. the PUBLISH_SUBSTRATE
 * rollback/force override).
 *
 * This picks where a publish/republish PROVISIONS the site and which substrate
 * the wake/always-on ops target. Teardown of the OTHER substrate on a cutover is
 * handled by unpublishProjectEverywhere so nothing leaks.
 */
export async function getPublishSubstrate(projectId: string, opts: SubstrateRouterOpts = {}): Promise<ProjectSubstrate> {
  const authoritative = opts._isPublishMetalAuthoritative ?? (() => publishMetalAuthoritative())
  if (authoritative()) {
    return opts._metalSubstrate ?? (await makeMetalSubstrate())
  }
  return opts._knativeSubstrate ?? (await makeKnativeSubstrate())
}

/**
 * Tear down a project's runtime on EVERY substrate, best-effort. Used on project
 * DELETE: during a drain/cutover a project can have BOTH a Knative ksvc and a
 * metal snapshot, so destroying only the "owner" would leak the other (ksvc +
 * DomainMapping, or NVMe/S3 snapshot bytes). A no-op off Kubernetes (desktop/VM
 * teardown is handled by the runtime manager + VM pool in the delete hook).
 */
export async function destroyProjectRuntime(
  projectId: string,
  opts: SubstrateRouterOpts = {},
): Promise<{ failures: SubstrateTeardownFailure[] }> {
  const failures: SubstrateTeardownFailure[] = []
  const isK8s = opts._isKubernetes ?? defaultIsKubernetes
  if (!isK8s()) return { failures }

  const isMetalEnabled = opts._isMetalEnabled ?? (() => metalEnabled())
  const jobs: Promise<void>[] = []

  // Only touch metal when it's enabled (or an instance is injected for a test) —
  // avoids importing/booting the metal controller in pure-Knative deployments.
  if (opts._metalSubstrate || isMetalEnabled()) {
    const metal = opts._metalSubstrate ?? (await makeMetalSubstrate())
    jobs.push(
      metal.destroy(projectId).catch((e) => {
        failures.push({ substrate: 'metal', error: (e as any)?.message ?? String(e) })
      }),
    )
  }

  const knative = opts._knativeSubstrate ?? (await makeKnativeSubstrate())
  jobs.push(
    knative.destroy(projectId).catch((e) => {
      failures.push({ substrate: 'knative', error: (e as any)?.message ?? String(e) })
    }),
  )

  await Promise.all(jobs)
  // Reported, not thrown: one substrate refusing must not stop the other, and a
  // delete the owner asked for still proceeds. Error, not warn, so a teardown
  // that keeps failing is visible in the log the platform alerts read (SHO-743).
  if (failures.length > 0) {
    console.error(
      `[substrate] destroy ${projectId} left ${failures.length} substrate(s) holding it: ` +
        failures.map((f) => `${f.substrate} (${f.error})`).join(', '),
    )
  }
  return { failures }
}

/** One substrate that could not tear a project down, and why. */
export interface SubstrateTeardownFailure {
  substrate: 'metal' | 'knative'
  error: string
}

/**
 * What a workspace's teardown targeted, and the runtimes a host left behind.
 */
export interface WorkspaceRuntimeTeardown {
  /** Every runtime key the teardown addressed. */
  keys: string[]
  /** Keys a host refused to destroy, with the host and the reason. */
  failures: Array<{ key: string; hostId: string; error: string }>
}

/** The metal teardown slice a workspace delete needs (DI seam for tests). */
export interface MetalWorkspaceTeardownBackend {
  destroyWorkspace(
    workspaceId: string,
    projectIds: string[],
  ): Promise<WorkspaceRuntimeTeardown & { hosts: string[] }>
}

/**
 * Wall-clock budget for one workspace's teardown. A host that stopped answering
 * costs the full 30 s /destroy timeout per key, and a delete the owner is
 * watching must not hang on it — whatever is left when the budget runs out is
 * logged as unconfirmed and left to the orphan reaper (SHO-743).
 */
export const WORKSPACE_TEARDOWN_BUDGET_MS = Math.max(
  1000,
  parseInt(process.env.WORKSPACE_TEARDOWN_BUDGET_MS || '30000', 10) || 30_000,
)

/**
 * Tear down every runtime a WORKSPACE holds (SHO-743).
 *
 * A workspace delete cascades its project rows, so no project DELETE hook runs
 * and nothing destroys the runtimes those projects had assigned: the dev/preview
 * runtime of each project (`ws:proj:<id>` + the bare legacy key), each project's
 * published microVM (`published:<id>`) and the workspace session runtime
 * (`ws:<workspaceId>`, keyed by workspace, so no project teardown covers it).
 * Staging's single host was carrying 14 such runtimes with no row behind them.
 *
 * Best-effort and reported, not thrown: a delete the owner asked for must still
 * happen, and the orphan reaper now reaps anything a host keeps (SHO-554).
 */
export async function destroyWorkspaceRuntimes(
  workspaceId: string,
  projectIds: string[],
  opts: SubstrateRouterOpts & { _metalController?: MetalWorkspaceTeardownBackend; budgetMs?: number } = {},
): Promise<WorkspaceRuntimeTeardown> {
  const isK8s = opts._isKubernetes ?? defaultIsKubernetes
  // Off Kubernetes (desktop) the runtime manager + VM pool own teardown.
  if (!isK8s()) return { keys: [], failures: [] }

  const isMetalEnabled = opts._isMetalEnabled ?? (() => metalEnabled())
  const withMetal = Boolean(opts._metalController) || isMetalEnabled()
  const expected = [
    ...projectIds.flatMap((projectId) => [projectRuntimeKey(projectId), projectId]),
    ...(withMetal
      ? [...projectIds.map((projectId) => publishedRuntimeKey(projectId)), workspaceRuntimeKey(workspaceId)]
      : []),
  ]

  const work = async (): Promise<WorkspaceRuntimeTeardown> => {
    const keys: string[] = []
    const failures: WorkspaceRuntimeTeardown['failures'] = []

    // Dev/preview runtime per project, on BOTH substrates — the same call the
    // project DELETE hook makes, so the two paths cannot drift apart.
    for (const projectId of projectIds) {
      keys.push(projectRuntimeKey(projectId), projectId)
      const { failures: substrateFailures } = await destroyProjectRuntime(projectId, opts)
      for (const f of substrateFailures) {
        failures.push({ key: projectRuntimeKey(projectId), hostId: '', error: `${f.substrate}: ${f.error}` })
      }
    }

    // The metal keys nothing else knows about.
    if (withMetal) {
      const metal =
        opts._metalController ?? (await import('../metal-warm-pool-controller')).getMetalWarmPoolController()
      const report = await metal.destroyWorkspace(workspaceId, projectIds)
      keys.push(...report.keys)
      failures.push(...report.failures)
    }

    return { keys, failures }
  }

  const budgetMs = opts.budgetMs ?? WORKSPACE_TEARDOWN_BUDGET_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  const budgetHit = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs)
  })
  try {
    const done = await Promise.race([work(), budgetHit])
    if (done) return done
  } finally {
    if (timer) clearTimeout(timer)
  }

  // The destroys keep running in the background (they are idempotent); the
  // delete answers now and the reaper finishes anything they leave behind.
  console.error(
    `[substrate] workspace ${workspaceId} teardown still running after ${budgetMs}ms — ` +
      `${expected.length} runtime key(s) left to the orphan reaper`,
  )
  return {
    keys: expected,
    failures: expected.map((key) => ({
      key,
      hostId: '',
      error: `teardown exceeded ${budgetMs}ms — left to the orphan reaper`,
    })),
  }
}

/**
 * Resize a project on its owning substrate. Surfaces SubstrateUnsupportedError
 * when the substrate can't do per-project sizing (metal today), so callers can
 * return a clean 501/409 instead of silently no-op'ing.
 */
export async function resizeProjectRuntime(
  projectId: string,
  resources: Resources,
  opts: SubstrateRouterOpts = {},
): Promise<ResizeOutcome[] | void> {
  const substrate = await getProjectSubstrate(projectId, opts)
  if (!substrate.resize) throw new SubstrateUnsupportedError('resize', substrate.kind)
  return substrate.resize(projectId, resources)
}

/**
 * Grow a bare `ws:<workspaceId>` workspace runtime's drive live (SHO-401).
 * Only metal has a per-workspace runtime with its own drive; off metal this is
 * a no-op. Returns the host's grow result so the route can report `growError`.
 */
export async function resizeWorkspaceRuntime(
  workspaceId: string,
  resources: { disk?: string },
  opts: SubstrateRouterOpts = {},
): Promise<ResizeOutcome[]> {
  const isMetalEnabled = opts._isMetalEnabled ?? (() => metalEnabled())
  if (!opts._metalSubstrate && !isMetalEnabled()) return []
  const metal = opts._metalSubstrate ?? (await makeMetalSubstrate())
  if (!metal.resizeWorkspaceRuntime) return []
  return metal.resizeWorkspaceRuntime(workspaceId, resources)
}

/**
 * Tear down a project's PUBLISHED site on EVERY substrate, best-effort. Like
 * destroyProjectRuntime, this is leak-proof during a drain/cutover: a project
 * that changed substrates could have BOTH a Knative published ksvc + DomainMapping
 * AND a metal published microVM + placement, so unpublishing only the "owner"
 * would leak the other. A no-op off Kubernetes.
 */
export async function unpublishProjectEverywhere(
  projectId: string,
  subdomain: string,
  opts: SubstrateRouterOpts = {},
): Promise<void> {
  const isK8s = opts._isKubernetes ?? defaultIsKubernetes
  if (!isK8s()) return

  const isMetalEnabled = opts._isMetalEnabled ?? (() => metalEnabled())
  const jobs: Promise<void>[] = []

  if (opts._metalSubstrate || isMetalEnabled()) {
    const metal = opts._metalSubstrate ?? (await makeMetalSubstrate())
    jobs.push(
      metal.unpublish(projectId, subdomain).catch((e) => {
        console.warn(`[substrate] metal unpublish ${projectId} failed: ${(e as any)?.message ?? e}`)
      }),
    )
  }

  const knative = opts._knativeSubstrate ?? (await makeKnativeSubstrate())
  jobs.push(
    knative.unpublish(projectId, subdomain).catch((e) => {
      console.warn(`[substrate] knative unpublish ${projectId} failed: ${(e as any)?.message ?? e}`)
    }),
  )

  await Promise.all(jobs)
}

/**
 * Suspend every dev/preview and workspace-session runtime in the lists, on the
 * substrate that owns it, and return the runtime keys that are NOT confirmed
 * stopped. A host refuses to suspend a runtime in the middle of an agent turn,
 * so a refusal is an answer the caller must see, not a success.
 *
 * Suspend, not destroy: the project's files and snapshot are kept.
 */
export async function suspendRuntimes(
  target: { workspaceIds: string[]; projectIds: string[] },
  opts: SuspendRuntimesOpts = {},
): Promise<string[]> {
  const isK8s = opts._isKubernetes ?? defaultIsKubernetes
  if (!isK8s()) return []

  const isMetalEnabled = opts._isMetalEnabled ?? (() => metalEnabled())
  const jobs: { key: string; run: () => Promise<boolean> }[] = []

  if (opts._stopMetalRuntime || isMetalEnabled()) {
    const stop =
      opts._stopMetalRuntime ??
      (await import('../metal-warm-pool-controller')).stopMetalRuntimeConfirmed
    const keys = [
      ...target.projectIds.map((id) => projectRuntimeKey(id)),
      ...target.workspaceIds.map((id) => workspaceSessionRuntimeKey(id)),
    ]
    for (const key of keys) jobs.push({ key, run: () => stop(key) })
  } else {
    const knative = opts._knativeSubstrate ?? (await makeKnativeSubstrate())
    for (const id of target.projectIds) {
      jobs.push({ key: projectRuntimeKey(id), run: async () => (await knative.stop(id), true) })
    }
  }

  const results = await Promise.all(
    jobs.map(async ({ key, run }) => {
      try {
        return (await run()) ? null : key
      } catch (err: any) {
        console.warn(`[substrate] suspend ${key} failed: ${err?.message ?? err}`)
        return key
      }
    }),
  )
  return results.filter((key): key is string => key !== null)
}

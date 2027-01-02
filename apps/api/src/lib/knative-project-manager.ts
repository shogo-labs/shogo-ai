// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Knative Project Manager
 *
 * Manages the lifecycle of per-project Knative Services:
 * - Creates Knative Services for development projects (runtime containers)
 * - Creates lightweight published services (nginx + S3 init container)
 * - Manages DomainMappings for preview and published subdomains
 * - Provides URLs for routing to project pods
 * - Handles scale-to-zero and cold starts
 *
 * Architecture:
 * Development projects: Single runtime container (agent-runtime)
 *   with emptyDir volume synced to/from S3.
 * Published apps: nginx:alpine serving static files from emptyDir,
 *   populated by an init container that syncs from S3.
 *   DomainMapping routes {subdomain}.shogo.one -> published-{projectId}.
 *
 * Used by the API to proxy requests to project-specific runtimes.
 */

import * as k8s from "@kubernetes/client-node"
import * as fs from "fs"
import { trace, SpanStatusCode } from "@opentelemetry/api"
import { generateProxyToken } from './ai-proxy-token'
import * as databaseService from '../services/database.service'
import { setPreviewRegion, clearPreviewRegion } from './cloudflare-preview-region-kv'
import { RUNTIME_CONFIG } from '@shogo/shared-runtime'
// Deep import on purpose: the barrel is mocked wholesale in several tests, and
// this is a pure naming rule, not runtime config.
import { publishedDbSecretName } from '@shogo/shared-runtime/published-database'
import { resolvePublishedRuntimeImage } from './published-image'
import { isDigestPinnedImageRef } from '@shogo/shared-runtime/published-image-ref'
import type { InstanceSizeName } from '../config/instance-sizes'
import { buildAiProxyUrl, buildToolsProxyUrl } from './cloud-urls'
import { fnv1a64 } from './advisory-lock'
import { parseProjectSettings } from './project-settings'
import { publishedRevisionState } from './published-revision-status'
import {
  buildPublishedScaleAnnotations,
  publishedContainerResources,
  publishedServiceName,
  type PublishedEnvironmentName,
  type PublishedScaleSettings,
} from './published-scale'

const knativeTracer = trace.getTracer('shogo-knative-manager')

// =============================================================================
// Configuration
// =============================================================================

const NAMESPACE = process.env.PROJECT_NAMESPACE || "shogo-workspaces"
const KNATIVE_GROUP = "serving.knative.dev"
const KNATIVE_VERSION = "v1"

// Preview subdomain configuration
// Previews live under a dedicated `*.preview.<base>` subtree owned by the
// preview-router Cloudflare Worker (terraform/modules/preview-router). The
// projectId is the FIRST DNS label so the Worker can parse it and the
// `*.preview.<base>/*` route is a valid leading-wildcard match.
// Format varies by environment:
//   Non-production: {projectId}.preview.{env}.{baseDomain}
//   Production:     {projectId}.preview.{baseDomain}
const PREVIEW_BASE_DOMAIN = process.env.PREVIEW_BASE_DOMAIN || "example.com"
const PREVIEW_ENVIRONMENT = process.env.PREVIEW_ENVIRONMENT || process.env.ENVIRONMENT || "dev"
const IS_PRODUCTION = PREVIEW_ENVIRONMENT === "production" || PREVIEW_ENVIRONMENT === "prod"

// Log preview configuration on module load
console.log(`[knative-project-manager] Preview config: PREVIEW_BASE_DOMAIN=${PREVIEW_BASE_DOMAIN}, PREVIEW_ENVIRONMENT=${PREVIEW_ENVIRONMENT}, IS_PRODUCTION=${IS_PRODUCTION}`)

// Hash a project UUID to a stable 64-bit signed BIGINT for use as a
// PostgreSQL advisory lock key. 64 bits keeps cross-collision with the
// workspace / cron advisory keyspaces negligible.
function hashProjectIdToLockKey(projectId: string): bigint {
  return fnv1a64(projectId)
}

// How long tryClaimWarmPod will poll (non-blocking) for the per-project
// advisory lock before giving up and falling back to a cold start. The wait
// never pins a pooled connection (see advisory-lock.ts), so this only bounds
// request latency under contention, not connection-pool pressure.
const WARM_CLAIM_LOCK_BUDGET_MS = 15_000

// Environment detection
const isKubernetes = () => !!process.env.KUBERNETES_SERVICE_HOST

// =============================================================================
// Kubernetes Client Setup
// =============================================================================

let k8sCustomApi: k8s.CustomObjectsApi | null = null
let k8sCoreApi: k8s.CoreV1Api | null = null

function getKubeConfig(): k8s.KubeConfig {
  const kc = new k8s.KubeConfig()

  const serviceAccountDir = "/var/run/secrets/kubernetes.io/serviceaccount"
  const caPath = `${serviceAccountDir}/ca.crt`
  const tokenPath = `${serviceAccountDir}/token`

  if (fs.existsSync(caPath) && fs.existsSync(tokenPath)) {
    const ca = fs.readFileSync(caPath, "utf8")
    const token = fs.readFileSync(tokenPath, "utf8")
    const host = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`

    kc.loadFromOptions({
      clusters: [{ name: "in-cluster", server: host, caData: Buffer.from(ca).toString("base64") }],
      users: [{ name: "in-cluster", token }],
      contexts: [{ name: "in-cluster", cluster: "in-cluster", user: "in-cluster" }],
      currentContext: "in-cluster",
    })
    console.log("[KnativeProjectManager] Loaded in-cluster config")
  } else {
    kc.loadFromDefault()
    console.log("[KnativeProjectManager] Loaded default kubeconfig")
  }

  return kc
}

function getCustomApi(): k8s.CustomObjectsApi {
  if (!k8sCustomApi) {
    const kc = getKubeConfig()
    k8sCustomApi = kc.makeApiClient(k8s.CustomObjectsApi)
  }
  return k8sCustomApi
}

// =============================================================================
// Kubernetes error classification
// =============================================================================
//
// `@kubernetes/client-node` 1.x throws `ApiException`: the status lives on
// `err.code` (a number), and `err.body` is the raw JSON **string** of the
// `Status` object — so `err.body.reason` and `err.body.code` are undefined.
// Older call sites (and our own raw-fetch helpers) put the status on
// `err.statusCode` / `err.response.statusCode` instead. Classify in one place
// so no caller has to know which shape it got.

/** Read `{ code, reason }` from an ApiException body (object or JSON string). */
function readK8sStatusBody(err: any): { code?: number; reason?: string } {
  const body = err?.body
  if (!body) return {}
  if (typeof body === 'object') {
    return { code: (body as any).code, reason: (body as any).reason }
  }
  if (typeof body !== 'string') return {}
  try {
    const parsed = JSON.parse(body)
    if (parsed && typeof parsed === 'object') {
      return { code: parsed.code, reason: parsed.reason }
    }
  } catch {
    // Not JSON (proxy HTML error page, truncated body) — no status to read.
  }
  return {}
}

/** The HTTP status of a K8s client error, whatever shape it was thrown in. */
function k8sErrorStatusCode(err: any): number | undefined {
  return err?.code ?? err?.statusCode ?? err?.response?.statusCode ?? readK8sStatusBody(err).code
}

/** 409 Conflict / reason AlreadyExists — the object is already there. */
export function isK8sAlreadyExists(err: any): boolean {
  return Boolean(
    k8sErrorStatusCode(err) === 409 ||
    readK8sStatusBody(err).reason === 'AlreadyExists' ||
    err?.message?.includes('already exists'),
  )
}

/** 404 Not Found / reason NotFound — the object is gone. */
export function isK8sNotFound(err: any): boolean {
  return k8sErrorStatusCode(err) === 404 || readK8sStatusBody(err).reason === 'NotFound'
}

/**
 * Delete a legacy PVC a teardown no longer needs.
 *
 * These PVCs predate the emptyDir + S3 layout, so "not found" is the normal
 * case. A 403 is different: the api service account does not hold
 * `delete persistentvolumeclaims` in the workspaces namespace, which is the
 * state SHO-742 §B found staging in. It used to throw, so a teardown that had
 * already deleted the ksvc and cleared the DB mapping still surfaced as
 * `[substrate] knative destroy … failed: HTTP-Code: 403 …` — a line that reads
 * like a product error and buries the real fact, that the object was left
 * behind. Record that once, naming the object, and let the teardown finish.
 *
 * The permission is deliberately NOT granted: the api only ever deletes PVCs it
 * stopped creating, and handing the app tier `delete` on every project's volume
 * would be a data-loss footgun for a cleanup of legacy leftovers.
 */
export async function deleteLegacyPvcBestEffort(
  coreApi: { deleteNamespacedPersistentVolumeClaim(args: { name: string; namespace: string }): Promise<unknown> },
  namespace: string,
  name: string,
): Promise<void> {
  try {
    await coreApi.deleteNamespacedPersistentVolumeClaim({ name, namespace })
  } catch (err: any) {
    if (isK8sNotFound(err)) return
    if (k8sErrorStatusCode(err) === 403) {
      console.warn(
        `[KnativeProjectManager] Left legacy PVC ${name} in ${namespace} behind: ` +
          'the api service account may not delete persistentvolumeclaims (403). ' +
          'The rest of the teardown completed.',
      )
      return
    }
    throw err
  }
}

/**
 * Perform a JSON Merge Patch (RFC 7386) on a Knative Service.
 * The @kubernetes/client-node library defaults to JSON Patch (RFC 6902, array
 * of operations) for PATCH calls, but we need Merge Patch (plain object).
 * This helper uses raw fetch with the correct Content-Type header.
 */
export async function mergePatchKnativeService(
  namespace: string,
  serviceName: string,
  patch: Record<string, any>,
): Promise<void> {
  const kc = getKubeConfig()
  const cluster = kc.getCurrentCluster()
  if (!cluster) throw new Error('No current K8s cluster configured')

  const user = kc.getCurrentUser()
  const url = `${cluster.server}/apis/${KNATIVE_GROUP}/${KNATIVE_VERSION}/namespaces/${namespace}/services/${serviceName}`

  const headers: Record<string, string> = {
    'Content-Type': 'application/merge-patch+json',
    'Accept': 'application/json',
  }
  if (user?.token) {
    headers['Authorization'] = `Bearer ${user.token}`
  }

  const resp = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(patch),
  })

  if (!resp.ok) {
    const body = await resp.text()
    throw new Error(`Merge-patch failed (${resp.status}): ${body}`)
  }
}

/**
 * Perform an RFC 6902 JSON Patch on a Knative Service. Unlike merge-patch,
 * JSON Patch supports a "test" operation that atomically fails the entire
 * patch if the tested path/value does not match. This enables optimistic
 * concurrency (compare-and-swap) on a specific label — used by the warm
 * pool controller to avoid trimming pods that another replica has just
 * promoted.
 *
 * Returns true if the patch succeeded, false if the `test` op failed (the
 * resource state no longer matches — caller should treat the pod as
 * "claimed by someone else" and skip it). Throws on 404 (service gone)
 * and other hard errors so callers can distinguish.
 *
 * Kubernetes returns 422 Unprocessable Entity when a test op fails. We
 * map that to `false` for ergonomic CAS semantics.
 */
export async function jsonPatchKnativeService(
  namespace: string,
  serviceName: string,
  ops: Array<{ op: 'test' | 'replace' | 'add' | 'remove'; path: string; value?: unknown }>,
): Promise<boolean> {
  const kc = getKubeConfig()
  const cluster = kc.getCurrentCluster()
  if (!cluster) throw new Error('No current K8s cluster configured')

  const user = kc.getCurrentUser()
  const url = `${cluster.server}/apis/${KNATIVE_GROUP}/${KNATIVE_VERSION}/namespaces/${namespace}/services/${serviceName}`

  const headers: Record<string, string> = {
    'Content-Type': 'application/json-patch+json',
    'Accept': 'application/json',
  }
  if (user?.token) {
    headers['Authorization'] = `Bearer ${user.token}`
  }

  const resp = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(ops),
  })

  if (resp.ok) return true

  const body = await resp.text()
  // 422 = test op failed (label value doesn't match expected). Return
  // false so caller can treat this as a lost race without raising.
  if (resp.status === 422) return false

  const err: any = new Error(`JSON-patch failed (${resp.status}): ${body}`)
  err.statusCode = resp.status
  if (resp.status === 404) err.code = 404
  throw err
}

function getCoreApi(): k8s.CoreV1Api {
  if (!k8sCoreApi) {
    const kc = getKubeConfig()
    k8sCoreApi = kc.makeApiClient(k8s.CoreV1Api)
  }
  return k8sCoreApi
}

/** Per-service Secret holding a published server's runtime credentials (SEC-2). */
export function publishedRuntimeSecretName(serviceName: string): string {
  return `${serviceName}-runtime`
}

/**
 * Create or replace an Opaque Secret. Credentials go here and reach the pod
 * through `secretKeyRef`, never as literal env values in the ksvc spec (where
 * anyone who can read Deployments/ksvcs sees them).
 */
async function upsertOpaqueSecret(
  namespace: string,
  name: string,
  data: Record<string, string>,
  labels: Record<string, string>,
): Promise<void> {
  const api = getCoreApi()
  const body: k8s.V1Secret = {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name, namespace, labels },
    type: 'Opaque',
    stringData: data,
  }
  try {
    await api.createNamespacedSecret({ namespace, body })
  } catch (err: any) {
    if (!isK8sAlreadyExists(err)) throw err
    await api.replaceNamespacedSecret({ name, namespace, body })
  }
}

// =============================================================================
// Types
// =============================================================================

export interface ProjectPodStatus {
  exists: boolean
  ready: boolean
  url: string | null
  replicas: number
  /** Last ready condition message */
  message?: string
  /** Time when the service was created */
  createdAt?: string
  /** Time when the service was last updated */
  updatedAt?: string
  /** Preview subdomain URL (when DomainMapping exists) */
  previewUrl?: string
}

/**
 * Build the preview subdomain for a project.
 * Previews sit under a dedicated `*.preview.<base>` subtree owned by the
 * preview-router Worker. The projectId is the first DNS label.
 * Format varies by environment:
 *   Non-production: {projectId}.preview.{env}.{baseDomain}
 *   Production:     {projectId}.preview.{baseDomain}
 */
export function getPreviewSubdomain(projectId: string): string {
  if (IS_PRODUCTION) {
    // Production: {id}.preview.shogo.ai
    return `${projectId}.preview.${PREVIEW_BASE_DOMAIN}`
  }
  // Non-production (staging, dev, etc.): {id}.preview.{env}.shogo.ai
  return `${projectId}.preview.${PREVIEW_ENVIRONMENT}.${PREVIEW_BASE_DOMAIN}`
}

/**
 * Get the full preview URL for a project (with https://)
 */
export function getPreviewUrl(projectId: string): string {
  return `https://${getPreviewSubdomain(projectId)}`
}

/**
 * Build the public per-port preview subdomain (Phase 3, Tier 2 docker
 * project class plan) — `{port}--{projectId}.preview.<base>`. The `--`
 * separator is unambiguous because `projectId` is always a UUID (no
 * hyphens-as-separators collision: UUIDs only ever use single hyphens, so
 * splitting on the first `--` occurrence is safe — see the preview-router
 * Worker's `projectIdFromHost`). Only meaningful for a port whose current
 * `visibility` is `'preview'` (`lib/project-ports.ts`); the API-side render
 * handler re-checks that regardless of what URL is minted here.
 */
export function getPortPreviewSubdomain(projectId: string, port: number): string {
  return `${port}--${getPreviewSubdomain(projectId)}`
}

/** Get the full public per-port preview URL for a project (with https://) */
export function getPortPreviewUrl(projectId: string, port: number): string {
  return `https://${getPortPreviewSubdomain(projectId, port)}`
}

export interface ProjectPodInfo {
  projectId: string
  name: string
  status: ProjectPodStatus
}

export interface KnativeProjectManagerConfig {
  namespace?: string
  image?: string
  idleTimeoutSeconds?: number
  memoryLimit?: string
  cpuLimit?: string
  /** S3 bucket for workspaces storage */
  s3WorkspacesBucket?: string
  /** S3 endpoint URL (for MinIO or custom S3) */
  s3Endpoint?: string
  /** S3 region */
  s3Region?: string
  /** Enable S3 path-style access (for MinIO) */
  s3ForcePathStyle?: boolean
  /** Shared PostgreSQL configuration (CloudNativePG) */
  postgres?: {
    /** Enable shared PostgreSQL database provisioning (default: true) */
    enabled?: boolean
  }
}

// =============================================================================
// KnativeProjectManager
// =============================================================================

export class KnativeProjectManager {
  private namespace: string
  private image: string
  private idleTimeoutSeconds: number
  private memoryLimit: string
  private cpuLimit: string
  private s3WorkspacesBucket: string | null
  private s3Endpoint: string | null
  private s3Region: string
  private s3ForcePathStyle: boolean
  // Shared PostgreSQL configuration (CloudNativePG)
  private postgresEnabled: boolean

  constructor(config: KnativeProjectManagerConfig = {}) {
    this.namespace = config.namespace || NAMESPACE
    this.image = config.image || RUNTIME_CONFIG.image()
    // Default 30 min: scale-to-zero retention has to outlast normal
    // user-think-time between chat turns. The previous 300s caused
    // pods to recycle between every message, forcing cold-start S3
    // restores that block the runtime's `/ready` probe.
    this.idleTimeoutSeconds = config.idleTimeoutSeconds || parseInt(process.env.PROJECT_IDLE_TIMEOUT || "1800", 10)
    this.memoryLimit = config.memoryLimit || "2Gi"
    this.cpuLimit = config.cpuLimit || "1000m"
    this.s3WorkspacesBucket = config.s3WorkspacesBucket || process.env.S3_WORKSPACES_BUCKET || null
    this.s3Endpoint = config.s3Endpoint || process.env.S3_ENDPOINT || null
    this.s3Region = config.s3Region || process.env.S3_REGION || "us-east-1"
    this.s3ForcePathStyle = config.s3ForcePathStyle ?? (process.env.S3_FORCE_PATH_STYLE === "true")
    // Shared PostgreSQL configuration (CloudNativePG cluster)
    this.postgresEnabled = config.postgres?.enabled ?? (process.env.POSTGRES_ENABLED !== "false")
  }

  /**
   * Get the internal cluster URL for a project pod by convention (project-{id}).
   * For promoted warm pods with custom service names, use resolveProjectPodUrl().
   */
  getProjectPodUrl(projectId: string): string {
    if (!isKubernetes()) {
      throw new Error("KnativeProjectManager requires Kubernetes environment")
    }
    return `http://project-${projectId}.${this.namespace}.svc.cluster.local`
  }

  /**
   * Resolve the actual service URL for a project, checking DB mapping first.
   * Falls back to the project-{id} convention for legacy projects.
   */
  async resolveProjectPodUrl(projectId: string): Promise<string> {
    if (!isKubernetes()) {
      throw new Error("KnativeProjectManager requires Kubernetes environment")
    }

    try {
      const { prisma } = await import('./prisma')
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { knativeServiceName: true },
      })

      if (project?.knativeServiceName) {
        return `http://${project.knativeServiceName}.${this.namespace}.svc.cluster.local`
      }
    } catch (err: any) {
      console.error(`[KnativeProjectManager] Failed to look up knativeServiceName for ${projectId}:`, err.message)
    }

    return `http://project-${projectId}.${this.namespace}.svc.cluster.local`
  }

  /**
   * Check if a project's Knative Service exists and get its status.
   * Checks both the DB-mapped service name and the legacy project-{id} convention.
   */
  async getStatus(projectId: string): Promise<ProjectPodStatus> {
    const serviceName = await this.resolveServiceName(projectId)
    return this.getServiceStatus(serviceName, projectId)
  }

  async getServiceStatus(serviceName: string, projectId: string): Promise<ProjectPodStatus> {
    try {
      const api = getCustomApi()
      const response = await api.getNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: "services",
        name: serviceName,
      })

      const service = response as any
      const metadata = service.metadata || {}
      const status = service.status || {}
      const conditions = status.conditions || []
      const readyCondition = conditions.find((c: any) => c.type === "Ready")
      const ready = readyCondition?.status === "True"

      // A Knative Service's status carries NO replica count — `actualReplicas`
      // lives on the backing Revision. Reading it off `service.status` always
      // yielded `undefined → 0` (see warm-pool-controller.getRevisionReplicaMap,
      // prod incident 2026-06-08), which silently broke the metal drain probe:
      // `replicas` was permanently 0, so a genuinely-live project looked
      // scaled-to-zero and SHOGO_METAL_DRAIN_MODE drained it onto metal
      // mid-session. Resolve the live count from the ready Revision so
      // `replicas` is actually meaningful for `drainLiveKnativeUrl`.
      const readyRevName = status.latestReadyRevisionName
      const replicas =
        ready && readyRevName
          ? await this.getRevisionReplicas(readyRevName)
          : status.actualReplicas || 0

      return {
        exists: true,
        ready,
        url: status.url || `http://${serviceName}.${this.namespace}.svc.cluster.local`,
        replicas,
        message: readyCondition?.message,
        createdAt: metadata.creationTimestamp,
        updatedAt: status.observedGeneration ? metadata.generation?.toString() : undefined,
      }
    } catch (error: any) {
      if (isK8sNotFound(error)) {
        return { exists: false, ready: false, url: null, replicas: 0 }
      }
      throw error
    }
  }

  /**
   * Live replica count for a single Knative Revision (`status.actualReplicas`).
   * The number lives on the Revision, not the Service — see getServiceStatus.
   *
   * Failure is deliberately non-fatal and returns 0 ("treat as not-live"):
   *  - a 403 (the `revisions` RBAC gap that hit prod-india) or any transient
   *    error must NOT throw here, or it would take down every getStatus caller;
   *  - for the drain probe, 0 is the SAFE default — an unknown/limited-RBAC
   *    state routes the open to metal rather than risk dual-running, and the
   *    warm-pool path already treats "cold" as the claimable default.
   */
  private async getRevisionReplicas(revisionName: string): Promise<number> {
    try {
      const api = getCustomApi()
      const resp = await api.getNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: "revisions",
        name: revisionName,
      })
      return (resp as any).status?.actualReplicas ?? 0
    } catch (err: any) {
      console.warn(
        `[KnativeProjectManager] Failed to read revision ${revisionName} replicas (treating as not-live):`,
        err?.message,
      )
      return 0
    }
  }

  /**
   * Create a DomainMapping for the project's preview subdomain.
   * Maps {projectId}.preview.{env}.{domain} to the Knative Service.
   * @param serviceName - Override the target service name (defaults to project-{id}).
   *   Pass the warm pool service name when the project is served by a warm pod.
   */
  async createPreviewDomainMapping(projectId: string, serviceName?: string): Promise<void> {
    const domainName = getPreviewSubdomain(projectId)
    const resolvedServiceName = serviceName || `project-${projectId}`
    
    console.log(`[KnativeProjectManager] Creating DomainMapping: ${domainName} -> ${resolvedServiceName}`)
    
    const api = getCustomApi()
    
    const domainMapping = {
      apiVersion: `${KNATIVE_GROUP}/v1beta1`,
      kind: "DomainMapping",
      metadata: {
        name: domainName,
        namespace: this.namespace,
        labels: {
          "app.kubernetes.io/part-of": "shogo",
          "shogo.io/project": projectId,
          "shogo.io/component": "preview-domain",
        },
      },
      spec: {
        ref: {
          name: resolvedServiceName,
          kind: "Service",
          apiVersion: `${KNATIVE_GROUP}/${KNATIVE_VERSION}`,
        },
      },
    }
    
    try {
      await api.createNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: "v1beta1",
        namespace: this.namespace,
        plural: "domainmappings",
        body: domainMapping,
      })
      console.log(`[KnativeProjectManager] Created DomainMapping: ${domainName}`)
    } catch (error: any) {
      if (isK8sAlreadyExists(error)) {
        console.log(`[KnativeProjectManager] DomainMapping ${domainName} already exists — updating target to ${resolvedServiceName}`)
        await this.updatePreviewDomainMapping(projectId, resolvedServiceName)
      } else {
        console.error(`[KnativeProjectManager] Failed to create DomainMapping ${domainName}:`, error)
        throw error
      }
    }

    // Record this preview's hosting region in Workers KV so the
    // `*.preview.shogo.ai` router Worker resolveOverrides cross-region traffic
    // to this cluster's Kourier LB. Replaces the per-preview CF DNS record
    // (which hit the zone's 200-record quota). No-op when CF_* env vars are
    // unset (single-region / local dev); the `*.preview.shogo.ai` wildcard then
    // routes to the default region as the fallback.
    await setPreviewRegion(projectId)
  }

  /**
   * Update an existing preview DomainMapping to point to a different Knative Service.
   * Used when a warm pool pod is evicted and re-assigned to a new pod.
   * Uses raw fetch with merge-patch+json content type since the K8s client
   * defaults to JSON Patch (RFC 6902) which doesn't work for spec.ref updates.
   */
  async updatePreviewDomainMapping(projectId: string, newServiceName: string): Promise<void> {
    const domainName = getPreviewSubdomain(projectId)

    const patch = {
      spec: {
        ref: {
          name: newServiceName,
          kind: "Service",
          apiVersion: `${KNATIVE_GROUP}/${KNATIVE_VERSION}`,
        },
      },
    }

    const kc = getKubeConfig()
    const cluster = kc.getCurrentCluster()
    if (!cluster) throw new Error('No current K8s cluster configured')

    const user = kc.getCurrentUser()
    const url = `${cluster.server}/apis/${KNATIVE_GROUP}/v1beta1/namespaces/${this.namespace}/domainmappings/${domainName}`

    const headers: Record<string, string> = {
      'Content-Type': 'application/merge-patch+json',
      'Accept': 'application/json',
    }
    if (user?.token) {
      headers['Authorization'] = `Bearer ${user.token}`
    }

    try {
      const resp = await fetch(url, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(patch),
      })

      if (resp.ok) {
        console.log(`[KnativeProjectManager] Updated DomainMapping ${domainName} -> ${newServiceName}`)
      } else if (resp.status === 404) {
        console.log(`[KnativeProjectManager] DomainMapping ${domainName} not found — creating fresh`)
        await this.createPreviewDomainMapping(projectId, newServiceName)
      } else {
        const body = await resp.text()
        console.error(`[KnativeProjectManager] Failed to update DomainMapping ${domainName}: ${resp.status} ${body}`)
      }
    } catch (error: any) {
      console.error(`[KnativeProjectManager] Failed to update DomainMapping ${domainName}:`, error)
      throw error
    }
  }

  /**
   * Delete a project's preview DomainMapping.
   */
  async deletePreviewDomainMapping(projectId: string): Promise<void> {
    const domainName = getPreviewSubdomain(projectId)
    const api = getCustomApi()
    
    try {
      await api.deleteNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: "v1beta1",
        namespace: this.namespace,
        plural: "domainmappings",
        name: domainName,
      })
      console.log(`[KnativeProjectManager] Deleted DomainMapping: ${domainName}`)
    } catch (error: any) {
      if (!isK8sNotFound(error)) {
        console.error(`[KnativeProjectManager] Failed to delete DomainMapping ${domainName}:`, error)
        throw error
      }
    }

    // Remove the preview's region mapping from Workers KV (no-op when
    // unconfigured). Best-effort: a leftover entry only ever resolves to a
    // stale-but-proxied region and is overwritten on the next assignment.
    await clearPreviewRegion(projectId)
  }

  /**
   * List all project pods in the namespace.
   */
  async listProjects(): Promise<ProjectPodInfo[]> {
    try {
      const api = getCustomApi()
      const response = await api.listNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: "services",
        labelSelector: "shogo.io/component=runtime",
      })

      const items = (response as any).items || []
      const projects: ProjectPodInfo[] = []

      for (const service of items) {
        const projectId = service.metadata?.labels?.["shogo.io/project"]
        if (!projectId) continue

        const status = service.status || {}
        const conditions = status.conditions || []
        const readyCondition = conditions.find((c: any) => c.type === "Ready")

        projects.push({
          projectId,
          name: service.metadata?.name,
          status: {
            exists: true,
            ready: readyCondition?.status === "True",
            url: status.url || this.getProjectPodUrl(projectId),
            replicas: status.actualReplicas || 0,
            message: readyCondition?.message,
            createdAt: service.metadata?.creationTimestamp,
          },
        })
      }

      return projects
    } catch (error: any) {
      console.error("[KnativeProjectManager] Failed to list projects:", error)
      throw error
    }
  }

  /**
   * List all Knative services in the namespace (agent-runtime).
   * Used by the infra metrics collector to count all running pods.
   */
  async listAllServices(): Promise<ProjectPodInfo[]> {
    try {
      const api = getCustomApi()
      const response = await api.listNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: "services",
        labelSelector: "app.kubernetes.io/part-of=shogo",
      })

      const items = (response as any).items || []
      const services: ProjectPodInfo[] = []

      for (const service of items) {
        const projectId = service.metadata?.labels?.["shogo.io/project"] || service.metadata?.name || ''
        const status = service.status || {}
        const conditions = status.conditions || []
        const readyCondition = conditions.find((c: any) => c.type === "Ready")

        services.push({
          projectId,
          name: service.metadata?.name,
          status: {
            exists: true,
            ready: readyCondition?.status === "True",
            url: status.url || '',
            replicas: status.actualReplicas || 0,
            message: readyCondition?.message,
            createdAt: service.metadata?.creationTimestamp,
          },
        })
      }

      return services
    } catch (error: any) {
      console.error("[KnativeProjectManager] Failed to list all services:", error)
      throw error
    }
  }

  /**
   * Create a Knative Service for a project.
   * Also creates the PVC for project storage if it doesn't exist.
   *
   * Deduplicates concurrent calls — if multiple requests arrive for the same project,
   * they share a single creation promise (prevents duplicate DB provisioning and K8s resource races).
   */
  async createProject(projectId: string): Promise<string> {
    // Check if there's already a pending creation for this project
    const pending = pendingCreateRequests.get(projectId)
    if (pending) {
      const waitTime = Date.now() - pending.startTime
      console.log(`[KnativeProjectManager] Joining existing createProject for ${projectId} (already in progress ${waitTime}ms)`)
      return pending.promise
    }

    const startTime = Date.now()
    const createPromise = this._doCreateProject(projectId)

    // Store the pending request so concurrent callers can join
    pendingCreateRequests.set(projectId, {
      promise: createPromise,
      startTime,
    })

    // Ensure cleanup happens regardless of outcome
    createPromise.finally(() => {
      pendingCreateRequests.delete(projectId)
    })

    // Safety cleanup for stale entries (in case of memory leaks)
    setTimeout(() => {
      const entry = pendingCreateRequests.get(projectId)
      if (entry && Date.now() - entry.startTime > 5 * 60 * 1000) {
        console.log(`[KnativeProjectManager] Cleaning up stale createProject request for ${projectId}`)
        pendingCreateRequests.delete(projectId)
      }
    }, 5 * 60 * 1000)

    return createPromise
  }

  /**
   * Internal implementation of project creation (called once per project, guarded by dedup map).
   */
  private async _doCreateProject(projectId: string): Promise<string> {
    const createStartTime = Date.now()
    console.log(`[KnativeProjectManager] Creating project: ${projectId}`)

    // Check if already exists
    const statusCheckStart = Date.now()
    const status = await this.getStatus(projectId)
    console.log(`[KnativeProjectManager] Status check took ${Date.now() - statusCheckStart}ms`)
    
    if (status.exists) {
      console.log(`[KnativeProjectManager] Project ${projectId} already exists (total: ${Date.now() - createStartTime}ms)`)
      return this.getProjectPodUrl(projectId)
    }

    // Create PVC first - needed for project code storage
    const pvcStartTime = Date.now()
    await this.ensurePVC(projectId)
    console.log(`[KnativeProjectManager] PVC creation took ${Date.now() - pvcStartTime}ms`)

    // Create Knative Service
    const ksvcStartTime = Date.now()
    const service = await this.buildKnativeService(projectId)
    const api = getCustomApi()

    try {
      await api.createNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: "services",
        body: service,
      })

      const ksvcDuration = Date.now() - ksvcStartTime
      const totalDuration = Date.now() - createStartTime
      console.log(`[KnativeProjectManager] Created Knative Service: project-${projectId} (ksvc: ${ksvcDuration}ms, total: ${totalDuration}ms)`)
    } catch (error: any) {
      // Handle race condition: if service already exists (409), that's fine
      if (isK8sAlreadyExists(error)) {
        console.log(`[KnativeProjectManager] Project ${projectId} already exists (race condition handled) (total: ${Date.now() - createStartTime}ms)`)
      } else {
        // Re-throw other errors
        throw error
      }
    }
    
    // Create DomainMapping for preview subdomain (non-blocking, log errors but don't fail)
    try {
      await this.createPreviewDomainMapping(projectId)
    } catch (error: any) {
      console.error(`[KnativeProjectManager] Failed to create preview DomainMapping for ${projectId}:`, error.message)
    }

    // Save the service name in the database for routing
    try {
      const { prisma } = await import('./prisma')
      await prisma.project.update({
        where: { id: projectId },
        data: { knativeServiceName: `project-${projectId}` },
      })
    } catch (err: any) {
      console.error(`[KnativeProjectManager] Failed to save knativeServiceName for ${projectId}:`, err.message)
    }
    
    return this.getProjectPodUrl(projectId)
  }

  /**
   * Delete a project's Knative Service, DomainMapping, and PVCs.
   * Handles both promoted warm pods (custom service name) and legacy project-{id} services.
   */
  async deleteProject(projectId: string): Promise<void> {
    console.log(`[KnativeProjectManager] Deleting project: ${projectId}`)

    const api = getCustomApi()
    const coreApi = getCoreApi()

    // Delete preview DomainMapping first
    try {
      await this.deletePreviewDomainMapping(projectId)
    } catch (error: any) {
      console.error(`[KnativeProjectManager] Failed to delete preview DomainMapping for ${projectId}:`, error.message)
    }

    // Best-effort teardown of any bring-your-own custom domains (Cloudflare
    // for SaaS custom hostnames + Worker KV map). The CustomDomain rows
    // cascade-delete with the Project, but the external CF resources would
    // otherwise orphan — so remove them here while the rows are still
    // readable. Never throws.
    try {
      const { prisma } = await import('./prisma')
      const domains = await prisma.customDomain.findMany({
        where: { projectId },
        select: { cfCustomHostnameId: true, hostname: true },
      })
      if (domains.length > 0) {
        const { deleteCustomHostname, deleteHostnameMapping } = await import('./cloudflare-custom-hostnames')
        for (const d of domains) {
          if (d.cfCustomHostnameId) await deleteCustomHostname(d.cfCustomHostnameId)
          await deleteHostnameMapping(d.hostname)
        }
        console.log(`[KnativeProjectManager] Tore down ${domains.length} custom domain(s) for ${projectId}`)
      }
    } catch (error: any) {
      console.error(`[KnativeProjectManager] Failed to tear down custom domains for ${projectId}:`, error?.message ?? error)
    }

    // Resolve the actual service name (may be a promoted warm pod)
    const serviceName = await this.resolveServiceName(projectId)

    // Delete the Knative Service
    try {
      await api.deleteNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: "services",
        name: serviceName,
      })
      console.log(`[KnativeProjectManager] Deleted Knative Service: ${serviceName}`)
    } catch (error: any) {
      if (!isK8sNotFound(error)) throw error
    }

    // Also try deleting the legacy project-{id} service if the resolved name is different
    if (serviceName !== `project-${projectId}`) {
      try {
        await api.deleteNamespacedCustomObject({
          group: KNATIVE_GROUP,
          version: KNATIVE_VERSION,
          namespace: this.namespace,
          plural: "services",
          name: `project-${projectId}`,
        })
        console.log(`[KnativeProjectManager] Deleted legacy Knative Service: project-${projectId}`)
      } catch (error: any) {
        if (!isK8sNotFound(error)) throw error
      }
    }

    // Clear the DB mapping
    try {
      const { prisma } = await import('./prisma')
      await prisma.project.update({
        where: { id: projectId },
        data: { knativeServiceName: null },
      })
    } catch {
      // Project may already be deleted from DB
    }

    // Note: Both project code and postgres now use emptyDir + S3 sync/backup
    // Cleanup legacy PVCs if they exist from older deployments
    await deleteLegacyPvcBestEffort(coreApi, this.namespace, `pvc-project-${projectId}`)

    // Cleanup legacy PostgreSQL PVC if exists from older deployments
    await deleteLegacyPvcBestEffort(coreApi, this.namespace, `pvc-postgres-${projectId}`)
  }

  /**
   * Wait for a project's pod to be ready.
   * Performs both Knative status checks and active health probes.
   */
  async waitForReady(projectId: string, timeoutMs: number = 60000): Promise<void> {
    const startTime = Date.now()
    let pollCount = 0
    let firstReadyTime: number | null = null

    console.log(`[KnativeProjectManager] waitForReady started for ${projectId} (timeout: ${timeoutMs}ms)`)

    while (Date.now() - startTime < timeoutMs) {
      pollCount++
      const elapsed = Date.now() - startTime
      const status = await this.getStatus(projectId)
      
      if (status.ready) {
        if (!firstReadyTime) {
          firstReadyTime = Date.now() - startTime
          console.log(`[KnativeProjectManager] Project ${projectId} Knative status=ready at ${firstReadyTime}ms (poll #${pollCount})`)
        }
        
        // Double-check with an active health probe
        const healthCheckStart = Date.now()
        const healthy = await this.healthCheck(projectId)
        const healthCheckDuration = Date.now() - healthCheckStart
        
        if (healthy) {
          const totalDuration = Date.now() - startTime
          console.log(`[KnativeProjectManager] Project ${projectId} is ready and healthy (health check: ${healthCheckDuration}ms, total wait: ${totalDuration}ms, polls: ${pollCount})`)
          return
        }
        console.log(`[KnativeProjectManager] Project ${projectId} reports ready but health check failed (${healthCheckDuration}ms), retrying... (elapsed: ${elapsed}ms)`)
      } else {
        // Log status periodically (every 5 polls = ~5 seconds)
        if (pollCount % 5 === 0) {
          console.log(`[KnativeProjectManager] Project ${projectId} not ready yet (replicas: ${status.replicas}, elapsed: ${elapsed}ms, poll #${pollCount})`)
        }
      }
      
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }

    const totalDuration = Date.now() - startTime
    console.log(`[KnativeProjectManager] Project ${projectId} TIMEOUT after ${totalDuration}ms (polls: ${pollCount}, first ready: ${firstReadyTime || 'never'}ms)`)
    throw new Error(`Project ${projectId} did not become ready within ${timeoutMs}ms`)
  }

  /**
   * Perform an active health check on a project's pod.
   * Returns true if the pod is responding and ready to handle requests.
   * Uses /ready endpoint which verifies the project directory exists.
   *
   * Resolves the actual Knative Service via the DB so warm-pool-promoted
   * projects (whose service name is `warm-pool-*`, not `project-{id}`) are
   * probed at the correct hostname. Using the legacy `project-{id}`
   * convention here causes NXDOMAIN and waitForReady() loops until timeout.
   */
  async healthCheck(projectId: string): Promise<boolean> {
    let url: string
    try {
      url = await this.resolveProjectPodUrl(projectId)
    } catch (error: any) {
      console.warn(`[KnativeProjectManager] healthCheck: failed to resolve pod URL for ${projectId}: ${error?.message || error}`)
      return false
    }
    try {
      const response = await fetch(`${url}/ready`, {
        method: "GET",
        signal: AbortSignal.timeout(5000), // 5 second timeout
      })
      return response.ok
    } catch (error) {
      // Health check failed - pod not ready or not responding
      return false
    }
  }

  /**
   * Scale a project to a specific number of replicas.
   * Resolves the actual Knative Service name from the DB before scaling.
   */
  async scaleProject(projectId: string, replicas: number): Promise<void> {
    const serviceName = await this.resolveServiceName(projectId)
    
    const patch = {
      spec: {
        template: {
          metadata: {
            annotations: {
              "autoscaling.knative.dev/min-scale": replicas.toString(),
            },
          },
        },
      },
    }

    await mergePatchKnativeService(this.namespace, serviceName, patch)

    console.log(`[KnativeProjectManager] Scaled project ${projectId} (service: ${serviceName}) to ${replicas} replica(s)`)
  }

  /**
   * Set the min-scale on a *published* service (`published-{projectId}`)
   * without a rebuild. Backs the "Always on" toggle: `minScale=1` keeps a
   * warm replica (no cold start for visitors), `minScale=0` restores
   * scale-to-zero. Unlike `scaleProject`, the service name is fixed
   * (`published-{projectId}`) and not resolved from `knativeServiceName`,
   * which points at the project's preview/runtime service.
   *
   * A merge-patch on the template annotation rolls a new revision, so a live
   * always-on flip reschedules in place. No-ops gracefully (404) if the
   * published service doesn't exist yet — the publish flow seeds min-scale at
   * create time from `Project.publishedAlwaysOn`.
   */
  async setPublishedMinScale(
    projectId: string,
    minScale: number,
    environment: PublishedEnvironmentName = 'production',
  ): Promise<void> {
    const serviceName = publishedServiceName(projectId, environment)
    const patch = {
      spec: {
        template: {
          metadata: {
            annotations: {
              "autoscaling.knative.dev/min-scale": String(minScale),
            },
          },
        },
      },
    }
    await mergePatchKnativeService(this.namespace, serviceName, patch)
    console.log(
      `[KnativeProjectManager] Set published service ${serviceName} min-scale=${minScale}`,
    )
  }

  /**
   * Apply a full scale setting (min/max replicas + size tier) to a published
   * environment without a republish. A merge-patch on the template rolls a new
   * revision, so the change takes effect in place; the image is unchanged.
   */
  async setPublishedScale(
    projectId: string,
    settings: PublishedScaleSettings,
    environment: PublishedEnvironmentName = 'production',
  ): Promise<void> {
    const serviceName = publishedServiceName(projectId, environment)
    const patch = {
      spec: {
        template: {
          metadata: {
            annotations: buildPublishedScaleAnnotations(settings),
          },
          spec: {
            containers: [
              {
                name: RUNTIME_CONFIG.containerName,
                resources: publishedContainerResources(settings.size),
              },
            ],
          },
        },
      },
    }
    await mergePatchKnativeService(this.namespace, serviceName, patch)
    console.log(
      `[KnativeProjectManager] Set published service ${serviceName} scale ` +
        `min=${settings.minReplicas} max=${settings.maxReplicas} size=${settings.size}`,
    )
  }

  /**
   * In-cluster URL of a *published* service (`published-{projectId}`). When the
   * service is scaled to zero this address routes through the Knative activator,
   * so a request to it both reports readiness AND triggers scale-from-zero.
   */
  publishedServiceUrl(projectId: string, environment: PublishedEnvironmentName = 'production'): string {
    return `http://${publishedServiceName(projectId, environment)}.${this.namespace}.svc.cluster.local`
  }

  /**
   * Active health probe against a *published* service (`published-{projectId}`),
   * NOT the project's preview/runtime service (that's `healthCheck`). Hitting
   * `/ready` through the cluster-internal address nudges the Knative activator
   * to scale the published pod up from zero, so this doubles as a wake trigger.
   *
   * Returns true only when the published pod answers `/ready` with 2xx (in
   * published mode `/ready` gates on the inner API server being healthy — see
   * packages/agent-runtime/src/published-readiness.ts). A short timeout keeps
   * this non-blocking: the visitor's loading page polls repeatedly rather than
   * holding one long request open across a multi-minute cold start.
   */
  async healthCheckPublished(
    projectId: string,
    timeoutMs: number = 5000,
    environment: PublishedEnvironmentName = 'production',
  ): Promise<boolean> {
    return this.probePublishedHealth(this.publishedServiceUrl(projectId, environment), timeoutMs)
  }

  /**
   * Does the published pod's API answer, or is only its static build being served?
   *
   * `response.ok` was never evidence of readiness: a published app answers every
   * unmatched path with `index.html`, so `/ready` on a deployed artifact returns
   * the SPA document with a 200 (measured on two staging pods — `/ready` was
   * `text/html`, `/health` was the app's JSON). A status-only probe therefore
   * went green for a pod whose inner API was down. Readiness has to be a JSON
   * body from a route the app itself serves: `/health` on a generated server,
   * `/ready` on the shared runtime in published mode. HTML from either is not
   * ready, and neither is a 2xx that carries no JSON.
   */
  private async probePublishedHealth(baseUrl: string, timeoutMs: number): Promise<boolean> {
    for (const path of ["/health", "/ready"]) {
      try {
        const response = await fetch(`${baseUrl}${path}`, {
          method: "GET",
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!response.ok) continue
        const contentType = response.headers.get("content-type") ?? ""
        if (!contentType.includes("json")) continue
        const body = (await response.json().catch(() => null)) as
          | { ok?: boolean; ready?: boolean }
          | null
        if (body?.ok === true || body?.ready === true) return true
      } catch {
        // Timeout / connection refused / still cold-starting — not ready yet. The
        // request still reached the activator, so scale-from-zero is in flight.
      }
    }
    return false
  }

  /**
   * In-cluster URL of any ksvc in this manager's namespace, by name. The
   * cutover rehearsal's service has no environment, so `publishedServiceUrl`
   * (which derives a name from one) cannot address it.
   */
  serviceUrlForName(name: string): string {
    return `http://${name}.${this.namespace}.svc.cluster.local`
  }

  /** Readiness probe of a ksvc addressed by name (rehearsal services). */
  async healthCheckServiceName(name: string, timeoutMs: number = 5000): Promise<boolean> {
    return this.probePublishedHealth(this.serviceUrlForName(name), timeoutMs)
  }

  /**
   * Delete a ksvc by name. The rehearsal's service is not any environment's, so
   * `deletePublishedService(projectId, environment)` cannot reach it and a
   * leftover would keep a pod (and its traffic-free DomainMapping) around.
   */
  async deleteServiceByName(name: string): Promise<void> {
    const api = getCustomApi()
    try {
      await api.deleteNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: "services",
        name,
      })
    } catch (err: any) {
      const statusCode = err?.response?.statusCode || err?.statusCode || err?.body?.code
      if (statusCode === 404) return
      throw err
    }
  }

  /**
   * The pods currently backing a published environment. This is the source of
   * truth for the Deployment tab's replica count (SHO-308 §4) — not metal VM
   * state, and not a cached number.
   */
  async listPublishedPods(
    projectId: string,
    environment: PublishedEnvironmentName = 'production',
  ): Promise<Array<{
    name: string
    phase: string
    ready: boolean
    restarts: number
    startedAt: string | null
    revision: string | null
  }>> {
    const serviceName = publishedServiceName(projectId, environment)
    const coreApi = getCoreApi()
    const res = await coreApi.listNamespacedPod({
      namespace: this.namespace,
      labelSelector: `serving.knative.dev/service=${serviceName}`,
    })
    const items = ((res as any).items ?? []) as any[]
    return items.map((pod) => {
      const statuses = (pod.status?.containerStatuses ?? []) as any[]
      const ready = statuses.length > 0 && statuses.every((s) => s.ready === true)
      const restarts = statuses.reduce((sum, s) => sum + (s.restartCount ?? 0), 0)
      return {
        name: pod.metadata?.name ?? '',
        phase: pod.status?.phase ?? 'Unknown',
        ready,
        restarts,
        startedAt: pod.status?.startTime ?? null,
        revision: pod.metadata?.labels?.['serving.knative.dev/revision'] ?? null,
      }
    })
  }

  /**
   * Ready-pod count per published service, from ONE namespace-wide pod list.
   *
   * The metering cron used to call `listPublishedPods` once per published
   * environment (~725 on prod, of which ~250 have a ksvc), which is one API
   * round-trip per row per minute per region. This returns the same numbers —
   * `published-{projectId}` (production) and `published-{projectId}-staging` —
   * keyed by service name so a caller can look each environment up.
   *
   * `serving.knative.dev/service` is present on every pod a ksvc owns, which
   * is why the selector is on that label and not `shogo.io/component`: running
   * pods do not carry the component label, only the service does.
   */
  async listPublishedPodCounts(): Promise<Map<string, number>> {
    const coreApi = getCoreApi()
    const res = await coreApi.listNamespacedPod({
      namespace: this.namespace,
      labelSelector: 'serving.knative.dev/service',
    })
    const items = ((res as any).items ?? []) as any[]
    const counts = new Map<string, number>()
    for (const pod of items) {
      const service: string | undefined = pod.metadata?.labels?.['serving.knative.dev/service']
      // Only published services; every other ksvc in the namespace (preview /
      // workspace runtimes) is metered elsewhere.
      if (!service || !service.startsWith('published-')) continue
      const statuses = (pod.status?.containerStatuses ?? []) as any[]
      const ready = statuses.length > 0 && statuses.every((s) => s.ready === true)
      if (!ready) continue
      counts.set(service, (counts.get(service) ?? 0) + 1)
    }
    return counts
  }

  /** Tail a published environment's `user-container` logs. */
  async readPublishedLogs(
    projectId: string,
    environment: PublishedEnvironmentName = 'production',
    opts?: { podName?: string; tailLines?: number },
  ): Promise<string> {
    const serviceName = publishedServiceName(projectId, environment)
    const coreApi = getCoreApi()
    let podName = opts?.podName
    if (!podName) {
      const pods = await this.listPublishedPods(projectId, environment)
      const running = pods.find((p) => p.ready) ?? pods[0]
      if (!running) return ''
      podName = running.name
    }
    const log = await coreApi.readNamespacedPodLog({
      name: podName,
      namespace: this.namespace,
      container: RUNTIME_CONFIG.containerName,
      tailLines: opts?.tailLines ?? 200,
    })
    return typeof log === 'string' ? log : String(log ?? '')
  }

  /**
   * Point a published environment at a different image, rolling a new revision
   * with no build. This is what rollback and promote use: the image already
   * exists in OCIR, so the only work is a template patch.
   */
  async setPublishedImage(
    projectId: string,
    image: string,
    environment: PublishedEnvironmentName = 'production',
  ): Promise<void> {
    const serviceName = publishedServiceName(projectId, environment)
    const patch = {
      spec: {
        template: {
          metadata: {
            annotations: {
              'shogo.io/deploy-timestamp': new Date().toISOString(),
            },
          },
          spec: {
            containers: [
              {
                name: RUNTIME_CONFIG.containerName,
                image,
              },
            ],
          },
        },
      },
    }
    await mergePatchKnativeService(this.namespace, serviceName, patch)
    console.log(`[KnativeProjectManager] Set published service ${serviceName} image=${image}`)
  }

  /** The revision currently serving traffic for a published environment. */
  async getPublishedRevision(
    projectId: string,
    environment: PublishedEnvironmentName = 'production',
  ): Promise<string | null> {
    const serviceName = publishedServiceName(projectId, environment)
    const api = getCustomApi()
    try {
      const svc: any = await api.getNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: 'services',
        name: serviceName,
      })
      return svc?.status?.latestReadyRevisionName ?? svc?.status?.latestCreatedRevisionName ?? null
    } catch {
      return null
    }
  }

  /**
   * The revision this publish just created — `latestCreatedRevisionName`, not
   * `latestReadyRevisionName`, which still names the previous one while the new
   * one boots (SHO-536 §C).
   */
  async getPublishedCreatedRevision(
    projectId: string,
    environment: PublishedEnvironmentName = 'production',
  ): Promise<string | null> {
    const serviceName = publishedServiceName(projectId, environment)
    const api = getCustomApi()
    try {
      const svc: any = await api.getNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: 'services',
        name: serviceName,
      })
      return svc?.status?.latestCreatedRevisionName ?? null
    } catch {
      return null
    }
  }

  /**
   * Wait for a published revision to be Ready, or report why it is not.
   *
   * Two checks, both required: the Revision's own Ready condition (which is what
   * turns an ExitCode137 or a `RevisionFailed` into a name) and the pod's
   * `/ready` probe (which is what a visit would actually hit). A publish that
   * records a deployment only after this returns true cannot claim `ready` for a
   * revision that never served (SHO-536 §C).
   */
  async waitForPublishedRevisionReady(
    projectId: string,
    opts: {
      timeoutMs: number
      revisionName?: string | null
      environment?: PublishedEnvironmentName
    },
  ): Promise<{ ready: true } | { ready: false; reason: string }> {
    const environment = opts.environment ?? 'production'
    const deadline = Date.now() + opts.timeoutMs
    let revisionName = opts.revisionName ?? null
    let last = 'the published service reported no revision'
    for (;;) {
      if (!revisionName) revisionName = await this.getPublishedCreatedRevision(projectId, environment)
      const revision = await this.readPublishedRevision(revisionName)
      const state = publishedRevisionState(revision)
      if (state.state === 'failed') return { ready: false, reason: state.reason }
      if (state.state === 'ready') {
        const name = revision?.metadata?.name ?? revisionName ?? 'the new revision'
        if (await this.healthCheckPublished(projectId, 5000, environment)) return { ready: true }
        last = `${name} reports Ready but its pod does not answer /ready yet`
      } else {
        last = state.reason
      }
      if (Date.now() + 2000 > deadline) {
        return {
          ready: false,
          reason: `not Ready within ${Math.round(opts.timeoutMs / 1000)}s — ${last}`,
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  }

  /** One Revision by name, or null when it does not exist (yet). */
  private async readPublishedRevision(revisionName: string | null): Promise<any | null> {
    if (!revisionName) return null
    const api = getCustomApi()
    try {
      return await api.getNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: 'revisions',
        name: revisionName,
      })
    } catch {
      return null
    }
  }

  /**
   * Poll `healthCheckPublished` until the published pod is ready or the timeout
   * elapses. Useful when the caller wants to block server-side (e.g. an
   * always-on flip or an admin warmup); the public wake endpoint instead fires
   * a single short probe and lets the browser poll.
   */
  async waitForPublishedReady(projectId: string, timeoutMs: number = 120000): Promise<boolean> {
    const startTime = Date.now()
    let pollCount = 0
    while (Date.now() - startTime < timeoutMs) {
      pollCount++
      if (await this.healthCheckPublished(projectId)) {
        console.log(
          `[KnativeProjectManager] Published ${projectId} ready (waited ${Date.now() - startTime}ms, polls: ${pollCount})`,
        )
        return true
      }
      await new Promise((resolve) => setTimeout(resolve, 1500))
    }
    console.log(
      `[KnativeProjectManager] Published ${projectId} not ready within ${timeoutMs}ms (polls: ${pollCount})`,
    )
    return false
  }

  /**
   * Resolve the Knative Service name for a project.
   * Checks the DB for a saved knativeServiceName (promoted warm pod),
   * falls back to the project-{id} convention.
   */
  private async resolveServiceName(projectId: string): Promise<string> {
    try {
      const { prisma } = await import('./prisma')
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { knativeServiceName: true },
      })
      if (project?.knativeServiceName) {
        return project.knativeServiceName
      }
    } catch (err: any) {
      console.error(`[KnativeProjectManager] Failed to resolve service name for ${projectId}:`, err.message)
    }
    return `project-${projectId}`
  }

  /**
   * Ensure project has PVCs for storage.
   * 
   * Note: Both project code/files AND PostgreSQL data now use emptyDir (ephemeral storage).
   * - Project files are synced to/from S3 for persistence
   * - PostgreSQL data is backed up to S3 using pg_dump on shutdown and restored on startup
   * 
   * This approach avoids:
   * - EBS Multi-Attach errors (EBS is ReadWriteOnce, causes issues with Knative scale-to-zero)
   * - EFS permission issues (chown errors with postgres user)
   * 
   * No PVCs are created - everything uses emptyDir + S3 backup.
   */
  private async ensurePVC(projectId: string): Promise<void> {
    // No PVCs needed anymore - both project files and postgres use emptyDir + S3 sync/backup
    // This method is kept for backwards compatibility and cleanup of legacy PVCs
    console.log(`[KnativeProjectManager] No PVC creation needed for ${projectId} (using emptyDir + S3)`)
  }
  /**
   * Build the Knative Service spec for a project.
   * Includes PostgreSQL sidecar container for per-project database.
   */
  private async buildKnativeService(projectId: string): Promise<any> {
    const { prisma } = await import('./prisma')
    const projectRecord = await prisma.project.findUnique({
      where: { id: projectId },
      select: {
        name: true,
        workspaceId: true,
        settings: true,
        workspace: { select: { composioScope: true } },
      } as any,
    }) as (Record<string, any> & {
      name?: string | null
      workspaceId?: string | null
      settings?: unknown
      workspace?: { composioScope?: string | null } | null
    }) | null
    const composioScope: 'workspace' | 'project' = (() => {
      const value = projectRecord?.workspace?.composioScope
      return value === 'project' || value === 'workspace' ? value : 'workspace'
    })()
    const projectTechStackId = (() => {
      const s = parseProjectSettings(projectRecord?.settings)
      return (s?.techStackId as string | undefined) ?? null
    })()
    // Single unified runtime image. The base image pre-warms Bun's tarball
    // cache with the Expo + RN dependency tree, so mobile and web projects
    // share the same pod image (see Dockerfile.base). Per-stack pod sizing
    // is handled separately in instance-sizes.ts.
    const runtimeImage = RUNTIME_CONFIG.image()
    const runtimeComponent = RUNTIME_CONFIG.componentLabel
    const workDir = RUNTIME_CONFIG.workDir

    const extraEnvEntries = Object.entries(RUNTIME_CONFIG.extraEnv).map(([name, value]) => ({ name, value }))
    const env: any[] = [
      { name: "PROJECT_ID", value: projectId },
      { name: "PROJECT_DIR", value: workDir },
      // PUBLIC_PREVIEW_URL is the externally-reachable URL the runtime advertises
      // to its agents (for QA subagents, browser-use, etc.). In k8s this is the
      // {id}.preview.{env}.shogo.ai subdomain served via the DomainMapping
      // created by createPreviewDomainMapping(). Locally the runtime falls back
      // to http://localhost:${PORT}/ when this is unset.
      { name: "PUBLIC_PREVIEW_URL", value: getPreviewUrl(projectId) },
      ...extraEnvEntries,
      ...(projectRecord?.name ? [{ name: "AGENT_NAME", value: projectRecord.name }] : []),
      ...(projectRecord?.workspaceId ? [{ name: "WORKSPACE_ID", value: projectRecord.workspaceId }] : []),
      // Tell the runtime which Composio scope to use for OAuth user IDs.
      // See packages/agent-runtime/src/composio.ts (`ComposioScope`).
      { name: "COMPOSIO_USER_SCOPE", value: composioScope },
      { name: "SCHEMAS_PATH", value: "/app/.schemas" },
    ]

    // AI Proxy configuration
    // When the proxy is configured, the runtime routes ALL AI calls
    // through the proxy. No raw API keys are exposed.
    //
    // How it works:
    // - AI_PROXY_URL + AI_PROXY_TOKEN are injected into the pod
    // - runtime sets ANTHROPIC_BASE_URL → proxy's Anthropic-native endpoint
    // - runtime sets ANTHROPIC_API_KEY → proxy token (validated by proxy)
    // - The proxy forwards to the real Anthropic API using server-side keys
    //
    // Fallback: If proxy token generation fails, inject the raw ANTHROPIC_API_KEY
    // from K8s secrets so the pod can still function.
    // Derive the API service URL from the pod's own namespace
    // The API is a Knative service exposed on port 80 via kourier
    const systemNamespace = process.env.SYSTEM_NAMESPACE || 'shogo-system'
    const apiUrl = process.env.API_URL || process.env.SHOGO_API_URL || `http://api.${systemNamespace}.svc.cluster.local`
    env.push({ name: "AI_PROXY_URL", value: buildAiProxyUrl(apiUrl) })
    env.push({ name: "TOOLS_PROXY_URL", value: buildToolsProxyUrl(apiUrl) })
    // In-cluster API root the runtime needs for the pod-owned git_only durable
    // bootstrap (restore/seed `.git` + persist to object storage + record
    // checkpoints). Without it, agent-runtime's git bootstrap guard fails and
    // the project silently falls back to S3 with no git history. This direct
    // ksvc-creation path builds the Pod spec inline, so it must set it here
    // (the warm-pool /pool/assign path gets it via buildProjectEnv).
    env.push({ name: "SHOGO_API_URL", value: apiUrl })

    let proxyTokenGenerated = false

    // Generate a long-lived proxy token for this project (7 days, refreshed on pod creation)
    try {
      // Look up the project's workspace for billing context AND its per-project
      // cloud sync mode (see PR #576). The warm-pool assignment path injects
      // SHOGO_CLOUD_SYNC_MODE via buildProjectEnv → /pool/assign env payload;
      // this non-warm-pool ksvc creation path has to do it inline because it
      // builds the Pod spec directly.
      const { prisma } = await import('./prisma')
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { workspaceId: true, cloudSyncMode: true } as any,
      }) as ({ workspaceId: string | null; cloudSyncMode?: string | null }) | null
      if (project) {
        // Per-project cloud sync strategy. The pod-side default is now
        // `git_only`, so we inject the mode for EVERY project — otherwise a
        // project explicitly pinned to `s3` would silently boot in git_only.
        // Resolved by packages/agent-runtime/src/server.ts → resolveCloudSyncMode().
        if (project.cloudSyncMode) {
          env.push({ name: "SHOGO_CLOUD_SYNC_MODE", value: project.cloudSyncMode })
          console.log(`[KnativeProjectManager] Injected SHOGO_CLOUD_SYNC_MODE=${project.cloudSyncMode} for project ${projectId}`)
        }

        const { getProjectOwnerUserId } = await import('./project-user-context')
        const ownerUserId = await getProjectOwnerUserId(projectId)
        const proxyToken = await generateProxyToken(
          projectId,
          project.workspaceId ?? 'local-dev',
          ownerUserId,
          7 * 24 * 60 * 60 * 1000 // 7 days
        )
        env.push({ name: "AI_PROXY_TOKEN", value: proxyToken })
        proxyTokenGenerated = true
        console.log(`[KnativeProjectManager] Generated AI proxy token for project ${projectId} (owner: ${ownerUserId})`)
      } else {
        console.warn(`[KnativeProjectManager] Project ${projectId} not found, skipping AI proxy token`)
      }
    } catch (err: any) {
      console.error(`[KnativeProjectManager] Failed to generate AI proxy token for ${projectId}:`, err.message)
    }

    // If proxy token generation failed, AI features will be unavailable in the pod.
    // We intentionally do NOT fall back to injecting the raw ANTHROPIC_API_KEY secret
    // to prevent exposing API keys to user code running inside project pods.
    if (!proxyTokenGenerated) {
      console.warn(`[KnativeProjectManager] AI proxy token not generated for ${projectId} — AI features will be unavailable in this pod`)
    }

    // Per-project runtime auth tokens (deterministic — derived from signing secret + projectId).
    // RUNTIME_AUTH_SECRET becomes the pod's bearer capability to call the
    // Shogo API on behalf of its project. Operator gotchas (rotation,
    // synthetic userId, pod = capability boundary, etc.) are documented
    // in apps/api/src/lib/runtime-token.md — read before changing how
    // this env var is constructed or exposed.
    const { deriveRuntimeToken, deriveWebhookToken } = await import('./runtime-token')
    env.push({ name: "RUNTIME_AUTH_SECRET", value: deriveRuntimeToken(projectId) })
    env.push({ name: "WEBHOOK_TOKEN", value: deriveWebhookToken(projectId) })

    // Inject public-facing URL so agent-runtime can build OAuth callback URLs (Composio, etc.)
    if (process.env.BETTER_AUTH_URL) {
      env.push({ name: "BETTER_AUTH_URL", value: process.env.BETTER_AUTH_URL })
    }

    // Public API URL for browser-facing contexts (e.g. webchat widget embed snippets)
    if (process.env.SHOGO_PUBLIC_API_URL) {
      env.push({ name: "SHOGO_PUBLIC_API_URL", value: process.env.SHOGO_PUBLIC_API_URL })
    }

    // Third-party API keys (Composio, Serper, OpenAI embeddings) are NOT
    // injected into pods. Agents proxy these requests through the API server
    // via TOOLS_PROXY_URL, which holds the real keys server-side.

    // Dev projects use SQLite (DATABASE_URL defaults to file:./prisma/dev.db in runtime).
    // No external database provisioning needed. Published apps get PostgreSQL sidecars (Phase 5).
    console.log(`[KnativeProjectManager] Dev project ${projectId} uses SQLite — no database provisioning`)

    // Add S3 configuration if bucket is specified
    // S3 sync is critical for emptyDir volumes - provides persistence across restarts
    if (this.s3WorkspacesBucket) {
      env.push({ name: "S3_WORKSPACES_BUCKET", value: this.s3WorkspacesBucket })
      env.push({ name: "S3_REGION", value: this.s3Region })
      // Enable file watching for real-time sync (required for emptyDir persistence)
      env.push({ name: "S3_WATCH_ENABLED", value: "true" })
      // Sync every 30 seconds for faster backup
      env.push({ name: "S3_SYNC_INTERVAL", value: "30000" })
      
      if (this.s3Endpoint) {
        env.push({ name: "S3_ENDPOINT", value: this.s3Endpoint })
      }
      if (this.s3ForcePathStyle) {
        env.push({ name: "S3_FORCE_PATH_STYLE", value: "true" })
      }
      
      // AWS credentials from secrets
      env.push({
        name: "AWS_ACCESS_KEY_ID",
        valueFrom: {
          secretKeyRef: { name: "s3-credentials", key: "access-key", optional: true },
        },
      })
      env.push({
        name: "AWS_SECRET_ACCESS_KEY",
        valueFrom: {
          secretKeyRef: { name: "s3-credentials", key: "secret-key", optional: true },
        },
      })
    }

    // OTEL tracing — propagate to project/agent pods so they send traces to SigNoz
    if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
      env.push({ name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: process.env.OTEL_EXPORTER_OTLP_ENDPOINT })
      env.push({ name: "OTEL_SERVICE_NAME", value: `shogo-${runtimeComponent}` })
      env.push({
        name: "SIGNOZ_INGESTION_KEY",
        valueFrom: {
          secretKeyRef: { name: "signoz-credentials", key: "SIGNOZ_INGESTION_KEY", optional: true },
        },
      })
    }

    // Resolve instance size for this workspace to determine resource allocation
    const { buildProjectResourceOverrides } = await import('../services/instance.service')
    const { applyTechStackFloor, getMobileDiskSizeLimit, isMobileTechStack } = await import('../config/instance-sizes')
    const workspaceId = projectRecord?.workspaceId
    let sizeOverrides: ReturnType<typeof buildProjectResourceOverrides> | null = null
    if (workspaceId) {
      const workspace = await prisma.workspace.findUnique({
        where: { id: workspaceId },
        select: { instanceSize: true },
      })
      if (workspace) {
        // Expo / RN stacks are too heavy for `micro`. Bump to the mobile
        // floor (currently `small`) regardless of the workspace tier so
        // users on the free tier can actually run their app.
        const effectiveSize = applyTechStackFloor(
          workspace.instanceSize as InstanceSizeName,
          projectTechStackId,
        )
        sizeOverrides = buildProjectResourceOverrides(workspaceId, effectiveSize)
        if (isMobileTechStack(projectTechStackId)) {
          sizeOverrides = {
            ...sizeOverrides,
            diskSizeLimit: getMobileDiskSizeLimit(effectiveSize),
          }
        }
      }
    }

    const resourceSpec = {
      requests: sizeOverrides?.requests ?? { memory: "768Mi", cpu: "100m" },
      limits: sizeOverrides?.limits ?? { memory: this.memoryLimit, cpu: this.cpuLimit },
    }

    const diskSizeLimit = sizeOverrides?.diskSizeLimit ?? "2Gi"
    // Default min-scale=1 keeps a warm replica for the entire idle-retention
    // window so back-to-back chats don't cold-start (the 116s tar extract
    // during S3 deps restore otherwise blocks Bun's event loop, /ready
    // probes start failing, and the activator's hardcoded 5-minute request
    // timeout cuts the in-flight chat with `eof-without-turn-complete`).
    // Callers that explicitly want scale-to-zero (e.g. eval workers) can
    // pass `minScale: 0` via sizeOverrides.
    const minScale = sizeOverrides?.minScale ?? 1

    // Build containers array
    const containers: any[] = [
      {
        name: RUNTIME_CONFIG.containerName,
        image: runtimeImage,
        imagePullPolicy: "Always",
        ports: [{ containerPort: 8080, name: "http1" }],
        env,
        resources: resourceSpec,
        volumeMounts: [{ name: "project-data", mountPath: workDir }],
        readinessProbe: {
          httpGet: {
            path: "/ready",
            port: 8080,
          },
          initialDelaySeconds: 3,
          periodSeconds: 3,
          timeoutSeconds: 3,
          successThreshold: 1,
          failureThreshold: 60,
        },
        livenessProbe: {
          httpGet: {
            path: "/health",
            port: 8080,
          },
          initialDelaySeconds: 15,
          periodSeconds: 15,
          timeoutSeconds: 5,
          successThreshold: 1,
          failureThreshold: 5,
        },
      },
    ]

    // NOTE: PostgreSQL sidecar removed. Projects now use shared CloudNativePG cluster.

    const volumes: any[] = [
      {
        name: "project-data",
        emptyDir: { sizeLimit: diskSizeLimit },
      },
    ]

    const podSpec: any = {
      // 3600s headroom for very long agent turns (heavy multi-tool runs,
      // browser_use loops, large file edits). Requires the cluster-level
      // `max-revision-timeout-seconds` in `knative-serving/config-defaults`
      // to be at least this value — `.github/workflows/deploy.yml` patches
      // it on every deploy.
      timeoutSeconds: 3600,
      responseStartTimeoutSeconds: 600,
      securityContext: { fsGroup: 999 },
      containers,
      volumes,
    }

    return {
      apiVersion: `${KNATIVE_GROUP}/${KNATIVE_VERSION}`,
      kind: "Service",
      metadata: {
        name: `project-${projectId}`,
        namespace: this.namespace,
        labels: {
          "app.kubernetes.io/part-of": "shogo",
          "shogo.io/project": projectId,
          "shogo.io/component": runtimeComponent,
        },
      },
      spec: {
        template: {
          metadata: {
            annotations: {
              "autoscaling.knative.dev/min-scale": String(minScale),
              "autoscaling.knative.dev/max-scale": "1",
              "autoscaling.knative.dev/scale-to-zero-pod-retention-period": `${this.idleTimeoutSeconds}s`,
              "autoscaling.knative.dev/target": "10",
              // Take the activator out of the request path once a replica is
              // ready. With `0`, requests bypass the activator's hardcoded
              // 5-minute `defaultRequestTimeout` (handler/timeout.go) which
              // was cutting in-flight chat streams mid-turn and surfacing as
              // `eof-without-turn-complete` in the API logs.
              "autoscaling.knative.dev/target-burst-capacity": "0",
            },
          },
          spec: podSpec,
        },
      },
    }
  }

  /**
   * Patch resource requests/limits, disk size, and min-scale on a running
   * project's Knative service. Used when a workspace upgrades/downgrades
   * instance size. Creating a new revision causes Knative to roll out a new pod.
   */
  async patchProjectResources(projectId: string, overrides: {
    requests?: Record<string, string>
    limits?: Record<string, string>
    diskSizeLimit?: string
    minScale?: number
  }): Promise<void> {
    const api = getCustomApi()
    const serviceName = `project-${projectId}`

    let existing: any
    try {
      existing = await api.getNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: 'services',
        name: serviceName,
      })
    } catch (err: any) {
      if (isK8sNotFound(err)) {
        return
      }
      throw err
    }

    const template = (existing as any)?.spec?.template
    const spec = template?.spec
    if (!spec?.containers?.[0]) return

    const container = spec.containers[0]
    container.resources = {
      requests: overrides.requests || { memory: '768Mi', cpu: '100m' },
      limits: overrides.limits || { memory: this.memoryLimit, cpu: this.cpuLimit },
    }

    if (overrides.diskSizeLimit && spec.volumes) {
      const projectVol = spec.volumes.find((v: any) => v.name === 'project-data')
      if (projectVol?.emptyDir) {
        projectVol.emptyDir.sizeLimit = overrides.diskSizeLimit
      }
    }

    if (overrides.minScale !== undefined && template?.metadata?.annotations) {
      template.metadata.annotations['autoscaling.knative.dev/min-scale'] = String(overrides.minScale)
    }

    // Clean up any legacy dedicated-node scheduling from previous architecture
    delete spec.nodeSelector
    delete spec.tolerations

    try {
      await api.replaceNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: 'services',
        name: serviceName,
        body: existing,
      })
      console.log(`[KnativeProjectManager] Patched resources for ${serviceName} (minScale=${overrides.minScale})`)
    } catch (err: any) {
      console.error(`[KnativeProjectManager] Failed to patch ${serviceName}:`, err.message)
      throw err
    }
  }

  /**
   * Create a static-serving Knative Service for a published app.
   * Uses nginx:alpine to serve pre-built dist files from an emptyDir volume.
   * An init container syncs files from S3 on pod startup.
   * No database sidecar -- published apps are static sites.
   */
  async createPublishedService(
    projectId: string,
    subdomain: string,
    opts?: { minScale?: number; maxScale?: number; environment?: PublishedEnvironmentName },
  ): Promise<string> {
    const serviceName = publishedServiceName(projectId, opts?.environment ?? 'production')
    const api = getCustomApi()
    const publishBucket = process.env.PUBLISH_BUCKET || 'shogo-published-apps-staging'

    const nginxConf = [
      'server {',
      '  listen 8080;',
      '  root /usr/share/nginx/html;',
      '  index index.html;',
      '  location = /index.html {',
      '    expires -1;',
      '    add_header Cache-Control "no-cache, must-revalidate" always;',
      '    try_files $uri /index.html;',
      '  }',
      '  location = /favicon.ico {',
      '    expires 5m;',
      '    add_header Cache-Control "public, max-age=300, must-revalidate" always;',
      '  }',
      '  location / {',
      '    try_files $uri $uri/ /index.html;',
      '  }',
      '  location ~* ^/.*[-_][A-Za-z0-9]{8,}\\.[A-Za-z0-9]+$ {',
      '    expires 1y;',
      '    add_header Cache-Control "public, immutable";',
      '  }',
      '  location ~* \\.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot|map)$ {',
      '    expires 5m;',
      '    add_header Cache-Control "public, max-age=300, must-revalidate" always;',
      '  }',
      '}',
    ].join('\\n')

    const s3SyncEnv: any[] = [
      { name: "AWS_DEFAULT_REGION", value: this.s3Region },
    ]

    if (this.s3Endpoint) {
      s3SyncEnv.push({ name: "AWS_ENDPOINT_URL", value: this.s3Endpoint })
    }

    // AWS credentials from K8s secrets
    s3SyncEnv.push({
      name: "AWS_ACCESS_KEY_ID",
      valueFrom: { secretKeyRef: { name: "s3-credentials", key: "access-key", optional: true } },
    })
    s3SyncEnv.push({
      name: "AWS_SECRET_ACCESS_KEY",
      valueFrom: { secretKeyRef: { name: "s3-credentials", key: "secret-key", optional: true } },
    })

    const service = {
      apiVersion: `${KNATIVE_GROUP}/${KNATIVE_VERSION}`,
      kind: "Service",
      metadata: {
        name: serviceName,
        namespace: this.namespace,
        labels: {
          "app.kubernetes.io/part-of": "shogo",
          "shogo.io/project": projectId,
          "shogo.io/component": "published-app",
        },
      },
      spec: {
        template: {
          metadata: {
            annotations: {
              // Static nginx pods are cheap and stateless, so they scale freely.
              "autoscaling.knative.dev/min-scale": String(opts?.minScale ?? 0),
              "autoscaling.knative.dev/max-scale": String(opts?.maxScale ?? 10),
              "autoscaling.knative.dev/scale-to-zero-pod-retention-period": "1800s",
              "autoscaling.knative.dev/target": "100",
              "shogo.io/deploy-timestamp": new Date().toISOString(),
            },
          },
          spec: {
            timeoutSeconds: 120,
            initContainers: [
              {
                name: "s3-sync",
                image: "amazon/aws-cli:latest",
                command: ["sh", "-c", `aws s3 sync s3://${publishBucket}/${subdomain}/ /data/`],
                env: s3SyncEnv,
                volumeMounts: [{ name: "site-data", mountPath: "/data" }],
                resources: {
                  requests: { memory: "64Mi", cpu: "50m" },
                  limits: { memory: "256Mi", cpu: "250m" },
                },
              },
            ],
            containers: [
              {
                name: "nginx",
                image: "nginx:alpine",
                command: ["sh", "-c", `printf '${nginxConf}' > /etc/nginx/conf.d/default.conf && nginx -g 'daemon off;'`],
                ports: [{ containerPort: 8080, name: "http1" }],
                resources: {
                  requests: { memory: "32Mi", cpu: "10m" },
                  limits: { memory: "128Mi", cpu: "100m" },
                },
                volumeMounts: [{ name: "site-data", mountPath: "/usr/share/nginx/html" }],
                readinessProbe: {
                  httpGet: { path: "/", port: 8080 },
                  initialDelaySeconds: 1,
                  periodSeconds: 3,
                  timeoutSeconds: 2,
                  failureThreshold: 10,
                },
                livenessProbe: {
                  httpGet: { path: "/", port: 8080 },
                  initialDelaySeconds: 5,
                  periodSeconds: 15,
                  timeoutSeconds: 2,
                  failureThreshold: 3,
                },
              },
            ],
            volumes: [
              { name: "site-data", emptyDir: { sizeLimit: "512Mi" } },
            ],
          },
        },
      },
    }

    try {
      await api.createNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: "services",
        body: service,
      })
      console.log(`[KnativeProjectManager] Created published service ${serviceName}`)
    } catch (err: any) {
      if (isK8sAlreadyExists(err)) {
        // Republish: update in place. A PUT (`replaceNamespacedCustomObject`)
        // would be rejected without a `metadata.resourceVersion`, and a full
        // replace also drops Knative's own `serving.knative.dev/*` annotations.
        // Merge-patch needs neither and has no conflict window.
        //
        // Merge-patch semantics (RFC 7386): lists (`containers`, `env`,
        // `volumes`, `initContainers`) are replaced whole, which is what a
        // republish wants; map keys absent from the patch are KEPT. So every
        // template annotation a republish can change must be written with an
        // explicit value here — never omitted, or the old value survives.
        await mergePatchKnativeService(this.namespace, serviceName, {
          metadata: {
            labels: service.metadata.labels,
            annotations: (service.metadata as any).annotations,
          },
          spec: service.spec,
        })
        console.log(`[KnativeProjectManager] Updated published service ${serviceName} (merge-patch)`)
      } else {
        throw err
      }
    }

    return `http://${serviceName}.${this.namespace}.svc.cluster.local`
  }

  /**
   * Create a SERVER-BACKED published Knative Service for an app whose backend
   * (`server.tsx`) must run in production (dynamic `/api/*` routes, a database,
   * etc.) — not just static files.
   *
   * Unlike `createPublishedService` (nginx, static-only), this runs the unified
   * agent-runtime image in `SHOGO_PUBLISHED_MODE`: it hydrates the source
   * read-only from the durable git repo (pinned to `published/<subdomain>`),
   * runs `server.tsx`, and persists writable state (the SQLite DB + upload
   * dirs) to the published-data bucket via `PublishedDataSync`. The agent
   * gateway/editing surfaces stay OFF.
   *
   * Service name is `published-{projectId}` — SAME as the static path — so the
   * existing `{subdomain}.shogo.one -> published-{projectId}` DomainMapping is
   * reused unchanged. `min-scale=0` / `max-scale=1` gives scale-to-zero with a
   * single writer (no concurrent DB-archive uploaders).
   */
  async createPublishedServerService(
    projectId: string,
    subdomain: string,
    opts?: {
      minScale?: number
      maxScale?: number
      size?: PublishedScaleSettings['size']
      environment?: PublishedEnvironmentName
      /** Prebuilt per-commit image. Falls back to the shared runtime image. */
      image?: string
      /**
       * The sha of the source this publish wrote and verified (SHO-736 §C). The
       * pod checks what it hydrated against it and refuses to report ready on a
       * mismatch, so a stale revision fails the publish instead of serving.
       */
      commitSha?: string
      /**
       * Override the ksvc name. Used by the cutover rehearsal, which needs a
       * warm copy of the exact image that serves no traffic and owns no
       * environment (`published-<id>-rehearsal`).
       */
      serviceName?: string
    },
  ): Promise<string> {
    const environment = opts?.environment ?? 'production'
    const serviceName = opts?.serviceName ?? publishedServiceName(projectId, environment)
    const scale: PublishedScaleSettings = {
      minReplicas: opts?.minScale ?? 0,
      maxReplicas: opts?.maxScale ?? 1,
      size: opts?.size ?? 's',
    }
    const api = getCustomApi()
    // One resolver for the ksvc image and the recorded deployment (see
    // lib/published-image.ts), so `rollback`/`redeploy` cannot point at a
    // different image than the one that is actually running.
    const runtimeImage = resolvePublishedRuntimeImage(opts?.image)
    const workDir = RUNTIME_CONFIG.workDir
    const publishDomain = process.env.PUBLISH_DOMAIN || 'shogo.one'
    const publishedDataBucket =
      process.env.PUBLISH_DATA_BUCKET || process.env.S3_PUBLISHED_DATA_BUCKET || null

    const extraEnvEntries = Object.entries(RUNTIME_CONFIG.extraEnv).map(([name, value]) => ({ name, value }))
    const env: any[] = [
      { name: "PROJECT_ID", value: projectId },
      { name: "PROJECT_DIR", value: workDir },
      { name: "SCHEMAS_PATH", value: "/app/.schemas" },
      // Published-mode switches: run server.tsx, no agent gateway.
      { name: "SHOGO_PUBLISHED_MODE", value: "true" },
      // Pages come from the bundle this publish uploaded (the Worker serves
      // them from the bucket), so the pod must not re-run `expo export` — a
      // cold Metro build needs ~2 GB and OOM-killed a size-`s` pod before
      // server.tsx started (SHO-587).
      { name: "SHOGO_PUBLISHED_WEB", value: "artifact" },
      { name: "PUBLISHED_ENVIRONMENT", value: environment },
      { name: "PUBLISHED_SUBDOMAIN", value: subdomain },
      // The sha of the source this publish wrote (SHO-736 §C). The pod verifies
      // what it hydrated against it and refuses readiness on a mismatch.
      ...(opts?.commitSha ? [{ name: "SHOGO_PUBLISHED_COMMIT_SHA", value: opts.commitSha }] : []),
      { name: "PUBLISH_DOMAIN", value: publishDomain },
      { name: "PUBLIC_PREVIEW_URL", value: `https://${subdomain}.${publishDomain}` },
      // Source is restored from the durable git repo (carries the published
      // tag + the builder's seed DB). server.ts → initializePublished()
      // calls restoreRepoFromStore() directly regardless of this mode, but we
      // pin git_only so no S3 source uploader/watcher ever runs.
      { name: "SHOGO_CLOUD_SYNC_MODE", value: "git_only" },
      ...extraEnvEntries,
    ]

    // AI + tools proxy (same server-side-keys model as dev pods).
    const systemNamespace = process.env.SYSTEM_NAMESPACE || 'shogo-system'
    const apiUrl = process.env.API_URL || process.env.SHOGO_API_URL || `http://api.${systemNamespace}.svc.cluster.local`
    env.push({ name: "AI_PROXY_URL", value: buildAiProxyUrl(apiUrl) })
    env.push({ name: "TOOLS_PROXY_URL", value: buildToolsProxyUrl(apiUrl) })
    // Published-mode runtime restores source from the durable git repo
    // (restoreRepoFromStore) and persists it — both need the in-cluster API
    // root. Without SHOGO_API_URL the git_only durable path is skipped.
    env.push({ name: "SHOGO_API_URL", value: apiUrl })
    const runtimeSecrets: Record<string, string> = {}
    try {
      const { prisma } = await import('./prisma')
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { workspaceId: true } as any,
      }) as ({ workspaceId: string | null }) | null
      const { getProjectOwnerUserId } = await import('./project-user-context')
      const ownerUserId = await getProjectOwnerUserId(projectId)
      runtimeSecrets.AI_PROXY_TOKEN = await generateProxyToken(
        projectId,
        project?.workspaceId ?? 'local-dev',
        ownerUserId,
        7 * 24 * 60 * 60 * 1000,
      )
    } catch (err: any) {
      console.warn(`[KnativeProjectManager] published-server: AI proxy token gen failed for ${projectId}:`, err.message)
    }

    // Per-project runtime capability tokens (the SDK in server.tsx auto-detects these).
    const { deriveRuntimeToken, deriveWebhookToken } = await import('./runtime-token')
    runtimeSecrets.RUNTIME_AUTH_SECRET = deriveRuntimeToken(projectId)
    runtimeSecrets.WEBHOOK_TOKEN = deriveWebhookToken(projectId)

    // The credentials live in a per-service Secret and reach the pod through
    // secretKeyRef, so the ksvc/Deployment spec carries no secret values (SEC-2).
    const runtimeSecretName = publishedRuntimeSecretName(serviceName)
    await upsertOpaqueSecret(this.namespace, runtimeSecretName, runtimeSecrets, {
      'app.kubernetes.io/part-of': 'shogo',
      'shogo.io/project': projectId,
      'shogo.io/component': 'published-runtime-credentials',
    })
    for (const key of Object.keys(runtimeSecrets)) {
      env.push({ name: key, valueFrom: { secretKeyRef: { name: runtimeSecretName, key } } })
    }

    // S3 for source hydration (durable git repo lives in the workspaces bucket).
    if (this.s3WorkspacesBucket) {
      env.push({ name: "S3_WORKSPACES_BUCKET", value: this.s3WorkspacesBucket })
      env.push({ name: "S3_REGION", value: this.s3Region })
      if (this.s3Endpoint) env.push({ name: "S3_ENDPOINT", value: this.s3Endpoint })
      if (this.s3ForcePathStyle) env.push({ name: "S3_FORCE_PATH_STYLE", value: "true" })
    }

    // Published-data bucket for writable state (DB + uploads).
    if (publishedDataBucket) {
      env.push({ name: "S3_PUBLISHED_DATA_BUCKET", value: publishedDataBucket })
    }

    // AWS credentials (shared with dev pods) — used for BOTH the workspaces
    // bucket (git repo restore) and the published-data bucket.
    if (this.s3WorkspacesBucket || publishedDataBucket) {
      env.push({
        name: "AWS_ACCESS_KEY_ID",
        valueFrom: { secretKeyRef: { name: "s3-credentials", key: "access-key", optional: true } },
      })
      env.push({
        name: "AWS_SECRET_ACCESS_KEY",
        valueFrom: { secretKeyRef: { name: "s3-credentials", key: "secret-key", optional: true } },
      })
    }

    // Postgres at publish (SHO-308 §1): the environment's database URL lives in
    // a per-environment K8s secret written by the publish flow. `optional: true`
    // keeps a static/legacy site bootable before its DB exists.
    env.push({
      name: "DATABASE_URL",
      valueFrom: {
        secretKeyRef: {
          name: publishedDbSecretName(projectId, environment),
          key: "database-url",
          optional: true,
        },
      },
    })

    if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
      env.push({ name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: process.env.OTEL_EXPORTER_OTLP_ENDPOINT })
      env.push({ name: "OTEL_SERVICE_NAME", value: "shogo-published" })
      env.push({
        name: "SIGNOZ_INGESTION_KEY",
        valueFrom: { secretKeyRef: { name: "signoz-credentials", key: "SIGNOZ_INGESTION_KEY", optional: true } },
      })
    }

    const service = {
      apiVersion: `${KNATIVE_GROUP}/${KNATIVE_VERSION}`,
      kind: "Service",
      metadata: {
        name: serviceName,
        namespace: this.namespace,
        labels: {
          "app.kubernetes.io/part-of": "shogo",
          "shogo.io/project": projectId,
          "shogo.io/component": "published-server",
        },
      },
      spec: {
        template: {
          metadata: {
            annotations: {
              // Knative's autoscaler owns scaling (SHO-308 §3): min/max come
              // from the environment's settings, so a published app scales past
              // one replica. min >= 1 is what "always-on" means now.
              ...buildPublishedScaleAnnotations(scale),
              "shogo.io/deploy-timestamp": new Date().toISOString(),
            },
          },
          spec: {
            // The image is prebuilt at publish, so boot is a process start, not
            // a build. Keep a modest window for cold starts.
            timeoutSeconds: 300,
            responseStartTimeoutSeconds: 60,
            // 0 = Knative's concurrency target decides; the pod handles many
            // concurrent requests rather than one at a time.
            containerConcurrency: 0,
            terminationGracePeriodSeconds: 30,
            securityContext: { fsGroup: 999 },
            containers: [
              {
                name: RUNTIME_CONFIG.containerName,
                image: runtimeImage,
                // A digest-pinned image is immutable: pulling `Always` only adds
                // a registry round-trip to every cold start (and lets a registry
                // hiccup block a boot). The shared fallback image is a mutable
                // tag, so it keeps pulling.
                imagePullPolicy: isDigestPinnedImageRef(runtimeImage) ? "IfNotPresent" : "Always",
                ports: [{ containerPort: 8080, name: "http1" }],
                env,
                resources: publishedContainerResources(scale.size),
                volumeMounts: [{ name: "project-data", mountPath: workDir }],
                readinessProbe: {
                  httpGet: { path: "/ready", port: 8080 },
                  initialDelaySeconds: 3,
                  periodSeconds: 3,
                  timeoutSeconds: 3,
                  failureThreshold: 120,
                },
                livenessProbe: {
                  httpGet: { path: "/health", port: 8080 },
                  initialDelaySeconds: 30,
                  periodSeconds: 15,
                  timeoutSeconds: 5,
                  failureThreshold: 5,
                },
              },
            ],
            volumes: [
              { name: "project-data", emptyDir: { sizeLimit: "2Gi" } },
            ],
          },
        },
      },
    }

    try {
      await api.createNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: "services",
        body: service,
      })
      console.log(`[KnativeProjectManager] Created published-server service ${serviceName}`)
    } catch (err: any) {
      if (isK8sAlreadyExists(err)) {
        // Republish: update in place with a merge-patch (see
        // createPublishedService for why not PUT). Lists — containers, env,
        // volumes — are replaced whole; map keys absent from the patch are
        // kept, so every template annotation a republish can change must be
        // written with an explicit value, never omitted.
        await mergePatchKnativeService(this.namespace, serviceName, {
          metadata: {
            labels: service.metadata.labels,
            annotations: (service.metadata as any).annotations,
          },
          spec: service.spec,
        })
        console.log(`[KnativeProjectManager] Updated published-server service ${serviceName} (merge-patch)`)
      } else {
        throw err
      }
    }

    return `http://${serviceName}.${this.namespace}.svc.cluster.local`
  }

  /**
   * Force a new Knative revision for a published service.
   * Updates the deploy-timestamp annotation, causing the init container
   * to re-sync from S3 with fresh content.
   */
  async forcePublishedRevision(projectId: string): Promise<void> {
    const serviceName = `published-${projectId}`
    await mergePatchKnativeService(this.namespace, serviceName, {
      spec: {
        template: {
          metadata: {
            annotations: {
              "shogo.io/deploy-timestamp": new Date().toISOString(),
            },
          },
        },
      },
    })
    console.log(`[KnativeProjectManager] Forced new revision for published service ${serviceName}`)
  }

  /**
   * Create a DomainMapping for a published app's subdomain.
   * Maps {subdomain}.shogo.one -> published-{projectId}
   */
  async createPublishedDomainMapping(
    subdomain: string,
    projectId: string,
    environment: PublishedEnvironmentName = 'production',
  ): Promise<void> {
    const publishDomain = process.env.PUBLISH_DOMAIN || 'shogo.one'
    const domainName = `${subdomain}.${publishDomain}`
    const serviceName = publishedServiceName(projectId, environment)

    console.log(`[KnativeProjectManager] Creating published DomainMapping: ${domainName} -> ${serviceName}`)

    const api = getCustomApi()

    const domainMapping = {
      apiVersion: `${KNATIVE_GROUP}/v1beta1`,
      kind: "DomainMapping",
      metadata: {
        name: domainName,
        namespace: this.namespace,
        labels: {
          "app.kubernetes.io/part-of": "shogo",
          "shogo.io/project": projectId,
          "shogo.io/component": "published-domain",
        },
      },
      spec: {
        ref: {
          name: serviceName,
          kind: "Service",
          apiVersion: `${KNATIVE_GROUP}/${KNATIVE_VERSION}`,
        },
      },
    }

    try {
      await api.createNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: "v1beta1",
        namespace: this.namespace,
        plural: "domainmappings",
        body: domainMapping,
      })
      console.log(`[KnativeProjectManager] Created published DomainMapping: ${domainName}`)
    } catch (error: any) {
      if (isK8sAlreadyExists(error)) {
        console.log(`[KnativeProjectManager] Published DomainMapping ${domainName} already exists`)
      } else {
        console.error(`[KnativeProjectManager] Failed to create published DomainMapping ${domainName}:`, error)
        throw error
      }
    }

    if (environment === 'production') {
      await this.syncPublishedCustomDomainMappings(subdomain, projectId)
    }
  }

  /**
   * DomainMappings for a published app's custom hostnames. The subdomain-router
   * Worker runs in the custom-domains zone for those hosts and can only
   * resolveOverride within that zone, so the request reaches Kourier with the
   * custom hostname as its Host and needs its own mapping to published-{id}.
   * Best-effort: never throws.
   */
  async syncPublishedCustomDomainMappings(subdomain: string, projectId: string): Promise<void> {
    try {
      const { prisma } = await import('./prisma')
      // Only verified hostnames: a pending row is a claim nobody has proven
      // yet, and mapping it would route that host to this app (SEC-23).
      const domains = await prisma.customDomain.findMany({
        where: { projectId, status: 'active' },
        select: { hostname: true },
      })
      for (const d of domains) {
        await this.createPublishedCustomDomainMapping(d.hostname, subdomain, projectId)
      }
    } catch (error: any) {
      console.warn(
        `[KnativeProjectManager] Custom-domain DomainMappings for ${subdomain} failed (non-fatal):`,
        error?.message ?? error,
      )
    }
  }

  /** Map one custom hostname to the production published service. Idempotent. */
  async createPublishedCustomDomainMapping(hostname: string, subdomain: string, projectId: string): Promise<void> {
    try {
      await this.createDomainMappingObject(hostname, subdomain, projectId)
    } catch (error: any) {
      if (!isK8sAlreadyExists(error)) throw error
      // "Already exists" is only idempotent when the mapping is ours. A mapping
      // left by another (or a deleted) project would keep routing this host to
      // the wrong app, so replace it (SEC-23).
      const existing: any = await getCustomApi()
        .getNamespacedCustomObject({
          group: KNATIVE_GROUP,
          version: "v1beta1",
          namespace: this.namespace,
          plural: "domainmappings",
          name: hostname,
        })
        .catch(() => null)
      const ownedHere =
        existing?.metadata?.labels?.["shogo.io/project"] === projectId &&
        existing?.spec?.ref?.name === publishedServiceName(projectId, 'production')
      if (ownedHere) return
      await this.deletePublishedCustomDomainMapping(hostname)
      await this.createDomainMappingObject(hostname, subdomain, projectId)
      console.log(`[KnativeProjectManager] Replaced foreign custom-domain DomainMapping: ${hostname} -> ${subdomain}`)
    }
  }

  private async createDomainMappingObject(hostname: string, subdomain: string, projectId: string): Promise<void> {
    const api = getCustomApi()
    await api.createNamespacedCustomObject({
      group: KNATIVE_GROUP,
      version: "v1beta1",
      namespace: this.namespace,
      plural: "domainmappings",
      body: {
        apiVersion: `${KNATIVE_GROUP}/v1beta1`,
        kind: "DomainMapping",
        metadata: {
          name: hostname,
          namespace: this.namespace,
          labels: {
            "app.kubernetes.io/part-of": "shogo",
            "shogo.io/project": projectId,
            // Distinct from `published-domain` so the orphan sweep, which
            // derives a subdomain from those names, never sees these.
            "shogo.io/component": "published-custom-domain",
            "shogo.io/published-subdomain": subdomain,
          },
        },
        spec: {
          ref: {
            name: publishedServiceName(projectId, 'production'),
            kind: "Service",
            apiVersion: `${KNATIVE_GROUP}/${KNATIVE_VERSION}`,
          },
        },
      },
    })
    console.log(`[KnativeProjectManager] Created custom-domain DomainMapping: ${hostname} -> ${subdomain}`)
  }

  /** Remove one custom hostname's DomainMapping. Missing is fine. */
  async deletePublishedCustomDomainMapping(hostname: string): Promise<void> {
    const api = getCustomApi()
    try {
      await api.deleteNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: "v1beta1",
        namespace: this.namespace,
        plural: "domainmappings",
        name: hostname,
      })
    } catch (error: any) {
      if (!isK8sNotFound(error)) throw error
    }
  }

  /**
   * Every published DomainMapping in the namespace — the `{subdomain}.shogo.one
   * -> published-{id}` edge routes. Used by the orphaned-published-site reconcile
   * sweep: a published ksvc's subdomain isn't derivable from the service, and the
   * teardown needs the subdomain to purge the right S3 prefix / KV entries.
   */
  async listPublishedDomainMappings(): Promise<Array<{
    projectId: string
    subdomain: string
    hostname: string
    createdAtMs: number | null
  }>> {
    const publishDomain = process.env.PUBLISH_DOMAIN || 'shogo.one'
    const api = getCustomApi()
    try {
      const response = await api.listNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: 'v1beta1',
        namespace: this.namespace,
        plural: 'domainmappings',
        labelSelector: 'shogo.io/component=published-domain',
      })
      const items = ((response as any).items ?? []) as any[]
      return items
        .map((item) => {
          const hostname: string = item.metadata?.name ?? ''
          const projectId: string = item.metadata?.labels?.['shogo.io/project'] ?? ''
          const suffix = `.${publishDomain}`
          const subdomain = hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : hostname
          const created = item.metadata?.creationTimestamp
          const createdAtMs = created ? Date.parse(created) : NaN
          return {
            projectId,
            subdomain,
            hostname,
            createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : null,
          }
        })
        .filter((d) => !!d.projectId && !!d.subdomain)
    } catch (error: any) {
      console.error('[KnativeProjectManager] Failed to list published DomainMappings:', error)
      throw error
    }
  }

  /**
   * Delete a published app's DomainMapping.
   */
  async deletePublishedDomainMapping(subdomain: string): Promise<void> {
    const publishDomain = process.env.PUBLISH_DOMAIN || 'shogo.one'
    const domainName = `${subdomain}.${publishDomain}`
    const api = getCustomApi()

    try {
      await api.deleteNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: "v1beta1",
        namespace: this.namespace,
        plural: "domainmappings",
        name: domainName,
      })
      console.log(`[KnativeProjectManager] Deleted published DomainMapping: ${domainName}`)
    } catch (error: any) {
      if (!isK8sNotFound(error)) {
        console.error(`[KnativeProjectManager] Failed to delete published DomainMapping ${domainName}:`, error)
        throw error
      }
    }

    try {
      const response = await api.listNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: "v1beta1",
        namespace: this.namespace,
        plural: "domainmappings",
        labelSelector: `shogo.io/component=published-custom-domain,shogo.io/published-subdomain=${subdomain}`,
      })
      for (const item of ((response as any).items ?? []) as any[]) {
        if (item.metadata?.name) await this.deletePublishedCustomDomainMapping(item.metadata.name)
      }
    } catch (error: any) {
      console.warn(
        `[KnativeProjectManager] Custom-domain DomainMapping cleanup for ${subdomain} failed (non-fatal):`,
        error?.message ?? error,
      )
    }
  }

  /**
   * Delete a published service (no PVC cleanup needed -- uses emptyDir).
   */
  async deletePublishedService(
    projectId: string,
    environment: PublishedEnvironmentName = 'production',
  ): Promise<void> {
    const serviceName = publishedServiceName(projectId, environment)
    const api = getCustomApi()

    try {
      await api.deleteNamespacedCustomObject({
        group: KNATIVE_GROUP,
        version: KNATIVE_VERSION,
        namespace: this.namespace,
        plural: "services",
        name: serviceName,
      })
      console.log(`[KnativeProjectManager] Deleted published service ${serviceName}`)
    } catch (err: any) {
      if (!isK8sNotFound(err)) throw err
    }

    try {
      await getCoreApi().deleteNamespacedSecret({
        name: publishedRuntimeSecretName(serviceName),
        namespace: this.namespace,
      })
    } catch (err: any) {
      if (!isK8sNotFound(err)) throw err
    }

    // Clean up legacy PVC from older deployments that used postgres sidecar
    await deleteLegacyPvcBestEffort(getCoreApi(), this.namespace, `pvc-postgres-${projectId}`)
  }
}

// =============================================================================
// Singleton Instance
// =============================================================================

let _manager: KnativeProjectManager | null = null

export function getKnativeProjectManager(): KnativeProjectManager {
  if (!_manager) {
    _manager = new KnativeProjectManager()
  }
  return _manager
}

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Request deduplication cache for createProject.
 * When multiple requests try to create the same project simultaneously,
 * they share a single creation promise. This prevents duplicate database
 * provisioning and Kubernetes resource creation races.
 */
const pendingCreateRequests = new Map<string, {
  promise: Promise<string>
  startTime: number
}>()

/**
 * Request deduplication cache for getProjectPodUrl.
 * When multiple requests come in for the same project during cold start,
 * they all share the same promise instead of each creating separate waits.
 * This prevents redundant API calls and race conditions.
 */
const pendingPodRequests = new Map<string, {
  promise: Promise<string>
  startTime: number
}>()

// Clean up stale entries after 5 minutes
const PENDING_REQUEST_CLEANUP_MS = 5 * 60 * 1000

/**
 * Get the URL for a project pod.
 * In Kubernetes, creates the pod if it doesn't exist and waits for it to be ready.
 * In local dev without Knative, throws an error.
 * 
 * This function deduplicates concurrent requests - if multiple requests come in
 * for the same project while it's starting, they all share the same wait promise.
 *
 * Warm Pool integration:
 * When a project doesn't have a running Knative Service, this function attempts
 * to claim a warm pod from the pool first. If a warm pod is available:
 * 1. The warm pod is assigned the project identity (instant)
 * 2. The warm pod URL is returned immediately
 * 3. The real Knative Service is created in the background (for future cold starts)
 * If no warm pod is available, falls back to cold start.
 *
 * NOTE: this is the KNATIVE-ONLY resolver. Do NOT call it directly from request
 * paths — call the substrate-agnostic `getProjectPodUrl()` (below) instead, which
 * routes through `resolveProjectPodUrl` so metal/drain-mode is honoured uniformly
 * and a project never dual-runs across substrates. This function is the Knative
 * branch that `resolveProjectPodUrl` delegates to.
 */
export async function resolveKnativePodUrl(projectId: string): Promise<string> {
  if (!isKubernetes()) {
    // Local development fallback
    const basePort = parseInt(process.env.RUNTIME_BASE_PORT || "5200", 10)
    return `http://localhost:${basePort}`
  }

  // Check if there's already a pending request for this project
  const pending = pendingPodRequests.get(projectId)
  if (pending) {
    const waitTime = Date.now() - pending.startTime
    console.log(`[KnativeProjectManager] Joining existing wait for ${projectId} (already waiting ${waitTime}ms)`)
    return pending.promise
  }

  const totalStartTime = Date.now()
  console.log(`[KnativeProjectManager] getProjectPodUrl started for ${projectId}`)
  
  const workPromise = (async (): Promise<string> => {
    return knativeTracer.startActiveSpan('knative.get_pod_url', {
      attributes: { 'project.id': projectId },
    }, async (span) => {
    try {
      const manager = getKnativeProjectManager()

      // 1. Check in-memory warm pool assigned map (covers active session)
      const { getWarmPoolController } = await import('./warm-pool-controller')
      const warmPool = getWarmPoolController()
      const assignedPod = warmPool.getAssignedPod(projectId)
      if (assignedPod) {
        const warmUrl = assignedPod.url
        const assignmentAgeMs = assignedPod.assignedAt ? Date.now() - assignedPod.assignedAt : Infinity
        const ASSIGNMENT_GRACE_MS = 90_000

        if (assignmentAgeMs < ASSIGNMENT_GRACE_MS) {
          // Pod was recently assigned — skip health probe to avoid evicting
          // pods that are still processing /pool/assign (S3 sync, gateway init).
          span.setAttribute('resolve.method', 'warm_pool_assigned_grace')
          span.setAttribute('resolve.duration_ms', Date.now() - totalStartTime)
          span.setStatus({ code: SpanStatusCode.OK })
          console.log(`[KnativeProjectManager] Project ${projectId} served by warm pool (grace period, assigned ${Math.round(assignmentAgeMs / 1000)}s ago, elapsed: ${Date.now() - totalStartTime}ms)`)
          return warmUrl
        }

        // Pod assigned >90s ago — health probe to verify it's still alive.
        try {
          const probe = await fetch(`${warmUrl}/health`, {
            method: 'GET',
            signal: AbortSignal.timeout(8000),
          })
          if (probe.ok) {
            span.setAttribute('resolve.method', 'warm_pool_assigned')
            span.setAttribute('resolve.duration_ms', Date.now() - totalStartTime)
            span.setStatus({ code: SpanStatusCode.OK })
            console.log(`[KnativeProjectManager] Project ${projectId} served by warm pool (elapsed: ${Date.now() - totalStartTime}ms)`)
            return warmUrl
          }
          console.warn(`[KnativeProjectManager] Warm pool pod for ${projectId} unhealthy (status ${probe.status}) — evicting and re-resolving`)
        } catch (probeErr: any) {
          console.warn(`[KnativeProjectManager] Warm pool pod for ${projectId} unreachable (${probeErr.code || probeErr.message}) — evicting and re-resolving`)
        }
        // Pod is dead/unreachable — evict so we don't keep hitting a stale entry
        warmPool.evictProject(projectId).catch((err: any) => {
          console.error(`[KnativeProjectManager] Failed to evict stale warm pod for ${projectId}:`, err.message)
        })
      }

      // 2. Check database for a saved knativeServiceName (promoted warm pod)
      const { prisma } = await import('./prisma')
      const projectRecord = await prisma.project.findUnique({
        where: { id: projectId },
        select: { knativeServiceName: true },
      })
      if (projectRecord?.knativeServiceName) {
        // Validate the mapped service still exists (it won't survive API redeployments
        // because warm pool services are ephemeral)
        const svcStatus = await manager.getServiceStatus(
          projectRecord.knativeServiceName,
          projectId,
        ).catch(() => ({ exists: false, ready: false, url: null, replicas: 0 }) as ProjectPodStatus)

        if (svcStatus.exists) {
          const dbUrl = `http://${projectRecord.knativeServiceName}.${NAMESPACE}.svc.cluster.local`
          span.setAttribute('resolve.method', 'db_mapping')
          span.setAttribute('resolve.duration_ms', Date.now() - totalStartTime)
          span.setStatus({ code: SpanStatusCode.OK })
          console.log(`[KnativeProjectManager] Project ${projectId} resolved via DB mapping to ${projectRecord.knativeServiceName} (elapsed: ${Date.now() - totalStartTime}ms)`)
          return dbUrl
        }

        // Stale mapping — service no longer exists. Clear it so we don't keep checking.
        console.warn(`[KnativeProjectManager] Stale DB mapping for ${projectId}: ${projectRecord.knativeServiceName} no longer exists — clearing and re-assigning`)
        await prisma.project.update({
          where: { id: projectId },
          data: { knativeServiceName: null },
        }).catch((err: any) => {
          console.error(`[KnativeProjectManager] Failed to clear stale mapping for ${projectId}:`, err.message)
        })
      }

      // 3. Check if a legacy project-{id} Knative Service exists
      const status = await manager.getStatus(projectId)

      if (!status.exists) {
        // 4. No service found — try claiming a warm pod
        const warmPodUrl = await tryClaimWarmPod(projectId, manager)
        if (warmPodUrl) {
          const totalDuration = Date.now() - totalStartTime
          span.setAttribute('resolve.method', 'warm_pool_claimed')
          span.setAttribute('resolve.duration_ms', totalDuration)
          span.setStatus({ code: SpanStatusCode.OK })
          console.log(`[KnativeProjectManager] getProjectPodUrl completed for ${projectId} via warm pool in ${totalDuration}ms`)
          return warmPodUrl
        }

        // 5. Cold start fallback
        span.setAttribute('resolve.method', 'cold_start')
        console.log(`[KnativeProjectManager] Project ${projectId} does not exist, creating (cold start)... (elapsed: ${Date.now() - totalStartTime}ms)`)
        await manager.createProject(projectId)
        console.log(`[KnativeProjectManager] Waiting for project ${projectId} to be ready... (elapsed: ${Date.now() - totalStartTime}ms)`)
        await manager.waitForReady(projectId, 180000)
      } else if (!status.ready) {
        span.setAttribute('resolve.method', 'scale_from_zero')
        console.log(`[KnativeProjectManager] Project ${projectId} exists but not ready (cold start), waiting... (elapsed: ${Date.now() - totalStartTime}ms)`)
        await manager.waitForReady(projectId, 120000)
      } else {
        span.setAttribute('resolve.method', 'already_running')
        console.log(`[KnativeProjectManager] Project ${projectId} already running (warm hit) (elapsed: ${Date.now() - totalStartTime}ms)`)
      }

      const totalDuration = Date.now() - totalStartTime
      span.setAttribute('resolve.duration_ms', totalDuration)
      span.setStatus({ code: SpanStatusCode.OK })
      console.log(`[KnativeProjectManager] getProjectPodUrl completed for ${projectId} in ${totalDuration}ms`)
      return manager.getProjectPodUrl(projectId)
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message })
      span.recordException(err)
      throw err
    } finally {
      span.end()
      pendingPodRequests.delete(projectId)
    }
    })
  })()

  // Store the pending request so other callers can join
  pendingPodRequests.set(projectId, {
    promise: workPromise,
    startTime: totalStartTime,
  })

  // Cleanup stale entries periodically (in case of memory leaks)
  setTimeout(() => {
    const entry = pendingPodRequests.get(projectId)
    if (entry && Date.now() - entry.startTime > PENDING_REQUEST_CLEANUP_MS) {
      console.log(`[KnativeProjectManager] Cleaning up stale pending request for ${projectId}`)
      pendingPodRequests.delete(projectId)
    }
  }, PENDING_REQUEST_CLEANUP_MS)

  return workPromise
}

/**
 * Substrate-agnostic project runtime URL resolver — the ONE entrypoint every
 * request path (preview, /files, publish, export/import, heartbeat agent
 * trigger, prewarm, chat, sandbox) must use.
 *
 * It delegates to `resolveProjectPodUrl`, the single source of truth for the
 * metal / knative / vm / host hierarchy, and returns just the URL so it is a
 * drop-in replacement for the historical Knative-only helper. This is what makes
 * the metal drain cutover safe: with `SHOGO_METAL_DRAIN_MODE` on, a project that
 * still has a LIVE Knative pod keeps being served from Knative while everything
 * else routes to metal — and because ALL paths funnel through here, the same
 * project can never be served by both substrates at once (the split-brain the
 * earlier drain attempt exposed, where this legacy resolver kept minting Knative
 * pods for projects metal was already serving).
 *
 * When metal/drain is OFF (the default), `resolveProjectPodUrl` skips the metal
 * branch and resolves via `resolveKnativePodUrl`, so behaviour is byte-for-byte
 * identical to before this indirection existed.
 */
export async function getProjectPodUrl(projectId: string): Promise<string> {
  return (await getProjectPodTarget(projectId)).url
}

/** A resolved runtime URL plus the identity behind it, when known (SHO-699). */
export type ProjectPodTarget = { url: string; runtimeKey?: string }

/**
 * `getProjectPodUrl` plus the runtime identity behind the URL (SHO-699).
 *
 * A cloud resolution is anchored on the project itself, so the runtime it yields
 * answers to `ws:proj:<projectId>` and we can name it. The historical local-dev
 * fallback is a bare project runtime this API did not boot — possibly an older
 * release — so it has no key and the caller sends none.
 */
export async function getProjectPodTarget(projectId: string): Promise<ProjectPodTarget> {
  // Preserve the historical non-k8s local-dev fallback exactly.
  if (!isKubernetes()) {
    return { url: await resolveKnativePodUrl(projectId) }
  }
  const { resolveProjectPodUrl } = await import('./resolve-pod-url')
  const resolved = await resolveProjectPodUrl(projectId, { logTag: 'KnativePodUrl' })
  return { url: resolved.url, runtimeKey: resolved.runtimeKey }
}

/**
 * Attempt to claim a warm pod for a project.
 * If successful, assigns the project to the warm pod and kicks off
 * background creation of the real Knative Service.
 * Returns the warm pod URL on success, null on failure/unavailability.
 * Retries with different pods from the pool if the first claim fails.
 *
 * Uses a DB-level row lock (SELECT ... FOR UPDATE) on the project row
 * to prevent multiple API replicas from claiming different pods for the
 * same project simultaneously. The second replica will see the
 * knativeServiceName written by the first and reuse it.
 */
async function tryClaimWarmPod(
  projectId: string,
  manager: KnativeProjectManager
): Promise<string | null> {
  const t0 = Date.now()
  const MAX_ATTEMPTS = 6

  try {
    const { getWarmPoolController } = await import('./warm-pool-controller')
    const warmPool = getWarmPoolController()
    const poolStatus = warmPool.getStatus()
    if (!poolStatus.enabled) {
      console.log(`[KnativeProjectManager] Warm pool not enabled for ${projectId} (started=${poolStatus.enabled})`)
      return null
    }

    // Acquire a PostgreSQL advisory lock keyed on the project ID to prevent
    // multiple API replicas from claiming different warm pods for the same
    // project simultaneously. Advisory locks are session-scoped and don't
    // require holding a transaction open during the long /pool/assign call.
    const { prisma } = await import('./prisma')
    const { withAdvisoryLock } = await import('./advisory-lock')
    const lockKey = hashProjectIdToLockKey(projectId)

    // A winning replica may have written knativeServiceName; reuse it.
    const reuseIfClaimed = async (phase: string): Promise<string | null> => {
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { knativeServiceName: true },
      })
      if (project?.knativeServiceName) {
        console.log(
          `[KnativeProjectManager] Warm pool claim for ${projectId} resolved ${phase}: ${project.knativeServiceName} (elapsed: ${Date.now() - t0}ms)`
        )
        return `http://${project.knativeServiceName}.${NAMESPACE}.svc.cluster.local`
      }
      return null
    }

    // Serialize the claim with a per-project advisory lock, taken on a
    // DEDICATED connection (bypasses PgBouncer/Prisma pool) with a bounded,
    // NON-BLOCKING wait. We never issue a blocking pg_advisory_lock: a
    // blocked waiter would pin its connection for the whole wait and, under
    // contention, exhaust the pool — the 2026-07-01 ap-mumbai-1 outage. The
    // entire assign runs inside the lock body so acquire+release land on the
    // same backend session (required for session-scoped locks under
    // transaction pooling).
    const claim = await withAdvisoryLock<string | null>(
      lockKey,
      async () => {
        // We hold the lock. Re-check: a peer may have finished during our wait.
        const reused = await reuseIfClaimed('after lock acquisition')
        if (reused) return reused

        const envVars = await warmPool.buildProjectEnv(projectId)
        const envTime = Date.now()
        console.log(`[KnativeProjectManager] buildProjectEnv for ${projectId}: ${envTime - t0}ms`)

        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
          const pod = warmPool.claim()
          if (!pod) {
            console.log(`[KnativeProjectManager] No warm pod available for ${projectId} (attempt ${attempt}/${MAX_ATTEMPTS})`)
            break
          }

          console.log(`[KnativeProjectManager] Claimed warm pod ${pod.serviceName} for ${projectId} (attempt ${attempt}/${MAX_ATTEMPTS})`)

          try {
            const assignStart = Date.now()
            await warmPool.assign(pod, projectId, envVars)
            const assignEnd = Date.now()
            console.log(`[KnativeProjectManager] assign for ${projectId}: ${assignEnd - assignStart}ms (total warm pipeline: ${assignEnd - t0}ms)`)

            manager.createPreviewDomainMapping(projectId, pod.serviceName).catch((err: any) => {
              console.error(`[KnativeProjectManager] Failed to create preview DomainMapping for warm pod ${pod.serviceName}:`, err.message)
            })

            return pod.url
          } catch (assignErr: any) {
            console.warn(`[KnativeProjectManager] Warm pod ${pod.serviceName} unreachable for ${projectId} (attempt ${attempt}/${MAX_ATTEMPTS}): ${assignErr.message}`)
          }
        }

        console.log(`[KnativeProjectManager] All warm pool attempts exhausted for ${projectId} after ${Date.now() - t0}ms — falling back to cold start`)
        return null
      },
      { budgetMs: WARM_CLAIM_LOCK_BUDGET_MS },
    )

    if (!claim.held) {
      // Couldn't win the lock within budget. A peer may have written the
      // mapping while we waited; otherwise fall back to a cold start.
      console.log(`[KnativeProjectManager] Could not acquire warm pool claim lock for ${projectId} within ${WARM_CLAIM_LOCK_BUDGET_MS}ms — checking for peer mapping / cold start`)
      const reused = await reuseIfClaimed('after lock wait')
      return reused ?? null
    }

    return claim.result ?? null
  } catch (err: any) {
    const elapsed = Date.now() - t0
    console.error(`[KnativeProjectManager] Warm pool claim failed for ${projectId} after ${elapsed}ms:`, err.message)
    return null
  }
}

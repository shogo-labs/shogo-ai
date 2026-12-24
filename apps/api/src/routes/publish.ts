// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Publish API Routes
 *
 * Endpoints for publishing projects to subdomain.shogo.one URLs.
 * Platform lives at shogo.ai, published apps at shogo.one for isolation.
 * 
 * Architecture:
 *   1. Trigger build in dev runtime pod
 *   2. Download built dist/ files from pod
 *   3. Upload to S3 bucket (persistent storage)
 *   4. Create nginx Knative Service that syncs from S3 via init container
 *   5. Create DomainMapping: {subdomain}.shogo.one -> published-{projectId}
 *   6. Traffic: *.shogo.one DNS -> Kourier ALB -> Knative Service -> nginx
 */

import { Hono } from "hono"
import type { Context } from "hono"
import { PutObjectCommand, CopyObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3"
import { prisma } from "../lib/prisma"
import { getAdminAccess } from "../lib/admin-scopes"
import { removePublishedCustomDomainMapping } from "../lib/published-custom-domain-mapping"
import { deriveProjectRuntimeToken } from "../lib/project-runtime-token"
import { runtimeFetch } from "../lib/runtime-fetch"
import { publishedRuntimeKey } from "../lib/runtime-key"
import type { ProjectPodTarget } from "../lib/knative-project-manager"
import { resolvePublishCommitSha as resolvePublishCommitFromHead } from "../lib/publish-commit"
import { seedNoticeWrite } from "../lib/publish-notice"
import {
  PUBLISH_BUCKET,
  PUBLISH_DATA_BUCKET,
  publishS3Client as s3Client,
  deletePublishedStaticBundle,
} from "../lib/publish-storage"
import { flushGitSync } from "../services/publish-git.service"
import { teardownPublishedSite } from "../services/published-site-teardown"
import { publishReadinessTimeoutMs, publishStepTimeouts, publishUploadConcurrency } from "@shogo/shared-runtime/publish-timeouts"
import {
  PUBLISH_IN_FLIGHT_STATUSES,
  PUBLISH_IN_PROGRESS_CODE,
  PUBLISH_INTERRUPTED_CODE,
  isPublishInFlight,
  publishFailureMessage,
  publishInFlightTtlMs,
  type PublishStatusValue,
} from "@shogo/shared-runtime/publish-status"
import { recordCheckpointForCommit } from "../services/checkpoint.service"
import {
  getCustomHostnamesConfig,
  createCustomHostname,
  deleteCustomHostname,
  retriggerCustomHostname,
  putHostnameMapping,
  deleteHostnameMapping,
  type CustomHostnameState,
} from "../lib/cloudflare-custom-hostnames"
import {
  setSitePassword,
  clearSitePassword,
  hashSitePassword,
} from "../lib/cloudflare-site-auth-kv"
import { staticAssetCacheControl } from "@shogo/shared-runtime"
import {
  cfStateToStatus,
  domainCompanion,
  canonicalForRow,
  refreshCustomDomain,
  deriveStage,
  evaluateRetrigger,
  parseDiagnostics,
  prettyCertAuthority,
  STALE_READ_MS,
  type CustomDomainRowLike,
} from "../services/custom-domain.service"

// S3 configuration. `PUBLISH_BUCKET` must be set explicitly in every K8s
// overlay (k8s/overlays/{staging,production-*}/api-service.yaml); the deliberate
// local-dev fallback lives in `lib/publish-storage.ts`, which also owns the
// client and the delete paths the project-delete teardown needs.
// `PUBLISH_DATA_BUCKET` is the writable-state bucket for SERVER-BACKED
// published apps (the SQLite DB + upload dirs the running server.tsx persists),
// separate from the static dist bucket. Unset → server-backed publishing
// degrades to "no durable writes" but still serves dynamic /api/* from the
// source-seed DB.
const PUBLISH_DOMAIN = process.env.PUBLISH_DOMAIN || "shogo.one"

// Per-step timeouts for outbound calls into the runtime pod. Without these,
// a frozen pod (e.g. node memory-pressure stalls or scale-to-zero races)
// hangs the publish HTTP request indefinitely — which is exactly what
// happened to project b11c65dd on 2026-05-20: the runtime went silent for
// 4 minutes, Knative reaped the ksvc mid-flight, and the publish API never
// returned a structured error to Studio. 180s covers an Expo web export
// (install + `expo export`), which regularly exceeds a 60s bun-rebuild
// budget. A second attempt is made after `build_timeout` so a cold pod
// that wakes during the first call can finish. The retry joins the
// runtime's in-flight publish build (`PreviewManager.buildForPublish`),
// so it does not start a second build in dist.publish.staging.
// The S3 upload and substrate "configure" step (createPublishedService /
// getMetalPublishedUrl, etc.) previously had NO timeout at all, unlike build
// and download above — a stalled OCI/S3 call or a wedged Knative/metal
// control-plane call could hang the publish HTTP request indefinitely, which
// surfaces to the user as a Publish button/subdomain spinner stuck in an
// infinite loading loop with no error. `withTimeout` below races the step
// against a timer so we always return a structured error to Studio.
// Defaults live in @shogo/shared-runtime/publish-timeouts so the agent
// runtime's wait budget is the same sum.
const {
  buildMs: PUBLISH_BUILD_TIMEOUT_MS,
  downloadMs: PUBLISH_DOWNLOAD_TIMEOUT_MS,
  uploadMs: PUBLISH_UPLOAD_TIMEOUT_MS,
  configureMs: PUBLISH_CONFIGURE_TIMEOUT_MS,
  configureMetalMs: PUBLISH_CONFIGURE_TIMEOUT_METAL_MS,
  gitFlushMs: PUBLISH_GIT_FLUSH_TIMEOUT_MS,
} = publishStepTimeouts()

/**
 * Race `promise` against a timer so a hung outbound call (substrate
 * control-plane, pod download, etc.) can never hang the publish request
 * forever. Rejects with a `TimeoutError`-named error on timeout (checked the
 * same way as the build/download timeouts above); the underlying operation is
 * NOT cancelled, it just stops blocking the HTTP response — so this is only for
 * steps whose orphaned work is harmless. The bucket upload needs the work to
 * actually stop, and uses {@link withAbortTimeout} instead.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms / 1000}s`)
      err.name = 'TimeoutError'
      reject(err)
    }, ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (err) => { clearTimeout(timer); reject(err) },
    )
  })
}

// In-flight lock TTL for a publish: the window in which a `building` /
// `uploading` / `configuring` status is believed, and the expiry written onto
// the project's Knative Service annotation that tells the warm-pool GC to skip
// it. Both uses want the same number — the whole pipeline's worst case, not one
// step's — because a shorter lease would let a second publish start on top of a
// live one (and let the GC reap the runtime mid-publish). It is derived from the
// step budgets below, so an override of any of them moves this too.
const PUBLISH_IN_FLIGHT_TTL_MS = publishInFlightTtlMs()

/**
 * How long a publish watches the revision it just rolled before refusing it
 * (SHO-536 §C). The configure step's budget covers this window (see
 * {@link publishConfigureTimeoutMs}); without waiting at all, a publish recorded
 * its deployment as `ready` while the revision was still crash-looping.
 */
const PUBLISH_READINESS_TIMEOUT_MS = publishReadinessTimeoutMs()

// Check if we're in Kubernetes (S3 publishing mode) or local dev
function isKubernetes(): boolean {
  return !!(process.env.KUBERNETES_SERVICE_HOST || process.env.PROJECT_NAMESPACE)
}

// Reserved subdomains that cannot be used
const RESERVED_SUBDOMAINS = new Set([
  "api", "www", "studio", "app", "admin", "mail", "email", "ftp", "ssh",
  "test", "dev", "staging", "prod", "production", "cdn", "static", "assets",
  "media", "images", "files", "download", "downloads", "upload", "uploads",
  "status", "health", "docs", "blog", "support", "help", "auth", "login",
  "logout", "signup", "signin", "register", "account", "dashboard", "console",
  "panel", "portal",
])

// Subdomain validation rules
const SUBDOMAIN_MIN_LENGTH = 3
const SUBDOMAIN_MAX_LENGTH = 63
const SUBDOMAIN_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/

// Visitor access levels. `password` gates the site behind a shared password
// enforced at the *.shogo.one edge Worker (see cloudflare-site-auth-kv.ts);
// `authenticated`/`private` are stored but not yet enforced at the edge.
export type AccessLevel = "anyone" | "authenticated" | "private" | "password"
export const ACCESS_LEVELS = new Set<AccessLevel>(["anyone", "authenticated", "private", "password"])
// Minimum length for a shared site password (a low bar — this is a soft gate,
// not per-user credentials, but block trivially empty/short values).
const SITE_PASSWORD_MIN_LENGTH = 4

/**
 * Validate subdomain format and availability
 */
function validateSubdomain(subdomain: string): { valid: boolean; reason?: string } {
  if (subdomain.length < SUBDOMAIN_MIN_LENGTH) {
    return { valid: false, reason: `Subdomain must be at least ${SUBDOMAIN_MIN_LENGTH} characters` }
  }
  if (subdomain.length > SUBDOMAIN_MAX_LENGTH) {
    return { valid: false, reason: `Subdomain cannot exceed ${SUBDOMAIN_MAX_LENGTH} characters` }
  }
  if (!SUBDOMAIN_PATTERN.test(subdomain)) {
    return {
      valid: false,
      reason: "Subdomain must start and end with alphanumeric, contain only lowercase letters, numbers, and hyphens",
    }
  }
  if (subdomain.includes("--")) {
    return { valid: false, reason: "Subdomain cannot contain consecutive hyphens" }
  }
  if (RESERVED_SUBDOMAINS.has(subdomain)) {
    return { valid: false, reason: "This subdomain is reserved" }
  }
  return { valid: true }
}

// A custom domain may not live under a Shogo-operated zone — those are
// served by our own wildcards/Workers and pointing one here would either
// be a no-op or hijack platform routing. Compared case-insensitively as a
// suffix so `foo.shogo.ai` and `shogo.one` are both rejected.
const RESERVED_DOMAIN_SUFFIXES = ["shogo.ai", "shogo.one", "shogo.app", "shogo.dev"]

// The one zone a Shogo-owned project may attach a *free* first-level name
// under (`learn.shogo.ai`). `shogo.one` is the publish wildcard, `shogo.app`
// and `shogo.dev` are platform zones — none of them accept a custom hostname
// at any depth, not even from us.
const PLATFORM_HOSTNAME_ZONE = "shogo.ai"

// Names we serve ourselves; add here before serving a new one. A Shogo-owned
// project may claim any unused first-level `<label>.shogo.ai`, but never one of
// these: they already route to a platform service, so attaching one as a custom
// hostname would hijack or collide with it. (Zone-wide rules — bare zones,
// `shogo.one`/`shogo.app`/`shogo.dev`, deeper names — are enforced separately.)
export const PLATFORM_HOSTNAME_LABELS = new Set([
  ...RESERVED_SUBDOMAINS,
  "tunnel", // runtime tunnels
  "releases", // release artifacts
  "preview", // preview hosts (`x.preview.shogo.ai` also fails as a deeper name)
  "ai", // ai.shogo.app
  "cdn", // cdn.shogo.one
])

// RFC 1123 hostname: 1-63 char labels, alphanumeric + hyphen (not at the
// ends), at least two labels (must be a FQDN, not a bare label).
const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

/** Lowercase, trim and drop a trailing dot: the form everything else compares. */
function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.$/, "")
}

/** Does this hostname live under a Shogo-operated zone? */
function isReservedHostname(hostname: string): boolean {
  return RESERVED_DOMAIN_SUFFIXES.some((s) => hostname === s || hostname.endsWith(`.${s}`))
}

/**
 * Why a Shogo-owned project still can't have this reserved hostname, or `null`
 * when it may. Allowed is exactly one label directly under `shogo.ai` that is
 * not a name the platform already serves (SHO-721).
 */
function platformReservedHostnameReason(hostname: string): string | null {
  const suffix = `.${PLATFORM_HOSTNAME_ZONE}`
  if (!hostname.endsWith(suffix)) {
    return `Only a name under ${PLATFORM_HOSTNAME_ZONE} can be attached; shogo.one, shogo.app and shogo.dev are served by Shogo's publish and platform zones`
  }
  const label = hostname.slice(0, -suffix.length)
  if (!label || label.includes(".")) {
    return `Only a single-level name directly under ${PLATFORM_HOSTNAME_ZONE} can be attached, like learn.${PLATFORM_HOSTNAME_ZONE}`
  }
  if (label.startsWith("staging") || PLATFORM_HOSTNAME_LABELS.has(label)) {
    return `"${label}.${PLATFORM_HOSTNAME_ZONE}" is a hostname Shogo serves itself`
  }
  return null
}

/**
 * Validate a user-supplied custom hostname (e.g. "app.acme.com"). Returns a
 * normalised (lowercased, trimmed, no trailing dot) hostname on success.
 *
 * `allowPlatformReserved` is only set for a request from Shogo's own projects
 * (see `isPlatformRequester`); for everyone else a hostname under a
 * Shogo-operated zone is rejected exactly as it always was.
 */
export function validateCustomHostname(
  raw: string,
  opts: { allowPlatformReserved?: boolean } = {},
): { valid: true; hostname: string } | { valid: false; reason: string } {
  const hostname = normalizeHostname(raw)
  if (!hostname) {
    return { valid: false, reason: "Domain is required" }
  }
  if (hostname.length > 253) {
    return { valid: false, reason: "Domain is too long" }
  }
  if (hostname.startsWith("*.")) {
    return { valid: false, reason: "Wildcard domains are not supported" }
  }
  if (!HOSTNAME_PATTERN.test(hostname)) {
    return { valid: false, reason: "Enter a valid domain like app.example.com" }
  }
  if (isReservedHostname(hostname)) {
    if (!opts.allowPlatformReserved) {
      return { valid: false, reason: "This domain is managed by Shogo" }
    }
    const platformReason = platformReservedHostnameReason(hostname)
    if (platformReason) {
      return { valid: false, reason: platformReason }
    }
  }
  return { valid: true, hostname }
}

/**
 * Serialise a CustomDomain row (+ optional live CF state) for the API,
 * enriched with the derived lifecycle `stage`/`message`, per-record DNS +
 * SSL detail (live state when present, else the persisted `diagnostics`
 * snapshot so list reads are DB-only but still informative), and a
 * server-computed `canRetrigger` gate the panel mirrors for its button.
 */
function serializeDomain(
  row: CustomDomainRowLike,
  state?: CustomHostnameState | null,
  canonicalHostname?: string,
  now: number = Date.now(),
) {
  const enabled = !!getCustomHostnamesConfig()
  const diag = parseDiagnostics(row.diagnostics)
  const { stage, message } = deriveStage(row, now)
  const gate = evaluateRetrigger(row, enabled, now)
  const certAuthority = row.certAuthority ?? state?.certAuthority ?? diag?.certAuthority ?? undefined
  return {
    id: row.id,
    hostname: row.hostname,
    status: row.status,
    sslStatus: row.sslStatus ?? undefined,
    error: row.lastError ?? undefined,
    verifiedAt: row.verifiedAt ? row.verifiedAt.getTime() : undefined,
    instructions: state?.instructions ?? diag?.instructions ?? undefined,
    groupId: row.groupId ?? undefined,
    primary: row.primary ?? true,
    canonicalHostname: canonicalHostname ?? row.hostname,
    // Enriched status surface.
    stage,
    message,
    validation: state?.validation ?? diag?.validation ?? undefined,
    dns: diag?.dns ?? undefined,
    certAuthority,
    certAuthorityLabel: prettyCertAuthority(certAuthority) ?? undefined,
    createdAt: row.createdAt ? new Date(row.createdAt).getTime() : undefined,
    lastCheckedAt: row.lastCheckedAt ? new Date(row.lastCheckedAt).getTime() : undefined,
    lastRetriggerAt: row.lastRetriggerAt ? new Date(row.lastRetriggerAt).getTime() : undefined,
    retriggerCount: row.retriggerCount ?? 0,
    canRetrigger: gate.allowed,
    // Surface whichever wait dominates so the UI can show "retry in N".
    retriggerCooldownMs: gate.cooldownRemainingMs ?? gate.waitMs ?? undefined,
  }
}

/**
 * Serialise every row in a (possibly multi-row) set, resolving each row's
 * canonical hostname from the primary flag within its group. Pass the live
 * CF state per row id when available (e.g. right after add/verify) so the
 * DNS `instructions` are surfaced.
 */
function serializeDomains(
  rows: CustomDomainRowLike[],
  states?: Map<string, CustomHostnameState | null>,
) {
  const now = Date.now()
  return rows.map((r) =>
    serializeDomain(r, states?.get(r.id) ?? undefined, canonicalForRow(r, rows), now),
  )
}

/**
 * (Re)write the Worker KV `hostname -> subdomain` map for every ACTIVE
 * custom domain of a project. Called after publish/republish so a subdomain
 * change is reflected for custom domains too. Best-effort — never throws.
 */
async function syncCustomDomainKv(projectId: string, subdomain: string): Promise<void> {
  if (!getCustomHostnamesConfig()) return
  try {
    // Resolve canonicals from the full set (incl. non-active rows) so a
    // pending companion still defines the right redirect target for its
    // already-active sibling.
    const all = await prisma.customDomain.findMany({
      where: { projectId },
      select: { hostname: true, groupId: true, primary: true, status: true },
    })
    for (const d of all) {
      if (d.status !== "active") continue
      await putHostnameMapping(d.hostname, subdomain, canonicalForRow(d, all))
    }
  } catch (err: any) {
    console.warn(`[Publish] syncCustomDomainKv(${projectId}) failed:`, err?.message ?? err)
  }
}

type SitePasswordResolution =
  | { ok: true; hash: string | null }
  | { ok: false; code: string; message: string }

/**
 * Resolve the password hash to persist for a (re)publish or settings update.
 *   - fresh hash when accessLevel == 'password' and a new password is given
 *   - the existing hash when accessLevel == 'password', no new password, AND
 *     the subdomain is unchanged (the stored hash is salted by subdomain, so a
 *     subdomain change invalidates it and a new password must be supplied)
 *   - null otherwise (any non-password level clears the gate)
 * Returns a tagged result so callers can map bad input to a 400 without
 * tripping the outer publish_failed/500 catch.
 */
export function resolveSitePasswordHash(opts: {
  accessLevel: AccessLevel
  password?: string
  subdomain: string
  existingHash: string | null
  existingSubdomain: string | null
}): SitePasswordResolution {
  const { accessLevel, password, subdomain, existingHash, existingSubdomain } = opts
  if (accessLevel !== "password") return { ok: true, hash: null }
  if (typeof password === "string" && password.length > 0) {
    if (password.length < SITE_PASSWORD_MIN_LENGTH) {
      return {
        ok: false,
        code: "password_too_short",
        message: `Password must be at least ${SITE_PASSWORD_MIN_LENGTH} characters`,
      }
    }
    return { ok: true, hash: hashSitePassword(subdomain, password) }
  }
  if (existingHash && existingSubdomain === subdomain) return { ok: true, hash: existingHash }
  return {
    ok: false,
    code: "password_required",
    message: "A password is required for password-protected sites",
  }
}

/**
 * Reflect the resolved access level + hash to the SITE_AUTH edge KV so the
 * Worker gates (or stops gating) the subdomain. Best-effort — the KV helpers
 * already swallow their own errors and no-op when unconfigured.
 */
export async function syncSitePasswordKv(
  subdomain: string,
  accessLevel: AccessLevel,
  hash: string | null,
): Promise<void> {
  if (accessLevel === "password" && hash) {
    await setSitePassword(subdomain, hash)
  } else {
    await clearSitePassword(subdomain)
  }
}

/**
 * Get the MIME type for a file based on extension
 */
function getMimeType(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase()
  const mimeTypes: Record<string, string> = {
    'html': 'text/html',
    'css': 'text/css',
    'js': 'application/javascript',
    'mjs': 'application/javascript',
    'json': 'application/json',
    'png': 'image/png',
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'gif': 'image/gif',
    'svg': 'image/svg+xml',
    'ico': 'image/x-icon',
    'webp': 'image/webp',
    'woff': 'font/woff',
    'woff2': 'font/woff2',
    'ttf': 'font/ttf',
    'eot': 'application/vnd.ms-fontobject',
    'txt': 'text/plain',
    'xml': 'application/xml',
    'map': 'application/json',
  }
  return mimeTypes[ext || ''] || 'application/octet-stream'
}

/**
 * Update the project's publish status. Best-effort: never throws — a DB
 * blip should not abort the publish itself, since the source of truth
 * for "is the published service alive" lives in Knative, not Postgres.
 */
async function setPublishStatus(
  projectId: string,
  status: 'idle' | 'building' | 'uploading' | 'configuring' | 'live' | 'failed',
  errorCode: string | null = null,
  /** Why the step failed — kept next to the code as `code: detail`. */
  errorDetail: string | null = null,
): Promise<void> {
  try {
    await prisma.project.update({
      where: { id: projectId },
      data: {
        publishStatus: status as any,
        // The code is what clients switch on; the detail is what a person needs
        // to act. `splitPublishError` is the reader, so the code stays exact.
        publishError: errorCode ? (errorDetail ? `${errorCode}: ${errorDetail}` : errorCode) : null,
        publishStatusAt: new Date(),
      },
    })
  } catch (err: any) {
    console.warn(`[Publish] setPublishStatus(${projectId}, ${status}) failed:`, err.message)
  }
}

/**
 * Split a stored `publishError` into the machine code and the human detail.
 *
 * `publishError` holds `code`, or `code: detail` when the failing step could say
 * more (a configure refusal names the substrate's reason). Clients compare the
 * code exactly, so the split happens here rather than in every reader.
 */
export function splitPublishError(stored: string | null | undefined): {
  code: string | null
  detail: string | null
} {
  if (!stored) return { code: null, detail: null }
  const at = stored.indexOf(': ')
  if (at === -1) return { code: stored, detail: null }
  return { code: stored.slice(0, at), detail: stored.slice(at + 2) || null }
}

/**
 * Per-subdomain in-flight publish claims.
 *
 * The DB availability check in `publishProject` only sees *committed*
 * reservations, and `publishedSubdomain` is written at the very END of the
 * pipeline (after build, upload and configure). So two projects publishing the
 * same name concurrently both pass the check, both upload into the same
 * `{subdomain}/` prefix — the loser overwriting the winner's files — and only
 * then does the unique constraint reject the second write (SHO-207).
 *
 * A claim closes that window: taken after the DB check and before any build or
 * upload, released in `publishProject`'s `finally`, and self-healing via the
 * same TTL backstop as `acquirePublishLock` so a crashed publish cannot wedge a
 * name forever. Same-project re-entry is allowed so a republish stays
 * idempotent.
 *
 * In-process by design: publish requests for one subdomain are served by the
 * same API deployment, and the DB unique constraint remains the authority for
 * cross-pod races.
 */
const SUBDOMAIN_CLAIM_TTL_MS = PUBLISH_IN_FLIGHT_TTL_MS
const subdomainClaims = new Map<string, { projectId: string; expiresAt: number }>()

/**
 * Take the claim on `subdomain`, or report that someone else holds it.
 *
 * `fresh` says whether *this* call created the claim. Same-project re-entry is
 * allowed, so a second request for a publish that is already running keeps the
 * claim the running publish holds — and a refusal (409 `publish_in_progress`,
 * 400 bad password) must not release it: releasing would open the SHO-207
 * window for another project to take the same name and upload over the running
 * publish's files. Only `fresh` claims are released on refusal;
 * `runPublishPipeline`'s `finally` is the release for a publish that started.
 */
function claimSubdomain(subdomain: string, projectId: string): { claimed: boolean; fresh: boolean } {
  const now = Date.now()
  const held = subdomainClaims.get(subdomain)
  if (held && held.expiresAt > now) {
    if (held.projectId === projectId) return { claimed: true, fresh: false }
    return { claimed: false, fresh: false }
  }
  subdomainClaims.set(subdomain, { projectId, expiresAt: now + SUBDOMAIN_CLAIM_TTL_MS })
  return { claimed: true, fresh: true }
}

/** Release the claim, but only if this project still holds it. */
function releaseSubdomainClaim(subdomain: string, projectId: string): void {
  const held = subdomainClaims.get(subdomain)
  if (held?.projectId === projectId) subdomainClaims.delete(subdomain)
}

/**
 * Acquire / release a publish-in-flight lock on the project's Knative
 * Service via a `shogo.io/publish-in-flight` annotation that carries an
 * absolute unix-ms expiry. The warm-pool GC reads this annotation and
 * defers deletion while a publish is mid-flight, mirroring the existing
 * `shogo.io/active=true` deferral. The TTL ensures a forgotten lock
 * self-heals on the next GC pass.
 */
async function acquirePublishLock(projectId: string): Promise<void> {
  if (!isKubernetes()) return
  try {
    const { mergePatchKnativeService } = await import("../lib/knative-project-manager")
    const namespace = process.env.PROJECT_NAMESPACE || 'shogo-staging-workspaces'
    const serviceName = `project-${projectId}`
    const expiry = String(Date.now() + PUBLISH_IN_FLIGHT_TTL_MS)
    await mergePatchKnativeService(namespace, serviceName, {
      metadata: { annotations: { 'shogo.io/publish-in-flight': expiry } },
    })
  } catch (err: any) {
    // Lock failures are non-fatal: a missing ksvc still means publish
    // proceeds (downstream calls will fail cleanly with their own
    // structured errors), and we'd rather not block publish on a
    // transient k8s API hiccup.
    console.warn(`[Publish] acquirePublishLock(${projectId}) failed:`, err.message)
  }
}

async function releasePublishLock(projectId: string): Promise<void> {
  if (!isKubernetes()) return
  try {
    const { mergePatchKnativeService } = await import("../lib/knative-project-manager")
    const namespace = process.env.PROJECT_NAMESPACE || 'shogo-staging-workspaces'
    const serviceName = `project-${projectId}`
    // null on a merge-patch annotation deletes the key.
    await mergePatchKnativeService(namespace, serviceName, {
      metadata: { annotations: { 'shogo.io/publish-in-flight': null } },
    })
  } catch (err: any) {
    console.warn(`[Publish] releasePublishLock(${projectId}) failed:`, err.message)
  }
}

/** `publishStatusAt` older than this means the publish holding it is dead. */
function stalePublishBefore(): Date {
  return new Date(Date.now() - PUBLISH_IN_FLIGHT_TTL_MS)
}

/**
 * Take the in-flight lease on a publish, atomically.
 *
 * Publishing is a background job now (SHO-542), so a second request must be
 * refused *before* it starts a second build/upload into the same subdomain
 * prefix. The check and the write are one conditional `updateMany`: a row that
 * is not in flight (or whose in-flight status is older than the lease) becomes
 * `building`; anything else counts zero rows and the caller answers 409. Doing
 * it in one statement is what makes two API pods — the desktop's API and a
 * cloud replica, say — unable to both start.
 */
async function claimPublishInFlight(projectId: string): Promise<boolean> {
  const stale = stalePublishBefore()
  try {
    const claimed = await prisma.project.updateMany({
      where: {
        id: projectId,
        OR: [
          { publishStatus: { notIn: [...PUBLISH_IN_FLIGHT_STATUSES] as any } },
          { publishStatusAt: null },
          { publishStatusAt: { lt: stale } },
        ],
      },
      data: {
        // The new publish owns the status from here, so it also clears the last
        // attempt's error rather than leaving a stale code next to `building`.
        publishStatus: 'building' as any,
        publishError: null,
        publishStatusAt: new Date(),
      },
    })
    return claimed.count > 0
  } catch (err: any) {
    console.warn(`[Publish] claimPublishInFlight(${projectId}) failed:`, err.message)
    // A DB blip must not turn into a silently accepted second publish.
    return false
  }
}

/** Same lease, on a staging environment row (staging state never touches prod). */
async function claimEnvironmentPublishInFlight(environmentId: string): Promise<boolean> {
  const stale = stalePublishBefore()
  try {
    const claimed = await prisma.publishedEnvironment.updateMany({
      where: {
        id: environmentId,
        OR: [
          { publishStatus: { notIn: [...PUBLISH_IN_FLIGHT_STATUSES] } },
          { publishStatusAt: null },
          { publishStatusAt: { lt: stale } },
        ],
      },
      data: {
        publishStatus: 'building',
        publishError: null,
        publishStatusAt: new Date(),
      },
    })
    return claimed.count > 0
  } catch (err: any) {
    console.warn(`[Publish] claimEnvironmentPublishInFlight(${environmentId}) failed:`, err.message)
    return false
  }
}

/**
 * What a reader should be told about a publish status.
 *
 * A publish runs in the API process, so its in-flight statuses are a lease, not
 * a fact: if the pod that was running it restarts (deploy, OOM, node drain) the
 * row keeps saying `building` forever, the panel spins, and the next publish is
 * refused as `publish_in_progress`. An in-flight status past its lease is
 * therefore reported — and written back — as `failed` / `publish_interrupted`.
 */
export function resolveReportedPublishStatus(row: {
  publishStatus?: string | null
  publishStatusAt?: Date | string | null
}): { status: string | null; error: string | null; interrupted: boolean } {
  const status = row.publishStatus ?? null
  if (!isPublishInFlight(status)) return { status, error: null, interrupted: false }
  const at = row.publishStatusAt ? new Date(row.publishStatusAt).getTime() : 0
  if (at && Date.now() - at < PUBLISH_IN_FLIGHT_TTL_MS) return { status, error: null, interrupted: false }
  return { status: 'failed', error: PUBLISH_INTERRUPTED_CODE, interrupted: true }
}

/**
 * Persist the interruption `resolveReportedPublishStatus` reports, so the next
 * publish is accepted without waiting for another read. Conditional on the row
 * still being that same stale in-flight status — a publish that started in the
 * meantime must not be marked failed by an old GET.
 */
export async function markPublishInterrupted(projectId: string): Promise<void> {
  try {
    await prisma.project.updateMany({
      where: {
        id: projectId,
        publishStatus: { in: [...PUBLISH_IN_FLIGHT_STATUSES] as any },
        publishStatusAt: { lt: stalePublishBefore() },
      },
      data: {
        publishStatus: 'failed' as any,
        publishError: PUBLISH_INTERRUPTED_CODE,
        publishStatusAt: new Date(),
      },
    })
  } catch (err: any) {
    console.warn(`[Publish] markPublishInterrupted(${projectId}) failed:`, err.message)
  }
}

/**
 * The same write-back for a staging environment row.
 *
 * A staging deploy writes only the environment (SHO-308 §8), so an interrupted
 * one has to be recorded there — marking the project would report production
 * failed for a deploy that never touched it.
 */
export async function markEnvironmentPublishInterrupted(environmentId: string): Promise<void> {
  try {
    await prisma.publishedEnvironment.updateMany({
      where: {
        id: environmentId,
        publishStatus: { in: [...PUBLISH_IN_FLIGHT_STATUSES] },
        publishStatusAt: { lt: stalePublishBefore() },
      },
      data: {
        publishStatus: 'failed',
        publishError: PUBLISH_INTERRUPTED_CODE,
        publishStatusAt: new Date(),
      },
    })
  } catch (err: any) {
    console.warn(`[Publish] markEnvironmentPublishInterrupted(${environmentId}) failed:`, err.message)
  }
}

/**
 * Trigger a build in the runtime pod
 */
async function triggerBuild(
  projectId: string,
  timeoutMs = PUBLISH_BUILD_TIMEOUT_MS,
): Promise<{ success: boolean; error?: string; code?: string }> {
  try {
    const { getProjectPodTarget } = await import("../lib/knative-project-manager")
    const target = await getProjectPodTarget(projectId)
    console.log(`[Publish] Triggering root-based publish build for project ${projectId} at ${target.url}`)

    const response = await runtimeFetch({
      logTag: 'publish/build',
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-runtime-token': await deriveProjectRuntimeToken(projectId),
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
      // Re-resolve per attempt, and name the runtime from that same resolution so
      // the header can never describe a different box than the URL (SHO-699).
      resolve: async () => {
        const resolved = await getProjectPodTarget(projectId)
        return {
          url: `${resolved.url}/agent/publish-build?projectId=${encodeURIComponent(projectId)}`,
          runtimeKey: resolved.runtimeKey,
        }
      },
    })

    // The runtime answers a failed build with 500 *and* JSON
    // (`{ ok: false, code, error }`), so the body is read once and parsed
    // regardless of status — a 500 must not swallow the reason the runtime
    // gave for it.
    const rawBody = await response.text()
    let result: { ok?: boolean; error?: string; code?: string } | null = null
    try {
      result = JSON.parse(rawBody)
    } catch {
      /* not the runtime's JSON (a proxy error page) — reported as-is below */
    }

    if (!response.ok) {
      return {
        success: false,
        code: result?.code || 'build_failed',
        error: result?.error || `Build failed: ${response.status} - ${rawBody.slice(0, 400)}`,
      }
    }

    if (result?.ok !== true) {
      return { success: false, code: result?.code || 'build_failed', error: result?.error || 'Publish build failed' }
    }
    console.log(`[Publish] Root-based publish build complete`)
    return { success: true }
  } catch (err: any) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
    if (isTimeout) {
      console.error(`[Publish] Build timed out after ${timeoutMs}ms for ${projectId}`)
      return {
        success: false,
        code: 'build_timeout',
        error: `Build timed out after ${timeoutMs / 1000}s — the publish build did not finish in time`,
      }
    }
    console.error(`[Publish] Build error:`, err)
    return { success: false, code: 'build_failed', error: err.message || 'Build failed' }
  }
}

/**
 * One retry after a timeout: the first call often wakes a cold runtime.
 * The runtime publish-build handler joins an in-flight build, so this
 * second POST does not start a concurrent build.
 */
export async function triggerBuildWithRetry(projectId: string): Promise<{ success: boolean; error?: string; code?: string }> {
  const first = await triggerBuild(projectId)
  if (first.success || first.code !== 'build_timeout') return first
  console.warn(`[Publish] Build timed out for ${projectId}; retrying once now that the runtime has been warmed`)
  return triggerBuild(projectId)
}

/**
 * The configure step's budget.
 *
 * A server-backed Knative publish builds the per-commit image *inside* this
 * step (SHO-308 §2), and that build has its own budget. The configure timeout
 * has to cover it: at 60s every server app died with `configure_timeout` while
 * the image build was still running, and the publish was marked failed even
 * though the build went on to succeed.
 *
 * `serverBacked` is passed in by the caller, which has already probed it, so a
 * static publish keeps the short budget and still fails fast on a hang.
 */
export async function publishConfigureTimeoutMs(
  projectId: string,
  opts?: { serverBacked?: boolean },
): Promise<number> {
  try {
    const { getPublishSubstrate } = await import("../lib/substrate/router")
    const substrate = await getPublishSubstrate(projectId)
    // A server-backed publish now waits for its revision to be Ready before it
    // records the deployment (SHO-536 §C), so that window belongs to the budget
    // too — otherwise the outer timeout fires while the revision is still booting.
    const readinessMs = opts?.serverBacked ? PUBLISH_READINESS_TIMEOUT_MS : 0
    if (substrate.kind === 'metal') return PUBLISH_CONFIGURE_TIMEOUT_METAL_MS + readinessMs
    if (opts?.serverBacked) {
      const { shouldBuildPublishedImage, publishedImageBuildTimeoutMs } = await import(
        "../lib/published-build-config"
      )
      if (shouldBuildPublishedImage('knative', projectId)) {
        return PUBLISH_CONFIGURE_TIMEOUT_MS + publishedImageBuildTimeoutMs() + readinessMs
      }
      return PUBLISH_CONFIGURE_TIMEOUT_MS + readinessMs
    }
  } catch (err: any) {
    console.warn(`[Publish] Could not resolve publish substrate for ${projectId}: ${err?.message ?? err}`)
  }
  return PUBLISH_CONFIGURE_TIMEOUT_MS
}

/**
 * Whether this project's publish will build a per-commit image (SHO-308 §2).
 *
 * The publish flow needs to know *before* it downloads the build output: the
 * download and the image build read the same staging directory, and only the
 * last reader may delete it. Same predicate `configurePublishedService` uses to
 * decide to build, so the two cannot disagree.
 */
export async function willBuildPublishedImage(projectId: string): Promise<boolean> {
  try {
    const { getPublishSubstrate } = await import("../lib/substrate/router")
    const substrate = await getPublishSubstrate(projectId)
    const { shouldBuildPublishedImage } = await import("../lib/published-build-config")
    return shouldBuildPublishedImage(substrate.kind as "knative" | "metal", projectId)
  } catch (err: any) {
    console.warn(`[Publish] Could not resolve the image-build decision for ${projectId}: ${err?.message ?? err}`)
    return false
  }
}

/**
 * Download dist/ files from the runtime pod.
 *
 * `keep` leaves the runtime's publish staging dir in place. A server-backed
 * publish reads that directory twice — once here for the static bundle, once in
 * `/agent/publish-artifact` for the image build context — and the first read used
 * to delete it, so every server-backed publish failed with `artifact_missing`
 * (SHO-308, staging, 2026-11-08). Static publishes keep the cleanup: nothing else
 * will read it.
 */
async function downloadDistFiles(projectId: string, opts?: { keep?: boolean }): Promise<Map<string, Buffer>> {
  const { getProjectPodTarget } = await import("../lib/knative-project-manager")
  const target = await getProjectPodTarget(projectId)
  const files = new Map<string, Buffer>()

  console.log(`[Publish] Downloading dist files from ${target.url}${opts?.keep ? ' (keeping the staging dir)' : ''}`)

  // Endpoint lives under the runtime-owned `/agent/*` namespace (auth-gated
  // via `x-runtime-token`). The previous `/api/dist-files` placement was
  // shadowed by the runtime's `app.all('/api/*')` user-app proxy, so every
  // publish before this fix either got a bare 404 (proxy's no-port branch)
  // or the user app's SPA fallback HTML (which then failed JSON parsing).
  const keepQuery = opts?.keep ? '&keep=true' : ''
  const response = await runtimeFetch({
    logTag: 'publish/dist-files',
    init: {
      headers: { 'x-runtime-token': await deriveProjectRuntimeToken(projectId) },
      signal: AbortSignal.timeout(PUBLISH_DOWNLOAD_TIMEOUT_MS),
    },
    resolve: async () => {
      const resolved = await getProjectPodTarget(projectId)
      return {
        url: `${resolved.url}/agent/dist-files?projectId=${encodeURIComponent(projectId)}&publish=true${keepQuery}`,
        runtimeKey: resolved.runtimeKey,
      }
    },
  })

  if (!response.ok) {
    throw new Error(`Failed to get dist files: ${response.status}`)
  }

  const distFiles = await response.json() as Array<{ path: string; content: string }>

  for (const file of distFiles) {
    const buffer = Buffer.from(file.content, 'base64')
    files.set(file.path, buffer)
  }

  console.log(`[Publish] Downloaded ${files.size} files`)
  return files
}

/**
 * Ask the runtime pod whether this project needs a SERVER-BACKED publish (its
 * server.tsx does real work a static export can't reproduce — DB models or
 * custom routes), and WHICH routes its own server answers when it declares
 * them (`custom` stack, `shogo.preview.json` `server`). Defaults to a static
 * app on any error so a flaky probe can never silently switch a working static
 * app onto the heavier server path.
 */
async function detectServerInfo(projectId: string): Promise<{
  serverBacked: boolean
  routes?: string[]
  notFound?: string
}> {
  try {
    const { getProjectPodTarget } = await import("../lib/knative-project-manager")
    const response = await runtimeFetch({
      logTag: 'publish/server-info',
      init: {
        headers: { 'x-runtime-token': await deriveProjectRuntimeToken(projectId) },
        signal: AbortSignal.timeout(PUBLISH_DOWNLOAD_TIMEOUT_MS),
      },
      resolve: async () => {
        const resolved = await getProjectPodTarget(projectId)
        return {
          url: `${resolved.url}/agent/server-info?projectId=${encodeURIComponent(projectId)}`,
          runtimeKey: resolved.runtimeKey,
        }
      },
    })
    if (!response.ok) {
      console.warn(`[Publish] server-info returned ${response.status} for ${projectId} — treating as static`)
      return { serverBacked: false }
    }
    const info = (await response.json()) as { serverBacked?: boolean; routes?: unknown; notFound?: unknown }
    console.log(`[Publish] server-info for ${projectId}:`, info)
    const routes = Array.isArray(info.routes)
      ? info.routes.filter((r): r is string => typeof r === 'string' && r.startsWith('/'))
      : []
    return {
      serverBacked: info.serverBacked === true,
      ...(routes.length > 0 ? { routes } : {}),
      ...(typeof info.notFound === 'string' && info.notFound.startsWith('/') ? { notFound: info.notFound } : {}),
    }
  } catch (err: any) {
    console.warn(`[Publish] server-info detection failed for ${projectId} (treating as static):`, err?.message ?? err)
    return { serverBacked: false }
  }
}

async function detectServerBacked(projectId: string): Promise<boolean> {
  return (await detectServerInfo(projectId)).serverBacked
}

/**
 * Seed the published-data bucket with the project's CURRENT writable state
 * (prisma/dev.db + upload dirs) so a server-backed app boots with the builder's
 * data (e.g. a guest list) instead of an empty DB. Only seeds when no archive
 * exists yet for this subdomain — republishes must NOT clobber writes that
 * end users have accumulated since the first publish. Best-effort.
 */
async function seedPublishedData(subdomain: string, projectId: string): Promise<void> {
  if (!PUBLISH_DATA_BUCKET) {
    console.warn('[Publish] PUBLISH_DATA_BUCKET unset — skipping published-data seed')
    return
  }
  const key = `${subdomain}/data.tar.gz`
  try {
    await s3Client.send(new HeadObjectCommand({ Bucket: PUBLISH_DATA_BUCKET, Key: key }))
    console.log(`[Publish] published-data archive ${key} already exists — preserving end-user writes`)
    return
  } catch {
    // Not found → seed below.
  }
  try {
    const buf = await fetchDevWritableArchive(projectId)
    if (!buf) {
      console.log(`[Publish] No writable state to seed for ${projectId} (fresh DB on first boot)`)
      return
    }
    await putPublishedArchive(subdomain, buf)
    console.log(`[Publish] Seeded published-data ${key} (${buf.length} bytes)`)
  } catch (err: any) {
    console.warn(`[Publish] seedPublishedData failed for ${projectId} (non-fatal):`, err?.message ?? err)
  }
}

/**
 * Snapshot the dev pod's CURRENT writable state (prisma/dev.db + WAL/SHM +
 * upload dirs) as a gzipped tar. Returns null when the pod reports no writable
 * state yet (fresh/empty DB). Shared by the first-publish seed and the
 * manual dev->live data push.
 */
async function fetchDevWritableArchive(projectId: string): Promise<Buffer | null> {
  const { getProjectPodTarget } = await import("../lib/knative-project-manager")
  const response = await runtimeFetch({
    logTag: 'publish/dev-archive',
    init: {
      headers: { 'x-runtime-token': await deriveProjectRuntimeToken(projectId) },
      signal: AbortSignal.timeout(PUBLISH_DOWNLOAD_TIMEOUT_MS),
    },
    resolve: async () => {
      const target = await getProjectPodTarget(projectId)
      return {
        url: `${target.url}/agent/published-data-archive?projectId=${encodeURIComponent(projectId)}`,
        runtimeKey: target.runtimeKey ?? null,
      }
    },
  })
  if (response.status === 404) return null
  if (!response.ok) {
    throw new Error(`published-data-archive returned ${response.status}`)
  }
  const { archive } = (await response.json()) as { archive?: string }
  if (!archive) return null
  return Buffer.from(archive, 'base64')
}

/** Upload a writable-state archive to the published-data bucket for `subdomain`. */
async function putPublishedArchive(subdomain: string, buf: Buffer): Promise<void> {
  await s3Client.send(new PutObjectCommand({
    Bucket: PUBLISH_DATA_BUCKET,
    Key: `${subdomain}/data.tar.gz`,
    Body: buf,
    ContentType: 'application/gzip',
    CacheControl: 'no-store',
  }))
}

/**
 * Copy the current live archive to a timestamped backup key so a dev->live
 * push is reversible. Returns the backup key, or null when there's no live
 * archive to back up yet.
 */
async function backupPublishedArchive(subdomain: string): Promise<string | null> {
  const srcKey = `${subdomain}/data.tar.gz`
  try {
    await s3Client.send(new HeadObjectCommand({ Bucket: PUBLISH_DATA_BUCKET, Key: srcKey }))
  } catch {
    return null
  }
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const destKey = `${subdomain}/backups/data-${ts}.tar.gz`
  await s3Client.send(new CopyObjectCommand({
    Bucket: PUBLISH_DATA_BUCKET,
    CopySource: encodeURI(`${PUBLISH_DATA_BUCKET}/${srcKey}`),
    Key: destKey,
  }))
  return destKey
}

/** Best-effort read of a pod's normalized `prisma/schema.prisma` fingerprint. */
async function fetchSchemaFingerprint(target: ProjectPodTarget, projectId: string): Promise<string | null> {
  try {
    const res = await runtimeFetch({
      logTag: 'publish/schema-fingerprint',
      init: {
        headers: { 'x-runtime-token': await deriveProjectRuntimeToken(projectId) },
        signal: AbortSignal.timeout(10_000),
      },
      resolve: async () => ({
        url: `${target.url}/agent/schema-fingerprint?projectId=${encodeURIComponent(projectId)}`,
        runtimeKey: target.runtimeKey ?? null,
      }),
    })
    if (!res.ok) return null
    const { hash } = (await res.json()) as { hash?: string | null }
    return hash ?? null
  } catch {
    return null
  }
}

interface PushDataResult {
  ok: boolean
  status?: number
  code?: string
  message?: string
  bytes?: number
  backupKey?: string | null
  schemaMismatch?: boolean
}

/**
 * Push the builder's current dev database (+ upload dirs) up to the live,
 * server-backed published app — the manual "sync dev data to the published
 * version" workflow. Full snapshot REPLACE (not a merge): the live writable
 * state is backed up, then overwritten with the dev snapshot.
 *
 * Safety:
 *   - Backs up the current live archive to `{subdomain}/backups/data-{ts}.tar.gz`
 *     so the replace is reversible.
 *   - Disarms a running published writer first (suspend) so its interval /
 *     shutdown flush can't clobber the fresh push. Only when warm — a
 *     scaled-to-zero app has no writer, and we must not wake it through the
 *     activator just to suspend it.
 *   - Guards against schema drift: if the published pod is warm and its schema
 *     fingerprint differs from dev's, refuse unless `force` (the caller surfaces
 *     a "republish first, or push anyway" choice).
 *
 * Rolls a new published revision at the end so the pod re-hydrates from the
 * pushed archive.
 */
async function pushPublishedData(
  projectId: string,
  subdomain: string,
  opts: { force?: boolean } = {},
): Promise<PushDataResult> {
  if (!PUBLISH_DATA_BUCKET) {
    return { ok: false, status: 503, code: "data_bucket_unset", message: "Published-data storage is not configured." }
  }

  // 1. Snapshot the dev database. Bail early if there's nothing to push.
  let devArchive: Buffer | null
  try {
    devArchive = await fetchDevWritableArchive(projectId)
  } catch (err: any) {
    return { ok: false, status: 502, code: "dev_snapshot_failed", message: `Could not read the dev database: ${err?.message ?? err}` }
  }
  if (!devArchive) {
    return { ok: false, status: 400, code: "no_dev_data", message: "The dev project has no database to push yet." }
  }

  const { getKnativeProjectManager, getProjectPodUrl } = await import("../lib/knative-project-manager")
  const manager = getKnativeProjectManager()

  // Only touch the published pod (schema check / suspend) when it's actually
  // running — reaching it while scaled to zero would cold-start it through the
  // activator for no reason and spawn an un-suspended writer.
  let publishedWarm = false
  try {
    const status = await manager.getServiceStatus(`published-${projectId}`, projectId)
    publishedWarm = status.exists && status.ready && status.replicas > 0
  } catch (err: any) {
    console.warn(`[Publish] Could not read published service status for ${projectId}:`, err?.message ?? err)
  }

  // 2. Schema-drift guard (best-effort, warm pod only).
  let schemaMismatch = false
  if (publishedWarm) {
    try {
      const { getProjectPodTarget } = await import("../lib/knative-project-manager")
      const devTarget = await getProjectPodTarget(projectId)
      const [devHash, pubHash] = await Promise.all([
        fetchSchemaFingerprint(devTarget, projectId),
        // The published site runs its own identity — a separate microVM from the
        // editing one — so it answers to `published:<projectId>` (SHO-699).
        fetchSchemaFingerprint(
          { url: manager.publishedServiceUrl(projectId), runtimeKey: publishedRuntimeKey(projectId) },
          projectId,
        ),
      ])
      schemaMismatch = !!(devHash && pubHash && devHash !== pubHash)
    } catch (err: any) {
      console.warn(`[Publish] Schema fingerprint check failed for ${projectId} (continuing):`, err?.message ?? err)
    }
    if (schemaMismatch && !opts.force) {
      return {
        ok: false,
        status: 409,
        code: "schema_mismatch",
        message: "Your dev database schema differs from the published app. Publish your latest changes first, or push anyway.",
        schemaMismatch: true,
      }
    }
  }

  // 3. Disarm the running writer so it can't overwrite the fresh push.
  if (publishedWarm) {
    try {
      const res = await runtimeFetch({
        logTag: 'publish/published-suspend',
        runtimeKey: publishedRuntimeKey(projectId),
        init: {
          method: "POST",
          headers: { 'x-runtime-token': await deriveProjectRuntimeToken(projectId) },
          signal: AbortSignal.timeout(10_000),
        },
        resolve: async () => `${manager.publishedServiceUrl(projectId)}/agent/published-data/suspend`,
      })
      if (!res.ok) console.warn(`[Publish] suspend published writer returned ${res.status} for ${projectId}`)
    } catch (err: any) {
      console.warn(`[Publish] Failed to suspend published writer for ${projectId} (continuing):`, err?.message ?? err)
    }
  }

  // A running metal published VM is a writer too, and its periodic export
  // would replace the push. Its next visit cold-boots from the pushed archive.
  const { isMetalEnabled } = await import("../lib/metal-eligibility")
  if (isMetalEnabled()) {
    try {
      const { MetalSubstrate } = await import("../lib/substrate/metal-substrate")
      await new MetalSubstrate().discardPublishedRuntime(projectId, subdomain)
    } catch (err: any) {
      return { ok: false, status: 502, code: "published_stop_failed", message: `Could not stop the live app before pushing: ${err?.message ?? err}` }
    }
  }

  // 4. Back up the current live archive (reversible replace).
  let backupKey: string | null = null
  try {
    backupKey = await backupPublishedArchive(subdomain)
  } catch (err: any) {
    console.warn(`[Publish] Failed to back up live archive for ${subdomain} (continuing):`, err?.message ?? err)
  }

  // 5. Overwrite the live archive with the dev snapshot.
  await putPublishedArchive(subdomain, devArchive)
  console.log(`[Publish] Pushed dev data to ${subdomain}/data.tar.gz (${devArchive.length} bytes, backup=${backupKey ?? "none"})`)

  // 6. Roll a new revision so the pod re-hydrates from the pushed archive.
  try {
    await manager.forcePublishedRevision(projectId)
  } catch (err: any) {
    console.warn(`[Publish] Failed to force published revision for ${projectId} (data pushed, reload pending):`, err?.message ?? err)
  }

  return { ok: true, bytes: devArchive.length, backupKey, schemaMismatch }
}

/**
 * Provision the live published site for a project through its owning substrate
 * (Knative ksvc + DomainMapping, or a metal published microVM). The substrate
 * decides the runtime shape; this function owns the substrate-independent bits:
 * detecting whether the app needs a backend and seeding writable state.
 *
 * Static apps serve entirely from PUBLISH_BUCKET + the Cloudflare Worker on both
 * substrates (the substrate just clears the edge flag / drops any leftover
 * runtime). Server-backed apps get a long-running backend; we seed the
 * published-data bucket BEFORE provisioning so the runtime hydrates the
 * builder's data on first boot (a no-op when an archive already exists, so a
 * republish never clobbers accumulated end-user writes). Shared by publish +
 * republish.
 */
/**
 * A publish-time refusal with a code the caller can act on (SHO-308 §1).
 *
 * `configurePublishedService` throws this for a database preflight it cannot
 * continue past — `destructive_schema_change`, `database_unavailable`,
 * `schema_push_failed` — so publishProject returns the code instead of folding
 * every failure into `configure_failed`.
 */
class PublishConfigureError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'PublishConfigureError'
  }
}

async function configurePublishedService(
  projectId: string,
  subdomain: string,
  opts?: {
    alwaysOn?: boolean
    serverBacked?: boolean
    /** Routes the project's own server answers (see detectServerInfo). */
    routes?: string[]
    /** The build's own 404 page, when it ships one. */
    notFound?: string
    environment?: "production" | "staging"
    allowDataLoss?: boolean
    /** §G4: start this environment's first Postgres database with no rows. */
    data?: "empty"
    /** The caller already ran the app build for this publish. */
    artifactAlreadyBuilt?: boolean
    /** False for an uploaded bundle: there is no pod repo to tag (SHO-707 §A). */
    tagSource?: boolean
    /** Old `published/<subdomain>` pointers to drop in the same round trip. */
    deletePointerSubdomains?: string[]
  },
): Promise<{
  serverBacked: boolean
  notice?: string
  /** The commit this publish tagged + shipped, when it could tag one. */
  publishedCommit?: { sha: string; tag: string; pointerTag: string } | null
}> {
  // An uploaded bundle (desktop publish) is static by construction: there is no
  // project pod to probe, and the caller already refused server-backed
  // projects. Trust the caller instead of probing a runtime that isn't there.
  const serverInfo =
    opts?.serverBacked !== undefined
      ? { serverBacked: opts.serverBacked, routes: opts.routes, notFound: opts.notFound }
      : await detectServerInfo(projectId)
  const serverBacked = serverInfo.serverBacked

  // Seed writable state before provisioning so a server-backed runtime boots
  // with the builder's data. Substrate-independent (API-side S3 write); the
  // runtime — Knative pod or metal host-side hydration — pulls it on first boot.
  if (serverBacked) await seedPublishedData(subdomain, projectId)

  // Every publish has a `production` environment row (SHO-308 §8). It is
  // created on first publish and carries the Knative scale settings that the
  // substrate applies to the ksvc.
  const { ensureProductionEnvironment, getEnvironment, scaleSettingsOf } = await import(
    "../services/published-environments.service"
  )
  const { postgresScaleTarget } = await import("../lib/published-scale")
  const environmentName = opts?.environment ?? "production"
  const environment =
    environmentName === "production"
      ? await ensureProductionEnvironment(projectId, subdomain, { alwaysOn: opts?.alwaysOn })
      : await getEnvironment(projectId, "staging")
  if (!environment) {
    throw new Error("staging environment does not exist — create it before deploying")
  }
  // scale is computed after the Postgres step (SHO-551 F) — see below

  // Published apps run on Knative (getPublishSubstrate). `PUBLISH_SUBSTRATE=metal`
  // is the escape hatch. unpublishProjectEverywhere covers the other substrate on
  // a cutover so a project that was previously elsewhere doesn't leak its runtime.
  const { getPublishSubstrate } = await import("../lib/substrate/router")
  const substrate = await getPublishSubstrate(projectId)

  // Postgres at publish (SHO-308 §1): provision the environment's database,
  // apply the app's schema and (first deploy only) seed it from `prisma/dev.db`
  // BEFORE the ksvc exists. The step writes the DATABASE_URL Secret last, so a
  // pod that boots has a database whose schema is already on it — and a refused
  // publish leaves no pod running against a half-applied schema.
  //
  // Gated, because the `projects-pg` infrastructure is deployed per region: on a
  // metal publish (the escape hatch, which keeps SQLite) or in a cluster that has
  // no `PROJECTS_DB_ADMIN_URL` yet, publishing must behave exactly as it does
  // today rather than refusing every server app with `database_unavailable`.
  //
  // §G1: `dbProvider` on the environment wins over the region flag. A pod mounted
  // with a Postgres `DATABASE_URL` whose publish builds a SQLite image fails the
  // boot guard and never serves again, so an environment already on Postgres
  // stays there whatever `PUBLISH_POSTGRES` says; only new moves consult it.
  const { resolvePublishDbProvider, missingProjectsDatabaseConfig } = await import(
    "../lib/publish-substrate-config"
  )
  const dbDecision = resolvePublishDbProvider({
    serverBacked,
    substrateKind: substrate.kind as "knative" | "metal",
    environmentProvider: (environment as { dbProvider?: string | null }).dbProvider ?? null,
    projectId,
  })
  const usePostgres = dbDecision.provider === "postgres"
  if (serverBacked && !usePostgres) {
    const missing = missingProjectsDatabaseConfig()
    console.log(
      `[Publish] Keeping ${projectId}/${environmentName} on SQLite ` +
        `(reason=${dbDecision.reason}, substrate=${substrate.kind}${missing.length ? `, projects-pg missing ${missing.join(", ")}` : ""})`,
    )
  } else if (dbDecision.reason === "sticky") {
    console.log(
      `[Publish] ${projectId}/${environmentName} is already on Postgres — staying there regardless of PUBLISH_POSTGRES`,
    )
  }
  let currentDbProvider: "sqlite" | "postgres" = usePostgres ? "postgres" : "sqlite"
  let seedNotice: string | undefined

  // §G3: moving a live SQLite environment to Postgres seeds from the archive its
  // pod last uploaded, so writes made after that upload would be copied nowhere.
  // The freeze stops writes, makes the pod flush, and waits for the fresh archive
  // — and is lifted in the `finally` below, after the new revision serves or when
  // the publish fails. A failure leaves the SQLite revision serving with its data.
  let writeFreeze: import("../services/published-write-freeze").WriteFreeze | null = null
  let freezeFailure: string | null = null
  let publishedServerBacked = serverBacked
  // The commit this publish tags and ships. Set before the substrate rolls the
  // revision (SHO-707 §A) and reported to the caller so the project row is
  // written from the same value instead of a second flush at a moved HEAD.
  let publishedTag: { sha: string; tag: string; pointerTag: string } | null = null
  let rolled = false
  const previousPublishedSha = await currentPublishedCommitSha(projectId)
  try {
    if (usePostgres) {
      const { createWriteFreeze } = await import("../services/published-write-freeze")
      writeFreeze = createWriteFreeze({
        projectId,
        subdomain,
        environmentId: environment.id,
        environmentName,
      })
      const { prepareEnvironmentDatabase } = await import("../services/published-schema.service")
      const prepared = await prepareEnvironmentDatabase(projectId, environmentName, {
        allowDataLoss: opts?.allowDataLoss === true,
        data: opts?.data === "empty" ? "empty" : undefined,
        writeFreeze,
      })
      if (!prepared.ok) {
        throw new PublishConfigureError(prepared.code, prepared.message, prepared.status, prepared.details)
      }
      if (prepared.value.seeded) {
        const source =
          prepared.value.seededFrom === 'live-archive'
            ? `the live archive (${subdomain}/data.tar.gz)`
            : 'prisma/dev.db'
        console.log(
          `[Publish] Seeded ${environmentName} database for ${projectId} from ${source} ` +
            `(${prepared.value.seededRows} rows)`,
        )
      }
      currentDbProvider = "postgres"
      // A republish of an environment whose schema already exists copies no
      // rows, so it must not touch the record an earlier seed wrote.
      const notice = seedNoticeWrite({
        seeded: prepared.value.seeded,
        orphans: prepared.value.orphans,
      })
      if (notice.notice) {
        seedNotice = notice.notice
        console.log(`[Publish] ${seedNotice}`)
      }
      // The response body cannot carry this: a publish answers 202 and finishes
      // in the background (SHO-542), so without persisting it the report reaches
      // nobody but the log.
      if (notice.write) {
        await prisma.publishedEnvironment
          .update({ where: { id: environment.id }, data: { publishNotice: notice.notice } })
          .catch((err: any) => {
            console.warn("[Publish] could not record the seed notice:", err?.message ?? err)
          })
      }
    }

    // SHO-551 §F: a Postgres environment is not pinned to one replica. 1 at rest
    // (the autoscaler's floor), max-scale above 1 so a traffic spike — or a
    // deploy, where the new revision must be ready while the old one still
    // serves — can get a second pod. SQLite environments stay at max 1: two pods
    // would serve two different `prisma/dev.db` files.
    //
    // The result is persisted through `setEnvironmentScale`, the same path the
    // Publishing dashboard uses, so the plan's cap and the local-state guard
    // decide and the row agrees with the ksvc. A value computed here and thrown
    // away was what let a later cutover/rollback re-apply one replica.
    const rawScale = scaleSettingsOf(environment)
    let scale = postgresScaleTarget(rawScale, {
      alwaysOn: opts?.alwaysOn === true,
      dbProvider: currentDbProvider,
    })
    if (scale.minReplicas !== rawScale.minReplicas || scale.maxReplicas !== rawScale.maxReplicas) {
      const { setEnvironmentScale } = await import("../services/published-environments.service")
      const applied = await setEnvironmentScale(projectId, environmentName, scale)
      if (applied.ok) {
        scale = applied.value.settings
        console.log(
          `[Publish] ${environmentName} scale for ${projectId}: min-scale ${scale.minReplicas}, ` +
            `max-scale ${scale.maxReplicas} (was ${rawScale.minReplicas}/${rawScale.maxReplicas})`,
        )
      } else {
        // The plan cap or the local-state guard refused it: keep what is stored
        // rather than bypassing either.
        console.log(
          `[Publish] Keeping ${environmentName} at min-scale ${rawScale.minReplicas} / ` +
            `max-scale ${rawScale.maxReplicas}: ${applied.message}`,
        )
        scale = rawScale
      }
    }

    // One image per commit (SHO-308 §2). Built here, at publish time, so the
    // ksvc boots from a pinned digest and a cold start is a container start —
    // not `bun install` + `prisma generate` + a Vite build. Gated twice: static
    // apps have nothing to build, and a cluster without the OCIR/build env keeps
    // today's mutable-tag behaviour instead of refusing every publish.
    //
    // The commit is tagged HERE, before the revision rolls (SHO-707 §A): the pod
    // the roll creates restores the durable repo and checks out
    // `published/<subdomain>`, so a pointer written after the roll made every
    // republish boot the commit of the publish before it. The same round trip
    // refreshes the S3 project archive — the pod's fallback hydrate path — so
    // neither path can be older than this commit.
    publishedTag =
      opts?.tagSource === false
        ? null
        : await tagPublishedCommit(projectId, subdomain, {
            deletePointerSubdomains: opts?.deletePointerSubdomains ?? [],
          })
    const commitSha = publishedTag?.sha ?? (await resolvePublishCommitSha(projectId, serverBacked))

    // The source the revision about to roll will boot, written and verified
    // BEFORE it rolls (SHO-736 §A/§C). A runtime that cannot write it (a metal
    // guest has no S3 credentials) used to warn and carry on, so several
    // revisions served an archive nothing had refreshed. Ask the substrate that
    // hosts the EDITING runtime, await it, and refuse to roll on a mismatch.
    //
    // Only a server-backed app boots its source; a static one is served from the
    // publish bucket, and an uploaded bundle has no source on this side at all.
    let sourceSha: string | undefined
    if (opts?.tagSource !== false && serverBacked) {
      const { getProjectSubstrate } = await import("../lib/substrate/router")
      const { preparePublishedSource, PublishedSourceStaleError } = await import("../lib/substrate/published-source")
      const editing = await getProjectSubstrate(projectId)
      let prepared: Awaited<ReturnType<typeof preparePublishedSource>>
      try {
        prepared = await preparePublishedSource({
          projectId,
          environment: environmentName,
          commitSha,
          editingSubstrate: editing.kind,
          publishedTag: `published/${subdomain}`,
          serverBacked,
        })
      } catch (err: any) {
        // A source that could not be written or verified is a REFUSAL, not a
        // generic configure failure: the code is what tells the caller (and the
        // Deployment tab) that nothing was rolled and the old revision still serves.
        if (err instanceof PublishedSourceStaleError || err?.code === "published_source_stale") {
          throw new PublishConfigureError("published_source_stale", err.message, 503)
        }
        throw err
      }
      sourceSha = prepared.sourceSha ?? undefined
      if (sourceSha) {
        console.log(
          `[Publish] Published source for ${projectId}/${environmentName} written by the ${editing.kind} editing runtime ` +
            `at ${sourceSha.slice(0, 8)} (stamp ${prepared.stampKey}, archive ${prepared.archiveKey})`,
        )
      }
    }
    let publishedImageRef: string | undefined
    let publishedImageDigest: string | null = null
    if (serverBacked && commitSha) {
      const { publishedBuildSetup, shouldBuildPublishedImage } = await import("../lib/published-build-config")
      const buildWanted = shouldBuildPublishedImage(substrate.kind as "knative" | "metal", projectId)
      if (buildWanted) {
        const { ensurePublishedImage } = await import("../services/published-build.service")
        const image = await ensurePublishedImage({
          projectId,
          environmentId: environment.id,
          subdomain,
          commitSha,
          alreadyBuilt: opts?.artifactAlreadyBuilt === true,
          dbProvider: currentDbProvider,
        })
        if (!image.ok) {
          // A publish must never ship a runtime it could not build: the ksvc
          // would boot the shared image and serve the wrong commit.
          //
          // The code alone is not actionable — a build failure is a BuildKit log.
          // Park it on the environment row (which is what the Deployment tab
          // reads) before refusing, so the reason survives the HTTP response.
          const { setEnvironmentPublishStatus } = await import("../services/published-ops.service")
          const detail = image.logTail
            ? `${image.code}: ${image.message}\n\n${image.logTail}`
            : `${image.code}: ${image.message}`
          await setEnvironmentPublishStatus(environment.id, "failed", detail).catch((err: any) => {
            console.warn(`[Publish] could not record the build failure: ${err?.message ?? err}`)
          })
          throw new PublishConfigureError(image.code, detail, 503, { logTail: image.logTail })
        }
        publishedImageRef = image.imageRef
        publishedImageDigest = image.imageDigest
        console.log(
          `[Publish] ${image.reused ? "Reusing" : "Built"} ${image.imageDigest} for ${projectId}@${commitSha.slice(0, 8)}`,
        )
      } else {
        const missing = publishedBuildSetup().missing
        console.log(
          `[Publish] No per-commit image for ${projectId} ` +
            `(substrate=${substrate.kind}${missing.length ? `, missing ${missing.join(", ")}` : ", disabled by PUBLISH_BUILD_IMAGES"})`,
        )
      }
    }

    // §G1: a Postgres environment has no SQLite fallback. On Knative, "no image"
    // is not "no image needed" — the ksvc boots the SHARED runtime, and its boot
    // hydrates the git tag (the SQLite schema and a LibSQL client), so the app
    // writes to a per-pod `dev.db` while `projects-pg` stays empty (QA round 8 on
    // staging). Only a `pg` build carries the PrismaPg client. Refuse rather than
    // serve SQLite against a Postgres URL.
    //
    // `resolvePublishCommitSha` above is what makes this reachable on a first
    // publish: it asks the pod for HEAD instead of reading `publishedCommitSha`,
    // which a publish writes only once it has succeeded.
    if (currentDbProvider === "postgres") {
      const { publishedBuildSetup, postgresImageRefusal } = await import("../lib/published-build-config")
      const refusal = postgresImageRefusal({
        imageRef: publishedImageRef,
        substrate: substrate.kind as "knative" | "metal",
        serverBacked,
        missing: publishedBuildSetup().missing,
      })
      if (refusal) {
        const message = `${projectId} is on Postgres, which needs its own \`pg\` image: ${refusal}`
        // Same as a failed build above: park the reason on the environment row,
        // because that is what the Deployment tab and the publish status read —
        // a refusal that leaves the row `live` looks like it worked.
        const { setEnvironmentPublishStatus } = await import("../services/published-ops.service")
        await setEnvironmentPublishStatus(environment.id, "failed", `build_unavailable: ${message}`).catch(
          (err: any) => {
            console.warn(`[Publish] could not record the image refusal: ${err?.message ?? err}`)
          },
        )
        throw new PublishConfigureError("build_unavailable", message, 503)
      }
    }

    const result = await substrate.publish(projectId, {
      subdomain,
      serverBacked,
      alwaysOn: opts?.alwaysOn,
      environment: environmentName,
      scale,
      image: publishedImageRef,
      ...(sourceSha ? { sourceSha } : {}),
      ...(serverInfo.routes?.length ? { routes: serverInfo.routes } : {}),
      ...(serverInfo.notFound ? { notFound: serverInfo.notFound } : {}),
    })
    publishedServerBacked = result.serverBacked
    console.log(
      `[Publish] Published ${projectId} via ${result.substrate} substrate ` +
        `(serverBacked=${result.serverBacked}${result.url ? `, url=${result.url}` : ""})`,
    )

    // Record what this publish is rolling *before* waiting on it: a revision that
    // never becomes Ready must leave a `failed` row with its name, not a `ready`
    // one that supersedes the healthy deployment before it (SHO-536 §C).
    const { recordPublishedDeployment, markPublishedDeploymentReady, markPublishedDeploymentFailed } =
      await import("../services/published-deployments.service")
    const { resolvePublishedImageRef } = await import("../services/published-ops.service")
    const deployment = await recordPublishedDeployment({
      environmentId: environment.id,
      commitSha: commitSha ?? "",
      // Prefer what the substrate reported running; the resolver is the same
      // precedence, so this can only differ if a substrate chose something else.
      imageRef: result.imageRef ?? resolvePublishedImageRef(),
      // The digest is what rollback switches to — it is unaffected by a tag being
      // moved, so it is recorded next to the ref rather than derived from it.
      imageDigest: publishedImageDigest,
      revisionName: result.revisionName ?? null,
      status: "pending",
    })

    if (result.awaitReady) {
      const readiness = await result.awaitReady(PUBLISH_READINESS_TIMEOUT_MS)
      if (!readiness.ready) {
        const { setEnvironmentPublishStatus } = await import("../services/published-ops.service")
        const detail = `revision_not_ready: ${readiness.reason}`
        await markPublishedDeploymentFailed(deployment.id).catch(() => undefined)
        await setEnvironmentPublishStatus(environment.id, "failed", detail).catch(() => undefined)
        console.warn(`[Publish] ${projectId}/${environmentName}: ${detail}`)
        throw new PublishConfigureError("revision_not_ready", detail, 503)
      }
    }
    await markPublishedDeploymentReady(deployment.id)
    rolled = true
  } catch (err: any) {
    // The tag was written before the roll, so a publish that failed after it
    // left `published/<subdomain>` on a commit that never went live. Put the
    // pointer back on the commit that is still serving: a pod that restarts
    // after a refused publish must not boot one nothing deployed (SHO-707 §A).
    // Production only: `previousPublishedSha` is the project's live commit, so a
    // staging pointer must not be moved onto it.
    if (publishedTag && !rolled && environmentName === "production") {
      // Best-effort and never allowed to mask the real failure, whatever shape
      // the module or the pod returns.
      try {
        const { restorePublishPointer } = await import("../services/publish-git.service")
        if (typeof restorePublishPointer !== "function") {
          throw new Error("publish-git.service does not export restorePublishPointer")
        }
        await restorePublishPointer(projectId, subdomain, previousPublishedSha)
      } catch (restoreErr: any) {
        console.warn(
          `[Publish] could not restore published/${subdomain} to ${previousPublishedSha?.slice(0, 8) ?? "(none)"}: ` +
            `${restoreErr?.message ?? restoreErr}`,
        )
      }
    }
    freezeFailure = err?.message ?? String(err)
    throw err
  } finally {
    // Lifting maintenance is what puts the site back: an early return, a refusal
    // or the new revision failing must all end the freeze, or a failed publish
    // becomes an outage. On failure the environment is recorded `failed` with the
    // reason, and the SQLite revision is still there serving its own data.
    await writeFreeze?.end(freezeFailure)
  }

  return { serverBacked: publishedServerBacked, notice: seedNotice, publishedCommit: publishedTag }
}

/** The commit the publish is shipping, for the deployment record. */
async function currentPublishedCommitSha(projectId: string): Promise<string | null> {
  try {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { publishedCommitSha: true },
    })
    return (project as any)?.publishedCommitSha ?? null
  } catch {
    return null
  }
}

/**
 * The commit THIS publish ships.
 *
 * `project.publishedCommitSha` is a record of the last publish that *succeeded*,
 * so reading it here meant a first publish had no commit to build its image from
 * — refused forever, since the commit it wants is written by the publish that has
 * to succeed first (QA round 7) — and every later publish was labelled with the
 * previous publish's commit, one code-change behind its own image (QA round 8).
 *
 * The pod owns the repo, so the commit being published is its HEAD. Asking for it
 * up front costs a `git-flush` that `tagPublishedCommit` performs at the end
 * anyway, and makes the image, the deployment record and the tag name one commit.
 */
function resolvePublishCommitSha(projectId: string, serverBacked: boolean): Promise<string | null> {
  return resolvePublishCommitFromHead({
    serverBacked,
    flushHead: () => flushGitSync(projectId),
    recordedCommitSha: () => currentPublishedCommitSha(projectId),
  })
}

/**
 * Mark the published commit with git tags so a publish is a traceable point in
 * the project's history (visible in the commit graph as `tag:` decorations) and
 * the graph/UI can resolve "what's live" git-natively.
 *
 * Two tags are written at HEAD:
 *   - `publish/<subdomain>/<unix-ts>`  immutable, per-deploy history entry
 *   - `published/<subdomain>`          stable moving pointer at the LIVE commit
 *     (force-updated each publish; the graph resolves the live node from this)
 *
 * `deletePointerSubdomains` removes stale `published/<old>` pointers in the same
 * round trip (used when a project changes its subdomain).
 *
 * Pod-owned model: the pod owns the durable repo, so tags are created AND
 * persisted by the pod inside `/agent/git-flush` (we pass the tag names and
 * read back the resulting HEAD sha). The API just records the result; the tags
 * show up in the graph on the API's next read-hydrate. Best-effort — a failure
 * here must not fail an otherwise-successful publish.
 */
async function tagPublishedCommit(
  projectId: string,
  subdomain: string,
  opts: { deletePointerSubdomains?: string[] } = {},
): Promise<{ sha: string; tag: string; pointerTag: string } | null> {
  const tag = `publish/${subdomain}/${Math.floor(Date.now() / 1000)}`
  const pointerTag = `published/${subdomain}`
  const deleteTags = (opts.deletePointerSubdomains ?? [])
    .filter((s) => s && s !== subdomain)
    .map((s) => `published/${s}`)
  const result = await flushGitSync(projectId, {
    tags: [
      { name: tag, message: `Published ${subdomain}.${PUBLISH_DOMAIN}` },
      { name: pointerTag, message: `Live: ${subdomain}.${PUBLISH_DOMAIN}`, force: true },
    ],
    ...(deleteTags.length ? { deleteTags } : {}),
    // The published pod falls back to the S3 project archive when the git restore
    // does not happen, so the archive has to be written from this same HEAD
    // before the revision rolls — a stale archive is served silently (SHO-707 §A).
    snapshotArchive: true,
  })
  if (!result?.sha) {
    console.warn(`[Publish] No HEAD to tag for ${projectId} (pod git sync inactive or repo empty?)`)
    return null
  }
  if (result.archive && !result.archive.written) {
    console.warn(
      `[Publish] Project archive for ${projectId} was NOT refreshed before the roll ` +
        `(reason=${result.archive.reason ?? "unknown"}): a published pod that falls back to it ` +
        `would serve source older than ${result.sha.slice(0, 8)}`,
    )
  } else if (result.archive) {
    console.log(
      `[Publish] Project archive refreshed for ${projectId} before the roll ` +
        `(${result.archive.bytes} bytes, ${result.archive.reason ?? "uploaded"})`,
    )
  }
  console.log(`[Publish] Tagged ${projectId} HEAD ${result.sha.slice(0, 8)} as ${tag} + ${pointerTag}`)
  return { sha: result.sha, tag, pointerTag }
}

/**
 * Upload files to S3 bucket under the subdomain prefix.
 *
 * Every key is a separate PUT, so the cost is dominated by round-trip latency,
 * not bytes: sequential uploads could not finish a ~1,400-file static build
 * inside the upload budget (SHO-659). Keys go up `concurrency` at a time
 * (default {@link DEFAULT_PUBLISH_UPLOAD_CONCURRENCY}), and the caller's
 * `signal` is handed to each PUT so a timed-out publish stops writing instead
 * of racing its own deadline in the background — a half-finished upload can
 * overwrite files of the version that is currently live.
 *
 * Pages go last: an `index.html` (or any other unhashed HTML) that lands before
 * the hashed `/_astro/*` assets it references would be served with missing
 * styles and scripts.
 */
export async function uploadToS3(
  subdomain: string,
  files: Map<string, Buffer>,
  opts: { signal?: AbortSignal; concurrency?: number } = {},
): Promise<void> {
  // Hard-fail in K8s mode if the overlay forgot to set PUBLISH_BUCKET
  // — silently uploading to the LOCAL-DEV fallback would land prod
  // content in a non-existent bucket (or worse, the wrong env's bucket
  // if the name happened to collide). See the long comment on
  // PUBLISH_BUCKET above for the 2026-05-26 incident.
  if (isKubernetes() && !process.env.PUBLISH_BUCKET) {
    throw new Error(
      "PUBLISH_BUCKET env var is not set. The api ksvc overlay must set " +
      "this explicitly to the OCI Object Storage bucket the *.shogo.one " +
      "Cloudflare Worker reads from " +
      "(`shogo-published-apps-${environment}` per " +
      "terraform/modules/publish-hosting-oci). Refusing to upload " +
      "without it.",
    )
  }

  const concurrency = Math.max(1, opts.concurrency ?? publishUploadConcurrency())
  const entries = [...files.entries()]
  const assets = entries.filter(([filePath]) => !isHtmlPath(filePath))
  const pages = entries.filter(([filePath]) => isHtmlPath(filePath))
  const totalBytes = entries.reduce((sum, [, content]) => sum + content.length, 0)
  const startedAt = Date.now()
  let uploaded = 0

  const put = async (filePath: string, content: Buffer) => {
    if (opts.signal?.aborted) throw abortError(opts.signal)
    await s3Client.send(
      new PutObjectCommand({
        Bucket: PUBLISH_BUCKET,
        Key: `${subdomain}/${filePath}`,
        Body: content,
        ContentType: getMimeType(filePath),
        CacheControl: staticAssetCacheControl(filePath),
      }),
      opts.signal ? { abortSignal: opts.signal } : undefined,
    )
    uploaded++
  }

  console.log(
    `[Publish] Uploading ${files.size} files (${formatMb(totalBytes)}) to ` +
    `${PUBLISH_BUCKET}/${subdomain}/ — ${assets.length} assets then ${pages.length} pages, ` +
    `${concurrency} concurrent PUTs`,
  )

  try {
    await forEachConcurrently(assets, concurrency, opts.signal, ([filePath, content]) => put(filePath, content))
    await forEachConcurrently(pages, concurrency, opts.signal, ([filePath, content]) => put(filePath, content))
  } catch (err: any) {
    console.error(
      `[Publish] Upload of ${files.size} files (${formatMb(totalBytes)}) to ` +
      `${PUBLISH_BUCKET}/${subdomain}/ stopped after ${Date.now() - startedAt}ms with ` +
      `${uploaded}/${files.size} uploaded: ${err?.message ?? err}`,
    )
    throw err
  }

  console.log(
    `[Publish] Upload complete: ${files.size} files (${formatMb(totalBytes)}, ${totalBytes} bytes) in ` +
    `${Date.now() - startedAt}ms`,
  )
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** HTML (unhashed, browser-first) versus everything else. */
function isHtmlPath(filePath: string): boolean {
  return /\.html?$/i.test(filePath)
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const err = new Error(reason ? String(reason) : 'The upload was aborted')
  err.name = 'AbortError'
  return err
}

/**
 * Run `worker` over `items` with at most `limit` in flight, stopping every
 * worker as soon as one item fails or `signal` aborts. Small enough not to
 * warrant a dependency.
 */
async function forEachConcurrently<T>(
  items: T[],
  limit: number,
  signal: AbortSignal | undefined,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  let failure: unknown
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (failure === undefined) {
      if (signal?.aborted) {
        failure = abortError(signal)
        return
      }
      const index = next++
      if (index >= items.length) return
      try {
        await worker(items[index]!)
      } catch (err) {
        failure = err
        return
      }
    }
  })
  await Promise.all(runners)
  if (failure !== undefined) throw failure
}

/** Grace for aborted PUTs to unwind before the step reports its timeout. */
const UPLOAD_ABORT_GRACE_MS = 5_000

/**
 * Run `run` with a signal that aborts `ms` from now, and return only once the
 * work has actually stopped.
 *
 * {@link withTimeout} only stops waiting — the loop it wrapped kept uploading
 * into the bucket while the publish was already reported failed (SHO-659).
 * Here the timeout aborts the work, and the step returns its `TimeoutError`
 * after the aborted PUTs have unwound (bounded, so a wedged socket still cannot
 * hang the publish request).
 */
export async function withAbortTimeout<T>(
  ms: number,
  label: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const work = run(controller.signal)
  let timer: ReturnType<typeof setTimeout> | undefined

  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      console.warn(`[Publish] ${label} timed out after ${ms / 1000}s — aborting in-flight uploads`)
      resolve('timeout')
    }, ms)
  })

  let outcome: T | 'timeout'
  try {
    outcome = await Promise.race([work, timedOut])
  } finally {
    clearTimeout(timer)
  }

  if (outcome !== 'timeout') return outcome

  await new Promise<void>((resolve) => {
    const grace = setTimeout(resolve, UPLOAD_ABORT_GRACE_MS)
    const done = () => { clearTimeout(grace); resolve() }
    work.then(done, done)
  })
  const err = new Error(`${label} timed out after ${ms / 1000}s`)
  err.name = 'TimeoutError'
  throw err
}

/** Best-effort purge for stable, unhashed URLs after a republish. */
async function purgePublishedCache(subdomain: string): Promise<void> {
  const token = process.env.CLOUDFLARE_API_TOKEN
  const zoneId = process.env.CLOUDFLARE_PUBLISH_ZONE_ID
  if (!token || !zoneId) return

  const origin = `https://${subdomain}.${PUBLISH_DOMAIN}`
  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          files: [`${origin}/`, `${origin}/index.html`, `${origin}/favicon.ico`],
        }),
        signal: AbortSignal.timeout(10_000),
      },
    )
    if (!response.ok) {
      console.warn(`[Publish] Cloudflare cache purge returned HTTP ${response.status}`)
    }
  } catch (err: any) {
    console.warn('[Publish] Cloudflare cache purge failed (continuing):', err?.message ?? err)
  }
}

/**
 * Take a published site live, in the only order that cannot half-publish it.
 *
 * A server-backed publish rolls the backend first — the environment database
 * (prepare + first-deploy seed), the image build, the ksvc roll and the
 * readiness wait from SHO-536 §C — and only then replaces the static files.
 * A configure failure therefore leaves the previous bundle serving, instead of a
 * new frontend in front of an old or dead server (and a failed database step
 * leaves the files from the last successful publish alone). A static publish has
 * no backend to roll and keeps the upload-first order.
 *
 * This is one helper for the production publish, staging and `/republish`
 * because three copies of this order is exactly how they drifted apart: all
 * three uploaded (and purged the cache) before configure had a chance to fail
 * (SHO-536 §B).
 */
export type TakePublishedSiteLiveResult =
  | { ok: true }
  | {
      ok: false
      stage: 'configure' | 'upload'
      code: string
      message: string
      status: number
      details?: Record<string, unknown>
    }

export async function takePublishedSiteLive(input: {
  serverBacked: boolean
  /** Called before each step, so the caller's status row follows the real order. */
  onStage?: (stage: 'configuring' | 'uploading') => Promise<unknown>
  configure: () => Promise<unknown>
  upload: () => Promise<unknown>
}): Promise<TakePublishedSiteLiveResult> {
  const steps: Array<{ stage: 'configure' | 'upload'; run: () => Promise<unknown> }> = input.serverBacked
    ? [
        { stage: 'configure', run: input.configure },
        { stage: 'upload', run: input.upload },
      ]
    : [
        { stage: 'upload', run: input.upload },
        { stage: 'configure', run: input.configure },
      ]

  for (const step of steps) {
    await input.onStage?.(step.stage === 'configure' ? 'configuring' : 'uploading')
    try {
      await step.run()
    } catch (err: any) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
      const isRefusal = err instanceof PublishConfigureError
      if (step.stage === 'configure') {
        return {
          ok: false,
          stage: 'configure',
          code: isRefusal ? (err as PublishConfigureError).code : isTimeout ? 'configure_timeout' : 'configure_failed',
          message: err?.message || 'Failed to configure published service',
          status: isRefusal ? (err as PublishConfigureError).status : 500,
          ...(isRefusal && (err as PublishConfigureError).details
            ? { details: (err as PublishConfigureError).details }
            : {}),
        }
      }
      return {
        ok: false,
        stage: 'upload',
        code: isTimeout ? 'upload_timeout' : 'upload_failed',
        message: err?.message || 'Failed to upload to S3',
        status: 500,
      }
    }
  }
  return { ok: true }
}

/**
 * Options for {@link publishProject}. Everything mirrors the publish request
 * body.
 *
 * `subdomain` is optional at the boundary (SHO-559): a re-publish omits it and
 * inherits the project's saved one. A first publish that omits it is refused
 * with `subdomain_required`.
 */
export interface PublishProjectOptions {
  subdomain?: string
  accessLevel?: AccessLevel
  password?: string
  siteTitle?: string
  siteDescription?: string
  /** Target environment. `staging` deploys to the optional staging site. */
  environment?: 'production' | 'staging'
  /**
   * Proceed when the app's schema change would destroy data (a dropped column or
   * model, a narrowed type). Publishing is refused with
   * `destructive_schema_change` otherwise — AC 2 (SHO-308 §1).
   */
  allowDataLoss?: boolean
  /**
   * `'empty'`: start this environment's first Postgres database with the app's
   * schema and NO rows (§G4). Nothing is seeded and `prisma/dev.db` is never
   * read, so a builder database over the seed cap can still reach Postgres.
   *
   * Only valid where it cannot lose anything: refused with
   * `data_empty_not_allowed` when the environment already has a Postgres schema
   * or is live on SQLite (its `{subdomain}/data.tar.gz` holds rows the empty
   * database would abandon). It never wipes a database.
   */
  data?: 'empty'
}

/**
 * Result of {@link publishProject}. `ok` distinguishes success from a mapped
 * error so HTTP callers can `c.json({ error }, status)` and non-HTTP callers
 * (the agent's internal publish route) can branch without parsing a Response.
 */
export interface PublishProjectResult {
  ok: boolean
  status: number
  url?: string
  subdomain?: string
  publishedAt?: number
  accessLevel?: AccessLevel
  hasPassword?: boolean
  /** Which environment this result is for. Defaults to production. */
  environment?: 'production' | 'staging'
  code?: string
  message?: string
  /** Machine-actionable context for a refusal (`destructive_schema_change`). */
  details?: Record<string, unknown>
  /**
   * Human-readable notice about rows left out of the Postgres seed because
   * their FK target was deleted. Non-null only on a successful Postgres publish
   * where orphaned rows were detected.
   */
  notice?: string
}

/**
 * Where the bytes a publish uploads come from.
 *
 * The default source is the project's own runtime pod (build it, then download
 * `dist/`). A desktop publish has no cloud pod holding its files: it builds on
 * the user's machine and hands the finished bundle to the cloud, so it passes
 * `uploaded` instead. Everything downstream — S3 upload, cache purge,
 * provisioning, the subdomain/plan/password gates, the DB writes — is the same
 * pipeline either way; only this step differs.
 */
export type PublishFileSource =
  | { kind: 'pod' }
  | {
      kind: 'uploaded'
      files: Map<string, Buffer>
      /** An uploaded bundle is always static (server-backed is refused upstream). */
      serverBacked: false
    }

/**
 * What `POST /publish` answers now (SHO-542): the request was accepted, and the
 * pipeline runs in the background. Clients watch `publishStatus` (the GETs)
 * instead of holding one HTTP request open past Cloudflare's ~100 s edge limit.
 */
export interface StartPublishResult {
  ok: boolean
  /** HTTP status for the caller: 202 accepted, or the validation status. */
  status: number
  accepted?: boolean
  /** The status the publish starts at — `building`. */
  publishStatus?: PublishStatusValue
  subdomain?: string
  url?: string
  environment?: 'production' | 'staging'
  code?: string
  message?: string
  /** Machine-actionable context for a refusal (`destructive_schema_change`). */
  details?: Record<string, unknown>
  /**
   * The background pipeline's outcome, or null when nothing was started.
   *
   * The HTTP routes never await it (that is the whole point); tests and the
   * synchronous composition below do, so a caller that came from the old
   * request-scoped pipeline can still get a result without polling.
   */
  finished?: Promise<PublishProjectResult> | null
}

type PublishRefusal = { ok: false; status: number; code: string; message: string; details?: Record<string, unknown> }
type PublishOk = { ok: true }

/**
 * Read the `data` option off a request body (SHO-551 §G4).
 *
 * Its type guarantees nothing off HTTP, and a typo must be refused by name
 * rather than read as "no option" — that would seed the very database the caller
 * asked to start empty. Only `'empty'` means anything today.
 */
function resolveDataOption(
  opts: PublishProjectOptions,
): { ok: true; data?: 'empty' } | PublishRefusal {
  if (opts.data === undefined) return { ok: true }
  if (opts.data === 'empty') return { ok: true, data: 'empty' }
  return {
    ok: false,
    status: 400,
    code: 'invalid_data_option',
    message: "`data` may only be \"empty\": start an environment's first Postgres database with no rows.",
  }
}

/** Everything `preparePublish` resolved; `runPublishPipeline` needs nothing else. */
interface PreparedPublish {
  projectId: string
  /**
   * The row as read at prepare time: name/workspace for the activity feed,
   * creator and previous `publishedAt` for the `app_published` event.
   */
  project: { id: string; workspaceId: string; name: string; createdBy: string | null; publishedAt: Date | null }
  subdomain: string
  accessLevel: AccessLevel
  sitePasswordHash: string | null
  siteTitle?: string
  siteDescription?: string
  alwaysOn: boolean
  allowDataLoss: boolean
  /** §G4: start the environment's first Postgres database with no rows. */
  data?: 'empty'
  fileSource: PublishFileSource
  /** Set when this publish moves the project off an older subdomain. */
  previousSubdomain?: string
  /**
   * Whether this prepare took the subdomain claim rather than inheriting the one
   * a same-project publish already holds. A refusal may only release a fresh
   * claim (see `claimSubdomain`).
   */
  claimFresh: boolean
}

/**
 * Everything a publish can refuse synchronously, before any work starts.
 *
 * Split out of the old `publishProject` (SHO-542) so a request can still fail
 * fast with today's exact 4xx bodies while the pipeline itself runs in the
 * background. It takes the per-subdomain claim — the window it closes opens at
 * the same moment as before, before any build or upload — and the caller
 * releases it if the publish never starts (a 409 `publish_in_progress`).
 */
async function preparePublish(
  projectId: string,
  opts: PublishProjectOptions,
  fileSource: PublishFileSource,
): Promise<{ ok: true; prepared: PreparedPublish } | PublishRefusal> {
  const { subdomain: rawSubdomain, accessLevel = "anyone", password, siteTitle, siteDescription } = opts

  // `subdomain` comes off an HTTP body, where the type guarantees nothing: a
  // number or an object used to reach `.toLowerCase()` and answer 500
  // (SHO-559). Only a string, or nothing at all, means anything here.
  if (rawSubdomain !== undefined && typeof rawSubdomain !== "string") {
    return { ok: false, status: 400, code: "invalid_body", message: "`subdomain` must be a string" }
  }

  const project = await prisma.project.findUnique({ where: { id: projectId } })
  if (!project) {
    return { ok: false, status: 404, code: "project_not_found", message: "Project not found" }
  }

  // A re-publish need not repeat the name the app is already live on: fall back
  // to the saved subdomain, so only a project that has never been published has
  // to supply one. Resolved here, once, for every caller — the desktop upload
  // flow and the agent tool both used to carry their own copy of this rule.
  const requestedSubdomain = typeof rawSubdomain === "string" ? rawSubdomain.trim() : ""
  const subdomain = requestedSubdomain
    ? requestedSubdomain.toLowerCase()
    : (project.publishedSubdomain ?? "").toLowerCase()
  if (!subdomain) {
    return {
      ok: false,
      status: 400,
      code: "subdomain_required",
      message: "A subdomain is required for the first publish.",
    }
  }

  const validation = validateSubdomain(subdomain)
  if (!validation.valid) {
    return { ok: false, status: 400, code: "invalid_subdomain", message: validation.reason! }
  }

  if (!ACCESS_LEVELS.has(accessLevel)) {
    return { ok: false, status: 400, code: "invalid_access_level", message: `Unknown access level: ${accessLevel}` }
  }

  const dataOption = resolveDataOption(opts)
  if (!dataOption.ok) return dataOption

  // Subdomain publishing is gated to Pro+. Only gate a first publish or a
  // subdomain change — republishing the same subdomain stays allowed so a
  // workspace that downgraded keeps a live site updatable.
  if (project.publishedSubdomain !== subdomain) {
    const { canPublishSubdomain } = await import("../services/billing.service")
    if (!(await canPublishSubdomain(project.workspaceId))) {
      return {
        ok: false,
        status: 402,
        code: "plan_not_allowed",
        message: "Publishing to a subdomain is available on the Business plan. Upgrade to publish.",
      }
    }

    // The DB check below only sees COMMITTED reservations, and we don't write
    // `publishedSubdomain` until the end of the pipeline.
    const existingProject = await prisma.project.findUnique({
      where: { publishedSubdomain: subdomain },
      select: { id: true },
    })
    if (existingProject) {
      return { ok: false, status: 409, code: "subdomain_taken", message: "Subdomain is already in use" }
    }
  }

  // Take the in-flight claim now — before any build or upload — so a second
  // project cannot pass the same check and overwrite this one's files in
  // `{subdomain}/`. Same-project re-entry is allowed (a republish is idempotent).
  const claim = claimSubdomain(subdomain, projectId)
  if (!claim.claimed) {
    return { ok: false, status: 409, code: "subdomain_taken", message: "Subdomain is already in use" }
  }

  // Resolve the password-gate hash before doing any expensive build work so
  // bad input (missing/short password) fails fast with a 400.
  const sitePassword = resolveSitePasswordHash({
    accessLevel,
    password,
    subdomain,
    existingHash: (project as any).sitePasswordHash ?? null,
    existingSubdomain: project.publishedSubdomain ?? null,
  })
  if (!sitePassword.ok) {
    if (claim.fresh) releaseSubdomainClaim(subdomain, projectId)
    return { ok: false, status: 400, code: sitePassword.code, message: sitePassword.message }
  }

  // Resolve the always-on intent for this (re)publish: honor the saved flag,
  // but re-validate entitlement so a downgrade / seat removal since the last
  // toggle clamps the app back to scale-to-zero. Applies to both static and
  // server-backed apps.
  let alwaysOn = (project as any).publishedAlwaysOn === true
  if (alwaysOn) {
    const { canEnableAlwaysOn } = await import("../services/billing.service")
    const gate = await canEnableAlwaysOn(project.workspaceId, projectId)
    if (!gate.allowed) {
      console.warn(
        `[Publish] always-on no longer entitled for ${projectId} (${gate.used}/${gate.allowance}) — clamping off`,
      )
      alwaysOn = false
    }
  }

  return {
    ok: true,
    prepared: {
      projectId,
      project: {
        id: project.id,
        workspaceId: project.workspaceId,
        name: project.name,
        createdBy: project.createdBy,
        publishedAt: project.publishedAt,
      },
      subdomain,
      accessLevel,
      sitePasswordHash: sitePassword.hash,
      siteTitle,
      siteDescription,
      alwaysOn,
      allowDataLoss: opts.allowDataLoss === true,
      data: dataOption.data,
      fileSource,
      claimFresh: claim.fresh,
      previousSubdomain:
        project.publishedSubdomain && project.publishedSubdomain !== subdomain
          ? project.publishedSubdomain
          : undefined,
    },
  }
}

/**
 * The publish pipeline itself: build (or take the uploaded files), download,
 * upload, purge, configure, tag the commit, record the checkpoint and persist
 * publish state.
 *
 * Runs in the background now (SHO-542), which is exactly why every step keeps
 * its own timeout and every failure keeps its own code: the outcome is only
 * visible through `publishStatus` / `publishError`, so it has to be complete.
 * The `finally` releases the publish lock and the subdomain claim on every exit
 * path — success, structured failure and throw.
 */
async function runPublishPipeline(prepared: PreparedPublish): Promise<PublishProjectResult> {
  const { projectId, project, subdomain, accessLevel, sitePasswordHash, alwaysOn, fileSource } = prepared
  let configureNotice: string | undefined
  // The commit this publish tagged + shipped, resolved before the roll by
  // configurePublishedService (SHO-707 §A).
  let tagged: { sha: string; tag: string; pointerTag: string } | null = null
  try {
    // Move the project off its old prefix only once this publish is really
    // starting (the caller has accepted it), and before anything is uploaded.
    if (prepared.previousSubdomain) {
      try {
        await deletePublishedStaticBundle(prepared.previousSubdomain)
      } catch (err) {
        console.warn("[Publish] Failed to delete old S3 files:", err)
      }
    }

    // In Kubernetes: Build, download, and upload to S3
    if (isKubernetes()) {
      // Hold the publish-in-flight lock for the entire pipeline so the
      // warm-pool GC can't yank the runtime ksvc out from under us.
      await acquirePublishLock(projectId)
      try {
        let files: Map<string, Buffer>
        // Probed once, before the download: whether an image build follows decides
        // whether the download may delete the staging dir it shares with it.
        let serverBacked: boolean
        // The routes a `custom` project's own server answers, when it declares
        // them — written to the edge so those paths reach the runtime.
        let serverRoutes: string[] | undefined
        let serverNotFound: string | undefined

        if (fileSource.kind === 'uploaded') {
          // The caller already built the bundle; there is nothing to build or
          // download here, only to upload.
          files = fileSource.files
          serverBacked = fileSource.serverBacked
        } else {
          // Step 1: Trigger build
          await setPublishStatus(projectId, 'building')
          const buildResult = await triggerBuildWithRetry(projectId)
          if (!buildResult.success) {
            // The detail is the real cause (`expo export failed (exit 7) — out
            // of memory…`): `setPublishStatus` stores it as `code: detail` and
            // every reader surfaces it, so a failed publish stops being a bare
            // code with no explanation.
            await setPublishStatus(
              projectId,
              'failed',
              buildResult.code || 'build_failed',
              buildResult.error ?? null,
            )
            return { ok: false, status: 500, code: buildResult.code || "build_failed", message: buildResult.error || "Build failed" }
          }

          // Step 1.5: probe once, here. The configure budget depends on it (a
          // server app builds its image inside that step), and so does the
          // download below: a server-backed publish reads the runtime's publish
          // staging dir twice — once for the static bundle, once for the image
          // build context — so the first read must not delete it.
          const serverInfo = await detectServerInfo(projectId)
          serverBacked = serverInfo.serverBacked
          serverRoutes = serverInfo.routes
          serverNotFound = serverInfo.notFound
          const imageBuildFollows = serverBacked && (await willBuildPublishedImage(projectId))

          // Step 2: Download dist files
          try {
            files = await downloadDistFiles(projectId, { keep: imageBuildFollows })
          } catch (err: any) {
            console.error("[Publish] Failed to download dist files:", err)
            const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
            const code = isTimeout ? 'download_timeout' : 'download_failed'
            await setPublishStatus(projectId, 'failed', code)
            return { ok: false, status: 500, code, message: err.message || "Failed to download build files" }
          }
        }

        if (files.size === 0) {
          await setPublishStatus(projectId, 'failed', 'no_files')
          return { ok: false, status: 400, code: "no_files", message: "No files to publish - build may have failed" }
        }

        // Steps 3-5: the static bundle and the published service, in the order
        // `takePublishedSiteLive` owns — configure first for a server-backed app,
        // so a failed roll leaves the previous files live (SHO-536 §B).
        const configureTimeoutMs = await publishConfigureTimeoutMs(projectId, { serverBacked })
        const live = await takePublishedSiteLive({
          serverBacked,
          onStage: (stage) => setPublishStatus(projectId, stage),
          configure: async () => {
            const r = await withTimeout(
              configurePublishedService(projectId, subdomain, {
                alwaysOn,
                allowDataLoss: prepared.allowDataLoss,
                data: prepared.data,
                serverBacked,
                routes: serverRoutes,
                notFound: serverNotFound,
                // The publish flow built the app in step 1, so the image build
                // must not build it a second time.
                artifactAlreadyBuilt: fileSource.kind !== 'uploaded',
                // An uploaded bundle has no pod repo to tag, and tagging is what
                // makes the pod the roll creates boot THIS commit (SHO-707 §A).
                tagSource: fileSource.kind !== 'uploaded',
                deletePointerSubdomains: prepared.previousSubdomain ? [prepared.previousSubdomain] : [],
              }),
              configureTimeoutMs,
              'Publish configure',
            )
            if (r && typeof r === 'object' && 'notice' in r) configureNotice = (r as any).notice
            if (r && typeof r === 'object' && 'publishedCommit' in r) {
              tagged = (r as any).publishedCommit ?? null
            }
          },
          upload: async () => {
            await withAbortTimeout(
              PUBLISH_UPLOAD_TIMEOUT_MS,
              'S3 upload',
              (signal) => uploadToS3(subdomain, files, { signal }),
            )
            await purgePublishedCache(subdomain)
          },
        })
        if (!live.ok) {
          if (live.stage === 'configure') {
            console.warn('[Publish] Published service/DomainMapping creation failed:', live.message)
          } else {
            console.error('[Publish] Failed to upload to S3:', live.message)
          }
          // Keep the reason next to the code: the pipeline now runs in the
          // background, so `publishError` is the only channel left for it.
          await setPublishStatus(projectId, 'failed', live.code, live.message)
          return {
            ok: false,
            status: live.status,
            code: live.code,
            message: live.message,
            ...(live.details ? { details: live.details } : {}),
          }
        }
      } finally {
        // Always release the lock, even on a thrown error path. The TTL is a
        // backstop, not the primary release mechanism.
        await releasePublishLock(projectId)
      }
    } else {
      // Local development: no substrate, so nothing rolls — but the commit is
      // still tagged (and the archive refreshed) before the row says the site is
      // live, so a local publish records the same `published/<subdomain>` pointer
      // a cloud one does. Desktop and cloud stay one code path.
      console.log(`[Publish] Local mode - would publish to ${subdomain}.${PUBLISH_DOMAIN}`)
      tagged = fileSource.kind === 'uploaded'
        ? null
        : await tagPublishedCommit(projectId, subdomain, {
            deletePointerSubdomains: prepared.previousSubdomain ? [prepared.previousSubdomain] : [],
          })
    }

    // The commit tag (and the archive snapshot) were written BEFORE the
    // revision rolled, inside `configurePublishedService` — see SHO-707 §A.
    // Tagging afterwards is what made every republish boot the previous
    // publish's commit: the pod restored the old `published/<subdomain>`.
    // An uploaded bundle never tagged: it has no repo on this side.

    // Update project with publish info
    const publishedAt = new Date()
    await prisma.project.update({
      where: { id: projectId },
      data: {
        publishedSubdomain: subdomain,
        publishedAt,
        publishStatus: 'live' as any,
        publishError: null,
        publishStatusAt: publishedAt,
        accessLevel: accessLevel as any,
        sitePasswordHash: sitePasswordHash,
        siteTitle: prepared.siteTitle,
        siteDescription: prepared.siteDescription,
        publishedAlwaysOn: alwaysOn,
        ...(tagged && { publishedCommitSha: tagged.sha, publishedTag: tagged.tag }),
      } as any,
    })

    // Reflect the password gate to the edge. On a subdomain change also clear
    // the old subdomain's gate (its hash was salted with the old subdomain).
    if (prepared.previousSubdomain) await clearSitePassword(prepared.previousSubdomain)
    await syncSitePasswordKv(subdomain, accessLevel, sitePasswordHash)

    // Record the live commit as a checkpoint so "what's live" is a real,
    // rollback-able point in history (idempotent on commitSha). Best-effort.
    if (tagged?.sha) {
      try {
        await recordCheckpointForCommit(projectId, tagged.sha, {
          name: `Published to ${subdomain}`,
          commitMessage: `Published ${subdomain}.${PUBLISH_DOMAIN}`,
          isAutomatic: true,
        })
      } catch (err: any) {
        console.warn(`[Publish] Failed to record publish checkpoint for ${projectId}:`, err?.message ?? err)
      }
    }

    // Point any already-active custom domains at the (possibly new)
    // subdomain prefix in the Worker's routing map.
    await syncCustomDomainKv(projectId, subdomain)

    void import("../services/conversation-activity")
      .then((m) => m.recordProjectPublished(project, `https://${subdomain}.${PUBLISH_DOMAIN}`, publishedAt))
      .catch(() => {})

    // Publishing is reached from the Publish button and from the agent's
    // publish tool alike, and neither passes a person, so the event goes to the
    // project's creator. `project` is the row read before this publish, so its
    // `publishedAt` says whether the app had ever been live.
    void import("../lib/product-events")
      .then((m) =>
        m.trackAnalyticsEvent(project.createdBy, m.ANALYTICS_EVENTS.APP_PUBLISHED, {
          project_id: projectId,
          first_publish: !project.publishedAt,
        }),
      )
      .catch(() => {})

    // Auto-capture thumbnail after publish (fire-and-forget, delayed to let CDN propagate)
    setTimeout(() => {
      captureThumbnail(projectId, `https://${subdomain}.${PUBLISH_DOMAIN}`).catch((err) => {
        console.warn('[Publish] Auto-thumbnail failed (non-blocking):', err.message)
      })
    }, 5000)

    return {
      ok: true,
      status: 200,
      url: `https://${subdomain}.${PUBLISH_DOMAIN}`,
      subdomain,
      publishedAt: publishedAt.getTime(),
      accessLevel,
      hasPassword: !!sitePasswordHash,
      ...(configureNotice ? { notice: configureNotice } : {}),
    }
  } catch (error: any) {
    console.error("[Publish] Publish error:", error)
    try {
      await setPublishStatus(projectId, 'failed', 'publish_failed')
    } catch {}
    return { ok: false, status: 500, code: "publish_failed", message: error.message }
  } finally {
    // Always drop the claim — success (the row is committed by now), a structured
    // failure, or a throw. The TTL is a backstop, not the release mechanism.
    releaseSubdomainClaim(subdomain, projectId)
  }
}

/**
 * Accept a publish and run it in the background (SHO-542).
 *
 * Validation stays synchronous and keeps today's exact codes/statuses; an
 * accepted publish returns immediately with `202` and is observable through
 * `GET /projects/:id/publish`. A publish already in flight for this project is
 * refused with `409 publish_in_progress` — a retry used to collide with the
 * build that was still running server-side.
 */
export async function startPublish(
  projectId: string,
  opts: PublishProjectOptions,
  fileSource: PublishFileSource = { kind: 'pod' },
): Promise<StartPublishResult> {
  // Staging is a separate ksvc + DB at `{sub}--staging` with its own status row;
  // production's publish flow never touches it.
  if (opts.environment === 'staging') return startStagingPublish(projectId, opts)

  const prepared = await preparePublish(projectId, opts, fileSource)
  if (!prepared.ok) {
    return { ok: false, status: prepared.status, code: prepared.code, message: prepared.message, details: prepared.details }
  }
  const { subdomain, claimFresh } = prepared.prepared

  if (!(await claimPublishInFlight(projectId))) {
    // The publish already running for this project owns the claim; releasing it
    // here is what let another project take the same name (see `claimSubdomain`).
    if (claimFresh) releaseSubdomainClaim(subdomain, projectId)
    return {
      ok: false,
      status: 409,
      code: PUBLISH_IN_PROGRESS_CODE,
      message: publishFailureMessage(PUBLISH_IN_PROGRESS_CODE),
    }
  }

  // Deliberately not awaited: the pipeline outlives the HTTP request. Its
  // rejection is already handled inside `runPublishPipeline`, and the `.catch`
  // here only guards against that handler itself throwing.
  const finished = runPublishPipeline(prepared.prepared).catch((err: any) => {
    console.error(`[Publish] Background publish for ${projectId} crashed:`, err)
    void setPublishStatus(projectId, 'failed', 'publish_failed')
    return { ok: false, status: 500, code: 'publish_failed', message: err?.message ?? 'Publish failed' } as PublishProjectResult
  })
  finished.catch(() => {})

  console.log(`[Publish] Accepted background publish for ${projectId} → ${subdomain}.${PUBLISH_DOMAIN}`)
  return {
    ok: true,
    status: 202,
    accepted: true,
    publishStatus: 'building',
    subdomain,
    url: `https://${subdomain}.${PUBLISH_DOMAIN}`,
    environment: 'production',
    finished,
  }
}

/**
 * Republish the live site from the current HEAD, with the settings it is
 * already published with.
 *
 * `/republish` used to carry its own copy of the pipeline (SHO-542 §C), which
 * is how its upload/configure order drifted away from the publish flow's. It is
 * now the same runner with the project's saved subdomain, access level, title
 * and description — a setting the user did not change must not be cleared by a
 * republish.
 */
export async function startRepublish(projectId: string): Promise<StartPublishResult> {
  const project = (await prisma.project.findUnique({ where: { id: projectId } })) as Record<string, any> | null
  if (!project) return { ok: false, status: 404, code: "project_not_found", message: "Project not found" }
  if (!project.publishedSubdomain) {
    return { ok: false, status: 400, code: "not_published", message: "Project is not published" }
  }
  return startPublish(projectId, {
    subdomain: project.publishedSubdomain,
    accessLevel: (project.accessLevel ?? 'anyone') as AccessLevel,
    siteTitle: project.siteTitle ?? undefined,
    siteDescription: project.siteDescription ?? undefined,
  })
}

/** A staging publish's resolved target — the staging environment's own row. */
interface PreparedStagingPublish {
  projectId: string
  environmentId: string
  subdomain: string
  allowDataLoss: boolean
  /** §G4: start this environment's first Postgres database with no rows. */
  data?: 'empty'
}

/**
 * Everything a staging deploy can refuse synchronously (SHO-308 §8, SHO-542).
 *
 * Staging is a separate ksvc + DB at `{sub}--staging` with its own status row,
 * so production's publish state is never touched — and neither is its in-flight
 * lease: the claim below is on the environment row.
 */
async function prepareStagingPublish(
  projectId: string,
  opts: { allowDataLoss?: boolean; data?: 'empty' },
): Promise<{ ok: true; prepared: PreparedStagingPublish } | PublishRefusal> {
  const project = await prisma.project.findUnique({ where: { id: projectId } })
  if (!project) return { ok: false, status: 404, code: "project_not_found", message: "Project not found" }
  const baseSubdomain = (project as any).publishedSubdomain as string | null
  if (!baseSubdomain) {
    return {
      ok: false,
      status: 409,
      code: "not_published",
      message: "Publish the app to production before creating a staging environment",
    }
  }

  const { createStagingEnvironment, getEnvironment } = await import("../services/published-environments.service")
  const created = await createStagingEnvironment(projectId)
  if (!created.ok) {
    return { ok: false, status: created.status, code: created.code, message: created.message }
  }
  const staging = await getEnvironment(projectId, "staging")
  if (!staging) {
    return { ok: false, status: 500, code: "staging_missing", message: "Could not create staging" }
  }

  // Environments need a substrate that can hold more than one runtime. Metal
  // keeps a single published microVM per project, so refuse rather than let a
  // staging publish re-point production's VM (SHO-308 §8).
  const { getPublishSubstrate } = await import("../lib/substrate/router")
  const substrate = await getPublishSubstrate(projectId)
  if (substrate.kind !== "knative") {
    return {
      ok: false,
      status: 409,
      code: "staging_requires_knative",
      message:
        "Staging environments run on Knative. This workspace is set to the metal substrate, which serves one published runtime per project.",
    }
  }

  return {
    ok: true,
    prepared: {
      projectId,
      environmentId: staging.id,
      subdomain: staging.subdomain,
      allowDataLoss: opts.allowDataLoss === true,
      data: opts.data === 'empty' ? 'empty' : undefined,
    },
  }
}

/**
 * The staging deploy pipeline: same build as a production publish, uploaded
 * under the staging subdomain and provisioned as its own ksvc + DomainMapping.
 * Staging's database is seeded from `dev.db`, never from production. Publishing
 * to production is unaffected, and `promote` ships this exact image to prod
 * without a rebuild.
 */
async function runStagingPipeline(prepared: PreparedStagingPublish): Promise<PublishProjectResult> {
  const { projectId, environmentId, subdomain } = prepared
  // Staging deploy state lives on the staging row, never on the project: a
  // failed staging build must not mark production failed (SHO-308 §8).
  const { setEnvironmentPublishStatus } = await import("../services/published-ops.service")
  try {
    if (!isKubernetes()) {
      // Local dev has no substrate to deploy to; the deploy is a no-op that
      // reports what the panel would have shown.
      await setEnvironmentPublishStatus(environmentId, "live")
      return { ok: true, status: 200, subdomain, environment: "staging" } as PublishProjectResult
    }

    await acquirePublishLock(projectId)
    try {
      await setEnvironmentPublishStatus(environmentId, "building")
      const build = await triggerBuildWithRetry(projectId)
      if (!build.success) {
        await setEnvironmentPublishStatus(environmentId, "failed", build.code || "build_failed")
        return { ok: false, status: 500, code: build.code || "build_failed", message: build.error || "Build failed" }
      }
      const files = await downloadDistFiles(projectId)
      if (files.size === 0) {
        await setEnvironmentPublishStatus(environmentId, "failed", "no_files")
        return { ok: false, status: 400, code: "no_files", message: "No files to publish - build may have failed" }
      }
      // Order comes from the same helper the production publish uses: a
      // server-backed staging environment rolls its backend before the new files
      // replace the old ones (SHO-536 §B).
      const serverBacked = await detectServerBacked(projectId)
      const live = await takePublishedSiteLive({
        serverBacked,
        onStage: (stage) => setEnvironmentPublishStatus(environmentId, stage),
        configure: () =>
          configurePublishedService(projectId, subdomain, {
            serverBacked,
            environment: "staging",
            allowDataLoss: prepared.allowDataLoss === true,
            data: prepared.data,
          }),
        upload: async () => {
          await withAbortTimeout(
            PUBLISH_UPLOAD_TIMEOUT_MS,
            'S3 upload',
            (signal) => uploadToS3(subdomain, files, { signal }),
          )
          await purgePublishedCache(subdomain)
        },
      })
      if (!live.ok) {
        // Without this the row stays on "configuring" forever and the panel
        // shows a publish that never finished — including a refused per-commit
        // image build (§2) and a refused revision (§C), whose detail is already
        // on the row.
        const detail = live.stage === "configure" ? live.message : `${live.code}: ${live.message}`
        await setEnvironmentPublishStatus(environmentId, "failed", detail).catch(() => undefined)
        throw new PublishConfigureError(live.code, live.message, live.status, live.details)
      }

      // The deployment row is recorded by configurePublishedService, for
      // whichever environment it published — recording again here would write a
      // duplicate whose twin is immediately superseded, leaving rollback to
      // "roll back" to the same image and change nothing.
      await setEnvironmentPublishStatus(environmentId, "live")
      return { ok: true, status: 200, subdomain, environment: "staging" } as PublishProjectResult
    } finally {
      await releasePublishLock(projectId)
    }
  } catch (error: any) {
    console.error("[Publish] Deploy to staging failed:", error)
    // Keep the reason next to the code: the deploy runs in the background now,
    // so the row is the only place a person (or the tool) can read why.
    const code = error instanceof PublishConfigureError ? error.code : "staging_publish_failed"
    const detail = error instanceof PublishConfigureError ? error.message : (error?.message ?? String(error))
    await setEnvironmentPublishStatus(environmentId, "failed", `${code}: ${detail}`).catch(() => undefined)
    if (error instanceof PublishConfigureError) {
      return { ok: false, status: error.status, code: error.code, message: error.message }
    }
    return { ok: false, status: 500, code: "staging_publish_failed", message: error.message }
  }
}

/** Accept a staging deploy and run it in the background (SHO-542). */
async function startStagingPublish(
  projectId: string,
  opts: PublishProjectOptions,
): Promise<StartPublishResult> {
  const dataOption = resolveDataOption(opts)
  if (!dataOption.ok) {
    return {
      ok: false,
      status: dataOption.status,
      code: dataOption.code,
      message: dataOption.message,
      details: dataOption.details,
    }
  }
  const prepared = await prepareStagingPublish(projectId, {
    allowDataLoss: opts.allowDataLoss,
    data: dataOption.data,
  })
  if (!prepared.ok) {
    return { ok: false, status: prepared.status, code: prepared.code, message: prepared.message, details: prepared.details }
  }
  const { subdomain, environmentId } = prepared.prepared

  if (!(await claimEnvironmentPublishInFlight(environmentId))) {
    return {
      ok: false,
      status: 409,
      code: PUBLISH_IN_PROGRESS_CODE,
      message: publishFailureMessage(PUBLISH_IN_PROGRESS_CODE),
    }
  }

  const finished = runStagingPipeline(prepared.prepared).catch((err: any) => {
    console.error(`[Publish] Background staging deploy for ${projectId} crashed:`, err)
    return { ok: false, status: 500, code: 'staging_publish_failed', message: err?.message ?? 'Staging deploy failed' } as PublishProjectResult
  })
  finished.catch(() => {})

  return {
    ok: true,
    status: 202,
    accepted: true,
    publishStatus: 'building',
    subdomain,
    url: `https://${subdomain}.${PUBLISH_DOMAIN}`,
    environment: 'staging',
    finished,
  }
}

/**
 * Tear a published site down and clear the project's publish state.
 *
 * Shared by the session-authenticated route (POST /projects/:id/unpublish) and
 * the cloud's uploaded-site route, so an unpublish from the desktop and one
 * from Studio run the identical teardown.
 */
export async function unpublishProject(projectId: string): Promise<PublishProjectResult> {
  try {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
    })
    if (!project) {
      return { ok: false, status: 404, code: "project_not_found", message: "Project not found" }
    }

    if (!project.publishedSubdomain) {
      return { ok: false, status: 400, code: "not_published", message: "Project is not published" }
    }

    // Tear down everything the published site is made of: the runtime + edge
    // routing on both substrates (Knative ksvc + DomainMapping, metal
    // published microVM + placement), the static S3 content, the password
    // gate, custom-domain routing and the `published/<subdomain>` pointer.
    // The published-data archive is intentionally KEPT so a later republish
    // restores end-user writes (project delete passes purgePublishedData).
    // Same function the project-delete hook calls — see
    // services/published-site-teardown.ts.
    if (isKubernetes()) {
      const outcomes = await teardownPublishedSite(projectId, project.publishedSubdomain, {
        purgePublishedData: false,
      })
      const failed = outcomes.filter((o) => !o.ok)
      if (failed.length) {
        console.warn(
          `[Publish] Unpublish teardown for ${projectId} completed with ${failed.length} failed step(s):`,
          failed.map((f) => `${f.step}: ${f.error}`).join("; "),
        )
      }
    }

    // Clear publish info from project
    await prisma.project.update({
      where: { id: projectId },
      data: {
        publishedSubdomain: null,
        publishedAt: null,
        publishStatus: 'idle' as any,
        publishError: null,
        publishStatusAt: new Date(),
        accessLevel: "anyone",
        sitePasswordHash: null,
        siteTitle: null,
        siteDescription: null,
        publishedCommitSha: null,
        publishedTag: null,
      } as any,
    })

    return { ok: true, status: 200 }
  } catch (error: any) {
    console.error("[Publish] Unpublish error:", error)
    return { ok: false, status: 500, code: "unpublish_failed", message: error.message }
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Custom-domain handlers — one implementation, three entry points
//
// The session routes below, the cluster-internal agent routes
// (`routes/internal.ts`) and the desktop's cloud routes
// (`routes/published-sites.ts`) all call these. Each returns `{ status, body }`
// so a caller only has to `c.json(body, status)`; behaviour can't drift between
// the panel and the agent.
// ───────────────────────────────────────────────────────────────────────────

export interface DomainRouteResult {
  status: number
  body: any
}

/**
 * Custom domains only make sense on a project that is actually published: the
 * Worker KV `hostname -> subdomain` mapping is written from
 * `publishedSubdomain`, so a domain attached to an unpublished project could
 * never serve. Every handler below starts here, which is what makes
 * `not_published` hold on cloud as well as on desktop.
 */
async function requirePublishedProject(
  projectId: string,
): Promise<
  { ok: true; publishedSubdomain: string; workspaceId: string } | { ok: false; result: DomainRouteResult }
> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { publishedSubdomain: true, workspaceId: true },
  })
  if (!project) {
    return {
      ok: false,
      result: { status: 404, body: { error: { code: "project_not_found", message: "Project not found" } } },
    }
  }
  if (!project.publishedSubdomain) {
    return {
      ok: false,
      result: {
        status: 400,
        body: {
          error: {
            code: "not_published",
            message: "Publish this project first, then add a custom domain.",
          },
        },
      },
    }
  }
  return { ok: true, publishedSubdomain: project.publishedSubdomain, workspaceId: project.workspaceId }
}

/**
 * Is this request from Shogo itself rather than a customer? The reserved-zone
 * guard stays for customers; Shogo's own projects may attach a free
 * first-level `<label>.shogo.ai` (SHO-721). Two rules, both from data we
 * already have — no env var, no schema flag:
 *
 *   1. the caller is a platform super-admin (someone using the Publishing
 *      panel), or
 *   2. the project's workspace is owned by one — the agent path authenticates
 *      with a runtime token and carries no user id, so there is no caller to
 *      check.
 *
 * `actorUserId` is undefined on the agent/internal and desktop paths.
 */
async function isPlatformRequester(opts: {
  workspaceId: string
  actorUserId?: string | null
}): Promise<boolean> {
  if (opts.actorUserId && (await getAdminAccess(opts.actorUserId)).isSuperAdmin) {
    return true
  }
  const owner = await prisma.member.findFirst({
    where: {
      workspaceId: opts.workspaceId,
      // Workspace-scope membership: the row that makes someone the owner of the
      // workspace, not a project-scoped grant.
      projectId: null,
      role: "owner",
      user: { role: "super_admin" },
    },
    select: { id: true },
  })
  return !!owner
}

/**
 * List a project's custom domains. `enabled` reflects whether Cloudflare for
 * SaaS is configured on this deployment; `fallbackOrigin` is the CNAME target.
 */
export async function listCustomDomains(projectId: string): Promise<DomainRouteResult> {
  try {
    const cfg = getCustomHostnamesConfig()
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { publishedSubdomain: true },
    })
    if (!project) {
      return { status: 404, body: { error: { code: "project_not_found", message: "Project not found" } } }
    }
    const domains = (await prisma.customDomain.findMany({
      where: { projectId },
      orderBy: { createdAt: "asc" },
    })) as CustomDomainRowLike[]

    // Opportunistically refresh any non-active row whose persisted status
    // is stale, so the panel is live (records found / cert issued) without
    // waiting on the 60s reconciler cron. Bounded by domains-per-project
    // (a handful) and rate-limited by STALE_READ_MS. Best-effort: a CF/DNS
    // hiccup just serves the last persisted snapshot.
    let rows = domains
    if (cfg && project.publishedSubdomain) {
      const now = Date.now()
      const stale = domains.filter(
        (d) =>
          d.status !== "active" &&
          d.cfCustomHostnameId &&
          (!d.lastCheckedAt || now - new Date(d.lastCheckedAt).getTime() > STALE_READ_MS),
      )
      if (stale.length > 0) {
        const byId = new Map(domains.map((d) => [d.id, d]))
        for (const s of stale) {
          try {
            const { row: updated } = await refreshCustomDomain({
              row: s,
              siblings: domains,
              publishedSubdomain: project.publishedSubdomain ?? null,
            })
            byId.set(updated.id, updated)
          } catch (err: any) {
            console.warn(
              `[Publish] stale refresh ${s.hostname} failed (non-fatal):`,
              err?.message ?? err,
            )
          }
        }
        rows = domains.map((d) => byId.get(d.id) ?? d)
      }
    }

    return {
      status: 200,
      body: {
        enabled: !!cfg,
        // `published` lets the panel and the agent say "publish first" without
        // hiding domains already attached (they survive an unpublish so a
        // republish restores routing, and the user must still be able to
        // remove them).
        published: !!project.publishedSubdomain,
        fallbackOrigin: cfg?.fallbackOrigin,
        domains: serializeDomains(rows),
      },
    }
  } catch (error: any) {
    console.error("[Publish] List custom domains error:", error)
    return { status: 500, body: { error: { code: "list_domains_failed", message: error.message } } }
  }
}

/**
 * Attach a custom domain. Registers a Cloudflare custom hostname and returns
 * the DNS records the user must add.
 *
 * For a bare apex (`acme.com`) or its `www` (`www.acme.com`) we also register
 * the companion so the user gets both halves of the pair in one step, linked
 * by a shared `groupId`, with the `www` variant marked primary (canonical).
 * The other variant 308-redirects to it at the edge. Deeper subdomains
 * (`app.acme.com`) are added standalone. Returns the full group.
 */
export interface AddCustomDomainOptions {
  /**
   * The signed-in caller, as a thunk so it is only awaited when the hostname
   * needs it: a reserved-zone hostname costs a session lookup, an ordinary
   * customer domain costs nothing extra. Omitted on machine-to-machine paths.
   */
  resolveActorUserId?: () => Promise<string | null | undefined>
}

/**
 * Attach a custom domain. Registers a Cloudflare custom hostname and returns
 * the DNS records the user must add.
 *
 * For a bare apex (`acme.com`) or its `www` (`www.acme.com`) we also register
 * the companion so the user gets both halves of the pair in one step, linked
 * by a shared `groupId`, with the `www` variant marked primary (canonical).
 * The other variant 308-redirects to it at the edge. Deeper subdomains
 * (`app.acme.com`) are added standalone. Returns the full group.
 */
export async function addCustomDomain(
  projectId: string,
  rawHostname: string,
  opts: AddCustomDomainOptions = {},
): Promise<DomainRouteResult> {
  try {
    const guard = await requirePublishedProject(projectId)
    if (!guard.ok) return guard.result

    const cfg = getCustomHostnamesConfig()
    if (!cfg) {
      return { status: 501, body: { error: { code: "not_enabled", message: "Custom domains are not enabled on this deployment" } } }
    }

    // A Shogo-operated zone is allowed only for Shogo's own projects, so the
    // caller is resolved first — and only when the hostname is one of ours.
    const allowPlatformReserved = isReservedHostname(normalizeHostname(rawHostname ?? ""))
      ? await isPlatformRequester({
          workspaceId: guard.workspaceId,
          actorUserId: opts.resolveActorUserId ? await opts.resolveActorUserId() : undefined,
        })
      : false

    const validation = validateCustomHostname(rawHostname ?? "", { allowPlatformReserved })
    if (!validation.valid) {
      return { status: 400, body: { error: { code: "invalid_hostname", message: validation.reason } } }
    }
    const { hostname } = validation

    // Hostnames are globally unique (one app per domain).
    const existing = await prisma.customDomain.findUnique({ where: { hostname }, select: { projectId: true } })
    if (existing) {
      const mine = existing.projectId === projectId
      return {
        status: 409,
        body: {
          error: {
            code: mine ? "already_added" : "hostname_taken",
            message: mine ? "This domain is already attached to this project" : "This domain is already in use",
          },
        },
      }
    }

    // Work out the apex<->www pairing (null for non-pairable subdomains).
    const pairing = domainCompanion(hostname)
    const groupId = pairing ? crypto.randomUUID() : null

    // Register the hostname the user actually typed first — this one must
    // succeed (its failure is the user's signal).
    let state: CustomHostnameState
    try {
      state = await createCustomHostname(hostname)
    } catch (err: any) {
      console.error("[Publish] createCustomHostname failed:", err?.message ?? err)
      return { status: 502, body: { error: { code: "cloudflare_error", message: err?.message || "Failed to register custom hostname" } } }
    }

    const primaryHostname = pairing?.primaryHostname ?? hostname
    const row = await prisma.customDomain.create({
      data: {
        projectId,
        hostname,
        status: cfStateToStatus(state),
        cfCustomHostnameId: state.id,
        sslStatus: state.sslStatus,
        lastError: state.errors[0] ?? null,
        groupId,
        primary: hostname === primaryHostname,
      },
    })

    const states = new Map<string, CustomHostnameState | null>([[row.id, state]])
    const rows = [row]

    // Best-effort companion registration. If it fails (CF hiccup) or the
    // companion is already taken by another project, we degrade to a
    // single-row group rather than blocking the user's primary add.
    if (pairing) {
      const companionTaken = await prisma.customDomain.findUnique({
        where: { hostname: pairing.companion },
        select: { id: true, projectId: true },
      })
      if (!companionTaken) {
        try {
          const companionState = await createCustomHostname(pairing.companion)
          const companionRow = await prisma.customDomain.create({
            data: {
              projectId,
              hostname: pairing.companion,
              status: cfStateToStatus(companionState),
              cfCustomHostnameId: companionState.id,
              sslStatus: companionState.sslStatus,
              lastError: companionState.errors[0] ?? null,
              groupId,
              primary: pairing.companion === primaryHostname,
            },
          })
          states.set(companionRow.id, companionState)
          rows.push(companionRow)
        } catch (err: any) {
          console.warn(
            `[Publish] companion ${pairing.companion} registration failed (non-fatal):`,
            err?.message ?? err,
          )
        }
      }
    }

    return { status: 201, body: { fallbackOrigin: cfg.fallbackOrigin, domains: serializeDomains(rows, states) } }
  } catch (error: any) {
    console.error("[Publish] Add custom domain error:", error)
    return { status: 500, body: { error: { code: "add_domain_failed", message: error.message } } }
  }
}

/**
 * Re-poll Cloudflare for the whole apex/www group's validation/SSL status,
 * persist it, and (once active) write the Worker KV `hostname -> {subdomain,
 * canonical}` map so the domain serves + redirects. Returns every row in the
 * group so the UI updates both halves at once.
 */
export async function verifyCustomDomain(projectId: string, domainId: string): Promise<DomainRouteResult> {
  try {
    const guard = await requirePublishedProject(projectId)
    if (!guard.ok) return guard.result

    const row = await prisma.customDomain.findUnique({ where: { id: domainId } })
    if (!row || row.projectId !== projectId) {
      return { status: 404, body: { error: { code: "domain_not_found", message: "Custom domain not found" } } }
    }
    const cfg = getCustomHostnamesConfig()
    if (!cfg) {
      return { status: 501, body: { error: { code: "not_enabled", message: "Custom domains are not enabled on this deployment" } } }
    }
    if (!row.cfCustomHostnameId) {
      return { status: 409, body: { error: { code: "not_registered", message: "Custom hostname was never registered with Cloudflare" } } }
    }

    // Resolve the group (just this row when standalone) and refresh every
    // member against the project's published subdomain.
    const groupRows = row.groupId
      ? await prisma.customDomain.findMany({
          where: { projectId, groupId: row.groupId },
          orderBy: { createdAt: "asc" },
        })
      : [row]

    const updatedRows: typeof groupRows = []
    const states = new Map<string, CustomHostnameState | null>()
    for (const member of groupRows) {
      const { row: updated, state } = await refreshCustomDomain({
        row: member,
        siblings: groupRows,
        publishedSubdomain: guard.publishedSubdomain,
      })
      updatedRows.push(updated as (typeof groupRows)[number])
      states.set(updated.id, state)
    }

    return {
      status: 200,
      body: { fallbackOrigin: cfg.fallbackOrigin, domains: serializeDomains(updatedRows, states) },
    }
  } catch (error: any) {
    console.error("[Publish] Verify custom domain error:", error)
    return { status: 500, body: { error: { code: "verify_domain_failed", message: error.message } } }
  }
}

/**
 * Manually re-kick Cloudflare DV validation / certificate issuance for a
 * domain that's past the stall threshold (default 30m) with correct DNS. This
 * is the "taking longer than usual" escape hatch (e.g. a slow CA like SSL.com
 * wedged in `processing`) — it re-triggers WITHOUT regenerating tokens, so the
 * user never touches DNS again.
 *
 * Gated server-side (mirrors the panel's button state): refreshes the group
 * first for a fresh status + DNS verdict, then requires enabled, not already
 * active, DNS verified `ok`, age >= stall threshold, and outside the manual
 * cooldown. Returns 409 (`already_active`/`dns_not_ready`/`too_early`), 429
 * (`cooldown`), or 502 (`cloudflare_error`).
 */
export async function retriggerCustomDomain(projectId: string, domainId: string): Promise<DomainRouteResult> {
  try {
    const guard = await requirePublishedProject(projectId)
    if (!guard.ok) return guard.result

    const cfg = getCustomHostnamesConfig()
    if (!cfg) {
      return { status: 501, body: { error: { code: "not_enabled", message: "Custom domains are not enabled on this deployment" } } }
    }

    const row = (await prisma.customDomain.findUnique({ where: { id: domainId } })) as CustomDomainRowLike | null
    if (!row || row.projectId !== projectId) {
      return { status: 404, body: { error: { code: "domain_not_found", message: "Custom domain not found" } } }
    }
    if (!row.cfCustomHostnameId) {
      return { status: 409, body: { error: { code: "not_registered", message: "Custom hostname was never registered with Cloudflare" } } }
    }

    const groupRows = row.groupId
      ? ((await prisma.customDomain.findMany({
          where: { projectId, groupId: row.groupId },
          orderBy: { createdAt: "asc" },
        })) as CustomDomainRowLike[])
      : [row]

    // Refresh first so the gate decides on the freshest status + DNS verdict.
    const refreshed: CustomDomainRowLike[] = []
    for (const member of groupRows) {
      try {
        const { row: updated } = await refreshCustomDomain({
          row: member,
          siblings: groupRows,
          publishedSubdomain: guard.publishedSubdomain,
        })
        refreshed.push(updated)
      } catch {
        refreshed.push(member)
      }
    }
    const target = refreshed.find((r) => r.id === row.id) ?? row

    const gate = evaluateRetrigger(target, true)
    if (!gate.allowed) {
      const mins = (ms?: number) => Math.max(1, Math.ceil((ms ?? 0) / 60_000))
      switch (gate.reason) {
        case "active":
          return { status: 409, body: { error: { code: "already_active", message: "This domain is already live." } } }
        case "dns_not_ready":
          return { status: 409, body: { error: { code: "dns_not_ready", message: "Your DNS records aren't all in place yet. Add the records shown, then retry." } } }
        case "too_early":
          return { status: 409, body: { error: { code: "too_early", message: `Give it a bit longer — you can retry in about ${mins(gate.waitMs)} minute(s).` } } }
        case "cooldown":
          return { status: 429, body: { error: { code: "cooldown", message: `Just retried — please wait about ${mins(gate.cooldownRemainingMs)} minute(s) before retrying again.` } } }
        default:
          return { status: 409, body: { error: { code: "retrigger_not_allowed", message: "Re-trigger isn't available for this domain right now." } } }
      }
    }

    // Re-kick every non-active member, bumping the cooldown/backoff counters.
    const now = new Date()
    for (const member of refreshed) {
      if (member.status === "active" || !member.cfCustomHostnameId) continue
      try {
        await retriggerCustomHostname(member.cfCustomHostnameId)
      } catch (err: any) {
        console.error("[Publish] retriggerCustomHostname failed:", err?.message ?? err)
        return { status: 502, body: { error: { code: "cloudflare_error", message: err?.message || "Failed to re-trigger certificate issuance" } } }
      }
      await prisma.customDomain.update({
        where: { id: member.id },
        data: { lastRetriggerAt: now, retriggerCount: { increment: 1 } },
      })
    }

    // Reload so the response carries the bumped counters + last snapshot
    // (issuance won't flip instantly; the cron + UI polling reflect it).
    const finalRows = (await prisma.customDomain.findMany({
      where: { id: { in: refreshed.map((r) => r.id) } },
      orderBy: { createdAt: "asc" },
    })) as CustomDomainRowLike[]

    return { status: 200, body: { fallbackOrigin: cfg.fallbackOrigin, domains: serializeDomains(finalRows) } }
  } catch (error: any) {
    console.error("[Publish] Retrigger custom domain error:", error)
    return { status: 500, body: { error: { code: "retrigger_domain_failed", message: error.message } } }
  }
}

/**
 * Make this row the canonical (primary) hostname for its apex/www group; the
 * other variant 308-redirects to it. Re-syncs the group's KV entries so the
 * redirect direction flips immediately. Returns the updated group.
 */
export async function setPrimaryCustomDomain(projectId: string, domainId: string): Promise<DomainRouteResult> {
  try {
    const guard = await requirePublishedProject(projectId)
    if (!guard.ok) return guard.result

    const row = await prisma.customDomain.findUnique({ where: { id: domainId } })
    if (!row || row.projectId !== projectId) {
      return { status: 404, body: { error: { code: "domain_not_found", message: "Custom domain not found" } } }
    }
    if (!row.groupId) {
      return { status: 409, body: { error: { code: "not_grouped", message: "This domain has no companion to switch with" } } }
    }

    // Flip primary within the group atomically.
    await prisma.$transaction([
      prisma.customDomain.updateMany({
        where: { projectId, groupId: row.groupId },
        data: { primary: false },
      }),
      prisma.customDomain.update({ where: { id: row.id }, data: { primary: true } }),
    ])

    const groupRows = await prisma.customDomain.findMany({
      where: { projectId, groupId: row.groupId },
      orderBy: { createdAt: "asc" },
    })

    // Rewrite KV for every active member so the new canonical takes effect.
    for (const member of groupRows) {
      if (member.status !== "active") continue
      await putHostnameMapping(
        member.hostname,
        guard.publishedSubdomain,
        canonicalForRow(member, groupRows),
      )
    }

    return {
      status: 200,
      body: { fallbackOrigin: getCustomHostnamesConfig()?.fallbackOrigin, domains: serializeDomains(groupRows) },
    }
  } catch (error: any) {
    console.error("[Publish] Set primary domain error:", error)
    return { status: 500, body: { error: { code: "set_primary_failed", message: error.message } } }
  }
}

/**
 * Detach a custom domain (and its apex/www companion if grouped): remove the
 * Cloudflare custom hostname(s) (+ managed cert), the KV mapping(s), and the
 * DB row(s). Returns `{ success, removedIds }`.
 */
export async function deleteCustomDomain(projectId: string, domainId: string): Promise<DomainRouteResult> {
  try {
    // Deliberately NOT gated on `publishedSubdomain`: domain rows survive an
    // unpublish (so a republish restores routing), and removing one is the only
    // way to free the hostname again — it must work while the site is down.
    const row = await prisma.customDomain.findUnique({ where: { id: domainId } })
    if (!row || row.projectId !== projectId) {
      return { status: 404, body: { error: { code: "domain_not_found", message: "Custom domain not found" } } }
    }

    const groupRows = row.groupId
      ? await prisma.customDomain.findMany({ where: { projectId, groupId: row.groupId } })
      : [row]

    for (const member of groupRows) {
      if (member.cfCustomHostnameId) {
        await deleteCustomHostname(member.cfCustomHostnameId)
      }
      await deleteHostnameMapping(member.hostname)
      await removePublishedCustomDomainMapping(member.hostname)
    }
    const removedIds = groupRows.map((d) => d.id)
    await prisma.customDomain.deleteMany({ where: { id: { in: removedIds } } })

    return { status: 200, body: { success: true, removedIds } }
  } catch (error: any) {
    console.error("[Publish] Delete custom domain error:", error)
    return { status: 500, body: { error: { code: "delete_domain_failed", message: error.message } } }
  }
}

/**
 * One response shape for both accept-202 routes: `{ accepted, status, subdomain,
 * url }` on success, today's exact `{ error: { code, message, details } }` on a
 * synchronous refusal.
 */
export function publishStartResponse(c: Context, started: StartPublishResult) {
  if (!started.ok) {
    return c.json(
      {
        error: {
          code: started.code,
          message: started.message,
          ...(started.details ? { details: started.details } : {}),
        },
      },
      (started.status || 500) as any,
    )
  }
  return c.json(
    {
      accepted: started.accepted === true,
      status: started.publishStatus ?? 'building',
      subdomain: started.subdomain,
      url: started.url,
      ...(started.environment ? { environment: started.environment } : {}),
    },
    202,
  )
}

export interface PublishRoutesOptions {
  /**
   * Resolve the signed-in user. Only the custom-domain add uses it today (to
   * decide whether the caller is Shogo itself, SHO-721), and only when the
   * hostname is in a Shogo-operated zone. Omitted on machine-only mounts.
   */
  resolveUserId?: (c: Context) => Promise<string | null>
}

/**
 * Create publish routes
 */
export function publishRoutes(opts: PublishRoutesOptions = {}) {
  const router = new Hono()

  /**
   * GET /subdomains/:subdomain/check - Check subdomain availability
   */
  router.get("/subdomains/:subdomain/check", async (c) => {
    try {
      const subdomain = c.req.param("subdomain").toLowerCase()

      const validation = validateSubdomain(subdomain)
      if (!validation.valid) {
        return c.json({ available: false, reason: validation.reason }, 200)
      }

      // Check if already taken by another project
      const existingProject = await prisma.project.findUnique({
        where: { publishedSubdomain: subdomain },
        select: { id: true },
      })

      if (existingProject) {
        return c.json({ available: false, reason: "Subdomain is already in use" }, 200)
      }

      return c.json({ available: true }, 200)
    } catch (error: any) {
      console.error("[Publish] Check subdomain error:", error)
      return c.json({ error: { code: "check_failed", message: error.message } }, 500)
    }
  })

  /**
   * GET /projects/:projectId/publish - Current publish state for the panel.
   * Returns null-ish fields when the project has never been published.
   */
  router.get("/projects/:projectId/publish", async (c) => {
    try {
      const projectId = c.req.param("projectId")
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: {
          workspaceId: true,
          publishedSubdomain: true,
          publishedAt: true,
          accessLevel: true,
          sitePasswordHash: true,
          siteTitle: true,
          siteDescription: true,
          publishStatus: true,
          publishError: true,
          publishStatusAt: true,
          publishedCommitSha: true,
          publishedTag: true,
          publishedAlwaysOn: true,
        } as any,
      }) as (Record<string, any>) | null
      if (!project) {
        return c.json({ error: { code: "project_not_found", message: "Project not found" } }, 404)
      }

      // A publish runs in the API process, so an in-flight status is a lease:
      // past its TTL the pipeline is gone (pod restart) and reporting
      // `building` forever would both spin the panel and block the next
      // publish. Report it as failed and write that back (SHO-542 §1.4).
      const reported = resolveReportedPublishStatus(project)
      if (reported.interrupted) await markPublishInterrupted(projectId)
      const storedError = reported.interrupted ? reported.error : (project.publishError ?? null)
      const { code: publishError, detail: publishErrorDetail } = splitPublishError(storedError)

      // Always-on surface: the slot meter (pooled per workspace) and whether
      // this app can use it at all (server-backed). `serverBacked` is read from
      // the edge KV flag (fast, no pod cold start); in local/unconfigured mode
      // we default it on so the toggle is testable.
      const { getAlwaysOnAllowanceForWorkspace, countAlwaysOnUsed, canPublishSubdomain } = await import("../services/billing.service")
      const { getServerBackedFlag } = await import("../lib/cloudflare-server-backed-kv")
      const [alwaysOnAllowance, alwaysOnUsed, serverBackedFlag, canPublish] = await Promise.all([
        getAlwaysOnAllowanceForWorkspace(project.workspaceId),
        countAlwaysOnUsed(project.workspaceId),
        project.publishedSubdomain
          ? getServerBackedFlag(project.publishedSubdomain)
          : Promise.resolve(null),
        canPublishSubdomain(project.workspaceId),
      ])

      return c.json({
        subdomain: project.publishedSubdomain ?? undefined,
        publishedAt: project.publishedAt ? new Date(project.publishedAt).getTime() : undefined,
        accessLevel: project.accessLevel ?? undefined,
        // Never expose the hash/password; just whether a gate is configured.
        hasPassword: !!project.sitePasswordHash,
        siteTitle: project.siteTitle ?? undefined,
        siteDescription: project.siteDescription ?? undefined,
        publishStatus: reported.status ?? undefined,
        /** The code of the last failure (`null` once a publish succeeds). */
        publishError: publishError ?? undefined,
        /**
         * User-facing text for `publishError`: the failing step's own reason when
         * it recorded one, otherwise the code's sentence.
         */
        publishErrorMessage: publishError
          ? (publishErrorDetail ?? publishFailureMessage(publishError))
          : undefined,
        publishedCommitSha: project.publishedCommitSha ?? undefined,
        publishedTag: project.publishedTag ?? undefined,
        alwaysOn: project.publishedAlwaysOn === true,
        // `Infinity` (enterprise/local) is not valid JSON — send null = unlimited.
        alwaysOnAllowance: Number.isFinite(alwaysOnAllowance) ? alwaysOnAllowance : null,
        alwaysOnUsed,
        serverBacked: serverBackedFlag ?? true,
        // Whether the workspace plan (Pro+) may publish to a new subdomain.
        canPublish,
        // The apex this environment mints `{subdomain}.<domain>` URLs under.
        // Staging is `staging.shogo.one`, production `shogo.one`. Clients must
        // render this instead of hardcoding the apex (SHO-207).
        publishDomain: PUBLISH_DOMAIN,
      }, 200)
    } catch (error: any) {
      console.error("[Publish] Get publish state error:", error)
      return c.json({ error: { code: "get_state_failed", message: error.message } }, 500)
    }
  })

  /**
   * POST /projects/:projectId/publish - Publish a project
   *
   * Validates synchronously (today's 4xx bodies), then hands the build →
   * upload → configure pipeline to a background runner and answers 202
   * (SHO-542). A non-trivial app takes minutes, which is past Cloudflare's
   * ~100 s origin limit — holding the request open turned a successful publish
   * into a 524 in the browser.
   */
  router.post("/projects/:projectId/publish", async (c) => {
    const projectId = c.req.param("projectId")
    let body: PublishProjectOptions
    try {
      const parsed = await c.req.json<unknown>()
      // `null`, an array or a bare string would make every field read
      // undefined and hide the caller's mistake (SHO-559).
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ error: { code: "invalid_body", message: "Request body must be a JSON object" } }, 400)
      }
      body = parsed as PublishProjectOptions
    } catch {
      return c.json({ error: { code: "invalid_body", message: "Invalid JSON body" } }, 400)
    }

    const started = await startPublish(projectId, body)
    return publishStartResponse(c, started)
  })

  /**
   * POST /projects/:projectId/unpublish - Unpublish a project
   */
  router.post("/projects/:projectId/unpublish", async (c) => {
    const result = await unpublishProject(c.req.param("projectId"))
    if (!result.ok) {
      return c.json({ error: { code: result.code, message: result.message } }, result.status as any)
    }
    return c.json({ success: true }, 200)
  })

  /**
   * POST /projects/:projectId/republish - Republish with latest changes
   *
   * The same runner as `/publish`, with the settings the project is already
   * published with (subdomain, access level, title, description) — it no longer
   * carries its own copy of the pipeline (SHO-542 §C). 202 for the same reason.
   */
  router.post("/projects/:projectId/republish", async (c) => {
    const started = await startRepublish(c.req.param("projectId"))
    return publishStartResponse(c, started)
  })


  /**
   * POST /projects/:projectId/publish/push-data - Push the current dev database
   * up to the live, server-backed published app (full snapshot replace). The
   * builder authors data in dev and clicks this to make it appear on
   * {subdomain}.shogo.one. Pass `{ force: true }` to override the schema-drift
   * guard. Returns the backup key so the replace is reversible.
   */
  router.post("/projects/:projectId/publish/push-data", async (c) => {
    try {
      const projectId = c.req.param("projectId")
      let body: { force?: boolean } = {}
      try {
        body = await c.req.json<{ force?: boolean }>()
      } catch {
        // Empty/invalid body is fine — defaults to a non-forced push.
      }

      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { publishedSubdomain: true },
      })
      if (!project) {
        return c.json({ error: { code: "project_not_found", message: "Project not found" } }, 404)
      }
      if (!project.publishedSubdomain) {
        return c.json({ error: { code: "not_published", message: "Project is not published" } }, 400)
      }
      if (!isKubernetes()) {
        return c.json({ error: { code: "unsupported", message: "Pushing dev data is only available for cloud-published apps." } }, 400)
      }

      const subdomain = project.publishedSubdomain

      // Static apps serve from the edge with no runtime DB — nothing to sync.
      const serverBacked = await detectServerBacked(projectId)
      if (!serverBacked) {
        return c.json({ error: { code: "not_server_backed", message: "This published app is static and has no database to sync." } }, 400)
      }

      const result = await pushPublishedData(projectId, subdomain, { force: body.force === true })
      if (!result.ok) {
        return c.json(
          { error: { code: result.code, message: result.message }, schemaMismatch: result.schemaMismatch },
          (result.status ?? 500) as any,
        )
      }
      return c.json({ success: true, bytes: result.bytes, backupKey: result.backupKey, schemaMismatch: result.schemaMismatch }, 200)
    } catch (error: any) {
      console.error("[Publish] Push data error:", error)
      return c.json({ error: { code: "push_data_failed", message: error.message } }, 500)
    }
  })

  /**
   * PATCH /projects/:projectId/publish - Update publish settings
   */
  router.patch("/projects/:projectId/publish", async (c) => {
    try {
      const projectId = c.req.param("projectId")
      const body = await c.req.json<{
        accessLevel?: AccessLevel
        password?: string
        siteTitle?: string
        siteDescription?: string
        alwaysOn?: boolean
      }>()

      if (body.accessLevel !== undefined && !ACCESS_LEVELS.has(body.accessLevel)) {
        return c.json({ error: { code: "invalid_access_level", message: `Unknown access level: ${body.accessLevel}` } }, 400)
      }

      const project = await prisma.project.findUnique({
        where: { id: projectId },
      })
      if (!project) {
        return c.json({ error: { code: "project_not_found", message: "Project not found" } }, 404)
      }

      if (!project.publishedSubdomain) {
        return c.json({ error: { code: "not_published", message: "Project is not published" } }, 400)
      }

      // Build update object
      const updates: Record<string, any> = {}
      if (body.accessLevel !== undefined) updates.accessLevel = body.accessLevel
      if (body.siteTitle !== undefined) updates.siteTitle = body.siteTitle
      if (body.siteDescription !== undefined) updates.siteDescription = body.siteDescription

      // Resolve the password gate when the access level and/or password change.
      // Subdomain can't change via PATCH, so an existing hash stays valid for a
      // password->password update with no new password (e.g. just toggling
      // site title). `syncPassword` defers the KV write until after the DB
      // update succeeds.
      let syncPassword: { subdomain: string; accessLevel: AccessLevel; hash: string | null } | null = null
      if (body.accessLevel !== undefined || body.password !== undefined) {
        const effectiveAccessLevel = (body.accessLevel ?? (project.accessLevel as AccessLevel)) as AccessLevel
        const resolved = resolveSitePasswordHash({
          accessLevel: effectiveAccessLevel,
          password: body.password,
          subdomain: project.publishedSubdomain,
          existingHash: (project as any).sitePasswordHash ?? null,
          existingSubdomain: project.publishedSubdomain,
        })
        if (!resolved.ok) {
          return c.json({ error: { code: resolved.code, message: resolved.message } }, 400)
        }
        updates.sitePasswordHash = resolved.hash
        syncPassword = { subdomain: project.publishedSubdomain, accessLevel: effectiveAccessLevel, hash: resolved.hash }
      }

      // Always-on toggle: entitlement-gated for both static and server-backed
      // apps. Enforce the workspace slot cap on enable, then flip the live
      // Knative service's min-scale in place (no rebuild).
      if (body.alwaysOn !== undefined) {
        const wantOn = body.alwaysOn === true
        if (wantOn) {
          const { canEnableAlwaysOn } = await import("../services/billing.service")
          const gate = await canEnableAlwaysOn(project.workspaceId, projectId)
          if (!gate.allowed) {
            const code = gate.planAllows ? "slot_exhausted" : "plan_not_allowed"
            const message = gate.planAllows
              ? `You're using all ${gate.allowance} always-on apps on your plan. Upgrade or add a seat to add more.`
              : "Always on is available on the Business plan. Upgrade to enable it."
            return c.json(
              { error: { code, message, allowance: gate.allowance, used: gate.used } },
              402,
            )
          }
        }

        updates.publishedAlwaysOn = wantOn
        const { setProductionAlwaysOn } = await import("../services/published-environments.service")
        await setProductionAlwaysOn(projectId, wantOn)

        // Apply to the live runtime via the owning substrate (Knative min-scale,
        // or the metal published VM's always-on pin). Best-effort: the DB flag is
        // the source of truth and the next (re)publish reconciles regardless.
        if (isKubernetes() && project.publishedSubdomain) {
          try {
            const { getPublishSubstrate } = await import("../lib/substrate/router")
            const substrate = await getPublishSubstrate(projectId)
            await substrate.setPublishedAlwaysOn(projectId, project.publishedSubdomain, wantOn)
          } catch (err: any) {
            console.warn(
              `[Publish] setPublishedAlwaysOn failed for ${projectId} (flag persisted, will reconcile on republish):`,
              err?.message ?? err,
            )
          }
        }
      }

      let updatedProject = project
      if (Object.keys(updates).length > 0) {
        updatedProject = await prisma.project.update({
          where: { id: projectId },
          data: updates,
        })
      }

      // Reflect the (possibly changed) password gate to the edge after the DB
      // write succeeds.
      if (syncPassword) {
        await syncSitePasswordKv(syncPassword.subdomain, syncPassword.accessLevel, syncPassword.hash)
      }

      return c.json(
        {
          url: `https://${project.publishedSubdomain}.${PUBLISH_DOMAIN}`,
          subdomain: project.publishedSubdomain,
          publishedAt: project.publishedAt?.getTime(),
          accessLevel: updatedProject.accessLevel,
          hasPassword: !!(updatedProject as any).sitePasswordHash,
          siteTitle: updatedProject.siteTitle,
          siteDescription: updatedProject.siteDescription,
          alwaysOn: (updatedProject as any).publishedAlwaysOn === true,
        },
        200
      )
    } catch (error: any) {
      console.error("[Publish] Update publish settings error:", error)
      return c.json({ error: { code: "update_failed", message: error.message } }, 500)
    }
  })

  // ───────────────────────────────────────────────────────────────────────
  // Custom domains (Cloudflare for SaaS — bring-your-own domain)
  // ───────────────────────────────────────────────────────────────────────

  /**
   * GET /projects/:projectId/domains - List a project's custom domains.
   * `enabled` reflects whether Cloudflare for SaaS is configured on this
   * deployment; `fallbackOrigin` is the CNAME target shown to the user.
   */
  router.get("/projects/:projectId/domains", async (c) => {
    const result = await listCustomDomains(c.req.param("projectId"))
    return c.json(result.body, result.status as any)
  })

  /**
   * POST /projects/:projectId/domains - Attach a custom domain. Registers a
   * Cloudflare custom hostname and returns the DNS records the user must add.
   *
   * For a bare apex (`acme.com`) or its `www` (`www.acme.com`) we also
   * register the companion so the user gets both halves of the pair in one
   * step, linked by a shared `groupId`, with the `www` variant marked
   * primary (canonical). The other variant 308-redirects to it at the edge.
   * Deeper subdomains (`app.acme.com`) are added standalone. Returns the
   * full group: `{ domains: CustomDomain[] }`.
   */
  router.post("/projects/:projectId/domains", async (c) => {
    let body: { hostname?: string }
    try {
      body = await c.req.json<{ hostname?: string }>()
    } catch {
      return c.json({ error: { code: "invalid_body", message: "Invalid JSON body" } }, 400)
    }
    const resolveUserId = opts.resolveUserId
    const result = await addCustomDomain(c.req.param("projectId"), body?.hostname ?? "", {
      resolveActorUserId: resolveUserId ? () => resolveUserId(c) : undefined,
    })
    return c.json(result.body, result.status as any)
  })

  /**
   * POST /projects/:projectId/domains/:domainId/verify - Re-poll Cloudflare
   * for the whole apex/www group's validation/SSL status, persist it, and
   * (once active) write the Worker KV `hostname -> {subdomain, canonical}`
   * map so the domain serves + redirects. Returns `{ domains: [...] }` for
   * every row in the group so the UI updates both halves at once.
   */
  router.post("/projects/:projectId/domains/:domainId/verify", async (c) => {
    const result = await verifyCustomDomain(c.req.param("projectId"), c.req.param("domainId"))
    return c.json(result.body, result.status as any)
  })

  /**
   * POST /projects/:projectId/domains/:domainId/retrigger - Manually re-kick
   * Cloudflare DV validation / certificate issuance for a domain that's past
   * the stall threshold (default 30m) with correct DNS. This is the "taking
   * longer than usual" escape hatch (e.g. a slow CA like SSL.com wedged in
   * `processing`) — it re-triggers WITHOUT regenerating tokens, so the user
   * never touches DNS again.
   *
   * Gated server-side (mirrors the panel's button state): refreshes the
   * group first for a fresh status + DNS verdict, then requires enabled, not
   * already active, DNS verified `ok`, age >= stall threshold, and outside
   * the manual cooldown. Returns 409 (`already_active`/`dns_not_ready`/
   * `too_early`), 429 (`cooldown`), or 502 (`cloudflare_error`). On success
   * re-triggers every non-active group member, bumps the counters, and
   * returns the updated group.
   */
  router.post("/projects/:projectId/domains/:domainId/retrigger", async (c) => {
    const result = await retriggerCustomDomain(c.req.param("projectId"), c.req.param("domainId"))
    return c.json(result.body, result.status as any)
  })

  /**
   * PATCH /projects/:projectId/domains/:domainId/primary - Make this row the
   * canonical (primary) hostname for its apex/www group; the other variant
   * 308-redirects to it. Re-syncs the group's KV entries so the redirect
   * direction flips immediately. Returns the updated group.
   */
  router.patch("/projects/:projectId/domains/:domainId/primary", async (c) => {
    const result = await setPrimaryCustomDomain(c.req.param("projectId"), c.req.param("domainId"))
    return c.json(result.body, result.status as any)
  })

  /**
   * DELETE /projects/:projectId/domains/:domainId - Detach a custom domain
   * (and its apex/www companion if grouped): remove the Cloudflare custom
   * hostname(s) (+ managed cert), the KV mapping(s), and the DB row(s).
   * Returns `{ success, removedIds }`.
   */
  router.delete("/projects/:projectId/domains/:domainId", async (c) => {
    const result = await deleteCustomDomain(c.req.param("projectId"), c.req.param("domainId"))
    return c.json(result.body, result.status as any)
  })

  // ===========================================================================
  // Published environments / Deployment tab (SHO-308 §4, §8, §9)
  //
  // One surface for the dashboard and the agent's `publish ops_action`, so the
  // two can never disagree. Every route goes through published-ops.service.ts.
  // ===========================================================================

  router.get("/projects/:projectId/published/environments", async (c) => {
    try {
      const projectId = c.req.param("projectId")
      const [statuses, caps] = await Promise.all([
        import("../services/published-ops.service").then((m) => m.listEnvironmentStatuses(projectId)),
        import("../services/published-environments.service").then((m) => m.getProjectPublishedCaps(projectId)),
      ])
      return c.json({ environments: statuses, caps }, 200)
    } catch (error: any) {
      console.error("[Publish] List environments error:", error)
      return c.json({ error: { code: "list_environments_failed", message: error.message } }, 500)
    }
  })

  router.post("/projects/:projectId/published/environments", async (c) => {
    try {
      const projectId = c.req.param("projectId")
      const body = await c.req.json<{ name?: string }>().catch(() => ({}) as any)
      const name = body?.name === "staging" ? "staging" : body?.name === "production" ? "production" : null
      if (!name) return c.json({ error: { code: "invalid_environment", message: "name must be production or staging" } }, 400)
      const { createEnvironment } = await import("../services/published-ops.service")
      const res = await createEnvironment(projectId, name)
      if (!res.ok) return c.json({ error: { code: res.code, message: res.message, ...res.details } }, res.status as any)
      return c.json({ environment: res.value }, 201)
    } catch (error: any) {
      console.error("[Publish] Create environment error:", error)
      return c.json({ error: { code: "create_environment_failed", message: error.message } }, 500)
    }
  })

  router.delete("/projects/:projectId/published/environments/:name", async (c) => {
    try {
      const projectId = c.req.param("projectId")
      const name = c.req.param("name")
      if (name !== "production" && name !== "staging") {
        return c.json({ error: { code: "invalid_environment", message: "name must be production or staging" } }, 400)
      }
      const { deleteEnvironment } = await import("../services/published-ops.service")
      const res = await deleteEnvironment(projectId, name)
      if (!res.ok) return c.json({ error: { code: res.code, message: res.message, ...res.details } }, res.status as any)
      return c.json(res.value, 200)
    } catch (error: any) {
      console.error("[Publish] Delete environment error:", error)
      return c.json({ error: { code: "delete_environment_failed", message: error.message } }, 500)
    }
  })

  const envName = (raw: string | undefined) => (raw === "staging" ? "staging" : "production")

  router.get("/projects/:projectId/published/environments/:name/status", async (c) => {
    try {
      const { getEnvironmentStatus } = await import("../services/published-ops.service")
      const res = await getEnvironmentStatus(c.req.param("projectId"), envName(c.req.param("name")))
      if (!res.ok) return c.json({ error: { code: res.code, message: res.message, ...res.details } }, res.status as any)
      return c.json(res.value, 200)
    } catch (error: any) {
      console.error("[Publish] Environment status error:", error)
      return c.json({ error: { code: "status_failed", message: error.message } }, 500)
    }
  })

  router.get("/projects/:projectId/published/environments/:name/metrics", async (c) => {
    try {
      const since = c.req.query("since")
      const sinceMs = since && Number.isFinite(Number(since)) ? Number(since) : undefined
      const { getEnvironmentMetrics } = await import("../services/published-ops.service")
      const res = await getEnvironmentMetrics(c.req.param("projectId"), envName(c.req.param("name")), { sinceMs })
      if (!res.ok) return c.json({ error: { code: res.code, message: res.message, ...res.details } }, res.status as any)
      return c.json(res.value, 200)
    } catch (error: any) {
      console.error("[Publish] Environment metrics error:", error)
      return c.json({ error: { code: "metrics_failed", message: error.message } }, 500)
    }
  })

  router.get("/projects/:projectId/published/environments/:name/logs", async (c) => {
    try {
      const { getEnvironmentLogs } = await import("../services/published-ops.service")
      const tail = Number(c.req.query("tail"))
      const res = await getEnvironmentLogs(c.req.param("projectId"), envName(c.req.param("name")), {
        podName: c.req.query("pod") || undefined,
        tailLines: Number.isFinite(tail) ? tail : undefined,
      })
      if (!res.ok) return c.json({ error: { code: res.code, message: res.message, ...res.details } }, res.status as any)
      return c.json(res.value, 200)
    } catch (error: any) {
      console.error("[Publish] Environment logs error:", error)
      return c.json({ error: { code: "logs_failed", message: error.message } }, 500)
    }
  })

  router.post("/projects/:projectId/published/environments/:name/scale", async (c) => {
    try {
      const body = await c.req.json<any>().catch(() => ({}) as any)
      const { scaleEnvironment } = await import("../services/published-ops.service")
      const res = await scaleEnvironment(c.req.param("projectId"), envName(c.req.param("name")), {
        minReplicas: body?.minReplicas ?? body?.min_replicas,
        maxReplicas: body?.maxReplicas ?? body?.max_replicas,
        size: body?.size,
      })
      if (!res.ok) return c.json({ error: { code: res.code, message: res.message, ...res.details } }, res.status as any)
      return c.json(res.value, 200)
    } catch (error: any) {
      console.error("[Publish] Environment scale error:", error)
      return c.json({ error: { code: "scale_failed", message: error.message } }, 500)
    }
  })

  router.post("/projects/:projectId/published/environments/:name/rollback", async (c) => {
    try {
      const body = await c.req.json<any>().catch(() => ({}) as any)
      const { rollbackEnvironment } = await import("../services/published-ops.service")
      const res = await rollbackEnvironment(
        c.req.param("projectId"),
        envName(c.req.param("name")),
        body?.deploymentId ?? body?.deployment_id,
      )
      if (!res.ok) return c.json({ error: { code: res.code, message: res.message, ...res.details } }, res.status as any)
      return c.json(res.value, 200)
    } catch (error: any) {
      console.error("[Publish] Environment rollback error:", error)
      return c.json({ error: { code: "rollback_failed", message: error.message } }, 500)
    }
  })

  router.post("/projects/:projectId/published/environments/:name/redeploy", async (c) => {
    try {
      const { redeployEnvironment } = await import("../services/published-ops.service")
      const res = await redeployEnvironment(c.req.param("projectId"), envName(c.req.param("name")))
      if (!res.ok) return c.json({ error: { code: res.code, message: res.message, ...res.details } }, res.status as any)
      return c.json(res.value, 200)
    } catch (error: any) {
      console.error("[Publish] Environment redeploy error:", error)
      return c.json({ error: { code: "redeploy_failed", message: error.message } }, 500)
    }
  })

  router.post("/projects/:projectId/published/promote", async (c) => {
    try {
      const { promoteStagingToProduction } = await import("../services/published-ops.service")
      const res = await promoteStagingToProduction(c.req.param("projectId"))
      if (!res.ok) return c.json({ error: { code: res.code, message: res.message, ...res.details } }, res.status as any)
      return c.json(res.value, 200)
    } catch (error: any) {
      console.error("[Publish] Promote error:", error)
      return c.json({ error: { code: "promote_failed", message: error.message } }, 500)
    }
  })

  return router
}

/**
 * Capture a thumbnail by calling the thumbnail capture endpoint internally.
 */
async function captureThumbnail(projectId: string, url: string): Promise<void> {
  try {
    const port = process.env.API_PORT || '8002'
    await fetch(`http://localhost:${port}/api/projects/${projectId}/thumbnail/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    })
  } catch (err: any) {
    console.warn(`[Thumbnail] Capture failed for ${projectId}:`, err.message)
  }
}

export default publishRoutes

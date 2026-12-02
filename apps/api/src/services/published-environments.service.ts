// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Published environments (SHO-308 §8).
 *
 * A published app runs on Knative in one or more environments:
 *   - `production` — the live site at `{subdomain}.{domain}`
 *   - `staging`    — optional, at `{subdomain}--staging.{domain}`, so a user or
 *                    the agent can load-test and debug before promoting
 *
 * Dev/editing stays on metal and is not modelled here. Scale settings live on
 * the environment (not on Project), and every scale request is clamped to the
 * workspace plan's caps (config/usage-plans.ts).
 */

import { prisma } from '../lib/prisma'
import {
  DEFAULT_PUBLISHED_SCALE,
  normalizePublishedSize,
  publishedLocalStateReason,
  publishedSubdomainForEnv,
  validatePublishedScale,
  type PublishedEnvironmentName,
  type PublishedScaleSettings,
} from '../lib/published-scale'
import { getPublishedPlanCaps, type PublishedPlanCaps } from '../config/usage-plans'

export interface PublishedEnvironmentRow {
  id: string
  projectId: string
  name: string
  subdomain: string
  minReplicas: number
  maxReplicas: number
  size: string
  dbProvider: string | null
  dbName: string | null
  /** What a successful publish left out (a Postgres seed's orphan report). */
  publishNotice: string | null
  currentDeploymentId: string | null
  /** Start of the current unpaid stretch; null unless the wallet refused. */
  walletRefusedAt?: Date | string | null
  /** When the edge started serving the "paused, billing" page. */
  walletPausedAt?: Date | string | null
  /** The scale to restore once the wallet can pay again. */
  preRefusalMinReplicas?: number | null
  preRefusalMaxReplicas?: number | null
  /** Set once uploads are served from the shared bucket rather than a pod dir. */
  uploadsShared?: boolean
}

export type PublishedOpsError = {
  ok: false
  code: string
  message: string
  status: number
  details?: Record<string, unknown>
}

export type PublishedOpsOk<T> = { ok: true; value: T }

function fail(code: string, message: string, status = 400, details?: Record<string, unknown>): PublishedOpsError {
  return { ok: false, code, message, status, details }
}

/**
 * How long a refused-wallet site keeps serving before the edge replaces it with
 * the "paused, billing" page (SHO-670). Measured from the start of the unpaid
 * stretch (`walletRefusedAt`), not from the moment the refusal was noticed, so a
 * site that has been unpaid for a week pauses on the first tick after deploy.
 */
export const PUBLISHED_REFUSED_GRACE_MS = 7 * 24 * 60 * 60 * 1000

/** Replicas while the wallet is refused: no warm pod, one pod cold-starting on traffic. */
const REFUSED_MIN_REPLICAS = 0
const REFUSED_MAX_REPLICAS = 1

function timeOf(value: Date | string | null | undefined): number | null {
  if (!value) return null
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime()
  return Number.isFinite(ms) ? ms : null
}

/**
 * A refused site still answers traffic (cold) until the grace period ends.
 * `walletRefusedAt` is the only marker callers need to branch on.
 */
export function isWalletRefused(env: Pick<PublishedEnvironmentRow, 'walletRefusedAt'>): boolean {
  return timeOf(env.walletRefusedAt) !== null
}

/** The workspace plan caps that apply to a project's published environments. */
export async function getProjectPublishedCaps(projectId: string): Promise<PublishedPlanCaps> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { workspaceId: true },
  })
  if (!project?.workspaceId) return getPublishedPlanCaps('free')
  // Resolved lazily so importing this module never pulls billing.service's
  // export list into a request path that doesn't need it (and so a route test
  // that stubs billing still works).
  try {
    const { getEffectivePlanId } = await import('./billing.service')
    const plan = await getEffectivePlanId(project.workspaceId, new Date())
    return getPublishedPlanCaps(plan)
  } catch (err: any) {
    console.warn('[published-environments] could not resolve plan, defaulting to free caps:', err?.message ?? err)
    return getPublishedPlanCaps('free')
  }
}

export async function listEnvironments(projectId: string): Promise<PublishedEnvironmentRow[]> {
  const rows = await prisma.publishedEnvironment.findMany({
    where: { projectId },
    orderBy: { name: 'asc' },
  })
  return rows as PublishedEnvironmentRow[]
}

export async function getEnvironment(
  projectId: string,
  name: PublishedEnvironmentName,
): Promise<PublishedEnvironmentRow | null> {
  const row = await prisma.publishedEnvironment.findUnique({
    where: { projectId_name: { projectId, name } },
  })
  return (row as PublishedEnvironmentRow | null) ?? null
}

/**
 * A site that is not refused must not be sitting behind a `paused:<subdomain>`
 * marker. Teardown clears it, but a subdomain can be reused after an env row was
 * deleted, and a marker whose KV write raced a restore can outlive the state, so
 * every publish also asserts "not paused" (SHO-670 QA D2). A refused row keeps
 * its marker: the bill job owns that state.
 */
async function clearStalePausedMarker(row: PublishedEnvironmentRow): Promise<void> {
  if (isWalletRefused(row) || row.walletPausedAt != null) return
  try {
    const { clearPublishedPaused } = await import('../lib/cloudflare-server-backed-kv')
    await clearPublishedPaused(row.subdomain)
  } catch (err: any) {
    // Best-effort, like every other edge-KV write here.
    console.warn('[published-environments] could not clear a stale paused marker:', err?.message ?? err)
  }
}

/**
 * Ensure the `production` environment row exists for a project. Called on every
 * publish so a project published before this model existed (or one whose
 * backfill migration hasn't run) still gets a row. Idempotent.
 */

export async function ensureProductionEnvironment(
  projectId: string,
  subdomain: string,
  opts?: { alwaysOn?: boolean },
): Promise<PublishedEnvironmentRow> {
  const existing = await getEnvironment(projectId, 'production')
  if (existing) {
    // The row's minReplicas is what the substrate applies, so an always-on
    // project must never publish from a row that still allows scale-to-zero.
    // A refused site is the exception: its warm pod is stored as the intent to
    // restore, so a republish cannot re-add it (SHO-670).
    const raiseMin = opts?.alwaysOn === true && existing.minReplicas < 1
    const data: {
      subdomain?: string
      minReplicas?: number
      preRefusalMinReplicas?: number
      preRefusalMaxReplicas?: number
    } = {}
    if (existing.subdomain !== subdomain) data.subdomain = subdomain
    if (raiseMin && isWalletRefused(existing)) {
      data.preRefusalMinReplicas = 1
      data.preRefusalMaxReplicas = Math.max(existing.preRefusalMaxReplicas ?? existing.maxReplicas, 1)
    } else if (raiseMin) {
      data.minReplicas = 1
    }
    const row =
      Object.keys(data).length === 0
        ? existing
        : ((await prisma.publishedEnvironment.update({ where: { id: existing.id }, data })) as PublishedEnvironmentRow)
    await clearStalePausedMarker(row)
    return row
  }
  const created = (await prisma.publishedEnvironment.create({
    data: {
      projectId,
      name: 'production',
      subdomain,
      minReplicas: opts?.alwaysOn ? 1 : DEFAULT_PUBLISHED_SCALE.minReplicas,
      maxReplicas: DEFAULT_PUBLISHED_SCALE.maxReplicas,
      size: DEFAULT_PUBLISHED_SCALE.size,
    },
  })) as PublishedEnvironmentRow
  // A fresh row for a subdomain an earlier (torn-down or deleted) site left
  // paused: this site's wallet has never been refused, so it serves now.
  await clearStalePausedMarker(created)
  return created
}

/**
 * Persist the always-on toggle on the production row, which every later
 * publish and reconcile applies to the ksvc: on keeps at least one replica,
 * off allows scale-to-zero. No-op when the project has no production row.
 */
export async function setProductionAlwaysOn(projectId: string, alwaysOn: boolean): Promise<void> {
  const existing = await getEnvironment(projectId, 'production')
  if (!existing) return
  const minReplicas = alwaysOn ? Math.max(existing.minReplicas, 1) : 0
  // A refused site keeps its warm pod as the intent to restore, not as a scale
  // that runs now (SHO-670).
  if (isWalletRefused(existing)) {
    if (existing.preRefusalMinReplicas === minReplicas) return
    await prisma.publishedEnvironment.update({
      where: { id: existing.id },
      data: {
        preRefusalMinReplicas: minReplicas,
        preRefusalMaxReplicas: Math.max(
          existing.preRefusalMaxReplicas ?? existing.maxReplicas,
          minReplicas,
        ),
      },
    })
    return
  }
  if (minReplicas === existing.minReplicas) return
  await prisma.publishedEnvironment.update({
    where: { id: existing.id },
    data: { minReplicas, maxReplicas: Math.max(existing.maxReplicas, minReplicas) },
  })
}

export function scaleSettingsOf(env: PublishedEnvironmentRow): PublishedScaleSettings {
  return {
    minReplicas: env.minReplicas,
    maxReplicas: env.maxReplicas,
    size: normalizePublishedSize(env.size),
  }
}

/**
 * Apply a scale change to an environment, clamped to the plan caps.
 *
 * Returns `plan_limit` (with the cap and plan) when the request exceeds what the
 * plan allows, so the API, the dashboard and `ops_action` all report the same
 * thing. The caller is responsible for pushing the new settings to Knative.
 */
export async function setEnvironmentScale(
  projectId: string,
  name: PublishedEnvironmentName,
  requested: { minReplicas?: unknown; maxReplicas?: unknown; size?: unknown },
): Promise<PublishedOpsOk<{ environment: PublishedEnvironmentRow; settings: PublishedScaleSettings }> | PublishedOpsError> {
  const env = await getEnvironment(projectId, name)
  if (!env) return fail('environment_not_found', `No ${name} environment for this project`, 404)

  const current = scaleSettingsOf(env)
  // A refused site's stored scale is the clamp (0/1), not what the owner asked
  // for, so a partial change is merged onto the remembered scale instead.
  const baseline = isWalletRefused(env)
    ? {
        minReplicas: env.preRefusalMinReplicas ?? current.minReplicas,
        maxReplicas: env.preRefusalMaxReplicas ?? current.maxReplicas,
        size: current.size,
      }
    : current
  const validated = validatePublishedScale({
    minReplicas: requested.minReplicas ?? baseline.minReplicas,
    maxReplicas: requested.maxReplicas ?? baseline.maxReplicas,
    size: requested.size ?? baseline.size,
  })
  if (!validated.ok) return fail(validated.code, validated.message, 400)

  const caps = await getProjectPublishedCaps(projectId)
  if (caps.maxReplicas !== null && validated.settings.maxReplicas > caps.maxReplicas) {
    return fail(
      'plan_limit',
      `Your ${caps.plan} plan allows at most ${caps.maxReplicas} replica(s) per environment.`,
      402,
      { cap: caps.maxReplicas, plan: caps.plan, field: 'maxReplicas' },
    )
  }
  if (!caps.sizes.includes(validated.settings.size)) {
    return fail(
      'plan_limit',
      `Your ${caps.plan} plan does not include the "${validated.settings.size}" size.`,
      402,
      { cap: caps.sizes, plan: caps.plan, field: 'size' },
    )
  }

  // AC 6: a second replica only makes sense once every replica reads the same
  // data. Until the app is on Postgres with object-backed uploads, Knative's
  // per-pod emptyDir means two replicas would serve two different SQLite files.
  if (validated.settings.maxReplicas > 1) {
    const localState = publishedLocalStateReason(env)
    if (localState) {
      return fail('local_state_in_use', localState, 409, {
        field: 'maxReplicas',
        dbProvider: env.dbProvider,
        dbName: env.dbName,
      })
    }
  }

  const updated = await prisma.publishedEnvironment.update({
    where: { id: env.id },
    data: isWalletRefused(env)
      ? {
          // The wallet refused this site, so the replicas it asks for are an
          // intent, not a scale: remember them for the restore and stay at the
          // clamp, so a refused site cannot add its warm pod back (SHO-670).
          // `size` is applied now — it does not start a replica.
          size: validated.settings.size,
          preRefusalMinReplicas: validated.settings.minReplicas,
          preRefusalMaxReplicas: validated.settings.maxReplicas,
        }
      : {
          minReplicas: validated.settings.minReplicas,
          maxReplicas: validated.settings.maxReplicas,
          size: validated.settings.size,
        },
  })
  return { ok: true, value: { environment: updated as PublishedEnvironmentRow, settings: scaleSettingsOf(updated as PublishedEnvironmentRow) } }
}

/**
 * Create the optional `staging` environment. Gated on the plan (pro+), and it
 * gets its own subdomain, database, uploads prefix and scale settings.
 */
export async function createStagingEnvironment(
  projectId: string,
): Promise<PublishedOpsOk<PublishedEnvironmentRow> | PublishedOpsError> {
  const production = await getEnvironment(projectId, 'production')
  if (!production) {
    return fail('not_published', 'Publish the app before creating a staging environment', 409)
  }
  const existing = await getEnvironment(projectId, 'staging')
  if (existing) return { ok: true, value: existing }

  const caps = await getProjectPublishedCaps(projectId)
  if (!caps.staging) {
    return fail(
      'plan_limit',
      `Staging environments require the Business plan or higher (your plan: ${caps.plan}).`,
      402,
      { plan: caps.plan, field: 'staging' },
    )
  }

  const base = production.subdomain.replace(/--staging$/, '')
  const created = await prisma.publishedEnvironment.create({
    data: {
      projectId,
      name: 'staging',
      subdomain: publishedSubdomainForEnv(base, 'staging'),
      minReplicas: 0,
      maxReplicas: Math.min(production.maxReplicas, caps.maxReplicas ?? production.maxReplicas),
      size: production.size,
    },
  })
  return { ok: true, value: created as PublishedEnvironmentRow }
}

/**
 * Delete an environment's row. The caller tears down the ksvc, DomainMapping,
 * KV flag, database and upload prefix first — this only removes the record.
 * Production can't be deleted this way (unpublish handles that).
 */
export async function deleteEnvironmentRow(
  projectId: string,
  name: PublishedEnvironmentName,
): Promise<PublishedOpsOk<{ deleted: boolean }> | PublishedOpsError> {
  if (name === 'production') {
    return fail('cannot_delete_production', 'Unpublish the app to remove production', 409)
  }
  const env = await getEnvironment(projectId, name)
  if (!env) return { ok: true, value: { deleted: false } }
  await prisma.publishedEnvironment.delete({ where: { id: env.id } })
  return { ok: true, value: { deleted: true } }
}

/**
 * Out-of-funds clamp (SHO-308 §9, state machine by SHO-670).
 *
 * `consumeUsage` reports the wallet is exhausted → the environment stops
 * keeping a warm pod (`min 0`, both environments). Production still answers
 * traffic; it cold-starts. The first refusal also records when the unpaid
 * stretch began (`refusedSince`, the oldest unbilled minute) and the scale to
 * restore later, and once a stretch outlives `PUBLISHED_REFUSED_GRACE_MS` the
 * environment is marked paused so the caller can put the edge page up.
 *
 * Returns every environment this call wrote, so the caller can push the scale
 * to Knative and (for `paused`) write the edge marker.
 */
export interface ExhaustedWalletChange {
  environment: PublishedEnvironmentRow
  settings: PublishedScaleSettings
  /**
   * The subdomain should be serving the paused page: true on the tick the grace
   * period runs out, and on every later tick until the wallet pays. The caller
   * re-asserts the edge marker each time, so a KV write that failed (or a key
   * deleted out from under us) heals on the next hourly bill instead of
   * leaving the site serving for free forever.
   */
  paused: boolean
  /** The row was rewritten (first refusal or the pause transition) → push the scale. */
  scaleDirty: boolean
}

export async function clampEnvironmentsForExhaustedWallet(
  projectId: string,
  opts: { refusedSince?: Date | null; now?: Date } = {},
): Promise<ExhaustedWalletChange[]> {
  const now = opts.now ?? new Date()
  const envs = await listEnvironments(projectId)
  const changed: ExhaustedWalletChange[] = []
  for (const env of envs) {
    const firstRefusal = !isWalletRefused(env)
    const refusedAt = firstRefusal ? (opts.refusedSince ?? now) : new Date(timeOf(env.walletRefusedAt)!)
    const pauseDue =
      env.walletPausedAt == null &&
      now.getTime() - refusedAt.getTime() >= PUBLISHED_REFUSED_GRACE_MS
    const alreadyRefusedScale =
      env.minReplicas === REFUSED_MIN_REPLICAS && env.maxReplicas <= REFUSED_MAX_REPLICAS
    const alreadyPaused = env.walletPausedAt != null
    const writeRow = firstRefusal || !alreadyRefusedScale || pauseDue
    // Already clamped and not yet due: nothing to write, nothing to push. An
    // already-paused site still comes back here every tick so its marker is
    // re-asserted (SHO-670 QA D1).
    if (!writeRow && !alreadyPaused) continue
    if (!writeRow) {
      changed.push({
        environment: env,
        settings: scaleSettingsOf(env),
        paused: true,
        scaleDirty: false,
      })
      continue
    }
    const updated = await prisma.publishedEnvironment.update({
      where: { id: env.id },
      data: {
        ...(firstRefusal
          ? {
              // What the site ran before we cut it off, never what the clamp
              // itself left behind: a second refusal must not overwrite it.
              preRefusalMinReplicas: env.minReplicas,
              preRefusalMaxReplicas: Math.max(env.maxReplicas, REFUSED_MAX_REPLICAS),
              walletRefusedAt: refusedAt,
            }
          : {}),
        ...(pauseDue ? { walletPausedAt: now } : {}),
        minReplicas: REFUSED_MIN_REPLICAS,
        maxReplicas: REFUSED_MAX_REPLICAS,
      },
    })
    changed.push({
      environment: updated as PublishedEnvironmentRow,
      settings: scaleSettingsOf(updated as PublishedEnvironmentRow),
      paused: pauseDue || alreadyPaused,
      scaleDirty: true,
    })
  }
  return changed
}

export interface WalletRestoredChange {
  environment: PublishedEnvironmentRow
  settings: PublishedScaleSettings
  /** The site was on the paused page and has to be served again. */
  wasPaused: boolean
}

/**
 * The wallet paid (SHO-670): put back the scale the site ran before the
 * refusal — capped by the plan's current caps, which may have shrunk while it
 * was unpaid — and clear the whole refusal state. A site that was paused serves
 * its app again with no action from the owner.
 */
export async function restoreEnvironmentsAfterWalletPaid(
  projectId: string,
): Promise<WalletRestoredChange[]> {
  const envs = await listEnvironments(projectId)
  const refused = envs.filter(isWalletRefused)
  if (refused.length === 0) return []
  const caps = await getProjectPublishedCaps(projectId)
  const restored: WalletRestoredChange[] = []
  for (const env of refused) {
    const wasPaused = env.walletPausedAt != null
    let maxReplicas = Math.max(REFUSED_MAX_REPLICAS, env.preRefusalMaxReplicas ?? env.maxReplicas)
    if (caps.maxReplicas !== null) maxReplicas = Math.min(maxReplicas, caps.maxReplicas)
    maxReplicas = Math.max(REFUSED_MAX_REPLICAS, maxReplicas)
    const minReplicas = Math.min(Math.max(0, env.preRefusalMinReplicas ?? 0), maxReplicas)
    const updated = await prisma.publishedEnvironment.update({
      where: { id: env.id },
      data: {
        minReplicas,
        maxReplicas,
        walletRefusedAt: null,
        walletPausedAt: null,
        preRefusalMinReplicas: null,
        preRefusalMaxReplicas: null,
      },
    })
    restored.push({
      environment: updated as PublishedEnvironmentRow,
      settings: scaleSettingsOf(updated as PublishedEnvironmentRow),
      wasPaused,
    })
  }
  return restored
}

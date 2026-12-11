// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Local Heartbeat Scheduler
 *
 * Simplified version of HeartbeatScheduler for local development.
 * Extends BaseHeartbeatScheduler for shared lifecycle, circuit breaker,
 * jitter, and batch processing logic. Key differences:
 *
 *  - No subscription JOIN (local mode treats all workspaces as paid)
 *  - No FOR UPDATE SKIP LOCKED (single API process, no contention)
 *  - Resolves runtime URLs via RuntimeManager instead of Knative
 */

import { BaseHeartbeatScheduler, type DueAgent } from './base-heartbeat-scheduler'
import { heartbeatPlacementWhere } from './job-placement'

const POLL_INTERVAL_MS = parseInt(process.env.HEARTBEAT_POLL_INTERVAL_MS || '15000', 10)
const BATCH_SIZE = parseInt(process.env.HEARTBEAT_BATCH_SIZE || '5', 10)
const TRIGGER_TIMEOUT_MS = parseInt(process.env.HEARTBEAT_TRIGGER_TIMEOUT_MS || '15000', 10)

export interface IRuntimeStatusProvider {
  status(projectId: string): { agentPort?: number } | null
  start(projectId: string, opts?: { background?: boolean }): Promise<{ agentPort?: number }>
}

export class LocalHeartbeatScheduler extends BaseHeartbeatScheduler {
  private runtimeProvider: IRuntimeStatusProvider | null = null

  constructor() {
    super({
      pollIntervalMs: POLL_INTERVAL_MS,
      batchSize: BATCH_SIZE,
      triggerTimeoutMs: TRIGGER_TIMEOUT_MS,
      logPrefix: 'LocalHeartbeat',
    })
  }

  async start(runtimeProvider?: IRuntimeStatusProvider): Promise<void> {
    if (runtimeProvider) this.runtimeProvider = runtimeProvider
    return super.start()
  }

  protected async fetchDueAgents(): Promise<DueAgent[]> {
    const { prisma } = await import('./prisma')

    try {
      const rows = await prisma.agentConfig.findMany({
        where: {
          heartbeatEnabled: true,
          AND: [
            { OR: [{ nextHeartbeatAt: null }, { nextHeartbeatAt: { lte: new Date() } }] },
            // A job runs where it was requested (SHO-285 Update 2): this desktop
            // fires the heartbeats pinned to it, plus the unpinned ones of
            // workspaces that are not the account's Personal (a local-only
            // workspace on an unpaired desktop still runs its own).
            heartbeatPlacementWhere(),
          ],
        },
        select: {
          id: true,
          projectId: true,
          heartbeatInterval: true,
          nextHeartbeatAt: true,
          quietHoursStart: true,
          quietHoursEnd: true,
          quietHoursTimezone: true,
        },
        orderBy: { nextHeartbeatAt: 'asc' },
        take: BATCH_SIZE,
      })
      return rows.map(({ nextHeartbeatAt, ...row }: any) => ({
        ...row,
        // Enabled with no next run: give it a time instead of firing.
        unscheduled: nextHeartbeatAt == null,
      }))
    } catch (err: any) {
      // Local SQLite may be missing the table when running in CLI worker mode
      // before any agent has been provisioned. No-op silently in that case
      // instead of spamming the worker log every poll interval.
      const msg = String(err?.message ?? err)
      if (msg.includes('does not exist') || msg.includes('no such table')) {
        if (!this.warnedMissingTable) {
          console.log('[LocalHeartbeat] agent_configs table not present yet; scheduler idle')
          this.warnedMissingTable = true
        }
        return []
      }
      throw err
    }
  }

  private warnedMissingTable = false

  protected async triggerAgent(projectId: string): Promise<void> {
    try {
      const { deriveProjectRuntimeToken } = await import('./project-runtime-token')

      let runtime = this.runtimeProvider?.status(projectId)
      if (!runtime?.agentPort) {
        console.log(`[LocalHeartbeat] Runtime not running for ${projectId}, starting...`)
        try {
          // Background start: the heartbeat is a separate system from the warm
          // preview set, so this runtime must NOT count toward (or evict) the
          // 3 foreground previews the user has open.
          runtime = await this.runtimeProvider?.start(projectId, { background: true }) ?? null
        } catch (err: any) {
          console.error(`[LocalHeartbeat] Failed to start runtime for ${projectId}:`, err.message)
          return
        }
        if (!runtime?.agentPort) {
          console.error(`[LocalHeartbeat] Runtime started but no agentPort for ${projectId}`)
          return
        }
        console.log(`[LocalHeartbeat] Runtime started for ${projectId} on port ${runtime.agentPort}`)
      }

      const podUrl = `http://localhost:${runtime.agentPort}`
      // Project calls use the workspace token because every project runtime is
      // an anchored merged-root workspace.
      const token = await deriveProjectRuntimeToken(projectId)

      // Desktop goes through the same guard as cloud (no cloud-only branch):
      // the local runtime checks the identity header too, and it is the anchored
      // merged-root runtime this API started for the project.
      const { runtimeFetch } = await import('./runtime-fetch')
      const { projectRuntimeKey } = await import('./runtime-key')
      const response = await runtimeFetch({
        logTag: 'heartbeat/trigger',
        runtimeKey: projectRuntimeKey(projectId),
        init: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-runtime-token': token,
          },
          // A workspace runtime serves many projects; say which one is due.
          body: JSON.stringify({ projectId }),
          signal: AbortSignal.timeout(TRIGGER_TIMEOUT_MS),
        },
        resolve: async () => `${podUrl}/agent/heartbeat/trigger`,
      })

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${await response.text().catch(() => 'unknown')}`)
      }

      this.breaker.clearFailure(projectId)
      this.onTriggerSuccess(projectId)
      console.log(`[LocalHeartbeat] Triggered heartbeat for ${projectId}`)
    } catch (err: any) {
      this.breaker.recordFailure(projectId)
      this.onTriggerFailure(projectId, err)
      console.error(`[LocalHeartbeat] Failed to trigger ${projectId}:`, err.message)
    }
  }
}

// ─── Singleton ───────────────────────────────────────────────────────────────

let _scheduler: LocalHeartbeatScheduler | null = null

export function getLocalHeartbeatScheduler(): LocalHeartbeatScheduler {
  if (!_scheduler) {
    _scheduler = new LocalHeartbeatScheduler()
  }
  return _scheduler
}

export async function startLocalHeartbeatScheduler(
  runtimeProvider?: IRuntimeStatusProvider
): Promise<LocalHeartbeatScheduler> {
  const scheduler = getLocalHeartbeatScheduler()
  await scheduler.start(runtimeProvider)
  return scheduler
}

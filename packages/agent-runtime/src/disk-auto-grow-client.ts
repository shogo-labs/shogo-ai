// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The guest half of disk auto-grow (SHO-697).
 *
 * A metal guest measures its own drive (statfs) and asks the API to grow it —
 * at 90% full on a sampler, or immediately when a write fails with ENOSPC. The
 * API owns the decision (plan, wallet, ceiling, cooldown); this only reports
 * what it saw and reads back what happened.
 *
 * Two properties matter:
 *
 *   - **Nothing happens off metal.** Knative pods and desktop installs have no
 *     separate drive and no wallet; every entry point returns `null` there.
 *   - **Debounced.** A full drive makes every command fail, so the sampler must
 *     not turn one full disk into a request per tick. Non-ENOSPC calls are
 *     throttled here; the API has its own per-drive cooldown behind that.
 */

import { deriveApiUrl, getInternalHeaders, hasInternalApiCredentials } from './internal-api'
import { currentRuntimeProjectId, isMetalRuntime } from './remote-tools'

export interface DiskAutoGrowUsage {
  usedBytes: number
  totalBytes: number
}

export interface DiskAutoGrowResult {
  grew: boolean
  fromGiB: number
  toGiB: number
  reason?: string
}

/** At most one sampler call per drive per five minutes. */
export const DISK_AUTO_GROW_DEBOUNCE_MS = 5 * 60 * 1000

let lastRequestAt = 0
let inFlight: Promise<DiskAutoGrowResult | null> | null = null

/** Test seam: forget the debounce and any in-flight call. */
export function resetDiskAutoGrowClientState(): void {
  lastRequestAt = 0
  inFlight = null
}

/** True when this process can both see a workspace drive and ask for a grow. */
export function diskAutoGrowAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isMetalRuntime(env)) return false
  if (!deriveApiUrl()) return false
  return hasInternalApiCredentials()
}

/**
 * Ask the API to grow this runtime's drive.
 *
 * `enospc` skips the local debounce (the write already failed, so waiting five
 * minutes is pointless) but not the API's cooldown. Resolves `null` when the
 * call was skipped or could not be made — never throws, because this runs on
 * the failure path of another command.
 */
export async function requestDiskAutoGrow(opts: {
  usage: DiskAutoGrowUsage
  enospc?: boolean
  /** How long to wait for the API. Defaults to 8 s; ENOSPC callers pass ~20 s. */
  waitMs?: number
  now?: number
  env?: NodeJS.ProcessEnv
}): Promise<DiskAutoGrowResult | null> {
  const env = opts.env ?? process.env
  if (!diskAutoGrowAvailable(env)) return null

  const now = opts.now ?? Date.now()
  if (!opts.enospc && now - lastRequestAt < DISK_AUTO_GROW_DEBOUNCE_MS) return null
  lastRequestAt = now
  if (inFlight) return inFlight

  const base = deriveApiUrl()
  if (!base) return null
  const body: Record<string, unknown> = {
    usedBytes: Math.max(0, Math.round(opts.usage.usedBytes)),
    totalBytes: Math.max(0, Math.round(opts.usage.totalBytes)),
    ...(opts.enospc ? { enospc: true } : {}),
  }
  // Name the drive so the API can check the token's scope instead of guessing.
  if (env.WORKSPACE_RUNTIME === 'true' && env.WORKSPACE_ID) {
    body.workspaceId = env.WORKSPACE_ID
  } else {
    const projectId = currentRuntimeProjectId()
    if (projectId) body.projectId = projectId
  }

  inFlight = (async () => {
    try {
      const res = await fetch(`${base.replace(/\/+$/, '')}/api/internal/runtime/disk/auto-grow`, {
        method: 'POST',
        headers: getInternalHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.waitMs ?? 8_000),
      })
      if (!res.ok) {
        console.warn(`[disk-auto-grow] request refused (${res.status})`)
        return null
      }
      const answer = (await res.json().catch(() => null)) as DiskAutoGrowResult | null
      if (!answer || typeof answer.grew !== 'boolean') return null
      return answer
    } catch (err: any) {
      console.warn(`[disk-auto-grow] request failed:`, err?.message ?? err)
      return null
    } finally {
      inFlight = null
    }
  })()
  return inFlight
}
